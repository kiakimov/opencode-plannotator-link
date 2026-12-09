import { Command, Plugin, Slot, type SessionRef, type ToastHandle } from "@opencode/plugin/gui"
import { Browser } from "@opencode/plugin/gui/browser"
import { createEffect, createRoot, createSignal, onCleanup, Show } from "solid-js"
import { createPlanActions } from "./actions.ts"
import { PlanMonitor, type PlanState } from "./monitor.ts"
import { planOptions, sessionLabel, type Plan } from "./plans.ts"

export default Plugin.define({
  setup(ctx) {
    const browser = ctx.use(Browser)
    const [states, setStates] = createSignal<Record<string, PlanState>>({})
    const [busy, setBusy] = createSignal(false)
    const monitors = new Map<string, {
      monitor: PlanMonitor
      data: SessionRef["server"]["data"]
      connected: boolean
      dispose(): void
    }>()
    const refs = new Map<string, SessionRef>()
    const notified = new Set<string>()
    const toasts = new Map<string, { serverID: string; plan: Plan; message: string; handle: ToastHandle }>()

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
      for (const toast of toasts.values()) toast.handle.dismiss()
    })

    const plans = (key: string) => {
      const ref = refs.get(key)
      if (!ref) return []
      const state = states()[ref.server.id]
      const rootID = state?.roots.get(ref.id)
      return state?.plans.filter((plan) => plan.rootID === rootID) ?? []
    }

    const open = async (plan: Plan, key: string) => {
      const origin = refs.get(key)
      if (!origin) throw new Error("This session is no longer open.")
      const serverID = origin.server.id
      ctx.tabs.open({ server: serverID, id: plan.rootID }, { focus: true })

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
      for (const [key, toast] of toasts) {
        const state = current[toast.serverID]
        const unavailable = state && !state.loading && !state.error && !state.plans.some((plan) =>
          plan.rootID === toast.plan.rootID && plan.url === toast.plan.url,
        )
        if (!monitors.has(toast.serverID) || unavailable) {
          toast.handle.dismiss()
          toasts.delete(key)
        }
      }
      for (const [serverID, state] of Object.entries(current)) {
        for (const plan of state.ready) {
          const key = JSON.stringify([serverID, plan.rootID, plan.url])
          if (notified.has(key)) continue
          notified.add(key)
          const title = "Plan ready for review"
          let message = `Session ${sessionLabel(plan.rootID, state.titles)}`
          // An older toast may still show its pre-rename name; prevent the host from replacing it.
          while ([...toasts.values()].some((toast) => toast.message === message && toast.plan.url === plan.url)) {
            message += ` (${serverID}/${plan.rootID})`
          }
          const handle = ctx.toast.show({
            title,
            description: `${message}\n${plan.url}`,
            persistent: true,
            actions: [{
              label: "Open Plan",
              run: () => {
                const ref = [...refs.values()].find((ref) =>
                  ref.server.id === serverID && states()[serverID]?.roots.get(ref.id) === plan.rootID,
                )
                if (ref) void run("open", ref.key, plan)
                else failed(new Error("Could not locate this plan's session. Refresh plans and try again."))
              },
            }],
          })
          toasts.set(key, { serverID, plan, message, handle })
          void ctx.attention.notify({
            title,
            message,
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
      enabled: !!ctx.sessions.current(),
      run: async () => {
        const session = ctx.sessions.current()
        if (!session) return
        await monitors.get(session.server.id)?.monitor.refresh()
        await run("open", session.key)
      },
    }))

    ctx.add(Slot, {
      at: "session.header",
      render: (input) => {
        const state = () => states()[input.session.server.id]
        const available = () => plans(input.session.key)
        const retry = () => void monitors.get(input.session.server.id)?.monitor.refresh()
        return (
          <Show when={input.active}>
            <Show when={available().length}>
              <ctx.ui.Tooltip value="Open Plan">
                <ctx.ui.IconButton icon="globe" label="Open Plan" disabled={busy()} onClick={() => void run("open", input.session.key)} />
              </ctx.ui.Tooltip>
              <ctx.ui.Tooltip value="Copy URL">
                <ctx.ui.IconButton icon="copy" label="Copy URL" disabled={busy()} onClick={() => void run("copy", input.session.key)} />
              </ctx.ui.Tooltip>
            </Show>
            <Show when={state()?.error}>
              <ctx.ui.Tooltip value={`Could not refresh plans: ${state()?.error}`}>
                <Show when={input.compact} fallback={
                  <ctx.ui.Button size="small" disabled={state()?.loading} onClick={retry}>Retry plans</ctx.ui.Button>
                }>
                  <ctx.ui.IconButton icon="refresh" label="Retry plans" disabled={state()?.loading} onClick={retry} />
                </Show>
              </ctx.ui.Tooltip>
            </Show>
          </Show>
        )
      },
    })
  },
})
