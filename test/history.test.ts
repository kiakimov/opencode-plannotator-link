import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import { loadPlanDocument, resolvePlanDocument } from "../src/history.ts"
import type { Plan } from "../src/plans.ts"

const plan: Plan = { rootID: "root", sourceIDs: ["child"], url: "http://localhost:50001", created: 21 }

function submission(id: string, input: object, start = 10, end: number | null = 20, output = "YOUR PLAN WAS NOT APPROVED.\n\n## Current Plan (1 lines)\n\nCall `submit_plan` with targeted edits to address the feedback above."): SessionMessageInfo {
  return {
    id: `message_${id}`, type: "assistant", content: [{
      type: "tool", id, name: "submit_plan", time: { created: start, ran: start, completed: end ?? undefined },
      state: end === null
        ? { status: "running", input, metadata: {} }
        : { status: "completed", input, content: [{ type: "text", text: output }] },
    }],
  } as SessionMessageInfo
}

function notice(created = 21, url = plan.url): SessionMessageInfo {
  return { id: `notice_${created}`, type: "synthetic", text: `Plannotator session ready: ${url}`, time: { created } }
}

test("a completed plan opens its original text instead of its stopped HTTP server", () => {
  assert.deepEqual(resolvePlanDocument(plan, [submission("first", { plan: "# Original\nFirst revision" }), notice()]), {
    mode: "history", text: "# Original\nFirst revision",
  })
})

test("an active submission keeps the exact live review workflow", () => {
  assert.deepEqual(resolvePlanDocument({ ...plan, created: 15 }, [submission("active", { plan: "Pending" }, 10, null)]), { mode: "live" })
})

test("later revisions with the same heading cannot replace an older selected plan", () => {
  const messages = [
    submission("first", { plan: "# Same heading\nOld text" }), notice(),
    submission("second", { plan: "# Same heading\nNew text" }, 30, 40), notice(41, "http://localhost:50002"),
  ]
  assert.deepEqual(resolvePlanDocument(plan, messages), { mode: "history", text: "# Same heading\nOld text" })
})

test("line edits rebuild each historical revision using the original line numbers", () => {
  const messages = [
    submission("first", { edits: [{ start: 1, content: "# Plan\nOne\nTwo\nThree\n" }] }), notice(),
    submission("second", { edits: [{ start: 2, end: 2, content: "Updated" }, { start: 4, content: "Last\n" }] }, 30, 40),
    notice(41, "http://localhost:50002"),
  ]
  assert.deepEqual(resolvePlanDocument(plan, messages), { mode: "history", text: "# Plan\nOne\nTwo\nThree\n" })
  assert.deepEqual(resolvePlanDocument({ ...plan, url: "http://localhost:50002", created: 41 }, messages), {
    mode: "history", text: "# Plan\nUpdated\nTwo\nLast\n",
  })
})

test("empty-edit validation errors preserve the backing document and publish no notice", () => {
  const messages = [
    submission("first", { edits: [{ start: 1, content: "# Same version" }] }), notice(),
    submission("empty", { edits: [] }, 30, 40, "Error: No edits provided."),
    submission("again", { edits: [{ start: 1, content: "# Revised" }] }, 50, 60), notice(61, "http://localhost:50002"),
  ]
  assert.deepEqual(resolvePlanDocument({ ...plan, url: "http://localhost:50002", created: 61 }, messages), {
    mode: "history", text: "# Revised",
  })
})

test("terminal empty lines keep their original line numbers", () => {
  const messages = [
    submission("first", { edits: [{ start: 1, content: "A\nB\n" }] }), notice(),
    submission("again", { edits: [{ start: 3, end: 3, content: "Footer" }] }, 30, 40),
    notice(41, "http://localhost:50002"),
  ]
  assert.deepEqual(resolvePlanDocument({ ...plan, url: "http://localhost:50002", created: 41 }, messages), {
    mode: "history", text: "A\nB\nFooter",
  })
})

test("approval clears the backing document before the next submission", () => {
  const messages = [
    submission("approved", { edits: [{ start: 1, content: "Old\nUnrelated" }] }, 10, 20, "Plan approved!"), notice(),
    submission("next", { edits: [{ start: 1, end: 1, content: "New" }] }, 30, 40),
    notice(41, "http://localhost:50002"),
  ]
  assert.deepEqual(resolvePlanDocument({ ...plan, url: "http://localhost:50002", created: 41 }, messages), {
    mode: "history", text: "New",
  })
})

test("a failed server start keeps applied edits but does not consume a later notice", () => {
  const messages = [
    submission("base", { edits: [{ start: 1, content: "# Plan\nOriginal" }] }), notice(),
    submission("failed-open", { edits: [{ start: 2, content: "New base" }] }, 30, 40, "[Plannotator] Failed to open plan review: unavailable"),
    submission("good", { edits: [{ start: 1, end: 1, content: "# Updated" }] }, 50, 60),
    notice(61, "http://localhost:50003"),
  ]
  assert.deepEqual(resolvePlanDocument({ ...plan, url: "http://localhost:50003", created: 61 }, messages), {
    mode: "history", text: "# Updated\nNew base",
  })
})

test("an errored invocation does not poison the next successful submission", () => {
  const failed = submission("failed", { plan: "Failed" }, 1, 2)
  if (failed.type === "assistant" && failed.content[0]?.type === "tool") {
    failed.content[0].state = {
      status: "error", input: { plan: "Failed" }, error: { type: "tool-error", message: "Invalid arguments" },
    }
  }
  assert.deepEqual(resolvePlanDocument(plan, [failed, submission("good", { edits: [{ start: 1, content: "# Good" }] }), notice()]), {
    mode: "history", text: "# Good",
  })
})
test("edits follow actual execution order, not the order tool input was generated", () => {
  const first = submission("base", { edits: [{ start: 1, content: "# Plan\nOriginal" }] }, 10, 20)
  const second = submission("edit", { edits: [{ start: 2, content: "Updated" }] }, 30, 40)
  if (first.type === "assistant" && first.content[0]?.type === "tool") first.content[0].time.created = 2
  if (second.type === "assistant" && second.content[0]?.type === "tool") second.content[0].time.created = 1
  const messages = [second, first, notice(21), notice(41, "http://localhost:50002")]
  assert.deepEqual(resolvePlanDocument(plan, messages), { mode: "history", text: "# Plan\nOriginal" })
  assert.deepEqual(resolvePlanDocument({ ...plan, url: "http://localhost:50002", created: 41 }, messages), {
    mode: "history", text: "# Plan\nUpdated",
  })
})

test("invalid edit calls without a URL do not consume the next plan's notice", () => {
  const messages = [
    submission("bad", { edits: [{ start: 3, content: "Invalid" }] }, 1, 2, "Error: start exceeds file length"),
    submission("good", { edits: [{ start: 1, content: "# Real plan" }] }), notice(),
  ]
  assert.deepEqual(resolvePlanDocument(plan, messages), { mode: "history", text: "# Real plan" })
})

test("missing initial content and overlapping edits fail instead of inventing a version", () => {
  for (const edits of [
    [{ start: 2, content: "Missing base" }],
    [{ start: 1, end: 2, content: "Overlap" }, { start: 2, end: 3, content: "Overlap" }],
  ]) {
    const messages = [
      ...(edits.length > 1 ? [submission("base", { plan: "A\nB\nC" }, 1, 2), notice(3, "http://localhost:49999")] : []),
      submission("broken", { edits }), notice(),
    ]
    assert.throws(() => resolvePlanDocument(plan, messages), /could not be restored/)
  }
})

test("batched notices for concurrent submissions are not assigned by guesswork", () => {
  assert.throws(() => resolvePlanDocument(plan, [
    submission("one", { plan: "First" }, 10, 19),
    submission("two", { plan: "Second" }, 11, 20),
    notice(),
  ]), /single plan submission/)
})

test("a delayed notice cannot be assigned while another overlapping review might own it", () => {
  assert.throws(() => resolvePlanDocument(plan, [
    submission("finished", { plan: "Finished" }),
    submission("still-running", { plan: "Still running" }, 11, null),
    notice(),
  ]), /single plan submission/)
})

test("a review that completed after the selected pending notice opens read-only", () => {
  assert.deepEqual(resolvePlanDocument({ ...plan, created: 15 }, [
    submission("first", { plan: "# Finished while opening" }), notice(),
  ]), { mode: "history", text: "# Finished while opening" })
})

test("a reused URL is resolved by its selected notice, not the most recent content", () => {
  const messages = [
    submission("first", { plan: "Old" }), notice(),
    submission("second", { plan: "New" }, 30, 40), notice(41),
  ]
  assert.deepEqual(resolvePlanDocument(plan, messages), { mode: "history", text: "Old" })
  assert.deepEqual(resolvePlanDocument({ ...plan, created: 41 }, messages), { mode: "history", text: "New" })
})

test("ordinary messages and unrelated tools cannot impersonate plan history", () => {
  const unrelated = submission("other", { plan: "Wrong tool" })
  if (unrelated.type === "assistant" && unrelated.content[0]?.type === "tool") unrelated.content[0].name = "other"
  assert.equal(resolvePlanDocument(plan, [unrelated, notice()]), undefined)
})

test("history loading uses read-only paginated APIs and the selected source session", async () => {
  const calls: object[] = []
  const controller = new AbortController()
  const result = await loadPlanDocument(plan, {
    message: {
      async list(input) {
        calls.push(input)
        assert.equal(input.sessionID, "child")
        if (input.cursor) {
          assert.equal(input.order, undefined)
          return { data: [submission("first", { plan: "# Saved" })], cursor: {} }
        }
        return input.type === "assistant"
          ? { data: [], cursor: { next: "next" } }
          : { data: [notice()], cursor: {} }
      },
    },
  }, controller.signal)
  assert.deepEqual(result, { mode: "history", text: "# Saved" })
  assert.equal(calls.length, 3)
})

test("aborting history loading performs no reads", async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(loadPlanDocument(plan, { message: { list: async () => { assert.fail("Unexpected read") } } }, controller.signal))
})

test("an abort during a read stops loading before it can return a document", async () => {
  const controller = new AbortController()
  await assert.rejects(loadPlanDocument(plan, {
    message: { list: async () => {
      controller.abort()
      return { data: [submission("first", { plan: "Saved" }), notice()], cursor: {} }
    } },
  }, controller.signal))
})

test("matching history from multiple source sessions is rejected instead of choosing one", async () => {
  await assert.rejects(loadPlanDocument({ ...plan, sourceIDs: ["one", "two"] }, {
    message: { list: async (input) => ({
      data: input.type === "assistant" ? [submission("first", { plan: "Saved" })] : [notice()], cursor: {},
    }) },
  }, new AbortController().signal), /unambiguously/)
})

test("repeated cursors and missing originals fail explicitly", async () => {
  const controller = new AbortController()
  await assert.rejects(loadPlanDocument(plan, { message: { list: async () => ({ data: [], cursor: { next: "same" } }) } }, controller.signal), /repeated a cursor/)
  await assert.rejects(loadPlanDocument(plan, { message: { list: async () => ({ data: [], cursor: {} }) } }, controller.signal), /unavailable/)
})
