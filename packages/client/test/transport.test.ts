import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import path from "node:path"
import { createOfficeClient } from "../src/client"
import {
  BadToken,
  failureKind,
  isBackgroundOpen,
  OfficeDropped,
  OfficeError,
  OfficeTimeout,
  OfficeUnavailable,
  UnknownDevice,
} from "../src/errors"
import { transportOf } from "../src/http"
import { subscribe, type RunLiveFrame, type StreamEvent } from "../src/sse"
import { emptyState } from "../src/store"
import { createOfficeSync, type OfficeStatus } from "../src/sync"
import { onStop, serve, stopServers } from "./serve"

afterEach(stopServers)

const failure = (p: Promise<unknown>): Promise<any> =>
  p.then(
    () => {
      throw new Error("expected the request to fail")
    },
    (e) => e,
  )

test("a browser write with no body sends {} as JSON", async () => {
  const { seen, base } = serve()
  await createOfficeClient({ baseUrl: base }).sessions.end("S1")
  expect(seen).toEqual([
    { method: "POST", path: "/api/sessions/S1/end", query: "", type: "application/json", body: "{}" },
  ])
})

test("Esc and a card's stop send what the view saw, or an empty body", async () => {
  const { seen, base } = serve()
  const client = createOfficeClient({ baseUrl: base })
  await client.sessions.interrupt("S1", { seen: "R1:000000000007" })
  await client.sessions.interrupt("S1")
  await client.questions.stop("Q1", { seen: "R1:000000000007" })
  await client.questions.stop("Q1")
  expect(seen.map((r) => [r.path, r.body])).toEqual([
    ["/api/sessions/S1/interrupt", '{"seen":"R1:000000000007"}'],
    ["/api/sessions/S1/interrupt", "{}"],
    ["/api/questions/Q1/stop", '{"seen":"R1:000000000007"}'],
    ["/api/questions/Q1/stop", "{}"],
  ])
})

test("Ctrl+X Ctrl+K reads a session's background calls, then cancels the ones it names, or every one", async () => {
  const { seen, base } = serve()
  const client = createOfficeClient({ baseUrl: base })
  await client.sessions.backgroundCalls("S1")
  await client.sessions.cancelBackground("S1", { handles: ["R1/reply/1/0", "R1/reply/1/1"] })
  await client.sessions.cancelBackground("S1", {})
  await client.sessions.cancelBackground("S1")
  expect(seen.map((r) => [r.method, r.path, r.body])).toEqual([
    ["GET", "/api/sessions/S1/background", ""],
    ["POST", "/api/sessions/S1/background/cancel", '{"handles":["R1/reply/1/0","R1/reply/1/1"]}'],
    ["POST", "/api/sessions/S1/background/cancel", "{}"],
    ["POST", "/api/sessions/S1/background/cancel", "{}"],
  ])
})

test("a refused switch while background calls run is told from any other refusal", () => {
  expect(isBackgroundOpen(new OfficeError(409, "background_open", "@minh has a background call running"))).toBe(true)
  for (const other of [new OfficeError(409, "not_live", "x"), new OfficeError(422, "background_open", "x"), undefined])
    expect(isBackgroundOpen(other)).toBe(false)
})

test("a browser read sends neither a body nor a content type", async () => {
  const { seen, base } = serve()
  await createOfficeClient({ baseUrl: base }).whoami()
  expect(seen).toEqual([{ method: "GET", path: "/api/whoami", query: "", type: null, body: "" }])
})

test("a socket write with no body still sends none", async () => {
  const dir = mkdtempSync("/tmp/oct-")
  onStop(() => rmSync(dir, { recursive: true, force: true }))
  const { seen } = serve({ unix: path.join(dir, "o.sock") })
  await createOfficeClient({ socket: path.join(dir, "o.sock") }).sessions.end("S1")
  expect(seen).toEqual([{ method: "POST", path: "/sessions/S1/end", query: "", type: null, body: "" }])
})

test("a base URL's trailing slashes are dropped", async () => {
  expect(transportOf({ baseUrl: "http://127.0.0.1:1/api//" })).toEqual({ baseUrl: "http://127.0.0.1:1/api" })
  const { seen, base } = serve()
  await createOfficeClient({ baseUrl: `${base}/` }).whoami()
  expect(seen.map((r) => r.path)).toEqual(["/api/whoami"])
})

test("a client takes a socket or a base URL, not both", () => {
  // The typecheck runs this test: it fails if the directive's line type-checks.
  // @ts-expect-error: a socket and a base URL at once
  const both: Parameters<typeof createOfficeClient>[0] = { socket: "/x", baseUrl: "/api" }
  expect(both).toBeDefined()
})

test("an unreachable base URL is OfficeUnavailable, naming the URL", async () => {
  // A port a server just let go of: nothing listens there now.
  const { base, stop } = serve()
  stop()
  const e = await failure(createOfficeClient({ baseUrl: base }).whoami())
  expect(e).toBeInstanceOf(OfficeUnavailable)
  expect(e.message).toContain(base)
})

test("a base URL read that gets no answer in time is OfficeTimeout", async () => {
  const { base } = serve({ answer: () => Bun.sleep(1000).then(() => Response.json({})) })
  const e = await failure(createOfficeClient({ baseUrl: base, timeoutMs: 50 }).whoami())
  expect(e).toBeInstanceOf(OfficeTimeout)
  expect([e.status, e.code]).toEqual([0, "timeout"])
})

test("a 401 over a base URL is UnknownDevice, saying to pair this browser again, whatever its body", async () => {
  for (const body of ['{"error": "bad_session", "message": "no session"}', "<html>sign in</html>"]) {
    const { base } = serve({ answer: () => new Response(body, { status: 401 }) })
    const e = await failure(createOfficeClient({ baseUrl: base }).whoami())
    expect(e).toBeInstanceOf(UnknownDevice)
    expect(e.status).toBe(401)
    expect(e.message).toContain("pair this browser again")
    stopServers()
  }
})

test("a 401 from signing in with a password is bad_credentials, not UnknownDevice, whatever its body", async () => {
  for (const body of ['{"error": "bad_credentials", "message": "wrong handle or password"}', "<html>sign in</html>"]) {
    const { base } = serve({ answer: () => new Response(body, { status: 401 }) })
    const e = await failure(createOfficeClient({ baseUrl: base }).signIn({ handle: "ann", password: "pw" }))
    expect(e).toBeInstanceOf(OfficeError)
    expect(e).not.toBeInstanceOf(UnknownDevice)
    expect([e.status, e.code, e.message]).toEqual([401, "bad_credentials", "wrong handle or password"])
    stopServers()
  }
})

test("an office without /api/login refuses it as it refuses any session-less write: that 401 stays sign_in_required", async () => {
  const { base } = serve({
    answer: () => Response.json({ error: "sign_in_required", message: "sign in first" }, { status: 401 }),
  })
  const e = await failure(createOfficeClient({ baseUrl: base }).signIn({ handle: "ann", password: "pw" }))
  expect(e).toBeInstanceOf(UnknownDevice)
  expect([e.status, e.code]).toEqual([401, "sign_in_required"])
})

test("a Retry-After header in seconds rides on the error; one that isn't seconds is left out", async () => {
  const tooMany = (retry: string) => () =>
    Response.json(
      { error: "too_many_attempts", message: "too many tries" },
      { status: 429, headers: { "retry-after": retry } },
    )
  const { base } = serve({ answer: tooMany("120") })
  const e = await failure(createOfficeClient({ baseUrl: base }).signIn({ handle: "ann", password: "pw" }))
  expect([e.status, e.code, e.retryAfterS]).toEqual([429, "too_many_attempts", 120])
  stopServers()
  const { base: other } = serve({ answer: tooMany("Wed, 21 Oct 2026 07:28:00 GMT") })
  const dated = await failure(createOfficeClient({ baseUrl: other }).signIn({ handle: "ann", password: "pw" }))
  expect([dated.code, dated.retryAfterS]).toEqual(["too_many_attempts", undefined])
})

test("a 401 over the socket still says to log in", async () => {
  const dir = mkdtempSync("/tmp/oct-")
  onStop(() => rmSync(dir, { recursive: true, force: true }))
  serve({ unix: path.join(dir, "o.sock"), answer: () => new Response("<html></html>", { status: 401 }) })
  const e = await failure(createOfficeClient({ socket: path.join(dir, "o.sock") }).whoami())
  expect(e).toBeInstanceOf(UnknownDevice)
  expect([e.code, e.message]).toEqual(["unauthenticated", "the office doesn't know this device: run `opencorp login`"])
})

test("a 200 HTML body (a dev server's index.html fallback) is bad_response", async () => {
  const { base } = serve({ answer: () => new Response("<!doctype html><html></html>", { status: 200 }) })
  const e = await failure(createOfficeClient({ baseUrl: base }).whoami())
  expect(e).toBeInstanceOf(OfficeError)
  expect([e.status, e.code]).toEqual([200, "bad_response"])
})

test("the event stream follows a base URL", async () => {
  const { seen, base } = serve({
    answer: () => new Response(": connected\n\n", { headers: { "content-type": "text/event-stream" } }),
  })
  const first = await new Promise<StreamEvent>((resolve) => {
    const sub = subscribe({ baseUrl: base }, (e) => {
      sub.close()
      resolve(e)
    })
  })
  expect(first).toEqual({ type: "connected" })
  expect(seen[0].path).toBe("/api/events")
})

test("a refused stream is an OfficeError with the response's status", async () => {
  const { base } = serve({ answer: () => new Response("forbidden", { status: 403 }) })
  const first = await new Promise<StreamEvent>((resolve) => {
    const sub = subscribe({ baseUrl: base }, (e) => {
      sub.close()
      resolve(e)
    })
  })
  const error = (first as { error?: any }).error
  expect(first.type).toBe("unreachable")
  expect(error).toBeInstanceOf(OfficeError)
  expect([error.status, error.code]).toEqual([403, "bad_response"])
})

test("a 401 on the stream reaches onStatus as an UnknownDevice the app can recognize", async () => {
  const { base } = serve({ answer: () => new Response("", { status: 401 }) })
  const seen: [OfficeStatus, string | undefined, unknown][] = []
  const state = emptyState()
  const sync = createOfficeSync({
    client: createOfficeClient({ baseUrl: base }),
    state: () => state,
    mutate: (f) => f(state),
    onStatus: (s, error, cause) => seen.push([s, error, cause]),
    stream: { minDelayMs: 10, maxDelayMs: 40 },
  })
  sync.start()
  onStop(sync.stop)
  while (!seen.length) await Bun.sleep(5)
  const [status, message, cause] = seen[0]
  expect(status).toBe("error")
  expect(cause).toBeInstanceOf(UnknownDevice)
  expect(message).toBe((cause as UnknownDevice).message)
  expect(message).toContain("pair this browser again")
})

test("a refusal after an outage is reported: 503, then 401, ends as an UnknownDevice error", async () => {
  let status = 503
  const { base } = serve({ answer: () => new Response("", { status }) })
  const seen: [OfficeStatus, unknown][] = []
  const state = emptyState()
  const sync = createOfficeSync({
    client: createOfficeClient({ baseUrl: base }),
    state: () => state,
    mutate: (f) => f(state),
    onStatus: (s, _error, cause) => seen.push([s, cause]),
    stream: { minDelayMs: 10, maxDelayMs: 40 },
  })
  sync.start()
  onStop(sync.stop)
  while (!seen.length) await Bun.sleep(5)
  expect(seen[0][0]).toBe("offline")
  expect((seen[0][1] as OfficeError).status).toBe(503)
  status = 401
  while (seen.length < 2) await Bun.sleep(5)
  expect(seen.length).toBe(2)
  expect(seen[1][0]).toBe("error")
  expect(seen[1][1]).toBeInstanceOf(UnknownDevice)
})

test("a stream refused with one status and then another reports each; repeated network failures report once", async () => {
  let status = 503
  const { base, stop } = serve({ answer: () => new Response("", { status }) })
  const seen: StreamEvent[] = []
  const sub = subscribe({ baseUrl: base }, (e) => seen.push(e), { minDelayMs: 5, maxDelayMs: 10 })
  onStop(sub.close)
  while (seen.length < 1) await Bun.sleep(5)
  await Bun.sleep(50) // more 503s: still one report
  expect(seen.length).toBe(1)
  status = 403
  while (seen.length < 2) await Bun.sleep(5)
  expect(((seen[1] as { error?: any }).error as OfficeError).status).toBe(403)
  stop()
  while (seen.length < 3) await Bun.sleep(5)
  await Bun.sleep(50) // more refused connections: still one report
  expect(seen.map((e) => e.type)).toEqual(["unreachable", "unreachable", "unreachable"])
  expect((seen[2] as { error?: any }).error).not.toBeInstanceOf(OfficeError)
})

/** A client over a recording unix socket server. */
function socketClient() {
  const dir = mkdtempSync("/tmp/oct-")
  onStop(() => rmSync(dir, { recursive: true, force: true }))
  const socket = path.join(dir, "o.sock")
  const { seen } = serve({ unix: socket })
  return { client: createOfficeClient({ socket }), seen }
}

type Client = ReturnType<typeof createOfficeClient>
const body = {} as never

/** Each method that puts a caller's value in the path, how to call it with `bad` there, and the office's not_found. */
const GUARDED: [string, (c: Client, bad: string) => Promise<unknown>, (bad: string) => string][] = [
  ["sessions.get", (c, b) => c.sessions.get(b), (b) => `no session ${b}`],
  ["sessions.messages", (c, b) => c.sessions.messages(b), (b) => `no session ${b}`],
  ["sessions.messagePage", (c, b) => c.sessions.messagePage(b), (b) => `no session ${b}`],
  ["sessions.prompt", (c, b) => c.sessions.prompt(b, body), (b) => `no session ${b}`],
  ["sessions.steer", (c, b) => c.sessions.steer(b, body), (b) => `no session ${b}`],
  ["sessions.queue", (c, b) => c.sessions.queue(b, body), (b) => `no session ${b}`],
  ["sessions.setDelivery", (c, b) => c.sessions.setDelivery(b, "M1", body), (b) => `no session ${b}`],
  ["sessions.setDelivery (message)", (c, b) => c.sessions.setDelivery("S1", b, body), (b) =>
    `no message ${b} waits in session S1`],
  ["sessions.withdraw", (c, b) => c.sessions.withdraw(b, "M1"), (b) => `no session ${b}`],
  ["sessions.withdraw (message)", (c, b) => c.sessions.withdraw("S1", b), (b) => `no message ${b} waits in session S1`],
  ["sessions.file", (c, b) => c.sessions.file(b, "M1", 1), (b) => `no session ${b}`],
  ["sessions.file (message)", (c, b) => c.sessions.file("S1", b, 1), (b) => `no message ${b} in session S1`],
  ["sessions.interrupt", (c, b) => c.sessions.interrupt(b), (b) => `no session ${b}`],
  ["sessions.backgroundCalls", (c, b) => c.sessions.backgroundCalls(b), (b) => `no session ${b}`],
  ["sessions.cancelBackground", (c, b) => c.sessions.cancelBackground(b), (b) => `no session ${b}`],
  ["sessions.end", (c, b) => c.sessions.end(b), (b) => `no session ${b}`],
  ["sessions.continue", (c, b) => c.sessions.continue(b), (b) => `no session ${b}`],
  ["sessions.costCap", (c, b) => c.sessions.costCap(b, body), (b) => `no session ${b}`],
  ["sessions.dismissResult", (c, b) => c.sessions.dismissResult(b), (b) => `no session ${b}`],
  ["sessions.startSop", (c, b) => c.sessions.startSop(b, body), (b) => `no session ${b}`],
  ["sessions.sops", (c, b) => c.sessions.sops(b), (b) => `no session ${b}`],
  ["sessions.inboxes", (c, b) => c.sessions.inboxes(b), (b) => `no session ${b}`],
  ["sessions.setModel", (c, b) => c.sessions.setModel(b, body), (b) => `no session ${b}`],
  ["sessions.setMode", (c, b) => c.sessions.setMode(b, body), (b) => `no session ${b}`],
  ["sessions.rules", (c, b) => c.sessions.rules(b), (b) => `no session ${b}`],
  ["sessions.removeRule", (c, b) => c.sessions.removeRule(b, body), (b) => `no session ${b}`],
  ["sessions.instruments", (c, b) => c.sessions.instruments(b), (b) => `no session ${b}`],
  ["sessions.instrumentScreen", (c, b) => c.sessions.instrumentScreen(b, "I1"), (b) => `no session ${b}`],
  ["sessions.instrumentScreen (instrument)", (c, b) => c.sessions.instrumentScreen("S1", b), (b) => `no instrument ${b}`],
  ["sessions.keys", (c, b) => c.sessions.keys(b, "I1", body), (b) => `no session ${b}`],
  ["sessions.keys (instrument)", (c, b) => c.sessions.keys("S1", b, body), (b) => `no instrument ${b}`],
  ["sessions.resize", (c, b) => c.sessions.resize(b, "I1", body), (b) => `no session ${b}`],
  ["sessions.resize (instrument)", (c, b) => c.sessions.resize("S1", b, body), (b) => `no instrument ${b}`],
  ["sessions.closeShell", (c, b) => c.sessions.closeShell(b, "I1"), (b) => `no session ${b}`],
  ["sessions.closeShell (instrument)", (c, b) => c.sessions.closeShell("S1", b), (b) => `no instrument ${b}`],
  ["questions.get", (c, b) => c.questions.get(b), (b) => `no question ${b}`],
  ["questions.answer", (c, b) => c.questions.answer(b, body), (b) => `no question ${b}`],
  ["questions.side", (c, b) => c.questions.side(b, body), (b) => `no question ${b}`],
  ["questions.sendBack", (c, b) => c.questions.sendBack(b, body), (b) => `no question ${b}`],
  ["questions.stop", (c, b) => c.questions.stop(b), (b) => `no question ${b}`],
  ["questions.take", (c, b) => c.questions.take(b), (b) => `no question ${b}`],
  ["questions.dismissCarried", (c, b) => c.questions.dismissCarried(b), (b) => `no question ${b}`],
  ["runs.get", (c, b) => c.runs.get(b), (b) => `no run ${b}`],
  ["runs.nodes", (c, b) => c.runs.nodes(b), (b) => `no run ${b}`],
  ["runs.node", (c, b) => c.runs.node(b, 1), (b) => `no run ${b}`],
  ["runs.view", (c, b) => c.runs.view(b, 1), (b) => `no run ${b}`],
  ["runs.events", (c, b) => c.runs.events(b), (b) => `no run ${b}`],
  ["runs.event", (c, b) => c.runs.event(b, 1), (b) => `no run ${b}`],
  ["runs.calls", (c, b) => c.runs.calls(b, "reply"), (b) => `no run ${b}`],
  // Its node id's segments are guarded too, a node of several segments being one id: tested in hq.test.ts.
  ["runs.call", (c, b) => c.runs.call(b, "reply", 1), (b) => `no run ${b}`],
  ["devices.add", (c, b) => c.devices.add(b, body), (b) => `no person @${b}`],
  ["devices.remove", (c, b) => c.devices.remove(b, "mac"), (b) => `no person @${b}`],
  ["devices.remove (name)", (c, b) => c.devices.remove("ann", b), () => "@ann has no device by that name"],
  ["people.setPassword", (c, b) => c.people.setPassword(b, body), (b) => `no person @${b}`],
  ["people.sops", (c, b) => c.people.sops(b), (b) => `no person @${b}`],
  ["people.startSop", (c, b) => c.people.startSop(b, body), (b) => `no person @${b}`],
  ["hq.removeBrowser", (c, b) => c.hq.removeBrowser(b), (b) => `no browser session ${b}`],
  ["connections.models", (c, b) => c.connections.models(b), (b) => `there is no connection '${b}' on this office`],
  ["connections.remove", (c, b) => c.connections.remove(b), (b) => `there is no connection '${b}' on this office`],
  ["connections.login", (c, b) => c.connections.login(b), (b) => `no sign-in ${b}`],
  ["connections.cancelLogin", (c, b) => c.connections.cancelLogin(b), (b) => `no sign-in ${b}`],
  ["workItems.get", (c, b) => c.workItems.get(b), (b) => `no work item ${b}`],
  ["workItems.comments", (c, b) => c.workItems.comments(b), (b) => `no work item ${b}`],
  ["profiles.get", (c, b) => c.profiles.get(b), (b) => `no person ${b}`],
  ["profiles.put", (c, b) => c.profiles.put(b, body), (b) => `no person ${b}`],
  ["profiles.manager", (c, b) => c.profiles.manager(b, body), (b) => `no person ${b}`],
  ["profiles.proposals", (c, b) => c.profiles.proposals(b), (b) => `no person ${b}`],
  ["proposals.apply", (c, b) => c.proposals.apply(b), (b) => `no profile proposal ${b}`],
]

/** Methods with no caller value in the path (a query string carries any). */
const NO_PATH_SEGMENT = new Set([
  "whoami",
  "health",
  "company.get",
  "company.tree",
  "company.file", // its path goes in the query
  "costs.since",
  "runs.list",
  "runs.children", // the parent goes in the query
  "pair",
  "signIn",
  "logout",
  "hq.status",
  "hq.pair",
  "hq.browsers",
  "login",
  "people.list",
  "people.inFolder", // a folder path, slashes and all: tested on its own
  "people.hire",
  "sessions.list",
  "sessions.create",
  "connections.list",
  "connections.add",
  "connections.setDefault",
  "connections.startLogin",
  "questions.list",
  "events.subscribe",
])

/** Methods that put an id in the path but aren't guarded. */
const UNGUARDED = new Set([
  // Builds a link and sends nothing; HQ shows it only once `runs.get` (guarded) found the run.
  "runs.logUrl",
])

test("an id no path segment can carry is not_found, in the office's words, and nothing is sent", async () => {
  const { client, seen } = socketClient()
  for (const [name, call, missing] of GUARDED)
    for (const bad of ["", ".", "..", "a/b", "../x"]) {
      let p: Promise<unknown>
      try {
        p = call(client, bad)
      } catch (e) {
        throw new Error(`${name}(${JSON.stringify(bad)}) threw instead of rejecting: ${e}`)
      }
      const e = await failure(p)
      expect([name, bad, e instanceof OfficeError, e.status, e.code, e.message]).toEqual([
        name,
        bad,
        true,
        404,
        "not_found",
        missing(bad),
      ])
    }
  expect(seen).toEqual([])
})

test("ids a path segment can carry are sent, encoded", async () => {
  const { client, seen } = socketClient()
  for (const id of ["S1", "a.b", "...", "%2e", "a%2Fb"]) await client.sessions.get(id)
  expect(seen.map((r) => r.path)).toEqual([
    "/sessions/S1",
    "/sessions/a.b",
    "/sessions/...",
    "/sessions/%252e",
    "/sessions/a%252Fb",
  ])
})

test("a session's instruments, an instrument's screen, and the owner's keys, size and close go to the instrument's routes", async () => {
  const { client, seen } = socketClient()
  await client.sessions.instruments("S1")
  await client.sessions.instrumentScreen("S1", "I1")
  await client.sessions.keys("S1", "I1", { data: "\u0003" })
  await client.sessions.resize("S1", "I1", { cols: 120, rows: 40 })
  await client.sessions.closeShell("S1", "I1")
  expect(seen.map((r) => [r.method, r.path, r.body])).toEqual([
    ["GET", "/sessions/S1/instruments", ""],
    ["GET", "/sessions/S1/instruments/I1/screen", ""],
    ["POST", "/sessions/S1/instruments/I1/keys", JSON.stringify({ data: "\u0003" })],
    ["POST", "/sessions/S1/instruments/I1/size", JSON.stringify({ cols: 120, rows: 40 })],
    ["POST", "/sessions/S1/instruments/I1/close", ""],
  ])
})

test("a queued message, a move of an unread message and its withdraw go to the session's queue and inbox routes", async () => {
  const { client, seen } = socketClient()
  await client.sessions.queue("S1", { text: "later" })
  await client.sessions.setDelivery("S1", "R1:000000000007", { delivery: "steer" })
  await client.sessions.withdraw("S1", "R1:000000000007")
  expect(seen.map((r) => [r.method, r.path, r.body])).toEqual([
    ["POST", "/sessions/S1/queue", JSON.stringify({ text: "later" })],
    ["PATCH", "/sessions/S1/inbox/R1%3A000000000007", JSON.stringify({ delivery: "steer" })],
    ["DELETE", "/sessions/S1/inbox/R1%3A000000000007", ""],
  ])
})

test("an image of a message is read from the message's files route", async () => {
  const { client, seen } = socketClient()
  await client.sessions.file("S1", "R1:000000000007", 2)
  expect(seen.map((r) => [r.method, r.path, r.body])).toEqual([
    ["GET", "/sessions/S1/messages/R1%3A000000000007/files/2", ""],
  ])
})

test("keys to one shell go one request at a time, in the order typed; a refused batch doesn't stop the next", async () => {
  const dir = mkdtempSync("/tmp/oct-")
  onStop(() => rmSync(dir, { recursive: true, force: true }))
  const socket = path.join(dir, "o.sock")
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const { seen } = serve({
    unix: socket,
    // The recorder notes each request just before it asks for the answer.
    answer: async () => {
      if (seen.at(-1)!.body.includes('"a"')) {
        await held
        return Response.json({ error: "not_live", message: "the shell ended" }, { status: 409 })
      }
      return Response.json({ ok: true })
    },
  })
  const client = createOfficeClient({ socket })
  const typed = (iid: string) => seen.filter((r) => r.path.includes(`/${iid}/`)).map((r) => JSON.parse(r.body).data)
  const first = failure(client.sessions.keys("S1", "I1", { data: "a" }))
  const second = client.sessions.keys("S1", "I1", { data: "b" })
  // Another shell's keys don't wait for this one's.
  await client.sessions.keys("S1", "I2", { data: "c" })
  while (typed("I1").length < 1) await Bun.sleep(5)
  await Bun.sleep(50)
  expect([typed("I1"), typed("I2")]).toEqual([["a"], ["c"]])
  release()
  expect([(await first).status, (await first).code]).toEqual([409, "not_live"])
  expect(await second).toEqual({ ok: true })
  expect(typed("I1")).toEqual(["a", "b"])
})

test("people.inFolder answers [] for a folder no request can name, and sends a folder path whole", async () => {
  const { client, seen } = socketClient()
  for (const cwd of ["", ".", "..", "/a/../b", "../x"]) expect(await client.people.inFolder(cwd)).toEqual([])
  expect(seen).toEqual([])
  await client.people.inFolder("/Users/me/proj")
  expect(seen.map((r) => r.path)).toEqual(["/folders/%2FUsers%2Fme%2Fproj/people"])
})

test("runs.live with an id no path segment can carry ends closed with not_found, and sends nothing", async () => {
  const { client, seen } = socketClient()
  for (const bad of ["", ".", "..", "a/b", "../x"]) {
    const frames: RunLiveFrame[] = []
    client.runs.live(bad, (f) => frames.push(f))
    expect(frames).toEqual([]) // reported as runLive reports a failure: not from inside the call
    await Bun.sleep(0)
    expect(frames.length).toBe(1)
    const [f] = frames as [{ type: string; error?: any }]
    expect([f.type, f.error instanceof OfficeError, f.error?.status, f.error?.code, f.error?.message]).toEqual([
      "closed",
      true,
      404,
      "not_found",
      `no run ${bad}`,
    ])
  }
  // A stream closed or aborted before then reports nothing.
  const frames: RunLiveFrame[] = []
  client.runs.live("..", (f) => frames.push(f)).close()
  const abort = new AbortController()
  client.runs.live("..", (f) => frames.push(f), { signal: abort.signal })
  abort.abort()
  await Bun.sleep(0)
  expect(frames).toEqual([])
  expect(seen).toEqual([])
})

test("every client method is guarded, carries no path value, or is listed as unguarded", () => {
  const names: string[] = []
  const walk = (o: Record<string, unknown>, prefix: string) => {
    for (const [k, v] of Object.entries(o))
      if (typeof v === "function") names.push(prefix + k)
      else if (v && typeof v === "object") walk(v as Record<string, unknown>, `${prefix}${k}.`)
  }
  walk(createOfficeClient({ socket: "/nowhere" }), "")
  // runs.live reports through its handler, so it's tested on its own.
  const guarded = new Set([...GUARDED.map(([name]) => name.split(" ")[0]), "runs.live"])
  expect(names.filter((n) => !guarded.has(n) && !NO_PATH_SEGMENT.has(n) && !UNGUARDED.has(n))).toEqual([])
})

const BAD_TOKENS = ["act_abc\r\nX-Evil: 1", "act_a\nb", "act_a\0b", "act_é", "act_abc ", "act_abc\n"]

test("a token a header can't carry is bad_token, sent nowhere, and never in the error", async () => {
  const dir = mkdtempSync("/tmp/oct-")
  onStop(() => rmSync(dir, { recursive: true, force: true }))
  const socket = path.join(dir, "o.sock")
  const { seen } = serve({ unix: socket })
  for (const token of BAD_TOKENS) {
    const e = await failure(createOfficeClient({ socket, token }).whoami())
    expect(e).toBeInstanceOf(BadToken)
    expect(e).not.toBeInstanceOf(OfficeUnavailable)
    expect([e.status, e.code]).toEqual([0, "bad_token"])
    expect(e.message).toContain("opencorp login --force")
    for (const text of [e.message, String(e.cause), Bun.inspect(e)]) {
      expect(text).not.toContain(token)
      expect(text).not.toContain("act_")
    }
  }
  expect(seen).toEqual([])
})

test("a token a header can't carry fails the stream without the token in its error", async () => {
  const dir = mkdtempSync("/tmp/oct-")
  onStop(() => rmSync(dir, { recursive: true, force: true }))
  const socket = path.join(dir, "o.sock")
  const { seen } = serve({ unix: socket })
  const first = await new Promise<StreamEvent>((resolve) => {
    const sub = subscribe({ socket }, (e) => {
      sub.close()
      resolve(e)
    }, { token: "act_abc\r\nX-Evil: 1" })
  })
  const error = (first as { error?: any }).error
  expect(first.type).toBe("unreachable")
  expect(error).toBeInstanceOf(BadToken)
  expect([error.status, error.code]).toEqual([0, "bad_token"])
  // A refusal, not a network failure: retrying won't help.
  expect(failureKind(error)).not.toBe("network")
  expect(Bun.inspect(error)).not.toContain("act_")
  expect(seen).toEqual([])
})

test("a token a header can't carry reaches onStatus as an error saying to log in again, not as offline", async () => {
  const dir = mkdtempSync("/tmp/oct-")
  onStop(() => rmSync(dir, { recursive: true, force: true }))
  const socket = path.join(dir, "o.sock")
  const { seen: sent } = serve({ unix: socket })
  const seen: [OfficeStatus, string | undefined, unknown][] = []
  const state = emptyState()
  const sync = createOfficeSync({
    client: createOfficeClient({ socket, token: "act_abc " }),
    state: () => state,
    mutate: (f) => f(state),
    onStatus: (s, error, cause) => seen.push([s, error, cause]),
    stream: { minDelayMs: 10, maxDelayMs: 40, token: "act_abc " },
  })
  sync.start()
  onStop(sync.stop)
  while (!seen.length) await Bun.sleep(5)
  const [status, message, cause] = seen[0]
  expect(status).toBe("error")
  expect(cause).toBeInstanceOf(BadToken)
  expect(message).toContain("run `opencorp login --force`")
  expect(sent).toEqual([])
})

/** A unix socket server that reads a request, starts an answer and drops the connection. */
async function dropping() {
  const dir = mkdtempSync("/tmp/oct-")
  const socket = path.join(dir, "o.sock")
  const server = net.createServer((c) =>
    c.once("data", () => {
      c.write("HTTP/1.1 200 OK\r\nContent-Le")
      c.destroy()
    }),
  )
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  onStop(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return socket
}

test("a connection dropped before the answer is OfficeDropped; a write may have been applied", async () => {
  const socket = await dropping()
  const read = await failure(createOfficeClient({ socket }).whoami())
  expect(read).toBeInstanceOf(OfficeDropped)
  expect(read).toBeInstanceOf(OfficeUnavailable)
  expect(read.status).toBe(0)
  expect(read.message).toBe("GET /whoami: the office dropped the connection before answering")
  const write = await failure(createOfficeClient({ socket }).sessions.end("S1"))
  expect(write).toBeInstanceOf(OfficeDropped)
  expect(write.message).toBe(
    "POST /sessions/S1/end: the office dropped the connection before answering; the change may have been applied, so check before trying again",
  )
})

test("a connection reset, a broken pipe or Bun's ConnectionClosed is OfficeDropped", async () => {
  const real = globalThis.fetch
  try {
    for (const code of ["ECONNRESET", "EPIPE", "ConnectionClosed"]) {
      globalThis.fetch = (async () => {
        throw Object.assign(new Error("dropped"), { code })
      }) as unknown as typeof fetch
      const e = await failure(createOfficeClient({ socket: "/nowhere.sock" }).sessions.end("S1"))
      expect([code, e instanceof OfficeDropped]).toEqual([code, true])
    }
    globalThis.fetch = (async () => {
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" })
    }) as unknown as typeof fetch
    const e = await failure(createOfficeClient({ socket: "/nowhere.sock" }).sessions.end("S1"))
    expect(e).toBeInstanceOf(OfficeUnavailable)
    expect(e).not.toBeInstanceOf(OfficeDropped)
  } finally {
    globalThis.fetch = real
  }
})

test("a socket that can't be reached is OfficeUnavailable naming it, without guessing why", async () => {
  const dir = mkdtempSync("/tmp/oct-")
  onStop(() => rmSync(dir, { recursive: true, force: true }))
  const plain = path.join(dir, "plain")
  writeFileSync(plain, "")
  // A socket no server holds any more: moved aside while its server closes, so the file stays.
  const stale = path.join(dir, "stale.sock")
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(stale, resolve))
  renameSync(stale, `${stale}.x`)
  await new Promise<void>((resolve) => server.close(() => resolve()))
  renameSync(`${stale}.x`, stale)
  const sockets = [path.join(dir, "missing.sock"), plain, stale]
  // A live socket nobody may write to; root may write anyway.
  if (process.getuid?.() !== 0) {
    const locked = path.join(dir, "locked.sock")
    serve({ unix: locked })
    chmodSync(locked, 0)
    sockets.push(locked)
  }
  for (const socket of sockets) {
    const e = await failure(createOfficeClient({ socket }).whoami())
    expect(e).toBeInstanceOf(OfficeUnavailable)
    expect(e).not.toBeInstanceOf(OfficeDropped)
    expect(e.message).toBe(`can't connect to the office at ${socket}`)
  }
})
