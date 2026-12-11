import assert from "node:assert/strict"
import { test } from "node:test"
import { createPlanActions } from "../src/actions.ts"
import type { Plan } from "../src/plans.ts"

const first: Plan = { rootID: "root", sourceIDs: ["child"], url: "http://localhost:52123/?token=%2F", created: 1 }
const second: Plan = { ...first, url: "http://localhost:52124" }

function fixture(available = [first]) {
  const controller = new AbortController()
  const opened: Plan[] = []
  const errors: unknown[] = []
  const busy: boolean[] = []
  let key = "server\nchild"
  let selected: Plan | undefined = available[0]
  let selections = 0
  const actions = {
    signal: controller.signal,
    currentKey: () => key,
    plans: () => available,
    choose: async (_plans: () => readonly Plan[]) => { selections++; return selected },
    open: async (plan: Plan) => { opened.push(plan) },
    busy: (value: boolean) => { busy.push(value) },
    error: (error: unknown) => { errors.push(error) },
  }
  return {
    actions, controller, opened, errors, busy,
    set key(next: string) { key = next },
    set selected(next: Plan | undefined) { selected = next },
    get selections() { return selections },
  }
}

test("opens one plan in its root without asking for a selection", async (t) => {
  const f = fixture()
  t.after(() => f.controller.abort())
  await createPlanActions(f.actions)("server\nchild")
  assert.deepEqual(f.opened, [first])
  assert.equal(f.opened[0].rootID, "root")
  assert.equal(f.selections, 0)
})

test("multiple plans open the selected plan", async (t) => {
  const f = fixture([first, second])
  t.after(() => f.controller.abort())
  f.selected = second
  const run = createPlanActions(f.actions)
  await run("server\nchild")
  assert.deepEqual(f.opened, [second])
  assert.equal(f.selections, 1)
})

test("cancelling the selection opens nothing", async (t) => {
  const f = fixture([first, second])
  t.after(() => f.controller.abort())
  f.selected = undefined
  await createPlanActions(f.actions)("server\nchild")
  assert.deepEqual(f.opened, [])
  assert.deepEqual(f.errors, [])
  assert.equal(f.busy.at(-1), false)
})

test("suppresses simultaneous invocations and the second click of a double click", async (t) => {
  const f = fixture()
  t.after(() => f.controller.abort())
  const run = createPlanActions(f.actions)
  await Promise.all([run("server\nchild"), run("server\nchild")])
  await run("server\nchild")
  assert.equal(f.opened.length, 1)
  await new Promise((done) => setTimeout(done, 320))
  await run("server\nchild")
  assert.equal(f.opened.length, 2)
})

test("does not act when the routed session changed during selection", async (t) => {
  const f = fixture([first, second])
  t.after(() => f.controller.abort())
  f.actions.choose = async () => { f.key = "server\nother"; return first }
  await createPlanActions(f.actions)("server\nchild")
  assert.equal(f.opened.length, 0)
  assert.match(String(f.errors[0]), /session changed/)
})

test("reports browser failures and permits another attempt", async (t) => {
  const f = fixture()
  t.after(() => f.controller.abort())
  f.actions.open = async () => { throw new Error("Browser unavailable") }
  const run = createPlanActions(f.actions)
  await run("server\nchild")
  await run("server\nchild")
  assert.equal(f.errors.length, 2)
  assert.equal(f.busy.at(-1), false)
})

test("aborting plugin lifetime cancels a pending selection without acting", async () => {
  const f = fixture([first, second])
  f.actions.choose = async () => { f.controller.abort(); return first }
  await createPlanActions(f.actions)("server\nchild")
  assert.equal(f.opened.length, 0)
  assert.equal(f.errors.length, 0)
})

test("does not use a selection removed by a newer snapshot", async (t) => {
  const f = fixture([first, second])
  t.after(() => f.controller.abort())
  f.actions.choose = async () => { f.actions.plans = () => []; return first }
  await createPlanActions(f.actions)("server\nchild")
  assert.equal(f.opened.length, 0)
  assert.match(String(f.errors[0]), /no longer available/)
})

test("empty sessions give a useful error instead of sending a prompt", async (t) => {
  const f = fixture([])
  t.after(() => f.controller.abort())
  await createPlanActions(f.actions)("server\nchild")
  assert.match(String(f.errors[0]), /No Plannotator plans/)
  assert.equal(f.opened.length, 0)
})

test("the open picker receives an accessor rather than a stale array", async (t) => {
  const f = fixture([first, second])
  t.after(() => f.controller.abort())
  f.actions.choose = async (available) => {
    assert.equal(available().length, 2)
    f.actions.plans = () => [second]
    assert.deepEqual(available(), [second])
    return second
  }
  await createPlanActions(f.actions)("server\nchild")
  assert.deepEqual(f.opened, [second])
})

test("a notification opens its announced plan, not the newest plan or the current session", async (t) => {
  const f = fixture([second, first])
  t.after(() => f.controller.abort())
  f.key = "other-server\nother-root"
  await createPlanActions(f.actions)("server\nchild", first)
  assert.deepEqual(f.opened, [first])
  assert.equal(f.selections, 0)
  assert.deepEqual(f.errors, [])
})

test("a notification click during another action gives feedback rather than silently disappearing", async (t) => {
  const f = fixture()
  t.after(() => f.controller.abort())
  const run = createPlanActions(f.actions)
  await run("server\nchild")
  await run("server\nchild", first)
  assert.equal(f.opened.length, 1)
  assert.match(String(f.errors[0]), /in progress/)
})
