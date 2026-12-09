import { Command, ComposerPill, Plugin, Slot, type SessionRef } from "@opencode/plugin/gui"
import { Browser } from "@opencode/plugin/gui/browser"
import { createEffect, createRoot, createSignal, onCleanup, Show } from "solid-js"
import { createPlanActions } from "./actions.ts"
import { loadPlanDocument } from "./history.ts"
import { PlanMonitor, type PlanState } from "./monitor.ts"
import { planOptions, sessionLabel, type Plan } from "./plans.ts"

export default Plugin.define({
  setup(ctx) {
    const browser = ctx.use(Browser)
    const [states, setStates] = createSignal<Record<string, PlanState>>({})
    const [busy, setBusy] = createSignal(false)
    const [dismissedPlans, setDismissedPlans] = createSignal<ReadonlySet<string>>(new Set())
    const monitors = new Map<string, {
      monitor: PlanMonitor
      data: SessionRef["server"]["data"]
      connected: boolean
      dispose(): void
    }>()
    const refs = new Map<string, SessionRef>()
    const notified = new Set<string>()

    createEffect(() => {
      const current = ctx.sessions.current()
      const sessions = [...ctx.sessions.list(), ...(current ? [current] : [])].filter((ref) => !ref.pending)
      const servers = new Map(sessions.map((ref) => [ref.server.id, ref.server]))
      refs.clear()
      for (const ref of sessions) refs.set(ref.key, ref)

      for (const [id, entry] of monitors) {
        if (!servers.has(id) || entry.data !== servers.get(id)?.data) {
          entry.dispose()
          monitors.delete(id)
          setStates((previous) => {
            const next = { ...previous }
            delete next[id]
            return next
          })
        }
      }

      for (const [id, server] of servers) {
        // Reading these follows host reconnection without capturing an obsolete client.
        const data = server.data
        const connected = server.connected
        let entry = monitors.get(id)
        if (!entry) {
          // Host event listeners inherit their Solid owner; keep it alive across the outer effect's reruns.
          entry = createRoot((dispose) => {
            const monitor = new PlanMonitor({
              client: () => server.client,
              listen: (handler) => data.listen(({ details }) => handler(details)),
              publish: (state) => setStates((previous) => ({ ...previous, [id]: state })),
            })
            onCleanup(() => monitor.dispose())
            return { monitor, data, connected, dispose }
          })
          monitors.set(id, entry)
        } else if (connected && !entry.connected) {
          void entry.monitor.refresh()
        }
        entry.connected = connected
        entry.monitor.watch(sessions.filter((ref) => ref.server.id === id).map((ref) => ref.id))
      }
    })

    onCleanup(() => {
      for (const entry of monitors.values()) entry.dispose()
    })

    const plans = (key: string) => {
      const ref = refs.get(key)
      if (!ref) return []
      const state = states()[ref.server.id]
      const rootID = state?.roots.get(ref.id)
      return state?.plans.filter((plan) => plan.rootID === rootID) ?? []
    }

    const canShowPlans = (session: SessionRef | undefined) =>
      !!session && !states()[session.server.id]?.error && plans(session.key).length > 0

    const open = async (plan: Plan, key: string) => {
      const origin = refs.get(key)
      if (!origin) throw new Error("This session is no longer open.")
      const serverID = origin.server.id
      const currentKey = ctx.sessions.current()?.key
      const pending = states()[serverID]?.pending.some((item) =>
        item.rootID === plan.rootID && item.url === plan.url && item.created <= plan.created,
      )
      const document = pending ? { mode: "live" } as const : await loadPlanDocument(plan, origin.server.client, ctx.signal)
      ctx.signal.throwIfAborted()
      if (!refs.has(key)) throw new Error("This session is no longer open.")
      if (ctx.sessions.current()?.key !== currentKey) throw new Error("The session changed while loading the plan. Open it again.")
      ctx.tabs.open({ server: serverID, id: plan.rootID }, { focus: true })
      if (document.mode === "history") {
        ctx.dialogs.open((dialog) => (
          <ctx.ui.Dialog
            title="Plan history"
            description="Read-only snapshot. Approval and feedback are not available."
            size="x-large"
            footer={<ctx.ui.Button onClick={dialog.close}>Close</ctx.ui.Button>}
          >
            <ctx.ui.Markdown text={document.text} />
          </ctx.ui.Dialog>
        ))
        return
      }

      const target = await new Promise<{ session: SessionRef; pane: Browser }>((resolve, reject) => {
        createRoot((dispose) => {
          const finish = (error?: Error, session?: SessionRef, pane?: Browser) => {
            dispose()
            if (error) reject(error)
            else if (session && pane) resolve({ session, pane })
          }
          const timer = setTimeout(() => finish(new Error("The embedded browser is unavailable. Use Copy URL or try again.")), 5000)
          const aborted = () => finish(new Error("Opening the plan was cancelled."))
          ctx.signal.addEventListener("abort", aborted, { once: true })
          onCleanup(() => {
            clearTimeout(timer)
            ctx.signal.removeEventListener("abort", aborted)
          })
          createEffect(() => {
            const session = ctx.sessions.current()
            const live = browser()
            if (session?.server.id !== serverID || session.id !== plan.rootID || live.status !== "active") return
            // In this SDK, passing an HTTP URL to canOpen would treat it as a workspace path.
            if (live.value.attached(session) && live.value.canOpen(session)) finish(undefined, session, live.value)
          })
          if (ctx.signal.aborted) aborted()
        })
      })

      ctx.signal.throwIfAborted()
      target.pane.open(target.session, plan.url)
    }

    const failed = (error: unknown) => {
      if (ctx.signal.aborted) return
      ctx.toast.show({
        title: "Plannotator",
        description: error instanceof Error ? error.message : "Could not open the plan.",
        variant: "error",
      })
    }

    const run = createPlanActions({
      signal: ctx.signal,
      currentKey: () => ctx.sessions.current()?.key,
      plans,
      choose: (available, key) => ctx.dialogs.select({
        title: "Choose a Plannotator plan",
        get options() {
          const ref = refs.get(key)
          return planOptions(available(), ref ? states()[ref.server.id]?.titles : undefined)
        },
      }),
      open,
      copy: (url) => ctx.system.copy(url),
      busy: setBusy,
      error: failed,
    })

    createEffect(() => {
      if (ctx.signal.aborted) return
      const current = states()
      for (const [serverID, state] of Object.entries(current)) {
        for (const plan of state.ready) {
          const key = JSON.stringify([serverID, plan.rootID, plan.url])
          if (notified.has(key)) continue
          notified.add(key)
          void ctx.attention.notify({
            title: "Plan ready for review",
            message: `Session ${sessionLabel(plan.rootID, state.titles)}`,
            id: `${ctx.id}:${key}`,
            session: { server: serverID, id: plan.rootID },
          })
        }
      }
    })

    ctx.add(Command, (): Command => ({
      id: "open-plan",
      title: "Open Plan",
      section: "session",
      slash: { name: "open-plan" },
      enabled: canShowPlans(ctx.sessions.current()),
      run: async () => {
        const session = ctx.sessions.current()
        if (!session) return
        await monitors.get(session.server.id)?.monitor.refresh()
        if (!canShowPlans(session)) return
        await run("open", session.key)
      },
    }))

    ctx.add(ComposerPill, {
      id: "plan-ready",
      show: (input) => {
        const state = states()[input.session.server.id]
        if (state?.error || state?.roots.get(input.session.id) !== input.session.id) return
        const plan = state.ready.find((plan) => plan.rootID === input.session.id)
        if (!plan) return
        const id = JSON.stringify([input.session.server.id, plan.rootID, plan.url])
        if (dismissedPlans().has(id)) return
        const key = input.session.key
        return {
          label: "Plan ready",
          title: `Plan ready for review · ${plan.url}`,
          icon: "globe",
          tone: "warning",
          run: () => {
            setDismissedPlans((previous) => new Set(previous).add(id))
            void run("open", key, plan)
          },
        }
      },
    })

    ctx.add(Slot, {
      at: "session.header",
      render: (input) => {
        return (
          <Show when={input.active}>
            <Show when={canShowPlans(input.session)}>
              <ctx.ui.Tooltip value="Open Plan">
                <ctx.ui.IconButton icon="globe" label="Open Plan" disabled={busy()} onClick={() => void run("open", input.session.key)} />
              </ctx.ui.Tooltip>
              <ctx.ui.Tooltip value="Copy URL">
                <ctx.ui.IconButton icon="copy" label="Copy URL" disabled={busy()} onClick={() => void run("copy", input.session.key)} />
              </ctx.ui.Tooltip>
            </Show>
          </Show>
        )
      },
    })
  },
})
