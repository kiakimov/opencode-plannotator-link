import type { Plan } from "./plans.ts"

interface Actions {
  signal: AbortSignal
  currentKey(): string | undefined
  plans(key: string): readonly Plan[]
  choose(plans: () => readonly Plan[], key: string): Promise<Plan | undefined>
  open(plan: Plan, key: string): Promise<void>
  copy(url: string): Promise<void>
  busy(value: boolean): void
  error(error: unknown): void
}

/** Button, slash command, and clipboard share one selection and double-click guard. */
export function createPlanActions(actions: Actions) {
  let busy = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const release = () => {
    busy = false
    actions.busy(false)
  }
  actions.signal.addEventListener("abort", () => {
    clearTimeout(timer)
    release()
  }, { once: true })

  return async (kind: "open" | "copy", key: string, announced?: Plan) => {
    if (actions.signal.aborted) return
    if (busy) {
      if (announced) actions.error(new Error("Another plan action is in progress. Try again from the session header."))
      return
    }
    busy = true
    actions.busy(true)
    let opened = false

    try {
      const available = () => actions.plans(key)
      const plans = available()
      if (!plans.length) throw new Error("No Plannotator plans are available for this session.")
      const plan = announced ?? (plans.length === 1 ? plans[0] : await actions.choose(available, key))
      if (!plan || actions.signal.aborted) return
      if (!announced && actions.currentKey() !== key) throw new Error("The session changed. Select the plan again.")
      if (!actions.plans(key).some((item) => item.rootID === plan.rootID && item.url === plan.url)) {
        throw new Error("This plan is no longer available. Refresh the plans and try again.")
      }

      if (kind === "copy") await actions.copy(plan.url)
      else {
        await actions.open(plan, key)
        opened = true
      }
    } catch (error) {
      if (!actions.signal.aborted) actions.error(error)
    } finally {
      // Browser.open has no completion event; this only suppresses accidental double clicks.
      if (opened && !actions.signal.aborted) timer = setTimeout(release, 300)
      else release()
    }
  }
}
