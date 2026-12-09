import assert from "node:assert/strict"
import { test } from "node:test"
import { groupPlans, noticeURL, planOptions, sessionLabel, type Plan } from "../src/plans.ts"

test("preserves exact HTTP(S) addresses, ports, query strings, and fragments", () => {
  for (const url of [
    "http://127.0.0.1:49173",
    "http://localhost:59321/review?token=a%2Fb%3D&mode=plan#L42",
    "https://Example.test:8443/path/%2f?q=%41+%20",
    "http://[::1]:61729/",
  ]) {
    assert.equal(noticeURL(`Plannotator session ready: ${url}`), url)
  }
})

test("rejects malformed, non-HTTP, credential-bearing, and non-notice text", () => {
  for (const text of [
    "Open plan: http://localhost:1234",
    "Here is Plannotator session ready: http://localhost:1234",
    "Plannotator session ready:",
    "Plannotator session ready: javascript:alert(1)",
    "Plannotator session ready: file:///etc/passwd",
    "Plannotator session ready: http://",
    "Plannotator session ready: http://localhost:99999",
    "Plannotator session ready: http://user:secret@localhost:1234",
    "Plannotator session ready: http://localhost:1234 extra text",
    "Plannotator session ready: http://localhost:1234\nanother line",
  ]) {
    assert.equal(noticeURL(text), undefined, text)
  }
})

test("deduplicates notices within a root while retaining sources and distinct roots", () => {
  const roots = new Map([["root", "root"], ["child", "root"], ["other", "other"]])
  const url = "http://localhost:54321/?token=%2f"
  const plans = groupPlans([
    { id: "inbox", sessionID: "child", url, created: 1 },
    { id: "delivered", sessionID: "child", url, created: 2 },
    { id: "root-notice", sessionID: "root", url, created: 3 },
    { id: "other-notice", sessionID: "other", url, created: 4 },
    { id: "unrelated", sessionID: "unknown", url, created: 5 },
  ], roots)
  assert.equal(plans.length, 2)
  assert.deepEqual(plans.find((plan) => plan.rootID === "root")?.sourceIDs, ["child", "root"])
  assert.equal(plans[0].rootID, "other")
})

test("does not collapse different paths, query strings, or dynamically allocated ports", () => {
  const urls = ["http://localhost:50001", "http://localhost:50002", "http://localhost:50001/?token=a"]
  const plans = groupPlans(urls.map((url, index) => ({
    id: String(index), sessionID: "root", url, created: index,
  })), new Map([["root", "root"]]))
  assert.equal(plans.length, 3)
})

function plan(created: number, url = "http://localhost:50001"): Plan {
  return { rootID: "root", sourceIDs: ["source"], url, created }
}

function withTimezone(zone: string, run: () => void) {
  const original = process.env.TZ
  process.env.TZ = zone
  try { run() } finally {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
}

const date = (value: number) => new Intl.DateTimeFormat(undefined, { year: "numeric", month: "2-digit", day: "2-digit" }).format(value)
const time = (value: number) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(value)

test("same-day rows start with only the local 24-hour time without seconds", () => {
  withTimezone("UTC", () => {
    const first = plan(Date.UTC(2026, 11, 9, 23, 12, 34))
    const second = plan(Date.UTC(2026, 11, 9, 0, 1, 2))
    assert.deepEqual(planOptions([first, second]).map((option) => option.title), [
      `${time(first.created)} · Plan · source`,
      `${time(second.created)} · Plan · source`,
    ])
    assert.equal(planOptions([first])[0].value, first)
    assert.equal(planOptions([first])[0].description, first.url)
  })
})

test("different local days and years include the date on every row", () => {
  withTimezone("UTC", () => {
    const plans = [plan(Date.UTC(2027, 0, 1)), plan(Date.UTC(2026, 11, 31, 23, 59, 59))]
    assert.deepEqual(planOptions(plans).map((option) => option.title), plans.map((plan) =>
      `${date(plan.created)} ${time(plan.created)} · Plan · source`,
    ))
  })
})

test("UTC midnight does not add dates when both entries share the same local day", () => {
  withTimezone("Pacific/Kiritimati", () => {
    const plans = [plan(Date.UTC(2026, 11, 9, 0, 5)), plan(Date.UTC(2026, 11, 8, 23, 55))]
    assert.ok(planOptions(plans).every((option) => option.title.startsWith(`${time(option.value.created)} ·`)))
  })
})

test("local midnight adds dates even if both entries share one UTC day", () => {
  withTimezone("Pacific/Kiritimati", () => {
    const plans = [plan(Date.UTC(2026, 11, 9, 10, 5)), plan(Date.UTC(2026, 11, 9, 9, 55))]
    assert.ok(planOptions(plans).every((option) => option.title.startsWith(`${date(option.value.created)} `)))
  })
})

test("picker formatting preserves newest-first order and every older URL", () => {
  const notices = [
    { id: "old", sessionID: "root", url: "http://localhost:50001", created: 1 },
    { id: "new", sessionID: "root", url: "http://localhost:50002", created: 3 },
    { id: "middle", sessionID: "root", url: "http://localhost:50003", created: 2 },
  ]
  const options = planOptions(groupPlans(notices, new Map([["root", "root"]])))
  assert.deepEqual(options.map((option) => option.value.created), [3, 2, 1])
  assert.equal(options.length, notices.length)
  assert.deepEqual(planOptions([]), [])
})

test("plans in one displayed minute still sort by the precise notice timestamp", () => {
  const notices = [
    { id: "older", sessionID: "root", url: "http://localhost:50001", created: Date.UTC(2026, 11, 9, 12, 0, 1) },
    { id: "newer", sessionID: "root", url: "http://localhost:50002", created: Date.UTC(2026, 11, 9, 12, 0, 59) },
  ]
  const options = planOptions(groupPlans(notices, new Map([["root", "root"]])))
  assert.equal(options[0].description, notices[1].url)
  assert.equal(options[0].title, options[1].title)
})

test("picker uses source session titles without changing its URL or plan target", () => {
  const value = plan(Date.UTC(2026, 11, 9, 12))
  const titles = new Map([["source", "Research plan"], ["root", "Main project"]])
  const option = planOptions([value], titles)[0]
  assert.ok(option.title.endsWith(" · Plan · Research plan"))
  assert.equal(option.description, value.url)
  assert.equal(option.value, value)
  assert.equal(value.rootID, "root")
})

test("missing and blank session titles fall back to the original ID", () => {
  assert.equal(sessionLabel("missing", new Map()), "missing")
  assert.equal(sessionLabel("blank", new Map([["blank", " \t "]])), "blank")
  assert.equal(sessionLabel("source", new Map([["source", " Project "]])), "Project")
})

test("identical titles remain distinguishable, including identical root IDs on different servers", () => {
  const titles = new Map([["server-a/root", "Project"], ["server-b/root", "Project"]])
  assert.equal(sessionLabel("server-a/root", titles), "Project (server-a/root)")
  assert.equal(sessionLabel("server-b/root", titles), "Project (server-b/root)")
  assert.notEqual(sessionLabel("server-a/root", titles), sessionLabel("server-b/root", titles))
})
