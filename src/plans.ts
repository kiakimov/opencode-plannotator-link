export const NOTICE_PREFIX = "Plannotator session ready:"

export interface Notice {
  id: string
  sessionID: string
  url: string
  created: number
}

export interface Plan {
  rootID: string
  url: string
  sourceIDs: string[]
  created: number
}

/** Validate the address without reserializing token-bearing URLs. */
export function noticeURL(text: string): string | undefined {
  if (!text.startsWith(NOTICE_PREFIX)) return
  const url = text.slice(NOTICE_PREFIX.length).trim()
  if (!/^https?:\/\/\S+$/i.test(url)) return

  try {
    const parsed = new URL(url)
    if (!parsed.hostname || parsed.username || parsed.password) return
    return url
  } catch {
    return
  }
}

export function groupPlans(notices: Iterable<Notice>, roots: ReadonlyMap<string, string>): Plan[] {
  const plans = new Map<string, Plan>()

  for (const notice of notices) {
    const rootID = roots.get(notice.sessionID)
    if (!rootID) continue
    const key = JSON.stringify([rootID, notice.url])
    const plan = plans.get(key)

    if (plan) {
      if (!plan.sourceIDs.includes(notice.sessionID)) plan.sourceIDs.push(notice.sessionID)
      plan.created = Math.max(plan.created, notice.created)
    } else {
      plans.set(key, { rootID, url: notice.url, sourceIDs: [notice.sessionID], created: notice.created })
    }
  }

  return [...plans.values()].sort((a, b) => b.created - a.created || a.url.localeCompare(b.url))
}

/** Keep the host picker and omit redundant dates when the entire family shares a local day. */
export function planOptions(plans: readonly Plan[], titles: ReadonlyMap<string, string> = new Map()) {
  const sameDay = new Set(plans.map((plan) => new Date(plan.created).toDateString())).size <= 1
  const date = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "2-digit", day: "2-digit" })
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })

  return plans.map((plan) => ({
    title: `${sameDay ? "" : `${date.format(plan.created)} `}${time.format(plan.created)} · Plan · ${plan.sourceIDs.map((id) => sessionLabel(id, titles)).join(", ")}`,
    description: plan.url,
    value: plan,
  }))
}

/** Names are display-only; use IDs when absent or needed to distinguish identical titles. */
export function sessionLabel(id: string, titles: ReadonlyMap<string, string>): string {
  const title = titles.get(id)?.trim()
  if (!title) return id
  const duplicate = [...titles].some(([other, value]) => other !== id && value.trim() === title)
  return duplicate ? `${title} (${id})` : title
}
