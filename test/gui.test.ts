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
    exports: exported, URL, AbortController, setTimeout, clearTimeout, queueMicrotask,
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
  const copied: string[] = []
  const opened: { id: string; url: string }[] = []
  const errors: unknown[] = []
  const readyToasts: { options: sdk.ToastOptions; dismissed: boolean }[] = []
  const notifications: sdk.NotifyOptions[] = []
  let notificationReady: ((options: sdk.NotifyOptions) => void) | undefined
  const url = "http://localhost:59321/review?token=a%2Fb%3D#L42"
  const pending = [{
    id: "msg_notice", sessionID: "child", type: "synthetic", delivery: "steer",
    payload: { text: `Plannotator session ready: ${url}` }, time: { created: 1 },
  }]
  const parents = new Map([["child", "root"]])
  const names = new Map([["root", "Primary project"], ["child", "Plan research"]])
  let failGet = false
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
            return pending.filter((notice) => notice.sessionID === sessionID)
          },
        }, "session.inbox"),
      }, "session"),
      message: protectedObject({
        async list({ sessionID }: { sessionID: string }) {
          calls.push("messages")
          sourceRead?.(sessionID)
          return { data: [], cursor: {} }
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
  const header = new Promise<void>((done) => { headerReady = done })
  let openedReady!: () => void
  const opening = new Promise<void>((done) => { openedReady = done })
  let copiedReady!: () => void
  const copying = new Promise<void>((done) => { copiedReady = done })
  let picker: sdk.SelectOptions<Plan> | undefined
  const currentPicker = () => picker
  let pickerOpened: (() => void) | undefined
  let selectPlan: ((value: Plan | undefined) => void) | undefined
  let waitForSelection = false
  let retryReady: (() => void) | undefined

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
      async select(options: sdk.SelectOptions<Plan>) {
        picker = options
        if (!waitForSelection) return options.options[0]?.value
        pickerOpened?.()
        return new Promise<Plan | undefined>((done) => { selectPlan = done })
      },
    },
    system: { async copy(address: string) { copied.push(address); copiedReady() } },
    toast: {
      show(options: sdk.ToastOptions) {
        if (options.variant === "error") errors.push(options)
        const identity = (value: sdk.ToastOptions) => JSON.stringify([
          value.title, value.description, value.variant, value.duration, value.persistent,
          value.actions?.map((action) => action.label),
        ])
        const existing = readyToasts.find((toast) => !toast.dismissed && identity(toast.options) === identity(options))
        const toast = existing ?? { options, dismissed: false }
        toast.options = {
          ...options,
          actions: options.actions?.map((action) => ({
            ...action,
            run() {
              assert.equal(toast.dismissed, false, "Only a visible host toast can be clicked")
              action.run()
              toast.dismissed = true
            },
          })),
        }
        if (!existing && options.variant !== "error") readyToasts.push(toast)
        return { dismiss() { toast.dismissed = true } }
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
      Button(props: { children: string; disabled?: boolean; onClick(): void }) {
        const button = { kind: "button", label: props.children, get disabled() { return props.disabled }, click: props.onClick }
        return button
      },
      IconButton(props: { label: string; disabled?: boolean; onClick(): void }) {
        return { kind: "icon", label: props.label, get disabled() { return props.disabled }, click: props.onClick }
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
        buttons.push({ kind: value.kind, label: value.label, click: () => click() })
      }
    }
  }

  solid.createRoot((dispose) => {
    t.after(() => {
      controller.abort()
      dispose()
      assert.equal(subscriptions.size, 0)
      assert.equal(listened, unlistened)
      assert.ok(readyToasts.every((toast) => toast.dismissed))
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
      if (buttons.some((button) => button.label === "Retry plans")) retryReady?.()
    })
  })

  await header
  setCurrent({ ...child })
  assert.equal(subscriptions.size, 1, "The real host removes effect-owned listeners on session rerender")
  assert.equal(buttons.find((button) => button.label === "Open Plan")?.kind, "icon")
  setCompact(true)
  assert.equal(buttons.find((button) => button.label === "Open Plan")?.kind, "icon")
  assert.equal(readyToasts.length, 1)
  assert.equal(readyToasts[0].options.persistent, true)
  assert.equal(readyToasts[0].options.title, "Plan ready for review")
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].session?.id, "root")
  assert.equal(notifications[0].message, "Session Primary project")
  assert.equal(readyToasts[0].options.description, `Session Primary project\n${url}`)
  assert.equal(currentPicker(), undefined, "Readiness notifications must not open modal dialogs")
  failGet = true
  const failedRead = new Promise<void>((done) => { retryReady = done })
  setConnected(false)
  setConnected(true)
  await failedRead
  assert.equal(readyToasts[0].dismissed, false, "A session.get error must not permanently dismiss a ready plan")
  failGet = false
  const recoveredRead = new Promise<void>((done) => { headerReady = done })
  setConnected(false)
  setConnected(true)
  await recoveredRead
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
  assert.equal(readyToasts.length, 1, "Replacing data and reconnecting must not notify the same plan again")
  assert.equal(readyToasts[0].dismissed, false, "A transient reconnect must not dismiss the pending readiness toast")
  assert.equal(notifications.length, 1)
  assert.ok(buttons.some((button) => button.label === "Copy URL"))
  buttons.find((button) => button.label === "Copy URL")?.click()
  await copying
  assert.equal(currentPicker(), undefined, "Copying the only plan must not show a menu")
  // Let the clipboard promise release the common action guard.
  await Promise.resolve()
  assert.deepEqual(copied, [url])
  const command = contributions.get(sdk.Command)
  assert.equal(typeof command, "function")
  if (typeof command !== "function") assert.fail("Missing command")
  const action = command()
  assert.equal(action.slash.name, "open-plan")
  await action.run()
  await opening
  assert.equal(currentPicker(), undefined, "Opening the only plan must not show a menu")
  assert.deepEqual(opened, [{ id: "root", url }])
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
  announce(announcedURL, "msg_new", 2)
  assert.equal(readyToasts.length, 2, "A new live URL after rerenders must show readiness")
  const announcedToast = readyToasts[1]
  announce(announcedURL, "msg_new", 2)
  assert.equal(readyToasts.length, 2)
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
  assert.ok(announcedToast.options.actions?.[0])
  announcedToast.options.actions[0].run()
  await announcedOpening
  assert.deepEqual(opened[1], { id: "root", url: announcedURL })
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
  const latestToast = readyToasts[2]
  assert.ok(latestToast.options.actions?.[0])
  latestToast.options.actions[0].run()
  await latestOpening
  assert.deepEqual(opened[2], { id: "root", url: "http://localhost:60002" })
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
  assert.equal(readyToasts.length, 4, "A renamed session's old toast must not be replaced by an identical new name and URL")
  const otherToast = readyToasts[3]
  assert.ok(otherToast.options.description?.includes("Primary project"))
  assert.equal(readyToasts[0].dismissed, false)
  const otherOpening = new Promise<void>((done) => { openedReady = done })
  assert.ok(otherToast.options.actions?.[0])
  otherToast.options.actions[0].run()
  await otherOpening
  assert.deepEqual(opened[3], { id: "other-root", url })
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

  attached = false
  await action.run()
  assert.equal(opened.length, 4)
  assert.equal(errors.length, 1, "Unavailable Browser should report its bounded timeout")
  const navigation = new Promise<void>((done) => { navigated = done })
  const cancelled = action.run()
  await navigation
  controller.abort()
  await cancelled
  assert.equal(errors.length, 1, "Plugin cancellation must not show a new error")
  assert.equal(opened.length, 4)
})
