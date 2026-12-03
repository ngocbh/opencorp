/** The office: start and stop. */
import { expect, setDefaultTimeout, test } from "bun:test"
import { allRoutes } from "../../src/server/routes/index.ts"
import type { WorkerPool } from "../../src/runtime/worker/spawn.ts"
import { makeOffice, request, served, ULID } from "./helpers.ts"

setDefaultTimeout(30_000)

/** A WorkerPool that counts closeAll calls. */
class FakePool implements WorkerPool {
  closed = 0

  closeAll(): void {
    this.closed++
  }
}

class StopFailed extends Error {}

test("start and stop run callbacks and close workers", async () => {
  const office = makeOffice()
  const calls: string[] = []
  const pool = new FakePool()
  office.workers = pool
  office.onStart.push(
    () => calls.push("s1"),
    async () => {
      calls.push("s2")
    },
  )
  office.onStop.push(
    () => calls.push("t1"),
    () => calls.push("t2"),
  )
  await office.start()
  await office.stop()
  expect(calls).toEqual(["s1", "s2", "t2", "t1"])
  expect(pool.closed).toBe(1)
})

test("failed start stops the office", async () => {
  const office = makeOffice()
  const calls: string[] = []
  const pool = new FakePool()
  office.workers = pool
  office.onStart.push(
    () => calls.push("s1"),
    () => {
      throw new Error("no model key")
    },
  )
  office.onStop.push(() => calls.push("t1"))
  await expect(office.start()).rejects.toThrow("no model key")
  expect(calls).toEqual(["s1", "t1"])
  expect(pool.closed).toBe(1)
  expect(await office.bus.subscribe().next(1000)).toBeNull() // the bus is closed
})

test("a failing stop callback does not skip the rest", async () => {
  const lines: string[] = []
  const office = makeOffice({ log: (message) => lines.push(message) })
  const calls: string[] = []
  const fail = (what: string) => () => {
    calls.push(what)
    throw new StopFailed(what)
  }
  office.onStart.push(() => calls.push("a start"), fail("b start"))
  office.onStop.push(
    () => calls.push("a stop"),
    () => calls.push("b stop"),
    fail("c stop"),
  )
  await expect(office.start()).rejects.toThrow("b start")
  expect(calls).toEqual(["a start", "b start", "c stop", "b stop", "a stop"])
  // The type only: an error's message can quote a secret.
  expect(lines).toEqual(["office on_stop callback failed: StopFailed"])
})

// [method, route pattern] for the routes that stream; GET /events is tested over a socket in
// routes_events.test.ts.
const STREAMS: [string, string][] = [
  ["GET", "/events"],
  ["GET", "/runs/:id/live"],
]

// [method, route pattern, concrete path, body] for every other route; null is no body. Python's table
// (tests/daemon/test_app.py) covered the people, work-item, question, profile and session routes; GET /health,
// GET /office, GET /whoami, the device routes, GET /costs, the GET /runs* routes, the connection routes and HQ's
// socket routes (/hq*) weren't in it.
const TABLE: [string, string, string, unknown][] = [
  ["GET", "/health", "/health", null],
  ["GET", "/office", "/office", null],
  ["GET", "/whoami", "/whoami", null],
  ["POST", "/people/:handle/devices", "/people/ngocbh/devices", { name: "mac", token_sha256: "a".repeat(64) }],
  ["DELETE", "/people/:handle/devices/:name", "/people/ngocbh/devices/pc", null],
  ["POST", "/login", "/login", { handle: "ngocbh", password: "x", device: "mac", token_sha256: "b".repeat(64) }],
  ["PUT", "/people/:handle/password", "/people/ngocbh/password", { password: "a-long-enough-password" }],
  ["GET", "/people", "/people", null],
  ["POST", "/people", "/people", { name: "Ava", handle: "ava", title: "R", manager: "ngocbh" }],
  ["GET", "/folders/*cwd/people", "/folders/%2Fw%2Fapp/people", null],
  ["GET", "/sessions", "/sessions", null],
  ["POST", "/sessions", "/sessions", { person: "minh", cwd: "/w/app" }],
  ["GET", "/sessions/:id", `/sessions/${ULID}`, null],
  ["GET", "/sessions/:id/messages", `/sessions/${ULID}/messages`, null],
  ["POST", "/sessions/:id/prompt", `/sessions/${ULID}/prompt`, { text: "hi" }],
  ["POST", "/sessions/:id/steer", `/sessions/${ULID}/steer`, { text: "hi" }],
  ["POST", "/sessions/:id/queue", `/sessions/${ULID}/queue`, { text: "hi" }],
  ["PATCH", "/sessions/:id/inbox/:message", `/sessions/${ULID}/inbox/${ULID}%3A000000000007`, { delivery: "queue" }],
  ["DELETE", "/sessions/:id/inbox/:message", `/sessions/${ULID}/inbox/${ULID}%3A000000000007`, null],
  ["GET", "/sessions/:id/messages/:message/files/:k", `/sessions/${ULID}/messages/${ULID}%3A000000000007/files/1`, null],
  ["POST", "/sessions/:id/interrupt", `/sessions/${ULID}/interrupt`, null],
  ["GET", "/sessions/:id/background", `/sessions/${ULID}/background`, null],
  ["POST", "/sessions/:id/background/cancel", `/sessions/${ULID}/background/cancel`, null],
  ["POST", "/sessions/:id/end", `/sessions/${ULID}/end`, null],
  ["POST", "/sessions/:id/continue", `/sessions/${ULID}/continue`, null],
  ["POST", "/sessions/:id/cost-cap", `/sessions/${ULID}/cost-cap`, { cost_cap_usd: 10 }],
  ["POST", "/sessions/:id/result/dismiss", `/sessions/${ULID}/result/dismiss`, null],
  ["GET", "/sessions/:id/sops", `/sessions/${ULID}/sops`, null],
  ["POST", "/sessions/:id/sops", `/sessions/${ULID}/sops`, { sop: "summarize", inputs: {} }],
  ["GET", "/sessions/:id/inboxes", `/sessions/${ULID}/inboxes`, null],
  ["GET", "/people/:handle/sops", "/people/minh/sops", null],
  ["POST", "/people/:handle/sops", "/people/minh/sops", { sop: "summarize", inputs: {}, cwd: "/w/app" }],
  ["POST", "/sessions/:id/model", `/sessions/${ULID}/model`, { connection: "office", model: "stub" }],
  ["POST", "/sessions/:id/mode", `/sessions/${ULID}/mode`, { mode: "ask" }],
  ["GET", "/sessions/:id/rules", `/sessions/${ULID}/rules`, null],
  [
    "POST",
    "/sessions/:id/rules/remove",
    `/sessions/${ULID}/rules/remove`,
    { effect: "allow", kind: "command", pattern: "ls *", source: "session" },
  ],
  ["GET", "/sessions/:id/instruments", `/sessions/${ULID}/instruments`, null],
  ["GET", "/sessions/:id/instruments/:iid/screen", `/sessions/${ULID}/instruments/${ULID}/screen`, null],
  ["POST", "/sessions/:id/instruments/:iid/keys", `/sessions/${ULID}/instruments/${ULID}/keys`, { data: "ls\r" }],
  ["POST", "/sessions/:id/instruments/:iid/size", `/sessions/${ULID}/instruments/${ULID}/size`, { cols: 80, rows: 24 }],
  ["POST", "/sessions/:id/instruments/:iid/close", `/sessions/${ULID}/instruments/${ULID}/close`, null],
  ["GET", "/work-items/:id", `/work-items/${ULID}`, null],
  ["GET", "/work-items/:id/comments", `/work-items/${ULID}/comments`, null],
  ["GET", "/questions", "/questions", null],
  ["GET", "/questions/:id", `/questions/${ULID}`, null],
  ["POST", "/questions/:id/answer", `/questions/${ULID}/answer`, { answer: "a", answer_kind: "text" }],
  ["POST", "/questions/:id/side", `/questions/${ULID}/side`, { text: "why?" }],
  ["POST", "/questions/:id/send-back", `/questions/${ULID}/send-back`, { note: "more" }],
  ["POST", "/questions/:id/stop", `/questions/${ULID}/stop`, null],
  ["POST", "/questions/:id/take", `/questions/${ULID}/take`, null],
  ["POST", "/questions/:id/carried/dismiss", `/questions/${ULID}/carried/dismiss`, null],
  ["GET", "/profiles/:handle", "/profiles/minh", null],
  ["PUT", "/profiles/:handle", "/profiles/minh", { text: "x", base_version: "a".repeat(40) }],
  ["POST", "/profiles/:handle/manager", "/profiles/minh/manager", { text: "tidy" }],
  ["GET", "/profiles/:handle/proposals", "/profiles/minh/proposals", null],
  ["POST", "/profile-proposals/:id/apply", `/profile-proposals/${ULID}/apply`, null],
  ["GET", "/costs", "/costs?since=2026-01-01T00:00:00Z", null],
  ["GET", "/runs", "/runs", null],
  ["GET", "/runs/:id", "/runs/R1", null],
  ["GET", "/runs/:id/nodes", "/runs/R1/nodes", null],
  ["GET", "/runs/:id/nodes/:seq", "/runs/R1/nodes/3", null],
  ["GET", "/runs/:id/nodes/:seq/view", "/runs/R1/nodes/3/view", null],
  ["GET", "/runs/:id/events", "/runs/R1/events", null],
  ["GET", "/runs/:id/events/:seq", "/runs/R1/events/3", null],
  ["GET", "/runs/:id/log", "/runs/R1/log", null],
  ["GET", "/runs/:id/calls", "/runs/R1/calls?node=reply", null],
  ["GET", "/runs/:id/calls/*node/:n", "/runs/R1/calls/chat%230/reply/1", null],
  ["GET", "/connections", "/connections", null],
  ["POST", "/connections", "/connections", { provider: "azure", api_key: "sk-test-0000" }],
  ["PUT", "/connections/default", "/connections/default", { connection: "office" }],
  ["POST", "/connections/login", "/connections/login", { provider: "anthropic" }],
  ["GET", "/connections/login/:id", `/connections/login/${ULID}`, null],
  ["DELETE", "/connections/login/:id", `/connections/login/${ULID}`, null],
  ["DELETE", "/connections/:name", "/connections/nope", null],
  ["GET", "/connections/:name/models", "/connections/office/models", null],
  ["GET", "/hq", "/hq", null],
  ["POST", "/hq/pair", "/hq/pair", {}],
  ["GET", "/hq/browsers", "/hq/browsers", null],
  ["DELETE", "/hq/browsers/:id", `/hq/browsers/${ULID}`, null],
]

test("every table route is served", async () => {
  const listed = new Set([...STREAMS, ...TABLE].map(([method, pattern]) => `${method} ${pattern}`))
  expect(new Set(allRoutes().map((r) => `${r.method} ${r.path}`))).toEqual(listed)
  const office = makeOffice()
  const { sock } = await served(office)
  for (const [method, , target, body] of TABLE) {
    const r = await request(
      sock,
      method,
      target,
      body === null ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    )
    expect(r.headers["content-type"]).toStartWith("application/json")
    if (r.status >= 400) expect(["no_route", "method_not_allowed"]).not.toContain((r.json() as { error: string }).error)
  }
})
