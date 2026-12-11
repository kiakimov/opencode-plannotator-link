import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import * as sdk from "@opencode/plugin/gui"
import * as browserSDK from "@opencode/plugin/gui/browser"
import * as solid from "solid-js"
import * as web from "solid-js/web"
import type { Plan } from "../src/plans.ts"

interface Button {
  label: string
  kind: "button" | "icon"
  icon?: string
  disabled?: boolean
  click(): void
}

/** Exercise the actual CJS artifact and public tokens without installing into a person's Desktop. */
test("bundle handles header, root Browser, reconnect, timeout, cancellation, and cleanup", { timeout: 15000 }, async (t) => {
  const modules = new Map<string, unknown>([
    ["@opencode/plugin/gui", sdk],
    ["@opencode/plugin/gui/browser", browserSDK],
    ["solid-js", solid],
    ["solid-js/web", web],
  ])
  const exported: Record<string, unknown> = {}
  runInNewContext(readFileSync(new URL("../dist/gui-experimental.cjs", import.meta.url), "utf8"), {
    exports: exported, URL, AbortController, AbortSignal, setTimeout, clearTimeout, queueMicrotask,
    require(name: string) {
      assert.ok(modules.has(name), `Unexpected bundled dependency: ${name}`)
      return modules.get(name)
    },
  })
  const definition = exported.default
  assert.ok(definition && typeof definition === "object" && "setup" in definition)
  assert.equal(typeof definition.setup, "function")

  const controller = new AbortController()
  const subscriptions = new Set<(event: unknown) => void>()
  const calls: string[] = []
  const opened: { id: string; url: string }[] = []
  const errors: unknown[] = []
  let errorReady: (() => void) | undefined
  const notifications: sdk.NotifyOptions[] = []
  const historyDialogs: { title: string; description?: string; body: unknown; footer: Button }[] = []
  let historyOpened: (() => void) | undefined
  let closedHistory = 0
  let notificationReady: ((options: sdk.NotifyOptions) => void) | undefined
  const url = "http://localhost:59321/review?token=a%2Fb%3D#L42"
  const firstNotice = {
    id: "msg_notice", sessionID: "child", type: "synthetic", delivery: "steer",
    payload: { text: `Plannotator session ready: ${url}` }, time: { created: 1 },
  }
  const pending = [] as typeof firstNotice[]
  const parents = new Map([["child", "root"]])
  const names = new Map([["root", "Primary project"], ["child", "Plan research"]])
  let failGet = false
  let failInbox = false
  let historyOnly = false
  let historicalPlan: string | undefined
  let historyReadGate: Promise<void> | undefined
  let historyReadStarted: (() => void) | undefined
  let failHistory = false
  let tabOpens = 0
  let sourceRead: ((id: string) => void) | undefined
  const contributions = new Map<unknown, unknown>()
  let listened = 0
  let unlistened = 0
  const createData = () => ({
    listen(handler: (event: unknown) => void) {
      listened++
      subscriptions.add(handler)
      const stop = () => {
        if (subscriptions.delete(handler)) unlistened++
      }
      solid.onCleanup(stop)
      return stop
    },
  })
  const [data, setData] = solid.createSignal(createData())
  const [connected, setConnected] = solid.createSignal(true)
  const [compact, setCompact] = solid.createSignal(false)
  let attached = true
  let navigated: (() => void) | undefined
  const protectedObject = <T extends object>(value: T, prefix: string): T => new Proxy(value, {
    get(target, key, receiver) {
      assert.ok(key in target, `Forbidden or unknown API: ${prefix}.${String(key)}`)
      return Reflect.get(target, key, receiver)
    },
  })
  const server = {
    id: "server",
    get connected() { return connected() },
    get data() { return data() },
    client: protectedObject({
      session: protectedObject({
        async get({ sessionID }: { sessionID: string }) {
          calls.push("get")
          if (failGet && sessionID === "root") throw new Error("Temporarily unavailable")
          return { id: sessionID, parentID: parents.get(sessionID), title: names.get(sessionID) }
        },
        async list({ parentID }: { parentID: string }) {
          calls.push("list")
          return { data: [...parents].filter(([, parent]) => parent === parentID).map(([id, parentID]) => ({ id, parentID, title: names.get(id) })), cursor: {} }
        },
        inbox: protectedObject({
          async list({ sessionID }: { sessionID: string }) {
            calls.push("inbox")
            if (failInbox) throw new Error("Inbox unavailable")
            return pending.filter((notice) => notice.sessionID === sessionID)
          },
        }, "session.inbox"),
      }, "session"),
      message: protectedObject({
        async list({ sessionID, type }: { sessionID: string; type?: string }) {
          calls.push("messages")
          sourceRead?.(sessionID)
          if (type === "assistant") {
            if (failHistory) throw new Error("Historical messages unavailable")
            if (historyReadGate) {
              historyReadStarted?.()
              await historyReadGate
            }
            return {
              data: [{
                id: `assistant_${sessionID}`, type: "assistant", content: [...(historicalPlan && sessionID === "other-root" ? [] : [{
                  type: "tool", id: `active_${sessionID}`, name: "submit_plan", time: { created: 0 },
                  state: { status: "running", input: { plan: "# Active plan" }, metadata: {} },
                }]), ...(historicalPlan && sessionID === "other-root" ? [{
                  type: "tool", id: "archived", name: "submit_plan", time: { created: 8, completed: 9 },
                  state: { status: "completed", input: { plan: historicalPlan }, content: [{ type: "text", text: "Plan approved!" }] },
                }] : [])],
              }], cursor: {},
            }
          }
          return {
            data: [...(historyOnly && sessionID === "child" ? [{
              id: firstNotice.id, type: "synthetic", text: firstNotice.payload.text, time: firstNotice.time,
            }] : []), ...(historicalPlan && sessionID === "other-root" ? [{
              id: "msg_archive", type: "synthetic", text: "Plannotator session ready: http://localhost:60006", time: { created: 10 },
            }] : [])],
            cursor: {},
          }
        },
      }, "message"),
    }, "client"),
  }
  const root = { id: "root", key: "server\nroot", server, pending: false, tab: "tab" }
  const child = { ...root, id: "child", key: "server\nchild" }
  const [current, setCurrent] = solid.createSignal(child)
  const [tabs, setTabs] = solid.createSignal([root])
  const pane = {
    attached: () => attached,
    canOpen: (...args: unknown[]) => {
      assert.equal(args.length, 1, "HTTP URLs must not be interpreted as workspace paths")
      return true
    },
    open(session: typeof root, address: string) {
      opened.push({ id: session.id, url: address })
      openedReady()
    },
  }
  let buttons: Button[] = []
  let headerReady!: () => void
  let commandReady: (() => void) | undefined
  const header = new Promise<void>((done) => { headerReady = done })
  let openedReady!: () => void
  const opening = new Promise<void>((done) => { openedReady = done })
  let picker: sdk.SelectOptions<Plan> | undefined
  const currentPicker = () => picker
  let pickerOpened: (() => void) | undefined
  let selectPlan: ((value: Plan | undefined) => void) | undefined
  let waitForSelection = false

  const ctx = {
    id: "opencode-plannotator-link",
    signal: controller.signal,
    sessions: { list: tabs, current },
    use(token: unknown) {
      assert.equal(token, browserSDK.Browser)
      return () => ({ status: "active", value: pane })
    },
    add(token: unknown, contribution: unknown) { contributions.set(token, contribution) },
    tabs: {
      open(target: { server: string; id: string }, options: { focus: boolean }) {
        tabOpens++
        assert.equal(target.server, "server")
        assert.equal(options.focus, true)
        const destination = target.id === "root" ? root : tabs().find((ref) => ref.id === target.id)
        assert.ok(destination)
        assert.equal(parents.has(destination.id), false, "The Browser must open in a root, not a descendant")
        setCurrent(destination)
        navigated?.()
      },
    },
    dialogs: {
      open(render: (dialog: { close(): void }) => unknown) {
        const dialog = { close() { closedHistory++ } }
        historyDialogs.push(render(dialog) as typeof historyDialogs[number])
        historyOpened?.()
        return dialog
      },
      async select(options: sdk.SelectOptions<Plan>) {
        picker = options
        if (!waitForSelection) return options.options[0]?.value
        pickerOpened?.()
        return new Promise<Plan | undefined>((done) => { selectPlan = done })
      },
    },
    toast: {
      show(options: sdk.ToastOptions) {
        assert.equal(options.variant, "error", "Readiness must use system notifications and the pill, never a GUI toast")
        errors.push(options)
        errorReady?.()
        return { dismiss() {} }
      },
    },
    attention: {
      async notify(options: sdk.NotifyOptions) {
        notifications.push(options)
        notificationReady?.(options)
        return { notification: false, sound: false }
      },
    },
    ui: {
      Dialog(props: { title: string; description?: string; children: unknown; footer: Button }) {
        return { title: props.title, description: props.description, body: props.children, footer: props.footer }
      },
      Markdown(props: { text: string }) { return { markdown: props.text } },
      Button(props: { children: string; disabled?: boolean; onClick(): void }) {
        const button = { kind: "button", label: props.children, get disabled() { return props.disabled }, click: props.onClick }
        return button
      },
      IconButton(props: { icon: string; label: string; disabled?: boolean; onClick(): void }) {
        return { kind: "icon", icon: props.icon, label: props.label, get disabled() { return props.disabled }, click: props.onClick }
      },
      Tooltip(props: { children: unknown }) { return props.children },
    },
  }

  function collect(value: unknown): void {
    if (typeof value === "function") collect(value())
    else if (Array.isArray(value)) value.forEach(collect)
    else if (value && typeof value === "object" && "label" in value && "click" in value && "kind" in value) {
      if (typeof value.label === "string" && typeof value.click === "function" && (value.kind === "button" || value.kind === "icon")) {
        const click = value.click
        buttons.push({ kind: value.kind, label: value.label, icon: "icon" in value ? String(value.icon) : undefined, click: () => click() })
      }
    }
  }

  solid.createRoot((dispose) => {
    t.after(() => {
      controller.abort()
      dispose()
      assert.equal(subscriptions.size, 0)
      assert.equal(listened, unlistened)
    })
    assert.equal(typeof definition.setup, "function")
    if (typeof definition.setup === "function") definition.setup(ctx)
    const slot = contributions.get(sdk.Slot)
    assert.ok(slot && typeof slot === "object" && "render" in slot && typeof slot.render === "function")
    assert.ok("at" in slot && slot.at === "session.header")
    const render = slot.render
    solid.createEffect(() => {
      buttons = []
      collect(render({ session: child, active: true, get compact() { return compact() } }))
      if (buttons.some((button) => button.label === "Open Plan")) headerReady()
      const command = contributions.get(sdk.Command)
      if (typeof command === "function" && command().enabled) commandReady?.()
    })
  })

  const command = contributions.get(sdk.Command)
  assert.equal(typeof command, "function")
  if (typeof command !== "function") assert.fail("Missing command")
  const action = command()
  const showPill = (session = root): sdk.ComposerPillView | undefined => {
    const pill = contributions.get(sdk.ComposerPill)
    assert.ok(pill && typeof pill === "object" && "show" in pill && typeof pill.show === "function")
    return pill.show({ session })
  }
  let visibleRootPill: sdk.ComposerPillView | undefined
  solid.createRoot((dispose) => {
    t.after(dispose)
    solid.createEffect(() => { visibleRootPill = showPill() })
  })
  await action.run()
  assert.equal(buttons.length, 0, "Without Plannotator notices there must be no controls")
  assert.equal(command().enabled, false)
  assert.equal(showPill(), undefined)
  assert.deepEqual(errors, [], "Looking for absent plans must stay silent")
  setCompact(true)
  assert.equal(buttons.length, 0)
  setCompact(false)
  historyOnly = true
  setConnected(false)
  setConnected(true)
  await header
  assert.equal(showPill(), undefined, "Delivered history alone must not show a ready pill")
  historyOnly = false
  pending.push(firstNotice)
  const pendingReady = new Promise<void>((done) => {
    notificationReady = (options) => { if (options.session?.id === "root") done() }
  })
  setConnected(false)
  setConnected(true)
  await pendingReady
  assert.equal(command().enabled, true)
  assert.equal(showPill()?.label, "Plan ready")
  assert.ok(showPill()?.title?.includes(url))
  assert.equal(showPill(child), undefined, "Readiness pills belong only to root sessions")
  setCurrent({ ...child })
  assert.equal(subscriptions.size, 1, "The real host removes effect-owned listeners on session rerender")
  assert.equal(buttons.find((button) => button.label === "Open Plan")?.kind, "icon")
  assert.equal(buttons.find((button) => button.label === "Open Plan")?.icon, "checklist")
  assert.deepEqual(buttons.map((button) => button.label), ["Open Plan"], "The header must not offer URL copying")
  setCompact(true)
  assert.equal(buttons.find((button) => button.label === "Open Plan")?.kind, "icon")
  assert.equal(buttons.find((button) => button.label === "Open Plan")?.icon, "checklist")
  assert.deepEqual(buttons.map((button) => button.label), ["Open Plan"], "Compact headers must not offer URL copying")
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].title, "Plan ready for review")
  assert.equal(notifications[0].session?.id, "root")
  assert.equal(notifications[0].message, "Session Primary project")
  assert.equal(currentPicker(), undefined, "Readiness notifications must not open modal dialogs")
  failGet = true
  await action.run()
  assert.equal(buttons.length, 0, "A session lookup failure must not create retry or plan controls")
  setCompact(false)
  assert.equal(buttons.length, 0, "Discovery errors must not show a plain-text fallback button either")
  setCompact(true)
  assert.equal(command().enabled, false)
  assert.equal(showPill(), undefined)
  assert.deepEqual(errors, [], "Discovery failures must not produce error toasts")
  failGet = false
  const recoveredRead = new Promise<void>((done) => { headerReady = done })
  setConnected(false)
  setConnected(true)
  await recoveredRead
  failInbox = true
  await action.run()
  assert.equal(buttons.length, 0, "Failed rereads must hide controls even when old URLs remain cached")
  assert.equal(showPill(), undefined)
  assert.deepEqual(errors, [])
  failInbox = false
  const inboxRecovered = new Promise<void>((done) => { headerReady = done })
  setConnected(false)
  setConnected(true)
  await inboxRecovered
  const beforeReconnect = calls.length
  setConnected(false)
  setConnected(true)
  assert.ok(calls.length > beforeReconnect)
  const replaced = new Promise<void>((done) => { headerReady = done })
  setData(createData())
  assert.equal(listened, 2)
  assert.equal(unlistened, 1)
  assert.equal(subscriptions.size, 1)
  await replaced
  assert.equal(notifications.length, 1)
  assert.ok(showPill(), "A transient reconnect must not dismiss an unclicked pill")
  assert.deepEqual(buttons.map((button) => button.label), ["Open Plan"], "Reconnect must not restore URL copying")
  assert.equal(action.slash.name, "open-plan")
  const firstPill = showPill()
  assert.ok(firstPill?.run)
  failHistory = true
  firstPill.run()
  assert.equal(visibleRootPill, undefined, "Clicking the pill must hide it immediately")
  await new Promise<void>((done) => setImmediate(done))
  assert.deepEqual(errors, [], "The first pill click must not be blocked by another action")
  await opening
  failHistory = false
  assert.equal(currentPicker(), undefined, "Opening the only plan must not show a menu")
  assert.deepEqual(opened, [{ id: "root", url }])
  assert.equal(visibleRootPill, undefined, "Opening must not bring back the dismissed root pill")
  assert.deepEqual(errors, [])
  assert.ok(calls.includes("inbox"))
  await new Promise((done) => setTimeout(done, 320))

  const announce = (address: string, id: string, created: number) => {
    const item = {
      id, sessionID: "child", type: "synthetic", delivery: "steer",
      payload: { text: `Plannotator session ready: ${address}` }, time: { created },
    }
    if (!pending.some((entry) => entry.id === id)) pending.push(item)
    const details = {
      type: "session.inbox.enqueued", id: `evt_${id}`, created,
      data: { sessionID: "child", inboxID: id, item },
    }
    for (const listener of [...subscriptions]) listener({ name: details.type, details })
  }
  const announcedURL = "http://localhost:60001/?token=%2F"
  announce(url, firstNotice.id, 1)
  assert.equal(showPill(), undefined, "Repeated events must not bring back a dismissed plan")
  announce(announcedURL, "msg_new", 2)
  const announcedPill = showPill()
  assert.ok(announcedPill?.run, "A newly ready URL must show the pill again")
  announce(announcedURL, "msg_new", 2)
  assert.equal(notifications.length, 2)

  waitForSelection = true
  const picking = new Promise<void>((done) => { pickerOpened = done })
  const selection = action.run()
  await picking
  const livePicker = currentPicker()
  assert.ok(livePicker)
  assert.equal(livePicker.options.length, 2)
  const rename = (sessionID: string, title: string) => {
    names.set(sessionID, title)
    const details = { type: "session.renamed", id: `evt_rename_${sessionID}`, created: 4, data: { sessionID, title } }
    for (const listener of [...subscriptions]) listener({ name: details.type, details })
  }
  assert.ok(livePicker.options.every((option) => option.title.includes(" · Plan · Plan research")))
  rename("child", "Renamed research")
  assert.ok(livePicker.options.every((option) => option.title.includes(" · Plan · Renamed research")))
  rename("root", "Renamed project")
  announce("http://localhost:60002", "msg_latest", 3)
  assert.deepEqual(Array.from(livePicker.options, (option) => option.description), [
    "http://localhost:60002", announcedURL, url,
  ])
  assert.ok(livePicker.options.every((option) => option.title.includes(" · Plan · Renamed research")))
  assert.equal(notifications[0].message, "Session Primary project", "Already-issued OS notifications must not be rewritten")
  assert.equal(notifications[2].message, "Session Renamed project")
  assert.ok(selectPlan)
  selectPlan(undefined)
  await selection
  waitForSelection = false
  assert.equal(opened.length, 1, "Cancelling the live host picker must not open anything")

  setCurrent({
    ...root, id: "foreign", key: "other-server\nforeign", server: { ...server, id: "other-server" },
  })
  const announcedOpening = new Promise<void>((done) => { openedReady = done })
  announcedPill.run()
  await announcedOpening
  assert.deepEqual(opened[1], { id: "root", url: announcedURL })
  assert.ok(showPill()?.title?.includes("http://localhost:60002"), "Clicking an older pill must not dismiss the newer one")
  assert.equal(notifications.length, 3)
  assert.equal(new Set(notifications.map((notification) => notification.id)).size, 3)
  assert.ok(notifications.every((notification) => !notification.message?.includes("http")), "OS messages must not expose token-bearing review URLs")
  await new Promise((done) => setTimeout(done, 320))

  parents.set("second-child", "root")
  const secondChild = { ...child, id: "second-child", key: "server\nsecond-child" }
  const newFamily = new Promise<void>((done) => { sourceRead = (id) => { if (id === "second-child") done() } })
  setTabs([secondChild])
  setCurrent(secondChild)
  await newFamily
  const latestOpening = new Promise<void>((done) => { openedReady = done })
  setCurrent(root)
  const latestPill = showPill()
  assert.ok(latestPill?.run)
  latestPill.run()
  await latestOpening
  assert.deepEqual(opened[2], { id: "root", url: "http://localhost:60002" })
  assert.equal(visibleRootPill, undefined, "Clicking the pill must hide it without resurfacing older ready plans")
  await new Promise((done) => setTimeout(done, 320))

  const otherRoot = { ...root, id: "other-root", key: "server\nother-root" }
  names.set("other-root", "Primary project")
  pending.push({
    id: "msg_other_root", sessionID: "other-root", type: "synthetic", delivery: "steer",
    payload: { text: `Plannotator session ready: ${url}` }, time: { created: 5 },
  })
  const otherNotification = new Promise<void>((done) => {
    notificationReady = (options) => { if (options.session?.id === "other-root") done() }
  })
  setTabs([secondChild, otherRoot])
  await otherNotification
  assert.equal(notifications.length, 4)
  assert.equal(notifications[3].message, "Session Primary project")
  setCurrent(otherRoot)
  const otherPill = showPill(otherRoot)
  assert.ok(otherPill?.run, "Dismissing this URL in another root must not dismiss it here")
  const otherOpening = new Promise<void>((done) => { openedReady = done })
  otherPill.run()
  await otherOpening
  assert.deepEqual(opened[3], { id: "other-root", url })
  assert.equal(showPill(otherRoot), undefined)
  await new Promise((done) => setTimeout(done, 320))

  rename("other-root", "Renamed project")
  const duplicateRoot = { ...root, id: "duplicate-root", key: "server\nduplicate-root" }
  names.set("duplicate-root", "Renamed project")
  pending.push({
    id: "msg_duplicate_root", sessionID: "duplicate-root", type: "synthetic", delivery: "steer",
    payload: { text: "Plannotator session ready: http://localhost:60003" }, time: { created: 6 },
  })
  const duplicateNotification = new Promise<void>((done) => {
    notificationReady = (options) => { if (options.session?.id === "duplicate-root") done() }
  })
  setTabs([secondChild, otherRoot, duplicateRoot])
  await duplicateNotification
  assert.equal(notifications.at(-1)?.message, "Session Renamed project (duplicate-root)")
  pending.push({
    id: "msg_other_duplicate", sessionID: "other-root", type: "synthetic", delivery: "steer",
    payload: { text: "Plannotator session ready: http://localhost:60004" }, time: { created: 7 },
  })
  const otherDuplicateNotification = new Promise<void>((done) => {
    notificationReady = (options) => {
      if (options.session?.id === "other-root" && options.message !== "Session Primary project") done()
    }
  })
  setConnected(false)
  setConnected(true)
  await otherDuplicateNotification
  assert.equal(notifications.at(-1)?.message, "Session Renamed project (other-root)")
  assert.notEqual(notifications.at(-1)?.message, notifications.at(-2)?.message)
  await new Promise((done) => setTimeout(done, 320))

  const cachedPill = showPill(otherRoot)
  assert.ok(cachedPill?.run)
  failInbox = true
  await action.run()
  assert.equal(buttons.length, 0)
  const cachedOpening = new Promise<void>((done) => { openedReady = done })
  cachedPill.run()
  assert.deepEqual(errors, [], "A discovery failure must not block an already-announced cached URL")
  await cachedOpening
  assert.deepEqual(opened[4], { id: "other-root", url: "http://localhost:60004" })
  failInbox = false
  const cacheRecovered = new Promise<void>((done) => { commandReady = done })
  setConnected(false)
  setConnected(true)
  await cacheRecovered
  assert.equal(showPill(otherRoot), undefined, "A successful reconnect must not bring back a dismissed pill")
  await new Promise((done) => setTimeout(done, 320))

  historicalPlan = "# Archived plan\n\nThe exact old revision.\n\n```java\nvar original = 1;\n```"
  const archiveItem = {
    id: "msg_archive", sessionID: "other-root", type: "synthetic", delivery: "steer",
    payload: { text: "Plannotator session ready: http://localhost:60006" }, time: { created: 8 },
  }
  pending.push(archiveItem)
  const archiveEvents = [
    { type: "session.inbox.enqueued", id: "evt_archive_pending", created: 8, data: { sessionID: "other-root", inboxID: archiveItem.id, item: archiveItem } },
    { type: "session.inbox.delivered", id: "evt_archive_delivered", created: 10, data: { sessionID: "other-root", inboxID: archiveItem.id } },
    { type: "session.synthetic", id: "evt_archive_synthetic", created: 10, data: { sessionID: "other-root", text: archiveItem.payload.text } },
  ]
  for (const details of archiveEvents) {
    for (const listener of [...subscriptions]) listener({ name: details.type, details })
  }
  pending.splice(pending.indexOf(archiveItem), 1)
  const notificationCount = notifications.length
  attached = false
  const deliveredPill = showPill(otherRoot)
  assert.ok(deliveredPill?.run)
  const archiveOpened = new Promise<void>((done) => { historyOpened = done })
  deliveredPill.run()
  await archiveOpened
  historyOpened = undefined
  assert.equal(historyDialogs.length, 1)
  assert.equal(historyDialogs[0].title, "Plan history")
  assert.match(historyDialogs[0].description ?? "", /Read-only/)
  assert.deepEqual(historyDialogs[0].body, { markdown: historicalPlan })
  assert.equal(historyDialogs[0].footer.label, "Close", "History must not offer approval or feedback actions")
  historyDialogs[0].footer.click()
  assert.equal(closedHistory, 1)
  assert.equal(opened.length, 5, "A just-delivered plan must open read-only without refresh or Browser")
  assert.equal(notifications.length, notificationCount, "Opening history must not announce an old plan again")
  assert.deepEqual(errors, [])
  await new Promise((done) => setTimeout(done, 320))

  let releaseHistory!: () => void
  historyReadGate = new Promise<void>((done) => { releaseHistory = done })
  const historyStarted = new Promise<void>((done) => { historyReadStarted = done })
  const tabOpensBeforeHistory = tabOpens
  const loadingHistory = action.run()
  await historyStarted
  setCurrent({ ...root, id: "foreign", key: "other-server\nforeign", server: { ...server, id: "other-server" } })
  releaseHistory()
  await loadingHistory
  assert.equal(tabOpens, tabOpensBeforeHistory, "Changing sessions during history loading must not navigate back")
  assert.equal(historyDialogs.length, 1)
  assert.equal(errors.length, 1)
  assert.match((errors[0] as sdk.ToastOptions).description ?? "", /session changed/)
  historyReadGate = undefined
  historyReadStarted = undefined
  historicalPlan = undefined
  setCurrent(otherRoot)

  pending.push({
    id: "msg_failure", sessionID: "other-root", type: "synthetic", delivery: "steer",
    payload: { text: "Plannotator session ready: http://localhost:60005" }, time: { created: 8 },
  })
  const failureReady = new Promise<void>((done) => {
    notificationReady = (options) => { if (options.id?.includes("60005")) done() }
  })
  setConnected(false)
  setConnected(true)
  await failureReady
  attached = false
  const failedPill = showPill(otherRoot)
  assert.ok(failedPill?.run)
  const failedOpening = new Promise<void>((done) => { errorReady = done })
  failedPill.run()
  assert.equal(showPill(otherRoot), undefined, "A click must dismiss the pill before opening completes")
  await failedOpening
  assert.equal(opened.length, 5)
  assert.equal(errors.length, 2, "Unavailable Browser should report its bounded timeout")
  assert.match((errors[1] as sdk.ToastOptions).description ?? "", /browser is unavailable/i)
  assert.doesNotMatch((errors[1] as sdk.ToastOptions).description ?? "", /copy/i)
  assert.equal(showPill(otherRoot), undefined, "A failed opening must not bring back the dismissed pill")
  const navigation = new Promise<void>((done) => { navigated = done })
  const cancelled = action.run()
  await navigation
  controller.abort()
  await cancelled
  assert.equal(errors.length, 2, "Plugin cancellation must not show a new error")
  assert.equal(opened.length, 5)
})
