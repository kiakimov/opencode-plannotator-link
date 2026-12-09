import assert from "node:assert/strict"
import { test } from "node:test"
import type { OpenCodeEvent, SessionInboxInfo, SessionInfo, SessionMessageInfo } from "@opencode/client"
import { PlanMonitor, type PlanState, type ReadClient } from "../src/monitor.ts"

function session(id: string, parentID?: string): SessionInfo {
  return {
    id, parentID, projectID: "project", cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 }, location: { directory: "/workspace" },
  }
}

function notice(sessionID: string, url = "http://localhost:53127/?token=%2F", id = "msg_notice"): SessionInboxInfo {
  return {
    id, sessionID, type: "synthetic", delivery: "steer", time: { created: 1 },
    payload: { text: `Plannotator session ready: ${url}` },
  }
}

function enqueued(sessionID: string, url = "http://localhost:53127/?token=%2F", id = "msg_notice"): OpenCodeEvent {
  const item = notice(sessionID, url, id)
  return {
    id: "evt_notice", type: "session.inbox.enqueued", created: 2,
    durable: { aggregateID: sessionID, seq: 1, version: 1 },
    data: { sessionID, inboxID: id, item },
  }
}

function delivered(sessionID: string, inboxID = "msg_notice"): OpenCodeEvent {
  return {
    id: "evt_delivered", type: "session.inbox.delivered", created: 3,
    durable: { aggregateID: sessionID, seq: 2, version: 1 },
    data: { sessionID, inboxID },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function fixture(initial = [session("root")]) {
  const sessions = new Map(initial.map((info) => [info.id, info]))
  const inbox = new Map<string, SessionInboxInfo[]>()
  const history = new Map<string, SessionMessageInfo[]>()
  const reads: string[] = []
  const listeners = new Set<(event: OpenCodeEvent) => void>()
  const waiters = new Set<() => void>()
  let state: PlanState = { plans: [], ready: [], pending: [], roots: new Map(), titles: new Map(), loading: false }
  const client: ReadClient = {
    session: {
      get: async ({ sessionID }) => {
        reads.push(`get:${sessionID}`)
        const info = sessions.get(sessionID)
        if (!info) throw new Error("Session not found")
        return info
      },
      list: async (input) => {
        reads.push(`children:${input?.parentID}`)
        return {
          data: [...sessions.values()].filter((info) => info.parentID === input?.parentID),
          cursor: { next: null },
        }
      },
      inbox: {
        list: async ({ sessionID }) => {
          reads.push(`inbox:${sessionID}`)
          return inbox.get(sessionID) ?? []
        },
      },
    },
    message: {
      list: async ({ sessionID }) => {
        reads.push(`history:${sessionID}`)
        return { data: history.get(sessionID) ?? [], cursor: { next: null } }
      },
    },
  }
  const monitor = new PlanMonitor({
    client: () => client,
    listen: (handler) => {
      listeners.add(handler)
      return () => { listeners.delete(handler) }
    },
    publish: (next) => {
      state = next
      if (!state.loading) {
        for (const done of waiters) done()
        waiters.clear()
      }
    },
  })

  return {
    monitor, client, sessions, inbox, history, reads, listeners,
    get state() { return state },
    emit(event: OpenCodeEvent) { for (const handler of listeners) handler(event) },
    settled: () => state.loading ? new Promise<void>((done) => waiters.add(done)) : Promise.resolve(),
  }
}

test("restores pending plans from every descendant and resolves missing ancestors", async (t) => {
  const f = fixture([session("root"), session("child", "root"), session("grandchild", "child"), session("other")])
  t.after(() => f.monitor.dispose())
  f.inbox.set("grandchild", [notice("grandchild")])
  f.inbox.set("other", [notice("other", "http://localhost:60000")])
  f.monitor.watch(["child"])
  await f.settled()
  assert.equal(f.state.error, undefined)
  assert.equal(f.state.plans.length, 1)
  assert.equal(f.state.plans[0].rootID, "root")
  assert.equal(f.state.ready[0].rootID, "root")
  assert.deepEqual(f.state.plans[0].sourceIDs, ["grandchild"])
  assert.ok(f.reads.includes("get:root"))
  assert.ok(!f.reads.includes("inbox:other"))
})

test("discovers a pending notice immediately, without a completed tool result", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.monitor.watch(["root"])
  await f.settled()
  f.emit(enqueued("root"))
  assert.equal(f.state.plans[0].url, "http://localhost:53127/?token=%2F")
  assert.ok(!f.reads.some((read) => /tool|wait|prompt|interrupt/.test(read)))
})

test("an event arriving during an older snapshot wins over that snapshot", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  const blocked = deferred<{ data: SessionMessageInfo[]; cursor: { next: null } }>()
  const started = deferred<void>()
  f.client.message.list = async () => { started.resolve(); return blocked.promise }
  f.monitor.watch(["root"])
  await started.promise
  f.emit(enqueued("root"))
  assert.equal(f.state.plans.length, 1)
  blocked.resolve({ data: [], cursor: { next: null } })
  await f.settled()
  assert.equal(f.state.plans.length, 1)
})

test("inbox-to-history promotion does not lose or duplicate a URL", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.inbox.set("root", [notice("root")])
  f.client.message.list = async () => ({
    data: [{ id: "msg_notice", type: "synthetic", text: "Plannotator session ready: http://localhost:53127/?token=%2F", time: { created: 1 } }],
    cursor: { next: null },
  })
  f.monitor.watch(["root"])
  await f.settled()
  f.emit({
    type: "session.synthetic", id: "evt_notice", created: 3,
    durable: { aggregateID: "root", version: 1, seq: 2 },
    data: { sessionID: "root", text: "Plannotator session ready: http://localhost:53127/?token=%2F" },
  })
  assert.equal(f.state.plans.length, 1)
  assert.ok(f.reads.indexOf("inbox:root") >= 0)
})

test("reads every session and history page", async (t) => {
  const f = fixture([session("root"), session("child", "root")])
  t.after(() => f.monitor.dispose())
  const listed: string[] = []
  f.client.session.list = async (input) => {
    listed.push(input?.cursor ?? String(input?.parentID))
    if (input?.cursor === "children-next") return { data: [session("child", "root")], cursor: { next: null } }
    return { data: [], cursor: { next: input?.parentID === "root" ? "children-next" : null } }
  }
  f.client.message.list = async ({ sessionID, cursor, type }) => {
    assert.equal(type, "synthetic")
    return {
      data: cursor === "history-next" && sessionID === "child"
        ? [{ id: "old", type: "synthetic", text: "Plannotator session ready: http://localhost:62001", time: { created: 1 } }]
        : [],
      cursor: { next: !cursor && sessionID === "child" ? "history-next" : null },
    }
  }
  f.monitor.watch(["root"])
  await f.settled()
  assert.ok(listed.includes("children-next"))
  assert.equal(f.state.plans[0].url, "http://localhost:62001")
})

test("new descendant notices trigger discovery even before their creation event", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.monitor.watch(["root"])
  await f.settled()
  f.sessions.set("child", session("child", "root"))
  f.sessions.set("grandchild", session("grandchild", "child"))
  f.inbox.set("grandchild", [notice("grandchild")])
  f.emit(enqueued("grandchild"))
  await new Promise<void>((done) => queueMicrotask(done))
  await f.settled()
  assert.equal(f.state.plans[0].rootID, "root")
  assert.deepEqual(f.state.plans[0].sourceIDs, ["grandchild"])
})

test("a new child creation event starts monitoring before its later notice", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.monitor.watch(["root"])
  await f.settled()
  f.sessions.set("child", session("child", "root"))
  f.emit({
    type: "session.created", id: "evt_child", created: 2,
    durable: { aggregateID: "child", seq: 1, version: 1 },
    data: { sessionID: "child", parentID: "root", projectID: "project", location: { directory: "/workspace" }, slug: "child", version: "2.4.6" },
  })
  await new Promise<void>((done) => queueMicrotask(done))
  await f.settled()
  f.emit(enqueued("child"))
  assert.equal(f.state.plans[0].rootID, "root")
})

test("ordinary inbox messages cannot impersonate a Plannotator notice", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.history.set("root", [{ id: "user", type: "system", text: "Plannotator session ready: http://localhost:1", time: { created: 1 } }])
  f.monitor.watch(["root"])
  await f.settled()
  assert.equal(f.state.plans.length, 0)
})

test("cancellation during snapshot prevents resurrection of the pending notice", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.inbox.set("root", [notice("root")])
  const blocked = deferred<{ data: SessionMessageInfo[]; cursor: { next: null } }>()
  const started = deferred<void>()
  f.client.message.list = async () => { started.resolve(); return blocked.promise }
  f.monitor.watch(["root"])
  await started.promise
  f.emit({
    type: "session.inbox.cancelled", id: "evt_cancelled", created: 2,
    durable: { aggregateID: "root", seq: 2, version: 1 },
    data: { sessionID: "root", inboxID: "msg_notice" },
  })
  blocked.resolve({ data: [], cursor: { next: null } })
  await f.settled()
  assert.equal(f.state.plans.length, 0)
})

test("refresh recovers pending review URLs after a GUI restart", async () => {
  const first = fixture()
  first.inbox.set("root", [notice("root")])
  first.monitor.watch(["root"])
  await first.settled()
  first.monitor.dispose()
  const restarted = fixture()
  try {
    restarted.inbox.set("root", [notice("root")])
    restarted.monitor.watch(["root"])
    await restarted.settled()
    assert.deepEqual(restarted.state.plans, first.state.plans)
  } finally {
    restarted.monitor.dispose()
  }
})

test("read failures are visible and a manual refresh can recover", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  const original = f.client.session.inbox.list
  f.client.session.inbox.list = async () => { throw new Error("Server unreachable") }
  f.monitor.watch(["root"])
  await f.settled()
  assert.equal(f.state.error, "root: Server unreachable")
  f.client.session.inbox.list = original
  await f.monitor.refresh()
  assert.equal(f.state.error, undefined)
})

test("ancestry cycles fail instead of associating plans with an invented root", async (t) => {
  const f = fixture([session("a", "b"), session("b", "a")])
  t.after(() => f.monitor.dispose())
  f.monitor.watch(["a"])
  await f.settled()
  assert.match(f.state.error ?? "", /cycle/)
  assert.equal(f.state.plans.length, 0)
})

test("late results from a previous scope and disposed monitors are ignored", async () => {
  const f = fixture([session("root"), session("other")])
  const blocked = deferred<SessionInfo>()
  const get = f.client.session.get
  f.client.session.get = async (input, options) => input.sessionID === "root" ? blocked.promise : get(input, options)
  f.monitor.watch(["root"])
  f.monitor.watch(["other"])
  await f.settled()
  blocked.resolve(session("root"))
  await Promise.resolve()
  assert.equal(f.state.roots.get("root"), undefined)
  assert.equal(f.state.roots.get("other"), "other")
  f.monitor.dispose()
  assert.equal(f.listeners.size, 0)
  const before = f.state
  await f.monitor.refresh()
  assert.equal(f.state, before)
})

test("servers with identical session IDs keep independent plans", async (t) => {
  const a = fixture()
  const b = fixture()
  t.after(() => { a.monitor.dispose(); b.monitor.dispose() })
  a.inbox.set("root", [notice("root", "http://localhost:50001")])
  b.inbox.set("root", [notice("root", "http://localhost:50002")])
  a.monitor.watch(["root"])
  b.monitor.watch(["root"])
  await Promise.all([a.settled(), b.settled()])
  assert.notEqual(a.state.plans[0].url, b.state.plans[0].url)
})

test("deleting an intermediate session immediately removes its descendant plans", async (t) => {
  const f = fixture([session("root"), session("child", "root"), session("grandchild", "child")])
  t.after(() => f.monitor.dispose())
  f.inbox.set("grandchild", [notice("grandchild")])
  f.monitor.watch(["root"])
  await f.settled()
  f.sessions.delete("child")
  f.sessions.delete("grandchild")
  f.emit({
    type: "session.deleted", id: "evt_deleted", created: 3,
    durable: { aggregateID: "child", seq: 2, version: 2 },
    data: { sessionID: "child" },
  })
  assert.equal(f.state.plans.length, 0)
  await new Promise<void>((done) => queueMicrotask(done))
  await f.settled()
  assert.equal(f.state.plans.length, 0)
})

test("a missing tab does not disable healthy families on the same server", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.inbox.set("root", [notice("root")])
  f.monitor.watch(["missing", "root"])
  await f.settled()
  assert.equal(f.state.plans[0]?.rootID, "root")
  assert.match(f.state.error ?? "", /missing.*Session not found/)
})

test("an unreadable descendant does not discard another family's plans", async (t) => {
  const f = fixture([session("root"), session("child", "root"), session("other")])
  t.after(() => f.monitor.dispose())
  f.inbox.set("other", [notice("other")])
  const list = f.client.session.inbox.list
  f.client.session.inbox.list = async (input, options) => {
    if (input.sessionID === "child") throw new Error("Permission denied")
    return list(input, options)
  }
  f.monitor.watch(["root", "other"])
  await f.settled()
  assert.equal(f.state.plans[0]?.rootID, "other")
  assert.match(f.state.error ?? "", /child.*Permission denied/)
})

test("changing watched tabs keeps known plans visible while their next snapshot loads", async (t) => {
  const f = fixture([session("root"), session("other")])
  t.after(() => f.monitor.dispose())
  f.inbox.set("root", [notice("root")])
  f.monitor.watch(["root"])
  await f.settled()
  const blocked = deferred<SessionInfo>()
  const get = f.client.session.get
  f.client.session.get = async (input, options) => input.sessionID === "other" ? blocked.promise : get(input, options)
  f.monitor.watch(["root", "other"])
  assert.equal(f.state.loading, true)
  assert.equal(f.state.plans[0]?.rootID, "root")
  assert.equal(f.state.roots.get("other"), undefined)
  blocked.resolve(session("other"))
  await f.settled()
  assert.equal(f.state.plans[0]?.rootID, "root")
})

test("a failed descendant listing does not stop another root's snapshot", async (t) => {
  const f = fixture([session("root"), session("other")])
  t.after(() => f.monitor.dispose())
  f.inbox.set("other", [notice("other")])
  const list = f.client.session.list
  f.client.session.list = async (input, options) => {
    if (input?.parentID === "root") throw new Error("Children unavailable")
    return list(input, options)
  }
  f.monitor.watch(["root", "other"])
  await f.settled()
  assert.equal(f.state.plans[0]?.rootID, "other")
  assert.match(f.state.error ?? "", /root.*Children unavailable/)
})

test("a failed reread retains known URLs for that session and exposes the error", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.inbox.set("root", [notice("root")])
  f.monitor.watch(["root"])
  await f.settled()
  const before = f.state.plans
  f.client.session.inbox.list = async () => { throw new Error("Disconnected") }
  await f.monitor.refresh()
  assert.deepEqual(f.state.plans, before)
  assert.match(f.state.error ?? "", /root.*Disconnected/)
})

test("retains its discovery error throughout a retry until the complete snapshot succeeds", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.client.session.inbox.list = async () => { throw new Error("Disconnected") }
  f.monitor.watch(["root"])
  await f.settled()
  const error = f.state.error
  assert.match(error ?? "", /Disconnected/)

  const pending = deferred<SessionInboxInfo[]>()
  const started = deferred<void>()
  t.after(() => pending.resolve([]))
  f.client.session.inbox.list = async () => { started.resolve(); return pending.promise }
  const refresh = f.monitor.refresh()
  assert.equal(f.state.error, error, "Starting a retry must not briefly reopen the UI gate")
  await started.promise
  assert.equal(f.state.error, error, "Metadata publication must not clear the error before history loads")
  pending.resolve([])
  await refresh
  assert.equal(f.state.error, undefined)
})

test("reading delivered history never announces old plans as newly ready", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.history.set("root", [{
    id: "msg_old", type: "synthetic", time: { created: 1 },
    text: "Plannotator session ready: http://localhost:50001",
  }])
  f.monitor.watch(["root"])
  await f.settled()
  assert.equal(f.state.plans.length, 1)
  assert.equal(f.state.ready.length, 0)
  f.emit(enqueued("root", "http://localhost:50002"))
  assert.deepEqual(f.state.ready.map((plan) => plan.url), ["http://localhost:50002"])
})

test("a notice received before ancestry loads is ready before the history read completes", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  const info = deferred<SessionInfo>()
  const history = deferred<{ data: SessionMessageInfo[]; cursor: { next: null } }>()
  const historyStarted = deferred<void>()
  f.client.session.get = async () => info.promise
  f.client.message.list = async () => { historyStarted.resolve(); return history.promise }
  f.monitor.watch(["root"])
  f.emit(enqueued("root"))
  info.resolve(session("root"))
  await historyStarted.promise
  assert.equal(f.state.loading, true)
  assert.equal(f.state.plans.length, 1)
  assert.equal(f.state.ready.length, 1)
  history.resolve({ data: [], cursor: { next: null } })
  await f.settled()
  assert.equal(f.state.ready.length, 1)
})

test("publishes existing session titles and updates them without extra reads on rename", async (t) => {
  const f = fixture([{ ...session("root"), title: "Main project" }, { ...session("child", "root"), title: "Research" }])
  t.after(() => f.monitor.dispose())
  f.monitor.watch(["root"])
  await f.settled()
  assert.equal(f.state.titles.get("root"), "Main project")
  assert.equal(f.state.titles.get("child"), "Research")
  const count = f.reads.length
  f.emit({
    type: "session.renamed", id: "evt_rename", created: 4,
    durable: { aggregateID: "child", seq: 4, version: 1 },
    data: { sessionID: "child", title: "Updated research" },
  })
  assert.equal(f.state.titles.get("child"), "Updated research")
  assert.equal(f.reads.length, count)
})

test("a rename before the metadata snapshot returns wins over its old title", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  const info = deferred<SessionInfo>()
  f.client.session.get = async () => info.promise
  f.monitor.watch(["root"])
  f.emit({
    type: "session.renamed", id: "evt_rename", created: 4,
    durable: { aggregateID: "root", seq: 4, version: 1 },
    data: { sessionID: "root", title: "New title" },
  })
  info.resolve({ ...session("root"), title: "Old title" })
  await f.settled()
  assert.equal(f.state.titles.get("root"), "New title")
})

test("pending review routing ends on inbox delivery even though readiness is retained", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.monitor.watch(["root"])
  await f.settled()
  f.emit(enqueued("root"))
  assert.equal(f.state.pending.length, 1)
  f.emit(delivered("root"))
  assert.equal(f.state.pending.length, 0)
  assert.equal(f.state.ready.length, 1)
  assert.equal(f.state.plans.length, 1)
  f.emit({
    id: "evt_synthetic", type: "session.synthetic", created: 4,
    durable: { aggregateID: "root", seq: 3, version: 1 },
    data: { sessionID: "root", text: "Plannotator session ready: http://localhost:53127/?token=%2F" },
  })
  assert.equal(f.state.pending.length, 0, "A delivered synthetic message must not reopen live routing")
})

test("delivery during a snapshot cannot resurrect a stale pending URL", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.inbox.set("root", [notice("root")])
  f.monitor.watch(["root"])
  await f.settled()
  assert.equal(f.state.pending.length, 1)
  const started = deferred<void>()
  const history = deferred<{ data: SessionMessageInfo[]; cursor: { next: null } }>()
  f.client.message.list = async () => { started.resolve(); return history.promise }
  const refresh = f.monitor.refresh()
  await started.promise
  f.emit(delivered("root"))
  assert.equal(f.state.pending.length, 0)
  history.resolve({ data: [], cursor: { next: null } })
  await refresh
  assert.equal(f.state.pending.length, 0)
  assert.equal(f.state.plans.length, 1)
})

test("a failed reread retains known pending routing until delivery or successful refresh", async (t) => {
  const f = fixture()
  t.after(() => f.monitor.dispose())
  f.inbox.set("root", [notice("root")])
  f.monitor.watch(["root"])
  await f.settled()
  f.client.session.inbox.list = async () => { throw new Error("Disconnected") }
  await f.monitor.refresh()
  assert.equal(f.state.pending.length, 1)
  f.emit(delivered("root"))
  assert.equal(f.state.pending.length, 0)
})
