import type { JsonValue, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import type { ReadClient } from "./monitor.ts"
import { noticeURL, type Plan } from "./plans.ts"

export type PlanDocument = { mode: "live" } | { mode: "history"; text: string }

/** Rebuild the tool's line-range edits without guessing from a plan title or an overwritten archive filename. */
function submittedText(previous: string | undefined, input: Record<string, JsonValue>): string | undefined {
  if (typeof input.plan === "string") return input.plan
  if (!Array.isArray(input.edits) || !input.edits.length) return
  if (previous === undefined && !(input.edits.length === 1 && input.edits[0] &&
    typeof input.edits[0] === "object" && !Array.isArray(input.edits[0]) &&
    input.edits[0].start === 1 && input.edits[0].end == null)) return
  const original = previous ? previous.split("\n") : []
  const ranges: { start: number; end: number; replacement: string[] }[] = []

  for (const edit of input.edits) {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) return
    if (typeof edit.start !== "number" || !Number.isInteger(edit.start) || typeof edit.content !== "string") return
    if (edit.end != null && (typeof edit.end !== "number" || !Number.isInteger(edit.end) || edit.end < edit.start)) return
    const start = edit.start - 1
    const end = typeof edit.end === "number" ? edit.end : original.length
    if (start < 0 || start > original.length || end < start || original.length > 0 && end > original.length) return
    ranges.push({ start, end, replacement: edit.content ? edit.content.split("\n") : [] })
  }

  ranges.sort((a, b) => a.start - b.start)
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i - 1].start < original.length && ranges[i].start < ranges[i - 1].end) return
  }
  let offset = 0
  for (const range of ranges) {
    original.splice(range.start + offset, range.end - range.start, ...range.replacement)
    offset += range.replacement.length - (range.end - range.start)
  }
  return original.join("\n")
}

/** A delivered readiness notice belongs to the single submission waiting for its notice in that source session. */
export function resolvePlanDocument(plan: Plan, messages: readonly SessionMessageInfo[]): PlanDocument | undefined {
  const tools = messages.flatMap((message) => message.type === "assistant"
    ? message.content.filter((part): part is SessionMessageAssistantTool => part.type === "tool" && part.name === "submit_plan")
    : []).sort((a, b) => (a.time.ran ?? a.time.created) - (b.time.ran ?? b.time.created))
  type Submission = { tool: SessionMessageAssistantTool; text: string | undefined }
  type Entry = { created: number } & ({ type: "tool"; submission: Submission } | { type: "notice"; url: string })
  const entries: Entry[] = []
  let text: string | undefined

  for (const tool of tools) {
    if (tool.state.status === "streaming") continue
    if (tool.state.status === "error") {
      text = undefined
      continue
    }
    const output = tool.state.status === "completed"
      ? tool.state.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")
      : ""
    // These adapter failures happen before the backing file changes and never publish a review URL.
    if (output.startsWith("Error:") || output.startsWith("Error applying edits:") ||
      output.startsWith("Plannotator is configured for plan-agent mode.")) continue
    text = submittedText(text, tool.state.input)
    // Server startup can fail after edits were saved; retain that base, but do not wait for a nonexistent notice.
    if (output.startsWith("[Plannotator] Failed to open plan review:")) continue
    if (tool.time.completed !== undefined) entries.push({ type: "tool", created: tool.time.completed, submission: { tool, text } })
    if (tool.state.status === "completed") {
      if (/^Plan approved(?:!| with notes!)/.test(output)) text = ""
      else if (!(/^## Current Plan \(\d+ lines\)$/m.test(output) &&
        output.endsWith("Call `submit_plan` with targeted edits to address the feedback above."))) text = undefined
    }
  }
  for (const message of messages) {
    if (message.type !== "synthetic") continue
    const url = noticeURL(message.text)
    if (url) entries.push({ type: "notice", created: message.time.created, url })
  }
  entries.sort((a, b) => a.created - b.created || (a.type === b.type ? 0 : a.type === "tool" ? -1 : 1))

  let waiting: Submission[] = []
  const matches = new Map<string, Submission>()
  for (const entry of entries) {
    if (entry.type === "tool") {
      waiting.push(entry.submission)
      continue
    }
    const selected = entry.url === plan.url && (entry.created === plan.created || waiting.some(({ tool }) =>
      (tool.time.ran ?? tool.time.created) <= plan.created && plan.created <= (tool.time.completed ?? -1),
    ))
    if (selected) {
      const competing = waiting.length === 1 && tools.some((tool) => {
        if (tool.id === waiting[0].tool.id || tool.state.status === "streaming") return false
        const start = tool.time.ran ?? tool.time.created
        if (tool.state.status === "error") {
          const current = waiting[0].tool
          return start <= (current.time.completed ?? -1) &&
            (tool.time.completed ?? start) >= (current.time.ran ?? current.time.created)
        }
        return start <= entry.created && (tool.time.completed === undefined || tool.time.completed > entry.created)
      })
      if (waiting.length > 1 || competing) throw new Error("This history entry cannot be matched to a single plan submission.")
      if (waiting.length === 1) matches.set(waiting[0].tool.id, waiting[0])
    }
    waiting = []
  }
  if (matches.size > 1) throw new Error("This history entry cannot be matched to a single plan submission.")
  if (matches.size === 1) {
    const saved = [...matches.values()][0].text
    if (saved === undefined) throw new Error("The original text of this plan could not be restored.")
    return { mode: "history", text: saved }
  }
  const running = tools.filter((tool) => tool.state.status === "running" && (tool.time.ran ?? tool.time.created) <= plan.created)
  if (running.length === 1) return { mode: "live" }
}

/** Read the selected source sessions only; OpenCode already persists the original submissions and notices. */
export async function loadPlanDocument(plan: Plan, client: Pick<ReadClient, "message">, signal: AbortSignal): Promise<PlanDocument> {
  const request = { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }
  const matches: PlanDocument[] = []
  request.signal.throwIfAborted()
  for (const sessionID of plan.sourceIDs) {
    const messages: SessionMessageInfo[] = []
    for (const type of ["assistant", "synthetic"] as const) {
      let cursor: string | null | undefined
      const seen = new Set<string>()
      do {
        request.signal.throwIfAborted()
        const page = await client.message.list({ sessionID, type, limit: 100, cursor: cursor ?? undefined, order: cursor ? undefined : "asc" }, request)
        messages.push(...page.data.filter((message) => message.type === "synthetic" || message.type === "assistant" &&
          message.content.some((part) => part.type === "tool" && part.name === "submit_plan")))
        cursor = page.cursor.next
        if (cursor && seen.has(cursor)) throw new Error("The server repeated a cursor while reading plan history.")
        if (cursor) seen.add(cursor)
      } while (cursor)
    }
    request.signal.throwIfAborted()
    const result = resolvePlanDocument(plan, messages)
    if (result) matches.push(result)
  }
  if (matches.length !== 1) throw new Error("The original plan is unavailable or cannot be matched unambiguously.")
  return matches[0]
}
