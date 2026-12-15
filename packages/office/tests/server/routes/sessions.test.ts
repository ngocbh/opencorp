/** Session routes. */
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import {
  base64Size,
  type LiveEvent,
  MAX_ATTACHMENT_BYTES,
  MAX_IMAGE_BASE64,
  Message,
  MessagePage,
  OFFICE,
  Session,
  SopForm,
  ThreadInboxes,
} from "@opencorp/protocol"
import { z } from "zod"
import { newToken } from "../../../src/runtime/auth/tokens.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { Image } from "../../../src/runtime/sessions/attachments.ts"
import { MAX_BODY, PROMPT_MAX_BODY } from "../../../src/server/http.ts"
import { pageOf as cut, Transcript } from "../../../src/features/chat/transcript.ts"
import type { Office } from "../../../src/server/office.ts"
import type { SessionRecord } from "../../../src/runtime/store/store.ts"
import { register } from "../../../src/features/questions/extension.ts"
import * as fc from "../../../src/testing/fake_codex.ts"
import {
  breakConnection,
  fakeLlm,
  makeHarness,
  noWorkersLeft,
  status as chatStatus,
  UNQUEUED_CHAT_FLOW,
} from "../../features/chat/helpers.ts"
import {
  YES,
  allGone,
  makeCodex,
  openCard,
  picked,
  questionTurn,
  requestsValid,
  start,
  status,
  texts,
} from "../../features/codex/helpers.ts"
import { git, person, REVIEW_SOP, TASK_SOP } from "../../company/helpers.ts"
import { tempDir, unusableFolders, waitFor } from "../../helpers.ts"
import { session } from "../../runtime/store/helpers.ts"
import {
  addHuman,
  bearer,
  CEO,
  frames,
  giveDevice,
  makeOffice,
  parse,
  raw,
  type Reply,
  request,
  served,
  standInHarness,
  take,
  ULID,
  within,
} from "../helpers.ts"

setDefaultTimeout(60_000)
afterAll(allGone)
afterAll(noWorkersLeft)

/** POSTs `body` as JSON, or nothing when it is null. */
function post(sock: string, target: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  if (body === null) return request(sock, "POST", target, { headers })
  return request(sock, "POST", target, {
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
}

/** GETs `target`. */
function get(sock: string, target: string): Promise<Reply> {
  return request(sock, "GET", target)
}

/** The reply's error code. */
function errorOf(r: Reply): string {
  return (r.json() as { error: string }).error
}

/** The ids of the sessions in the reply. */
function ids(r: Reply): string[] {
  return (r.json() as { id: string }[]).map((s) => s.id)
}

/** Opens `target` with a `node:http` request; resolves with the response, whose data events stream. The request
 *  is destroyed when the test finishes. */
function openEvents(sock: string, target: string): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, path: target, agent: false }, (res) => {
      // The cleanup's destroy cuts an unfinished response, which then errors with nobody reading it.
      res.on("error", () => {})
      resolve(res)
    })
    onTestFinished(() => req.destroy())
    req.on("error", reject)
    req.end()
  })
}

/** Hires ava with a device and returns its token; from then on a tokenless request needs a token. */
function withToken(office: Office): string {
  addHuman(office.paths.company, "ava")
  const token = newToken()
  giveDevice(office.paths.company, "ava", "pc", token)
  return token
}

/** `pairs` as a query string, encoded. */
function query(pairs: [string, string][]): string {
  return "?" + new URLSearchParams(pairs)
}

test("list sessions filters and limits", async () => {
  const office = makeOffice()
  const a = office.store.createSession(session({ person: "minh" }))
  office.store.createSession(session({ person: "ngocbh" }))
  const b = office.store.createSession(session({ person: "minh" }))
  const { sock } = await served(office)
  expect(ids(await get(sock, "/sessions" + query([["person", "minh"]])))).toEqual([b.id, a.id])
  expect(ids(await get(sock, "/sessions" + query([["limit", "1"]])))).toHaveLength(1)
})

const STATUS_PARAMS: [string, [string, string][]][] = [
  ["repeated", [["status", "busy"], ["status", "idle"]]],
  ["comma separated", [["status", "busy, idle"]]],
]

test.each(STATUS_PARAMS)("list sessions filters by status repeated or comma separated [%s]", async (_case, params) => {
  const office = makeOffice()
  const busy = office.store.createSession(session({ status: "busy" }))
  const idle = office.store.createSession(session({ status: "idle" }))
  office.store.createSession(session({ status: "ended" }))
  const { sock } = await served(office)
  const r = await get(sock, "/sessions" + query(params))
  expect(r.status).toBe(200)
  expect(new Set(ids(r))).toEqual(new Set([busy.id, idle.id]))
})

test("list sessions filters by kind and folder", async () => {
  const office = makeOffice()
  const here = office.store.createSession(session({ cwd: "/w/app" }))
  office.store.createSession(session({ cwd: "/w/app", kind: "side" }))
  office.store.createSession(session({ cwd: "/w/other" }))
  const { sock } = await served(office)
  const r = await get(sock, "/sessions" + query([["kind", "main"], ["cwd", "/w/app"], ["limit", "500"]]))
  expect(r.status).toBe(200)
  expect(ids(r)).toEqual([here.id])
})

test("list sessions keeps only the threads whose result waits to be dismissed, when asked", async () => {
  const office = makeOffice()
  const sop = (over: Partial<SessionRecord>) =>
    office.store.createSession(session({ kind: "sop", sop: { name: "triage", inputs: {} }, ...over }))
  const waiting = sop({ status: "ended", result: "Done." })
  const failed = sop({ status: "failed", result: "Failed: no model." })
  sop({ status: "ended", result: "Done.", result_dismissed_at: "2026-10-19T10:00:00.000Z" })
  sop({ status: "busy" })
  office.store.createSession(session({ status: "ended" }))
  const { sock } = await served(office)
  const r = await get(sock, "/sessions" + query([["kind", "sop"], ["result", "undismissed"]]))
  expect(r.status).toBe(200)
  expect(new Set(ids(r))).toEqual(new Set([waiting.id, failed.id]))
  const bad = await get(sock, "/sessions" + query([["result", "dismissed"]]))
  expect(bad.status).toBe(422)
  expect(bad.json()).toEqual({ error: "invalid_body", message: "result must be undismissed" })
})

test("list sessions defaults to fifty", async () => {
  const office = makeOffice()
  for (let i = 0; i < 51; i++) office.store.createSession(session())
  const { sock } = await served(office)
  expect(ids(await get(sock, "/sessions"))).toHaveLength(50)
})

// "²".isdigit() is true, but neither Python's int() nor the route takes it.
test.each(["0", "501", "x", "²"])("bad limit is 422 [%s]", async (limit) => {
  const { sock } = await served(makeOffice())
  const r = await get(sock, "/sessions" + query([["limit", limit]]))
  expect(r.status).toBe(422)
  // The fixed text: it echoes nothing of the request.
  expect(r.json()).toEqual({ error: "invalid_body", message: "limit must be an integer from 1 to 500" })
})

test("get session", async () => {
  const office = makeOffice()
  const s = office.store.createSession(session())
  const { sock } = await served(office)
  const r = await get(sock, `/sessions/${s.id}`)
  expect(r.status).toBe(200)
  expect(r.json()).toEqual(s)
})

test("missing session is 404", async () => {
  // No harness: a missing session's 404 comes before the 501.
  const { sock } = await served(makeOffice())
  for (const target of [`/sessions/${ULID}`, `/sessions/${ULID}/messages`]) {
    const r = await get(sock, target)
    expect([r.status, errorOf(r)]).toEqual([404, "not_found"])
  }
})

/** Message `i` of session `sid`: a user message on even `i`, a reply on odd, by ids that sort as the office's. */
function numbered(sid: string, i: number): z.input<typeof Message> {
  const id = `${ULID}:${String(i).padStart(12, "0")}`
  const role = i % 2 === 0 ? "user" : "assistant"
  const parts = [{ id: `${id}:0`, type: "text" as const, text: `m${i}` }]
  return { id, session_id: sid, role, parts, created_at: "2026-11-23T10:00:00.000Z" }
}

/** An office with session `sid`, whose stand-in harness answers its messages from `list` (as the test changes it)
 *  and session `other`'s from `others`. */
async function pagedOffice(count: number) {
  const office = makeOffice()
  const sid = office.store.createSession(session()).id
  const other = office.store.createSession(session()).id
  const list = Array.from({ length: count }, (_, i) => numbered(sid, i))
  const others = [numbered(other, 0), numbered(other, 1)]
  office.harness = standInHarness({ messages: (id) => (id === sid ? list : id === other ? others : []) })
  const { sock } = await served(office)
  return { sock, sid, other, list }
}

/** A page of session `sid`'s messages read with `params`: its texts and its `next`. */
async function pageOf(sock: string, sid: string, params: [string, string][]) {
  const r = await get(sock, `/sessions/${sid}/messages` + query(params))
  expect(r.status).toBe(200)
  const page = MessagePage.parse(r.json())
  return { texts: page.messages.map((m) => (m.parts[0] as { text: string }).text), next: page.next }
}

test("a message page is the newest messages, oldest first, with the cursor of the older ones", async () => {
  const { sock, sid } = await pagedOffice(5)
  const page = await pageOf(sock, sid, [["limit", "2"]])
  expect(page.texts).toEqual(["m3", "m4"])
  expect(page.next).toEqual(expect.any(String))
})

test("older pages follow the cursor to the first message, whose page has no next", async () => {
  const { sock, sid } = await pagedOffice(5)
  const first = await pageOf(sock, sid, [["limit", "2"]])
  const second = await pageOf(sock, sid, [["limit", "2"], ["before", first.next!]])
  expect(second.texts).toEqual(["m1", "m2"])
  const last = await pageOf(sock, sid, [["limit", "2"], ["before", second.next!]])
  expect(last).toEqual({ texts: ["m0"], next: null })
})

test("a page that holds the whole transcript has no next, and an empty one is an empty page", async () => {
  const { sock, sid, list } = await pagedOffice(5)
  expect(await pageOf(sock, sid, [["limit", "5"]])).toEqual({ texts: ["m0", "m1", "m2", "m3", "m4"], next: null })
  list.length = 0
  expect(await pageOf(sock, sid, [["limit", "20"]])).toEqual({ texts: [], next: null })
})

test("a message that arrives between pages leaves the older pages as they were", async () => {
  const { sock, sid, list } = await pagedOffice(5)
  const first = await pageOf(sock, sid, [["limit", "2"]])
  list.push(numbered(sid, 5), numbered(sid, 6))
  expect(await pageOf(sock, sid, [["limit", "2"], ["before", first.next!]])).toMatchObject({ texts: ["m1", "m2"] })
  expect((await pageOf(sock, sid, [["limit", "2"]])).texts).toEqual(["m5", "m6"])
})

test("a cursor alone reads a page of up to fifty, and no paging param reads the whole list", async () => {
  const { sock, sid } = await pagedOffice(60)
  const first = await pageOf(sock, sid, [["limit", "1"]])
  const page = await pageOf(sock, sid, [["before", first.next!]])
  expect(page.texts).toHaveLength(50)
  expect(page.texts.at(-1)).toBe("m58")
  const whole = await get(sock, `/sessions/${sid}/messages`)
  expect(z.array(Message).parse(whole.json())).toHaveLength(60)
})

test("a harness that reads its own pages is asked for each, and the route makes their cursors", async () => {
  const office = makeOffice()
  const sid = office.store.createSession(session()).id
  const list = z.array(Message).parse(Array.from({ length: 5 }, (_, i) => numbered(sid, i)))
  const asked: [number, string | null][] = []
  office.harness = standInHarness({
    messages: () => Promise.reject(new Error("the whole list is not read")),
    messagesPage: async (_id, limit, before) => {
      asked.push([limit, before])
      return cut(list, limit, before)
    },
  })
  const { sock } = await served(office)
  const first = await pageOf(sock, sid, [["limit", "2"]])
  expect(first.texts).toEqual(["m3", "m4"])
  const older = await pageOf(sock, sid, [["limit", "3"], ["before", first.next!]])
  expect(older).toEqual({ texts: ["m0", "m1", "m2"], next: null })
  expect(asked).toEqual([[2, null], [3, list[3]!.id]])
  // A page the harness can't find the cursor's message for is a bad cursor.
  const gone = Buffer.from(JSON.stringify({ session: sid, id: `${ULID}:000000000099` })).toString("base64url")
  const r = await get(sock, `/sessions/${sid}/messages` + query([["limit", "2"], ["before", gone]]))
  expect([r.status, errorOf(r)]).toEqual([400, "bad_cursor"])
})

/** `value` as JSON in base64url, as a cursor's form. */
const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

const BAD_CURSORS: [string, (sid: string) => string][] = [
  ["empty", () => ""],
  ["not base64url", () => "not a cursor!"],
  ["not json", () => Buffer.from("{nope").toString("base64url")],
  ["not an object", () => encoded(["x"])],
  ["no id", (sid) => encoded({ session: sid })],
  ["an empty id", (sid) => encoded({ session: sid, id: "" })],
  ["a message the transcript lacks", (sid) => encoded({ session: sid, id: "sk-planted" })],
  ["too long", (sid) => encoded({ session: sid, id: "x".repeat(2000) })],
  ["a key no cursor has", (sid) => encoded({ session: sid, id: `${ULID}:000000000001`, more: 1 })],
  ["a session that isn't an id", () => encoded({ session: "sk-planted", id: `${ULID}:000000000001` })],
]

test.each(BAD_CURSORS)("a bad cursor is a 400 that echoes nothing [%s]", async (_case, cursor) => {
  const { sock, sid } = await pagedOffice(5)
  const before = cursor(sid)
  const r = await get(sock, `/sessions/${sid}/messages` + query([["limit", "2"], ["before", before]]))
  expect([r.status, errorOf(r)]).toEqual([400, "bad_cursor"])
  if (before !== "") expect(r.text).not.toContain(before)
  expect(r.text).not.toContain("sk-planted")
})

test("a cursor from another session is a 400", async () => {
  const { sock, sid, other } = await pagedOffice(5)
  const theirs = await pageOf(sock, other, [["limit", "1"]])
  const r = await get(sock, `/sessions/${sid}/messages` + query([["limit", "2"], ["before", theirs.next!]]))
  expect([r.status, errorOf(r)]).toEqual([400, "bad_cursor"])
  expect((r.json() as { message: string }).message).toContain("another session")
})

test.each(["0", "501", "x", "²", "", "1.5"])("a page limit out of bounds is 422 [%s]", async (limit) => {
  const { sock, sid } = await pagedOffice(5)
  const r = await get(sock, `/sessions/${sid}/messages` + query([["limit", limit]]))
  expect(r.status).toBe(422)
  expect(r.json()).toEqual({ error: "invalid_body", message: "limit must be an integer from 1 to 500" })
})

test("a page limit of one and of five hundred are pages", async () => {
  const { sock, sid } = await pagedOffice(5)
  expect((await pageOf(sock, sid, [["limit", "1"]])).texts).toEqual(["m4"])
  expect((await pageOf(sock, sid, [["limit", "500"]])).texts).toHaveLength(5)
})

test("a page of a missing session is 404", async () => {
  const { sock } = await pagedOffice(5)
  const r = await get(sock, `/sessions/${ULID}/messages` + query([["limit", "2"], ["before", "x"]]))
  expect([r.status, errorOf(r)]).toEqual([404, "not_found"])
})

test("messages are a live codex sessions current turn then empty", async () => {
  const h = await makeHarness(await fakeLlm(), { codex: true })
  const c = h.codex!
  const { sock } = await served(h.office)
  c.fake.script([fc.agentMessage("m1", "Hi")])
  const sid = await start(c, h.folder)
  await c.sessions.prompt(sid, "hello")
  await waitFor(() => texts(c, sid).join() === "Hi" && status(c, sid) === "idle")
  const r = await get(sock, `/sessions/${sid}/messages`)
  expect(r.status).toBe(200)
  expect(r.json()).toEqual(JSON.parse(JSON.stringify(z.array(Message).parse(c.sessions.currentTurn(sid)))))
  expect((r.json() as { role: string }[]).map((m) => m.role)).toEqual(["user", "assistant"])
  await c.sessions.end(sid)
  await waitFor(() => status(c, sid) === "ended")
  expect((await get(sock, `/sessions/${sid}/messages`)).json()).toEqual([])
})

const NEED_A_HARNESS: [string, string, unknown][] = [
  ["create", "/sessions", { person: "minh", cwd: "/w/app" }],
  ["prompt", `/sessions/${ULID}/prompt`, { text: "hi" }],
  ["steer", `/sessions/${ULID}/steer`, { text: "hi" }],
  ["interrupt", `/sessions/${ULID}/interrupt`, null],
  ["background cancel", `/sessions/${ULID}/background/cancel`, null],
  ["end", `/sessions/${ULID}/end`, null],
  ["continue", `/sessions/${ULID}/continue`, null],
  ["cost-cap", `/sessions/${ULID}/cost-cap`, { cost_cap_usd: 10 }],
  ["model", `/sessions/${ULID}/model`, { connection: "office", model: "stub" }],
  ["dismiss", `/sessions/${ULID}/result/dismiss`, null],
]

test.each(NEED_A_HARNESS)("session actions need a harness [%s]", async (_case, target, body) => {
  const office = makeOffice()
  const { sock } = await served(office)
  const r = await post(sock, target, body)
  expect([r.status, errorOf(r)]).toEqual([501, "not_implemented"])
})

test("continue answers with the new session opened by the caller", async () => {
  const office = makeOffice()
  const calls: [string, string | null][] = []
  office.harness = standInHarness({
    continueSession: async (id, { by = null } = {}) => {
      calls.push([id, by])
      return session({ harness: "codex", parent_session_id: id, opened_by: by })
    },
  })
  const token = withToken(office)
  const { sock } = await served(office, { tokens: true })
  const r = await post(sock, `/sessions/${ULID}/continue`, null, bearer(token))
  expect(r.status).toBe(200)
  expect((r.json() as { parent_session_id: string }).parent_session_id).toBe(ULID)
  expect(calls).toEqual([[ULID, "ava"]])
})

test("a refused continue is its api error", async () => {
  const office = makeOffice()
  office.harness = standInHarness({
    continueSession: async (id) => {
      throw new HarnessError(409, "live", `session ${id} is still open`)
    },
  })
  const { sock } = await served(office)
  const r = await post(sock, `/sessions/${ULID}/continue`, null)
  expect([r.status, errorOf(r)]).toEqual([409, "live"])
})

test("a codex session over the routes", async () => {
  const h = await makeHarness(await fakeLlm(), { codex: true })
  const c = h.codex!
  // Before served, so the office's start runs the cards' sweep.
  register(h.office)
  const { sock } = await served(h.office)
  c.fake.script([questionTurn()])
  const r = await post(sock, "/sessions", { person: "minh", cwd: h.folder, harness: "codex" })
  expect(r.status).toBe(200)
  const created = r.json() as { id: string }
  expect(created).toMatchObject({ person: "minh", harness: "codex", opened_by: CEO })
  const sid = created.id
  await waitFor(() => status(c, sid) === "idle", { what: "the Codex session to load" })
  const it = frames(await openEvents(sock, `/events?session=${sid}`))
  expect(await take(it, 1)).toEqual([["comment", null, "connected"]])
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "make a" })).json()).toEqual({ ok: true })
  const live = await within(
    (async () => {
      for (;;) {
        const step = await it.next()
        if (step.done) throw new Error("the stream ended")
        const [kind, , data] = step.value
        if (kind === "live" && ["part.updated", "part.delta"].includes((data as LiveEvent).type))
          return data as LiveEvent
      }
    })(),
  )
  expect(live.session_id).toBe(sid)
  const card = await openCard(c, sid)
  const answered = await post(sock, `/questions/${card.id}/answer`, { answer: YES, answer_kind: "text" })
  expect(answered.status).toBe(200)
  expect(answered.json()).toMatchObject({ status: "consumed", answered_by: CEO })
  await waitFor(() => JSON.stringify(c.fake.replies()[1]) === JSON.stringify(picked("Yes")), {
    what: "the reply",
  })
  await waitFor(() => status(c, sid) === "idle", { what: "the turn to end" })
  // Codex runs its own turns: the session has no run of the office's to leave calls in the background.
  for (const r of [await get(sock, `/sessions/${sid}/background`), await post(sock, `/sessions/${sid}/background/cancel`, null)])
    expect([r.status, errorOf(r)]).toEqual([422, "not_supported"])
  expect((await post(sock, `/sessions/${sid}/interrupt`, null)).json()).toEqual({ ok: true })
  expect((await post(sock, `/sessions/${sid}/end`, null)).json()).toEqual({ ok: true })
  await waitFor(() => status(c, sid) === "ended", { what: "the session to end" })
  const late = await post(sock, `/sessions/${sid}/prompt`, { text: "late" })
  expect([late.status, errorOf(late)]).toEqual([409, "not_live"])
  requestsValid(c.fake)
})

test("a codex prompt or steer a prompt check refuses is 422 and echoes nothing", async () => {
  const h = makeCodex()
  h.office.harness = h.sessions
  const { sock } = await served(h.office)
  h.hooks.promptCheck.push((_s, text) => (text === "nope" ? "not that" : null))
  h.fake.script([fc.agentMessage("m1", "Done")])
  const sid = await start(h, h.workspace)
  for (const action of ["prompt", "steer"]) {
    const r = await post(sock, `/sessions/${sid}/${action}`, { text: "nope" })
    expect([r.status, r.json()]).toEqual([422, { error: "refused", message: "not that" }])
    expect(r.text).not.toContain("nope")
  }
  expect((await post(sock, `/sessions/${sid}/steer`, { text: "Also Rome." })).json()).toEqual({ ok: true })
  const inputs = () => (h.fake.calls("turn/start") as { input: { text: string }[] }[]).map((c) => c.input[0]!.text)
  await waitFor(() => inputs().includes("Also Rome."), { what: "the steer's turn" })
  expect(inputs()).not.toContain("nope")
})

test("a cost cap or a model on a codex session is 422 not supported", async () => {
  const h = makeCodex()
  h.office.harness = h.sessions
  const { sock } = await served(h.office)
  h.fake.script([])
  const sid = await start(h, h.workspace)
  const bodies: [string, unknown][] = [
    ["cost-cap", { cost_cap_usd: 50 }],
    ["model", { connection: "office", model: "gpt-4o" }],
  ]
  for (const [action, body] of bodies) {
    const r = await post(sock, `/sessions/${sid}/${action}`, body)
    expect([r.status, errorOf(r)]).toEqual([422, "not_supported"])
    const missing = await post(sock, `/sessions/${ULID}/${action}`, body)
    expect([missing.status, errorOf(missing)]).toEqual([404, "not_found"])
  }
})

test("a codex session's mode can't be switched: codex runs under its employee's permission", async () => {
  const h = makeCodex()
  h.office.harness = h.sessions
  const { sock } = await served(h.office)
  h.fake.script([])
  const sid = await start(h, h.workspace)
  const r = await post(sock, `/sessions/${sid}/mode`, { mode: "ask" })
  expect([r.status, errorOf(r)]).toEqual([422, "not_supported"])
  expect(h.store.getSession(sid)!.mode).toBe("auto")
  const missing = await post(sock, `/sessions/${ULID}/mode`, { mode: "ask" })
  expect([missing.status, errorOf(missing)]).toEqual([404, "not_found"])
})

/** [label, target, raw JSON body, the 422's message]. */
const REFUSED_BODIES: [string, string, string, string][] = [
  [
    "unknown key",
    "/sessions",
    JSON.stringify({ person: "minh", cwd: "/w", "sk-sentinel-key": "sk-sentinel-value" }),
    "an extra field: isn't allowed",
  ],
  [
    "bad type",
    "/sessions",
    JSON.stringify({ person: "minh", cwd: { "sk-sentinel-key": 1 } }),
    "cwd: has the wrong type",
  ],
  ["empty text", `/sessions/${ULID}/prompt`, JSON.stringify({ text: "" }), "text: is too short"],
  ["blank prompt", `/sessions/${ULID}/prompt`, JSON.stringify({ text: "  " }), "text: isn't in the right format"],
  ["nul prompt", `/sessions/${ULID}/prompt`, JSON.stringify({ text: "\u0000" }), "text: isn't in the right format"],
  ["blank steer", `/sessions/${ULID}/steer`, JSON.stringify({ text: "  " }), "text: isn't in the right format"],
  ["nul steer", `/sessions/${ULID}/steer`, JSON.stringify({ text: "\u0000" }), "text: isn't in the right format"],
  ["empty model", "/sessions", JSON.stringify({ person: "minh", cwd: "/w", model: "" }), "model: is too short"],
  [
    "padded model",
    `/sessions/${ULID}/model`,
    JSON.stringify({ connection: "office", model: " sk-sentinel" }),
    "model: isn't in the right format",
  ],
  [
    "long model",
    "/sessions",
    JSON.stringify({ person: "minh", cwd: "/w", model: "sk-sentinel".repeat(30) }),
    "model: is too long",
  ],
  [
    "too deep",
    `/sessions/${ULID}/prompt`,
    '{"text":' + "[".repeat(65) + '"sk-sentinel"' + "]".repeat(65) + "}",
    "the body is nested too deeply",
  ],
]

test.each(REFUSED_BODIES)(
  "session bodies a schema refuses are 422 and echo nothing [%s]",
  async (_case, target, text, message) => {
    const office = makeOffice()
    const { sock } = await served(office)
    const r = await request(sock, "POST", target, { headers: { "content-type": "application/json" }, body: text })
    // The body is parsed before the harness is looked up, so no harness still gives 422.
    expect([r.status, r.json()]).toEqual([422, { error: "invalid_body", message }])
    expect(r.text).not.toContain("sk-sentinel")
  },
)

/** A head of `route` on a session declaring a body of `length` bytes; no body byte follows. */
const headOf = (route: string, length: number) =>
  `POST /sessions/${ULID}/${route} HTTP/1.1\r\nhost: office\r\ncontent-type: application/json\r\n` +
  `content-length: ${length}\r\n\r\n`

/** A prompt's head declaring a 2 MiB body. */
const BIG_HEAD = headOf("prompt", 2 * 1024 * 1024)

test("a chat's people switch its model, and anyone else is refused, changing nothing", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  const company = h.office.paths.company
  addHuman(company, "ava")
  const ava = newToken()
  const ceo = newToken()
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, CEO, "mac", ceo)
  const { sock } = await served(h.office, { tokens: true })
  const started = await post(sock, "/sessions", { person: "minh", cwd: h.folder }, bearer(ceo))
  expect(started.status).toBe(200)
  const sid = (started.json() as { id: string }).id
  await waitFor(() => h.store.getSession(sid)!.status === "idle", { what: "the first turn" })
  // ava is neither its opener nor the CEO.
  let r = await post(sock, `/sessions/${sid}/model`, { connection: "second", model: "stub-5" }, bearer(ava))
  expect([r.status, errorOf(r)]).toEqual([403, "not_your_chat"])
  expect([h.store.getSession(sid)!.connection, h.store.getSession(sid)!.model_by]).toEqual([OFFICE, null])
  r = await post(sock, `/sessions/${sid}/model`, { connection: "second", model: "stub-5" }, bearer(ceo))
  expect(r.status).toBe(200)
  const switched = r.json() as { connection: string; model: string | null; model_note: string | null; model_by: string }
  expect([switched.connection, switched.model, switched.model_note, switched.model_by]).toEqual(["second", "stub-5", null, CEO])
  r = await post(sock, `/sessions/${sid}/model`, { connection: "gone", model: "stub-5" }, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([422, "unknown_connection"])
  // Security: the refusal echoes nothing of the request.
  expect(r.text).not.toContain("gone")
  await fake.provider({ store: h.office.connections.store.path, name: "third", model: "stub-3" })
  breakConnection(h, "third", "connection 'third': yian won't take provider nope-provider")
  r = await post(sock, `/sessions/${sid}/model`, { connection: "third", model: "stub-5" }, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([409, "connection_unusable"])
  // Security: it names the connection, never its file or what the file holds.
  expect(r.text).not.toContain(h.office.paths.home)
  expect(r.text).not.toContain("nope-provider")
  const stored = h.store.getSession(sid)!
  expect([stored.connection, stored.model]).toEqual(["second", "stub-5"])
  expect((await post(sock, `/sessions/${sid}/end`, null, bearer(ceo))).json()).toEqual({ ok: true })
  await waitFor(() => h.store.getSession(sid)!.status === "ended", { what: "the end" })
})

test("the opener switches a chat's mode, and anyone else is refused", async () => {
  const h = await makeHarness(await fakeLlm())
  const company = h.office.paths.company
  addHuman(company, "ava")
  const ava = newToken()
  const ceo = newToken()
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, CEO, "mac", ceo)
  const { sock } = await served(h.office, { tokens: true })
  const started = await post(sock, "/sessions", { person: "minh", cwd: h.folder }, bearer(ceo))
  expect(started.status).toBe(200)
  const opened = started.json() as { id: string; mode: string; opened_by: string | null }
  const sid = opened.id
  expect([opened.mode, opened.opened_by]).toEqual(["auto", CEO])
  await waitFor(() => h.store.getSession(sid)!.status === "idle", { what: "the first turn" })
  let r = await post(sock, `/sessions/${sid}/mode`, { mode: "ask" }, bearer(ava))
  expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
  expect(h.store.getSession(sid)!.mode).toBe("auto")
  for (const mode of ["default", "ask", "dontAsk"] as const) {
    r = await post(sock, `/sessions/${sid}/mode`, { mode }, bearer(ceo))
    expect([r.status, (r.json() as { mode: string }).mode]).toEqual([200, mode])
    expect(h.store.getSession(sid)!.mode).toBe(mode)
  }
  r = await post(sock, `/sessions/${sid}/mode`, { mode: "yolo" }, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([422, "invalid_body"])
  r = await post(sock, `/sessions/${ULID}/mode`, { mode: "ask" }, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([404, "not_found"])
  expect((await post(sock, `/sessions/${sid}/end`, null, bearer(ceo))).json()).toEqual({ ok: true })
  await waitFor(() => h.store.getSession(sid)!.status === "ended", { what: "the end" })
  r = await post(sock, `/sessions/${sid}/mode`, { mode: "auto" }, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([409, "not_live"])
  expect(h.store.getSession(sid)!.mode).toBe("dontAsk")
})

test("session writes are refused before their body is read", async () => {
  const office = makeOffice()
  withToken(office)
  const { sock } = await served(office, { tokens: true })
  const got = await raw(sock, BIG_HEAD, { until: "close" })
  const res = parse(got.text)
  expect([res.status, JSON.parse(res.body).error]).toEqual([401, "unauthenticated"])
  expect(res.head.toLowerCase()).toContain("\r\nconnection: close")
  expect(got.closed).toBe(true)
})

test("the body cap holds on session routes: 1 MiB, and a message's text with 20 MiB of images as base64", async () => {
  const office = makeOffice()
  const { sock } = await served(office)
  const heads = [
    headOf("cost-cap", 2 * 1024 * 1024),
    ...["prompt", "steer", "queue"].map((route) => headOf(route, PROMPT_MAX_BODY + 1)),
  ]
  for (const head of heads) {
    const got = await raw(sock, head, { until: "close" })
    const res = parse(got.text)
    expect([res.status, JSON.parse(res.body).error]).toEqual([413, "body_too_large"])
    expect(res.head.toLowerCase()).toContain("\r\nconnection: close")
    expect(got.closed).toBe(true)
  }
  expect(PROMPT_MAX_BODY).toBe(4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3) + MAX_BODY)
})

/** A 1x1 PNG as base64. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

test("a message's images are checked and decoded before its session hears of them; text may be left out", async () => {
  const office = makeOffice()
  const heard: [string, string | null, unknown][] = []
  const hear = (action: string) => async (_id: string, text: string | null, options: { images?: readonly Image[] } = {}) => {
    heard.push([action, text, options.images?.map((i) => [i.mime, i.name, i.bytes.length])])
    return "turn"
  }
  office.harness = standInHarness({ prompt: hear("prompt"), steer: hear("steer"), queue: hear("queue") })
  const { sock } = await served(office)
  const png = { data: PNG, mime: "image/jpeg", name: "shot.png" }
  for (const action of ["prompt", "steer", "queue"]) {
    expect((await post(sock, `/sessions/${ULID}/${action}`, { text: "see", attachments: [png] })).json())
      .toEqual({ ok: true })
    expect((await post(sock, `/sessions/${ULID}/${action}`, { attachments: [png] })).json()).toEqual({ ok: true })
    const bad = await post(sock, `/sessions/${ULID}/${action}`, { text: "see", attachments: [png, { ...png, data: "AAAA" }] })
    expect([bad.status, errorOf(bad)]).toEqual([422, "invalid_body"])
    expect((bad.json() as { message: string }).message).toContain("attachment 2 (shot.png)")
  }
  const shot: [string, string | null, number][] = [["image/png", "shot.png", Buffer.from(PNG, "base64").length]]
  expect(heard).toEqual(["prompt", "steer", "queue"].flatMap((action) => [
    [action, "see", shot],
    [action, null, shot],
  ]))
})

test("a message's image over 2000 px reaches its session as the office's resizer shrank it", async () => {
  const shrunk = Buffer.from(PNG, "base64")
  const asked: number[] = []
  const office = makeOffice({
    resizer: {
      fit: async (bytes) => {
        asked.push(bytes.length)
        return { kind: "fitted", bytes: shrunk, mime: "image/png" }
      },
    },
  })
  const heard: unknown[] = []
  const hear = async (_id: string, _text: string | null, { images = [] }: { images?: readonly Image[] } = {}) => {
    heard.push(images.map((i) => [i.mime, i.name, Buffer.from(i.bytes).equals(shrunk)]))
    return "turn"
  }
  office.harness = standInHarness({ prompt: hear, steer: hear, queue: hear })
  const { sock } = await served(office)
  const wide = Buffer.from(PNG, "base64")
  wide.writeUInt32BE(3000, 16)
  wide.writeUInt32BE(2000, 20)
  const attachments = [{ data: wide.toString("base64"), mime: "image/png", name: "wide.png" }]
  for (const action of ["prompt", "steer", "queue"]) {
    expect((await post(sock, `/sessions/${ULID}/${action}`, { attachments })).json()).toEqual({ ok: true })
  }
  expect(asked).toEqual([wide.length, wide.length, wide.length])
  expect(heard).toEqual([0, 1, 2].map(() => [["image/png", "wide.png", true]]))
})

test("a message with 20 MiB of images and text up to 1 MiB is read whole", async () => {
  const office = makeOffice()
  let got: number[] = []
  office.harness = standInHarness({
    prompt: async (_id, _text, { images = [] } = {}) => {
      got = images.map((i) => i.bytes.length)
      return "turn"
    },
  })
  const { sock } = await served(office)
  const each = (MAX_IMAGE_BASE64 / 4) * 3
  const sizes = [...Array(5)].map(() => each).concat(MAX_ATTACHMENT_BYTES - 5 * each)
  const png = Buffer.from(PNG, "base64")
  const attachments = sizes.map((size) => {
    const bytes = Buffer.alloc(size)
    png.copy(bytes)
    return { data: bytes.toString("base64"), mime: "image/png" }
  })
  const text = "x".repeat(MAX_BODY - 1024)
  const body = JSON.stringify({ text, attachments })
  expect(Buffer.byteLength(body)).toBeGreaterThan(base64Size(MAX_ATTACHMENT_BYTES) + MAX_BODY - 2048)
  const r = await request(sock, "POST", `/sessions/${ULID}/prompt`, {
    headers: { "content-type": "application/json" },
    body,
  })
  expect(r.json()).toEqual({ ok: true })
  expect(got).toEqual(sizes)
})

test("an unexpected harness error is a 500 that logs its type only", async () => {
  const office = makeOffice()
  const lines: string[] = []
  office.harness = standInHarness({
    continueSession: async () => {
      throw new Error("sk-sentinel")
    },
  })
  const { sock } = await served(office, { log: (l) => lines.push(l) })
  const r = await post(sock, `/sessions/${ULID}/continue`, null)
  expect([r.status, errorOf(r)]).toEqual([500, "internal_error"])
  expect(lines.some((l) => l.includes("internal error on POST /sessions/:id/continue: Error"))).toBe(true)
  expect(lines.join("\n")).not.toContain("sk-sentinel")
  expect(r.text).not.toContain("sk-sentinel")
})

type Chat = Awaited<ReturnType<typeof makeHarness>>

/** Opens minh's chat in `h.folder` over the routes, with `headers`, and waits for its first turn; returns its id. */
async function open(h: Chat, sock: string, headers: Record<string, string> = {}): Promise<string> {
  const r = await post(sock, "/sessions", { person: "minh", cwd: h.folder }, headers)
  expect(r.status).toBe(200)
  const sid = (r.json() as { id: string }).id
  await waitFor(() => chatStatus(h, sid) === "idle", { what: "the first turn" })
  return sid
}

/** Session `sid`'s messages over the routes, each checked as a protocol `Message`. */
async function messagesOf(sock: string, sid: string, headers: Record<string, string> = {}) {
  const r = await request(sock, "GET", `/sessions/${sid}/messages`, { headers })
  expect(r.status).toBe(200)
  return z.array(Message).parse(r.json())
}

/** Each message's role, its text and its author. */
function said(messages: z.output<typeof Message>[]): [string, string, string | null | undefined][] {
  return messages.map((m) => [
    m.role,
    m.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
    m.author,
  ])
}

/** Waits until session `sid` has `n` messages and is idle. */
async function settled(h: Chat, sock: string, sid: string, n: number, headers: Record<string, string> = {}) {
  await waitFor(async () => (await messagesOf(sock, sid, headers)).length === n && chatStatus(h, sid) === "idle", {
    what: `${n} messages`,
  })
}

test("messages in order", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  fake.script({ content: "hello" }, { content: "ok" })
  const sid = await open(h, sock)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hi" })).json()).toEqual({ ok: true })
  await settled(h, sock, sid, 2)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "again" })).json()).toEqual({ ok: true })
  await settled(h, sock, sid, 4)
  const r = await get(sock, `/sessions/${sid}/messages`)
  const messages = z.array(Message).parse(r.json())
  expect(said(messages).map(([role, text]) => [role, text])).toEqual([
    ["user", "hi"],
    ["assistant", "hello"],
    ["user", "again"],
    ["assistant", "ok"],
  ])
  const ids = messages.map((m) => m.id)
  expect(ids).toEqual([...ids].sort())
  const runs = new Transcript(h.office.paths.runs).messages(sid, h.store.getSession(sid)!.run_ids)
  expect(r.json()).toEqual(JSON.parse(JSON.stringify(runs)))
})

test("a chat's transcript in pages is its whole list, and a turn after the first page leaves the cursor good", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  fake.script({ content: "hello" }, { content: "ok" }, { content: "bye" })
  const sid = await open(h, sock)
  for (const [text, n] of [["hi", 2], ["again", 4]] as const) {
    expect((await post(sock, `/sessions/${sid}/prompt`, { text })).json()).toEqual({ ok: true })
    await settled(h, sock, sid, n)
  }
  const page = (params: [string, string][]) =>
    get(sock, `/sessions/${sid}/messages` + query(params)).then((r) => MessagePage.parse(r.json()))
  const newest = await page([["limit", "3"]])
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "last" })).json()).toEqual({ ok: true })
  await settled(h, sock, sid, 6)
  const older = await page([["limit", "3"], ["before", newest.next!]])
  expect(older.next).toBeNull()
  const whole = await messagesOf(sock, sid)
  expect([...older.messages, ...newest.messages]).toEqual(whole.slice(0, 4))
  expect((await page([["limit", "2"]])).messages).toEqual(whole.slice(4))
})

test("messages of a log with a bad line show the messages before it", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  fake.script({ content: "hello" })
  const sid = await open(h, sock)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hi" })).json()).toEqual({ ok: true })
  await settled(h, sock, sid, 2)
  const runId = h.store.getSession(sid)!.run_ids.at(-1)!
  fs.appendFileSync(path.join(h.office.paths.runs, runId, "log.jsonl"), "not a record\n")
  const r = await get(sock, `/sessions/${sid}/messages`)
  expect(r.status).toBe(200)
  expect(said(z.array(Message).parse(r.json())).map(([role, text]) => [role, text])).toEqual([
    ["user", "hi"],
    ["assistant", "hello"],
  ])
})

test("messages of a log that can not be read are a 500 that names no path", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  fake.script({ content: "hello" })
  const sid = await open(h, sock)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hi" })).json()).toEqual({ ok: true })
  await settled(h, sock, sid, 2)
  const runId = h.store.getSession(sid)!.run_ids.at(-1)!
  // A folder where the log was: opening it works, reading it fails EISDIR.
  const log = path.join(h.office.paths.runs, runId, "log.jsonl")
  fs.renameSync(log, `${log}.moved`)
  fs.mkdirSync(log)
  const r = await get(sock, `/sessions/${sid}/messages`)
  expect(r.status).toBe(500)
  expect(r.json()).toEqual({ error: "internal_error", message: "internal error" })
  expect(r.text).not.toContain(runId)
})

test("a chat over the routes", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  fake.script({ content: "Hi there." })
  const r = await post(sock, "/sessions", { person: "minh", cwd: h.folder })
  expect(r.status).toBe(200)
  expect((r.json() as { person: string }).person).toBe("minh")
  const sid = (r.json() as { id: string }).id
  await waitFor(() => chatStatus(h, sid) === "idle", { what: "the first turn" })

  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hello" })).json()).toEqual({ ok: true })
  await settled(h, sock, sid, 2)
  expect(said(await messagesOf(sock, sid))).toEqual([
    ["user", "hello", CEO],
    ["assistant", "Hi there.", null],
  ])

  const low = await post(sock, `/sessions/${sid}/cost-cap`, { cost_cap_usd: 0 })
  expect([low.status, errorOf(low)]).toEqual([422, "cap_too_low"])
  const capped = await post(sock, `/sessions/${sid}/cost-cap`, { cost_cap_usd: 9 })
  expect((capped.json() as { cost_cap_usd: number }).cost_cap_usd).toBe(9)
  // The chat left nothing running in the background, so there is nothing to cancel.
  expect((await get(sock, `/sessions/${sid}/background`)).json()).toEqual({ calls: [] })
  expect((await post(sock, `/sessions/${sid}/background/cancel`, null)).json()).toEqual({ cancelled: 0 })
  expect((await post(sock, `/sessions/${sid}/interrupt`, null)).json()).toEqual({ ok: true })
  expect((await post(sock, `/sessions/${sid}/end`, null)).json()).toEqual({ ok: true })
  await waitFor(() => chatStatus(h, sid) === "ended", { what: "the session to end" })
  // An ended chat's run left nothing open: its list is empty, and a cancel is refused as Esc is.
  expect((await get(sock, `/sessions/${sid}/background`)).json()).toEqual({ calls: [] })
  const afterEnd = await post(sock, `/sessions/${sid}/background/cancel`, null)
  expect([afterEnd.status, errorOf(afterEnd)]).toEqual([409, "not_live"])
  const late = await post(sock, `/sessions/${sid}/prompt`, { text: "late" })
  expect([late.status, errorOf(late)]).toEqual([409, "not_live"])
})

test("a cap too low names the cost so far rounded up, never the cap asked for", async () => {
  const h = await makeHarness(await fakeLlm())
  const { sock } = await served(h.office)
  const sid = ((await post(sock, "/sessions", { person: "minh", cwd: h.folder })).json() as { id: string }).id
  await waitFor(() => chatStatus(h, sid) === "idle", { what: "the first turn" })
  const message = (r: Reply) => (r.json() as { message: string }).message
  h.store.updateSession(sid, { cost: 0.000525 })
  const low = await post(sock, `/sessions/${sid}/cost-cap`, { cost_cap_usd: 0.00051 })
  expect([low.status, errorOf(low)]).toEqual([422, "cap_too_low"])
  // A cap above the figure shown is above the cost.
  expect(message(low)).toContain("($0.0006)")
  expect(message(low)).not.toContain("0.00051")
  expect((await post(sock, `/sessions/${sid}/cost-cap`, { cost_cap_usd: 0.0007 })).status).toBe(200)
  h.store.updateSession(sid, { cost: 0.0051 })
  expect(message(await post(sock, `/sessions/${sid}/cost-cap`, { cost_cap_usd: 0.005 }))).toContain("($0.0051)")
  expect((await post(sock, `/sessions/${sid}/end`, null)).json()).toEqual({ ok: true })
  await waitFor(() => chatStatus(h, sid) === "ended", { what: "the session to end" })
})

test("only a chat's approver or its employee's manager raises its cost cap; anyone else is refused before anything else", async () => {
  const human = (handle: string) => ({ handle, name: handle.toUpperCase(), kind: "human", title: "R", manager: CEO })
  const h = await makeHarness(await fakeLlm(), {
    files: {
      "people/ava/person.yaml": human("ava"),
      "people/bo/person.yaml": human("bo"),
      "people/minh/person.yaml": person("minh", { manager: "ava" }),
    },
  })
  const company = h.office.paths.company
  const [ceo, ava, bo] = [newToken(), newToken(), newToken()]
  giveDevice(company, CEO, "mac", ceo)
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, "bo", "pc", bo)
  const { sock } = await served(h.office, { tokens: true })
  const sid = ((await post(sock, "/sessions", { person: "minh", cwd: h.folder }, bearer(ceo))).json() as { id: string }).id
  await waitFor(() => chatStatus(h, sid) === "idle", { what: "the first turn" })
  // A cap too low is bo's 403 too: the refusal comes first.
  for (const usd of [0, 9]) {
    const r = await post(sock, `/sessions/${sid}/cost-cap`, { cost_cap_usd: usd }, bearer(bo))
    expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
  }
  expect(h.store.getSession(sid)!.cost_cap_usd).toBeNull()
  // ava manages minh; the CEO opened the chat.
  for (const [token, usd] of [[ava, 7], [ceo, 8]] as const) {
    const r = await post(sock, `/sessions/${sid}/cost-cap`, { cost_cap_usd: usd }, bearer(token))
    expect([r.status, (r.json() as { cost_cap_usd: number }).cost_cap_usd]).toEqual([200, usd])
  }
  const missing = await post(sock, `/sessions/${ULID}/cost-cap`, { cost_cap_usd: 9 }, bearer(bo))
  expect([missing.status, errorOf(missing)]).toEqual([404, "not_found"])
  expect((await post(sock, `/sessions/${sid}/end`, null, bearer(ceo))).json()).toEqual({ ok: true })
  await waitFor(() => chatStatus(h, sid) === "ended", { what: "the session to end" })
})

test("a thread's person or the CEO stops it, kept as who did; anyone else is refused before anything else, and a chat only by its people", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Summed up.", hold: true })
  const h = await makeHarness(fake, {
    files: {
      "people/ava/person.yaml": { handle: "ava", name: "Ava", kind: "human", title: "R", manager: CEO },
      "people/bo/person.yaml": { handle: "bo", name: "Bo", kind: "human", title: "R", manager: CEO },
      "people/minh/summarize.yaml": TASK_SOP,
      // ava starts minh's thread outside a chat: minh reports to her.
      "people/minh/person.yaml": person("minh", { manager: "ava", sops: [{ flow: "summarize.yaml" }] }),
    },
  })
  const company = h.office.paths.company
  const [ceo, ava, bo] = [newToken(), newToken(), newToken()]
  giveDevice(company, CEO, "mac", ceo)
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, "bo", "pc", bo)
  const { sock } = await served(h.office, { tokens: true })
  const stop = (sid: string, token: string) => post(sock, `/sessions/${sid}/end`, null, bearer(token))
  const start = () => h.harness.startSop("summarize", { task: "Sum up." }, { by: "ava", handle: "minh", cwd: h.folder })
  const thread = await start()
  await waitFor(() => fake.requests().length > 0, { what: "the thread's model call" })
  // Bo is neither the thread's person nor the CEO.
  const refused = await stop(thread.id, bo)
  expect([refused.status, errorOf(refused), (refused.json() as { message: string }).message]).toEqual([
    403,
    "forbidden",
    `only @ava or @${CEO} may stop this thread`,
  ])
  expect(chatStatus(h, thread.id)).not.toBe("ended")
  // An ask thread too, whichever session it answers for.
  const ask = h.store.createSession(
    session({ person: "minh", cwd: h.folder, kind: "ask", opened_by: "ava", repo_commit: thread.repo_commit }),
  )
  const askRefused = await stop(ask.id, bo)
  expect([askRefused.status, errorOf(askRefused)]).toEqual([403, "forbidden"])
  // The CEO, the employee's approver, stops any thread of the employee's, ava's too.
  const ok = await stop(thread.id, ceo)
  expect(ok.status).toBe(200)
  await waitFor(() => chatStatus(h, thread.id) === "ended", { what: "the thread's stop" })
  expect(h.store.getSession(thread.id)!.ended_by).toBe(CEO)
  fake.release()
  // Its person stops it as well.
  fake.script({ content: "Summed up again.", hold: true })
  const again = await start()
  await waitFor(() => fake.requests().length > 1, { what: "the second thread's model call" })
  expect((await stop(again.id, ava)).status).toBe(200)
  await waitFor(() => chatStatus(h, again.id) === "ended", { what: "the second thread's stop" })
  expect(h.store.getSession(again.id)!.ended_by).toBe("ava")
  fake.release()
  // A chat is ended only by its people: ava neither opened it nor is the CEO.
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  const notHers = await stop(chat.id, ava)
  expect([notHers.status, errorOf(notHers)]).toEqual([403, "not_your_chat"])
  expect((await stop(chat.id, ceo)).status).toBe(200)
  await waitFor(() => chatStatus(h, chat.id) === "ended", { what: "the chat's end" })
})

test("only an SOP thread's people end or interrupt its Codex and Claude Code sessions, and only a chat's people a chat's", async () => {
  const office = makeOffice()
  const calls: string[] = []
  office.harness = standInHarness({
    end: async (id, options) => void calls.push(`end ${id} ${options?.by}`),
    interrupt: async (id, options) => void calls.push(`interrupt ${id} ${options?.by}`),
  })
  const ava = withToken(office)
  addHuman(office.paths.company, "bo")
  const [ceo, bo] = [newToken(), newToken()]
  giveDevice(office.paths.company, CEO, "mac", ceo)
  giveDevice(office.paths.company, "bo", "pc", bo)
  const head = await office.git.head()
  const { sock } = await served(office, { tokens: true })
  const { store } = office
  // A thread's sessions are opened by its person, as the thread was.
  const thread = store.createSession(session({ kind: "sop", opened_by: "ava", repo_commit: head }))
  const instrument = (of: string, harness: "codex" | "claude", opened_by: string) =>
    store.createSession(session({ kind: "instrument", harness, instrument_of: of, opened_by, repo_commit: head })).id
  const threads = [instrument(thread.id, "codex", "ava"), instrument(thread.id, "claude", "ava")]
  const chat = store.createSession(session({ opened_by: CEO, repo_commit: head }))
  const chats = [instrument(chat.id, "codex", CEO), instrument(chat.id, "claude", CEO)]
  const act = (action: string, sid: string, token: string) => post(sock, `/sessions/${sid}/${action}`, null, bearer(token))
  for (const action of ["interrupt", "end"]) {
    for (const sid of threads) {
      // Bo is neither the thread's person nor the CEO.
      const refused = await act(action, sid, bo)
      expect([action, refused.status, errorOf(refused)]).toEqual([action, 403, "forbidden"])
      expect((await act(action, sid, ava)).status).toBe(200)
      expect((await act(action, sid, ceo)).status).toBe(200)
    }
    // A chat's are its people's: ava neither opened it nor is the CEO.
    for (const sid of chats) {
      const refused = await act(action, sid, ava)
      expect([action, refused.status, errorOf(refused)]).toEqual([action, 403, "not_your_chat"])
      expect((await act(action, sid, ceo)).status).toBe(200)
    }
  }
  // The thread's own interrupt is its people's too.
  const refused = await act("interrupt", thread.id, bo)
  expect([refused.status, errorOf(refused)]).toEqual([403, "forbidden"])
  expect(calls).toEqual(
    ["interrupt", "end"].flatMap((action) => [
      ...threads.flatMap((sid) => [`${action} ${sid} ava`, `${action} ${sid} ${CEO}`]),
      ...chats.map((sid) => `${action} ${sid} ${CEO}`),
    ]),
  )
})

test("the CEO with a chat's and a thread's authority is the CEO at HEAD, not the one at the session's commit", async () => {
  const office = makeOffice()
  const calls: string[] = []
  office.harness = standInHarness({
    end: async (id, options) => void calls.push(`end ${id} ${options?.by}`),
    interrupt: async (id, options) => void calls.push(`interrupt ${id} ${options?.by}`),
  })
  const ava = withToken(office)
  addHuman(office.paths.company, "bo")
  const [ceo, bo] = [newToken(), newToken()]
  giveDevice(office.paths.company, CEO, "mac", ceo)
  giveDevice(office.paths.company, "bo", "pc", bo)
  // Both sessions are at the commit whose CEO is ngocbh.
  const before = await office.git.head()
  const chat = office.store.createSession(session({ opened_by: "ava", repo_commit: before }))
  const thread = office.store.createSession(session({ kind: "sop", opened_by: "ava", repo_commit: before }))
  // Bo becomes the CEO at HEAD.
  const company = path.join(office.paths.company, "company.yaml")
  fs.writeFileSync(company, fs.readFileSync(company, "utf8").replace(`ceo: ${CEO}`, "ceo: bo"))
  git(office.paths.company, "commit", "-qam", "bo is the CEO")
  expect(await office.git.head()).not.toBe(before)
  const { sock } = await served(office, { tokens: true })
  const act = (action: string, sid: string, token: string) => post(sock, `/sessions/${sid}/${action}`, null, bearer(token))
  for (const action of ["interrupt", "end"]) {
    // The CEO that was has no say any more.
    const chatRefused = await act(action, chat.id, ceo)
    expect([action, chatRefused.status, errorOf(chatRefused)]).toEqual([action, 403, "not_your_chat"])
    expect((chatRefused.json() as { message: string }).message).toContain("only @ava or @bo may")
    const threadRefused = await act(action, thread.id, ceo)
    expect([action, threadRefused.status, errorOf(threadRefused)]).toEqual([action, 403, "forbidden"])
    // The CEO now has, and the opener keeps it.
    for (const sid of [chat.id, thread.id]) expect((await act(action, sid, bo)).status).toBe(200)
    expect((await act(action, chat.id, ava)).status).toBe(200)
  }
  expect(calls).toEqual(
    ["interrupt", "end"].flatMap((action) => [`${action} ${chat.id} bo`, `${action} ${thread.id} bo`, `${action} ${chat.id} ava`]),
  )
})

test("only a chat's people, its opener and the CEO, press Esc on it or end it; anyone else, or no one, is refused first", async () => {
  const office = makeOffice()
  const calls: string[] = []
  office.harness = standInHarness({
    end: async (id, options) => void calls.push(`end ${id} ${options?.by}`),
    interrupt: async (id, options) => void calls.push(`interrupt ${id} ${options?.by}`),
  })
  const ava = withToken(office)
  addHuman(office.paths.company, "bo")
  const [ceo, bo] = [newToken(), newToken()]
  giveDevice(office.paths.company, CEO, "mac", ceo)
  giveDevice(office.paths.company, "bo", "pc", bo)
  const head = await office.git.head()
  const { sock } = await served(office, { tokens: true })
  const chat = office.store.createSession(session({ opened_by: "ava", repo_commit: head }))
  // Nobody opened this one: its people are the CEO alone.
  const nobodys = office.store.createSession(session({ opened_by: null, repo_commit: head }))
  const act = (action: string, sid: string, headers: Record<string, string>) =>
    post(sock, `/sessions/${sid}/${action}`, null, headers)
  for (const action of ["interrupt", "end"]) {
    // Its opener, and the CEO, the employee's approver.
    expect((await act(action, chat.id, bearer(ava))).status).toBe(200)
    expect((await act(action, chat.id, bearer(ceo))).status).toBe(200)
    expect((await act(action, nobodys.id, bearer(ceo))).status).toBe(200)
    // A third person, and ava on a chat she didn't open.
    for (const [sid, token] of [[chat.id, bo], [nobodys.id, ava]] as const) {
      const refused = await act(action, sid, bearer(token))
      expect([action, refused.status, errorOf(refused)]).toEqual([action, 403, "not_your_chat"])
    }
    // No acting person at all.
    const nobody = await act(action, chat.id, {})
    expect([action, nobody.status, errorOf(nobody)]).toEqual([action, 401, "unauthenticated"])
    // A session that doesn't exist goes on to the harness, whose 404 it is.
    expect((await act(action, ULID, bearer(bo))).status).toBe(200)
  }
  const refused = (await act("end", chat.id, bearer(bo))).json() as { message: string }
  expect(refused.message).toBe(`only @ava or @${CEO} may end this chat`)
  expect(calls).toEqual(
    ["interrupt", "end"].flatMap((action) => [
      `${action} ${chat.id} ava`,
      `${action} ${chat.id} ${CEO}`,
      `${action} ${nobodys.id} ${CEO}`,
      `${action} ${ULID} bo`,
    ]),
  )
})

test("only a chat's people read or cancel its background calls; anyone else, or no one, is refused first", async () => {
  const office = makeOffice()
  const calls: string[] = []
  office.harness = standInHarness({
    backgroundCalls: async (id) => {
      calls.push(`list ${id}`)
      return [{ handle: "R1:bg:1", label: "shell 1 cmd 2" }]
    },
    cancelBackground: async (id, options) => {
      calls.push(`cancel ${id} ${options.by}${options.handles ? ` ${options.handles.join(",")}` : ""}`)
      return { cancelled: 1 }
    },
  })
  const ava = withToken(office)
  addHuman(office.paths.company, "bo")
  const [ceo, bo] = [newToken(), newToken()]
  giveDevice(office.paths.company, CEO, "mac", ceo)
  giveDevice(office.paths.company, "bo", "pc", bo)
  const head = await office.git.head()
  const { sock } = await served(office, { tokens: true })
  const chat = office.store.createSession(session({ opened_by: "ava", repo_commit: head }))
  const list = (sid: string, headers: Record<string, string>) =>
    request(sock, "GET", `/sessions/${sid}/background`, { headers })
  const cancel = (sid: string, headers: Record<string, string>) =>
    post(sock, `/sessions/${sid}/background/cancel`, null, headers)
  for (const token of [ava, ceo]) {
    const listed = await list(chat.id, bearer(token))
    expect([listed.status, listed.json()]).toEqual([200, { calls: [{ handle: "R1:bg:1", label: "shell 1 cmd 2" }] }])
    const cancelled = await cancel(chat.id, bearer(token))
    expect([cancelled.status, cancelled.json()]).toEqual([200, { cancelled: 1 }])
  }
  for (const act of [list, cancel]) {
    // A third person, as Esc refuses them.
    const refused = await act(chat.id, bearer(bo))
    expect([refused.status, errorOf(refused)]).toEqual([403, "not_your_chat"])
    // No acting person at all.
    const nobody = await act(chat.id, {})
    expect([nobody.status, errorOf(nobody)]).toEqual([401, "unauthenticated"])
    // A session that doesn't exist goes on to the harness, whose 404 it is.
    expect((await act(ULID, bearer(bo))).status).toBe(200)
  }
  // The second press names the calls the first listed; a body that names none, or isn't a list, is refused.
  const named = await post(sock, `/sessions/${chat.id}/background/cancel`, { handles: ["R1:bg:1"] }, bearer(ava))
  expect([named.status, named.json()]).toEqual([200, { cancelled: 1 }])
  for (const body of [{ handles: [] }, { handles: "R1:bg:1" }, { all: true }]) {
    const bad = await post(sock, `/sessions/${chat.id}/background/cancel`, body, bearer(ava))
    expect([bad.status, errorOf(bad)]).toEqual([422, "invalid_body"])
  }
  expect(calls).toEqual([
    `list ${chat.id}`,
    `cancel ${chat.id} ava`,
    `list ${chat.id}`,
    `cancel ${chat.id} ${CEO}`,
    `list ${ULID}`,
    `cancel ${ULID} bo`,
    `cancel ${chat.id} ava R1:bg:1`,
  ])
})

test("an office whose sessions run no background calls answers their routes 422 not supported", async () => {
  const office = makeOffice()
  office.harness = standInHarness()
  const { sock } = await served(office)
  for (const r of [await get(sock, `/sessions/${ULID}/background`), await post(sock, `/sessions/${ULID}/background/cancel`, null)])
    expect([r.status, errorOf(r)]).toEqual([422, "not_supported"])
})

test("an SOP thread's person or the CEO dismisses its result; anyone else is refused before anything else", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Summed up." })
  const h = await makeHarness(fake, {
    files: {
      "people/ava/person.yaml": { handle: "ava", name: "Ava", kind: "human", title: "R", manager: CEO },
      "people/bo/person.yaml": { handle: "bo", name: "Bo", kind: "human", title: "R", manager: CEO },
      "people/minh/summarize.yaml": TASK_SOP,
      // ava starts minh's thread outside a chat: minh reports to her.
      "people/minh/person.yaml": person("minh", { manager: "ava", sops: [{ flow: "summarize.yaml" }] }),
    },
  })
  const company = h.office.paths.company
  const [ceo, ava, bo] = [newToken(), newToken(), newToken()]
  giveDevice(company, CEO, "mac", ceo)
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, "bo", "pc", bo)
  const { sock } = await served(h.office, { tokens: true })
  const thread = await h.harness.startSop("summarize", { task: "Sum up." }, { by: "ava", handle: "minh", cwd: h.folder })
  await waitFor(() => chatStatus(h, thread.id) === "ended", { what: "the thread's end" })
  const dismiss = (sid: string, token: string) => post(sock, `/sessions/${sid}/result/dismiss`, null, bearer(token))
  // Bo is neither the thread's person nor the CEO.
  const refused = await dismiss(thread.id, bo)
  expect([refused.status, errorOf(refused)]).toEqual([403, "forbidden"])
  expect(h.store.getSession(thread.id)!.result_dismissed_at).toBeNull()
  const ok = await dismiss(thread.id, ava)
  expect(ok.status).toBe(200)
  expect((ok.json() as { result: string; result_dismissed_at: string | null })).toMatchObject({ result: "Summed up." })
  expect(h.store.getSession(thread.id)!.result_dismissed_at).not.toBeNull()
  const missing = await dismiss(ULID, ava)
  expect([missing.status, errorOf(missing)]).toEqual([404, "not_found"])
  // A chat has no result to dismiss, even for its own person.
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  const notOne = await dismiss(chat.id, ceo)
  expect([notOne.status, errorOf(notOne)]).toEqual([422, "not_supported"])
  await h.harness.end(chat.id)
})

test("the people of the chat a thread was started from dismiss its result, and who did is kept; anyone else is refused", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Summed up." })
  const h = await makeHarness(fake, {
    files: {
      "people/ava/person.yaml": { handle: "ava", name: "Ava", kind: "human", title: "R", manager: CEO },
      "people/bo/person.yaml": { handle: "bo", name: "Bo", kind: "human", title: "R", manager: CEO },
      "people/minh/summarize.yaml": TASK_SOP,
      "people/minh/person.yaml": person("minh", { sops: [{ flow: "summarize.yaml" }] }),
    },
  })
  const company = h.office.paths.company
  const [ceo, ava, bo] = [newToken(), newToken(), newToken()]
  giveDevice(company, CEO, "mac", ceo)
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, "bo", "pc", bo)
  const { sock } = await served(h.office, { tokens: true })
  // Ava's chat, where the CEO starts a thread: it answers to the CEO, who isn't its approver.
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: "ava" })
  await waitFor(() => chatStatus(h, chat.id) === "idle", { what: "the chat at its turn" })
  const runId = h.store.getSession(chat.id)!.run_ids.at(-1)!
  const thread = await h.harness.startSop("summarize", { task: "Sum up." }, { session: chat.id, runId, typedBy: CEO })
  expect(thread.opened_by).toBe(CEO)
  await waitFor(() => chatStatus(h, thread.id) === "ended", { what: "the thread's end" })
  const dismiss = (token: string) => post(sock, `/sessions/${thread.id}/result/dismiss`, null, bearer(token))
  const refused = await dismiss(bo)
  expect([refused.status, errorOf(refused)]).toEqual([403, "not_your_chat"])
  expect(h.store.getSession(thread.id)!.result_dismissed_at).toBeNull()
  const nobody = await post(sock, `/sessions/${thread.id}/result/dismiss`, null)
  expect([nobody.status, errorOf(nobody)]).toEqual([401, "unauthenticated"])
  // Ava, the chat's opener, though the thread isn't hers.
  const ok = await dismiss(ava)
  expect(ok.status).toBe(200)
  expect(ok.json()).toMatchObject({ result_dismissed_by: "ava" })
  await h.harness.end(chat.id)
})

test("a person starts an SOP thread from a chat's newest run, typed there; the body is checked first, and a chat with no run, or an SOP the employee doesn't list, is refused", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Summed up." })
  const h = await makeHarness(fake, {
    files: {
      "people/ava/person.yaml": { handle: "ava", name: "Ava", kind: "human", title: "R", manager: CEO },
      "people/minh/summarize.yaml": TASK_SOP,
      "people/minh/person.yaml": person("minh", { sops: [{ flow: "summarize.yaml" }] }),
    },
  })
  const company = h.office.paths.company
  const [ceo, ava] = [newToken(), newToken()]
  giveDevice(company, CEO, "mac", ceo)
  giveDevice(company, "ava", "pc", ava)
  const { sock } = await served(h.office, { tokens: true })
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => chatStatus(h, chat.id) === "idle", { what: "the chat at its turn" })
  const start = (sid: string, body: unknown, token = ceo) => post(sock, `/sessions/${sid}/sops`, body, bearer(token))
  const bad = await start(chat.id, { inputs: {} })
  expect([bad.status, errorOf(bad)]).toEqual([422, "invalid_body"])
  const missing = await start(ULID, { sop: "summarize" })
  expect([missing.status, errorOf(missing)]).toEqual([404, "not_found"])
  const unlisted = await start(chat.id, { sop: "review", inputs: {} })
  expect([unlisted.status, errorOf(unlisted)]).toEqual([422, "unknown_sop"])
  // Ava isn't one of the chat's people: neither its opener nor the CEO.
  const notHers = await start(chat.id, { sop: "summarize", inputs: { task: "Sum up." } }, ava)
  expect([notHers.status, errorOf(notHers)]).toEqual([403, "not_your_chat"])
  expect(h.store.listSessions({ kind: "sop" })).toEqual([])
  // No token, as an employee's shell that reached the socket would send: no person to give a message as.
  const said = { role: "user", parts: [{ type: "text", text: "ship it" }] }
  const nobody = await post(sock, `/sessions/${chat.id}/sops`, { sop: "summarize", inputs: { task: "Sum up.", said } })
  expect([nobody.status, errorOf(nobody)]).toEqual([401, "unauthenticated"])
  // In ava's chat, the CEO is one of its people but not its approver: the thread answers to the CEO, and starts as a
  // new chat would.
  const hers = await h.harness.startSession("minh", h.folder, { openedBy: "ava" })
  await waitFor(() => chatStatus(h, hers.id) === "idle", { what: "ava's chat at its turn" })
  const r = await start(hers.id, { sop: "summarize", inputs: { task: "Sum up." } }, ceo)
  expect(r.status).toBe(200)
  const thread = r.json() as { id: string; kind: string; opened_by: string; started_from: unknown }
  const run = h.store.getSession(hers.id)!.run_ids.at(-1)
  expect([thread.kind, thread.opened_by]).toEqual(["sop", CEO])
  expect(thread.started_from).toEqual({ session_id: hers.id, run_id: run, node_id: null, trusted: false })
  await waitFor(() => chatStatus(h, thread.id) === "ended", { what: "the thread's end" })
  expect(h.store.getSession(thread.id)!.result).toBe("Summed up.")
  await h.harness.end(hers.id)
  // A chat stored with no run yet has nothing to start from.
  const fresh = h.store.createSession(session({ person: "minh", cwd: h.folder, status: "starting", run_ids: [] }))
  const early = await start(fresh.id, { sop: "summarize", inputs: { task: "Sum up." } })
  expect([early.status, errorOf(early)]).toEqual([409, "not_live"])
  await h.harness.end(chat.id)
})

/** An office whose minh lists a summary and a review and reports to ava, a person who isn't the CEO, beside bo, minh's
 *  peer; its socket takes tokens. */
async function sopOffice(fake: Awaited<ReturnType<typeof fakeLlm>>) {
  const h = await makeHarness(fake, {
    files: {
      "people/ava/person.yaml": { handle: "ava", name: "Ava", kind: "human", title: "R", manager: CEO },
      "people/bo/person.yaml": { handle: "bo", name: "Bo", kind: "human", title: "R", manager: "ava" },
      "people/minh/summarize.yaml": TASK_SOP,
      "people/minh/review.yaml": REVIEW_SOP,
      "people/minh/person.yaml": person("minh", {
        manager: "ava",
        sops: [{ flow: "summarize.yaml" }, { flow: "review.yaml" }],
      }),
    },
  })
  const company = h.office.paths.company
  const [ceo, ava, bo] = [newToken(), newToken(), newToken()]
  giveDevice(company, CEO, "mac", ceo)
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, "bo", "pc", bo)
  const { sock } = await served(h.office, { tokens: true })
  return { h, sock, ceo, ava, bo }
}

/** Who may start minh's SOPs, said when anyone else tries. */
const NOT_ALLOWED = "only the CEO or someone @minh reports to, directly or up the chain, may start @minh's SOPs"

/** GETs `target` as the person `token` names. */
function getAs(sock: string, target: string, token: string): Promise<Reply> {
  return request(sock, "GET", target, { headers: bearer(token) })
}

test("the SOPs a person may start come with their forms: outside a chat at HEAD, from a chat as its people only", async () => {
  const { h, sock, ceo, ava, bo } = await sopOffice(await fakeLlm())
  const home = await getAs(sock, "/people/minh/sops", ava)
  expect(home.status).toBe(200)
  expect((await getAs(sock, "/people/minh/sops", ceo)).json()).toEqual(home.json())
  // bo, minh's peer, is neither the CEO nor up minh's chain.
  const peer = await getAs(sock, "/people/minh/sops", bo)
  expect([peer.status, errorOf(peer), (peer.json() as { message: string }).message]).toEqual([
    403,
    "not_allowed",
    NOT_ALLOWED,
  ])
  const forms = z.array(SopForm).parse(home.json())
  expect(forms.map((form) => form.name)).toEqual(["summarize", "review"])
  expect(forms[0]!.inputs).toEqual({
    additionalProperties: false,
    properties: { task: { title: "Task", type: "string" } },
    required: ["task"],
    type: "object",
  })
  expect(Object.keys(forms[1]!.inputs.properties as object)).toEqual(["change"])
  // Only an employee's: a person has none, and nobody isn't asked.
  const human = await getAs(sock, "/people/ava/sops", ceo)
  expect([human.status, errorOf(human)]).toEqual([422, "not_an_agent"])
  const nobody = await get(sock, "/people/minh/sops")
  expect([nobody.status, errorOf(nobody)]).toEqual([401, "unauthenticated"])
  // From a chat: its people read the forms /sop would start; anyone else is refused, as their start would be.
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => chatStatus(h, chat.id) === "idle", { what: "the chat at its turn" })
  const mine = await getAs(sock, `/sessions/${chat.id}/sops`, ceo)
  expect(z.array(SopForm).parse(mine.json())).toEqual(forms)
  const notHers = await getAs(sock, `/sessions/${chat.id}/sops`, ava)
  expect([notHers.status, errorOf(notHers)]).toEqual([403, "not_your_chat"])
  const missing = await getAs(sock, `/sessions/${ULID}/sops`, ceo)
  expect([missing.status, errorOf(missing)]).toEqual([404, "not_found"])
  await h.harness.end(chat.id)
})

test("in a chat too, only the CEO or a person up the employee's chain reads its SOPs' forms and starts one; anyone else 403 not_allowed", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Summed up." })
  const { h, sock, ceo, ava, bo } = await sopOffice(fake)
  const chatOf = async (by: string) => {
    const chat = await h.harness.startSession("minh", h.folder, { openedBy: by })
    await waitFor(() => chatStatus(h, chat.id) === "idle", { what: "the chat at its turn" })
    return chat
  }
  const start = (sid: string, token: string) =>
    post(sock, `/sessions/${sid}/sops`, { sop: "summarize", inputs: { task: "Sum up." } }, bearer(token))
  // bo, minh's peer, chats with minh but neither reads the forms nor starts one there.
  const bos = await chatOf("bo")
  for (const refused of [await getAs(sock, `/sessions/${bos.id}/sops`, bo), await start(bos.id, bo)]) {
    expect([refused.status, errorOf(refused), (refused.json() as { message: string }).message]).toEqual([
      403,
      "not_allowed",
      NOT_ALLOWED,
    ])
  }
  expect(h.store.listSessions({ kind: "sop" })).toEqual([])
  // The CEO, one of bo's chat's people, reads them there; ava, minh's manager, starts one in her own chat.
  expect((await getAs(sock, `/sessions/${bos.id}/sops`, ceo)).status).toBe(200)
  const avas = await chatOf("ava")
  const r = await start(avas.id, ava)
  expect(r.status).toBe(200)
  const thread = Session.parse(r.json())
  expect([thread.opened_by, thread.started_from?.session_id]).toEqual(["ava", avas.id])
  await waitFor(() => chatStatus(h, thread.id) === "ended", { what: "the thread's end" })
  for (const chat of [bos, avas]) await h.harness.end(chat.id)
})

test("a person starts an SOP thread outside a chat in a folder; its inputs are checked first, and it answers to them", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Summed up." })
  const { h, sock, ceo, ava, bo } = await sopOffice(fake)
  const start = (body: unknown, token = ava) => post(sock, "/people/minh/sops", body, bearer(token))
  const bad = await start({ sop: "summarize", inputs: { task: "Sum up." } })
  expect([bad.status, errorOf(bad)]).toEqual([422, "invalid_body"])
  const noMode = await start({ sop: "summarize", inputs: { task: "Sum up." }, cwd: h.folder, mode: "yolo" })
  expect([noMode.status, errorOf(noMode), (noMode.json() as { message: string }).message]).toEqual([
    422,
    "invalid_body",
    "mode: isn't an allowed value",
  ])
  // bo, minh's peer, is refused before the folder or the inputs are looked at.
  const peer = await start({ sop: "summarize", inputs: { task: 5 }, cwd: "/" }, bo)
  expect([peer.status, errorOf(peer), (peer.json() as { message: string }).message]).toEqual([
    403,
    "not_allowed",
    NOT_ALLOWED,
  ])
  // No token, as an employee's shell that reached the socket would send: no person to give a message as.
  const said = { role: "user", parts: [{ type: "text", text: "ship it" }] }
  const body = { sop: "summarize", inputs: { task: "Sum up.", said }, cwd: h.folder }
  const nobody = await post(sock, "/people/minh/sops", body)
  expect([nobody.status, errorOf(nobody)]).toEqual([401, "unauthenticated"])
  const wrong = await start({ sop: "summarize", inputs: { task: 5 }, cwd: h.folder })
  expect([wrong.status, errorOf(wrong)]).toEqual([422, "invalid_inputs"])
  expect((wrong.json() as { message: string }).message).toBe(
    "the SOP summarize's inputs don't fit: input 'task': 5 does not match declared type str",
  )
  const root = await start({ sop: "summarize", inputs: { task: "Sum up." }, cwd: "/" })
  expect([root.status, errorOf(root)]).toEqual([422, "unsafe_workspace"])
  expect(h.store.listSessions({ kind: "sop" })).toEqual([])
  const r = await start({ sop: "summarize", inputs: { task: "Sum up." }, cwd: h.folder })
  expect(r.status).toBe(200)
  const thread = Session.parse(r.json())
  expect([thread.kind, thread.opened_by, thread.mode, thread.started_from]).toEqual(["sop", "ava", "auto", null])
  expect(thread.cwd).toBe(fs.realpathSync(h.folder))
  await waitFor(() => chatStatus(h, thread.id) === "ended", { what: "the thread's end" })
  expect(h.store.getSession(thread.id)!.result).toBe("Summed up.")
  // The CEO starts one in the mode they pick.
  fake.script({ content: "Summed up again." })
  const picked = await start({ sop: "summarize", inputs: { task: "Sum up." }, cwd: h.folder, mode: "default" }, ceo)
  expect(picked.status).toBe(200)
  const strict = Session.parse(picked.json())
  expect([strict.opened_by, strict.mode, h.store.getSession(strict.id)!.mode]).toEqual([CEO, "default", "default"])
  await waitFor(() => chatStatus(h, strict.id) === "ended", { what: "the thread's end" })
})

test("an SOP thread's inboxes: which take text, which take values of what schema, and which is its message inbox", async () => {
  const { h, sock, ceo } = await sopOffice(await fakeLlm())
  const review = await h.harness.startSop("review", { change: "PR 1" }, { by: CEO, handle: "minh", cwd: h.folder })
  const r = await getAs(sock, `/sessions/${review.id}/inboxes`, ceo)
  expect(r.status).toBe(200)
  expect(ThreadInboxes.parse(r.json())).toEqual({
    message: "messages",
    inboxes: [
      { name: "messages", takes: "text", items: null },
      {
        name: "verdicts",
        takes: "value",
        items: {
          additionalProperties: false,
          properties: { approve: { title: "Approve", type: "boolean" }, note: { title: "Note", type: "string" } },
          required: ["approve", "note"],
          title: "verdicts",
          type: "object",
        },
      },
    ],
  })
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  const notThread = await getAs(sock, `/sessions/${chat.id}/inboxes`, ceo)
  expect([notThread.status, errorOf(notThread)]).toEqual([422, "not_supported"])
  const missing = await getAs(sock, `/sessions/${ULID}/inboxes`, ceo)
  expect([missing.status, errorOf(missing)]).toEqual([404, "not_found"])
  for (const s of [review, chat]) await h.harness.end(s.id).catch(() => {})
})

test("a chat starts on the requested connection and model", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const { sock } = await served(h.office)
  const r = await post(sock, "/sessions", { person: "minh", cwd: h.folder, connection: "second", model: "stub-5" })
  expect(r.status).toBe(200)
  const created = r.json() as { id: string; connection: string; model: string; model_note: string | null }
  expect([created.connection, created.model, created.model_note]).toEqual(["second", "stub-5", null])
  await waitFor(() => chatStatus(h, created.id) === "idle", { what: "the first turn" })
  expect((await post(sock, `/sessions/${created.id}/end`, null)).json()).toEqual({ ok: true })
  await waitFor(() => chatStatus(h, created.id) === "ended", { what: "the session to end" })
})

test("a chat is credited to the verified person", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const company = h.office.paths.company
  addHuman(company, "ava")
  const ava = newToken()
  const ceo = newToken()
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, CEO, "mac", ceo)
  const { sock } = await served(h.office, { tokens: true })
  fake.script({ content: "Hi Ava." }, { content: "Hi Ngoc." })
  const r = await post(sock, "/sessions", { person: "minh", cwd: h.folder }, bearer(ava))
  expect(r.status).toBe(200)
  const created = r.json() as { id: string; opened_by: string; work_item_id: string }
  expect(created.opened_by).toBe("ava")
  expect(h.store.getWorkItem(created.work_item_id)!.requester).toBe("ava")
  const sid = created.id
  await waitFor(() => chatStatus(h, sid) === "idle", { what: "the first turn" })
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hello" }, bearer(ava))).status).toBe(200)
  await settled(h, sock, sid, 2, bearer(ceo))
  // Someone else in the same chat is credited as themselves; a steer with no reply running is a prompt.
  expect((await post(sock, `/sessions/${sid}/steer`, { text: "hi too" }, bearer(ceo))).status).toBe(200)
  await settled(h, sock, sid, 4, bearer(ceo))
  const users = said(await messagesOf(sock, sid, bearer(ceo))).filter(([role]) => role === "user")
  expect(users.map(([, text, author]) => [text, author])).toEqual([
    ["hello", "ava"],
    ["hi too", CEO],
  ])
  const system = (fake.requests()[0]!.messages as { content: string }[])[0]!.content
  expect(system).toContain("You're talking with Ava (@ava), your peer.")
})

test("end is ending at once and a second end is a no op", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  fake.script({ content: "Working", hold: 30 }, { content: "never" })
  const sid = await open(h, sock)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hi" })).json()).toEqual({ ok: true })
  await fake.waitForRequests(1, 30_000)

  expect((await post(sock, `/sessions/${sid}/end`, null)).json()).toEqual({ ok: true })
  expect(chatStatus(h, sid)).toBe("ending")
  expect((await post(sock, `/sessions/${sid}/end`, null)).json()).toEqual({ ok: true })
  for (const action of ["prompt", "steer"]) {
    const r = await post(sock, `/sessions/${sid}/${action}`, { text: "more" })
    expect([r.status, errorOf(r)]).toEqual([409, "ending"])
  }
  fake.release()
  await waitFor(() => chatStatus(h, sid) === "ended", { what: "the session to end" })
  for (const action of ["interrupt", "end"]) {
    const r = await post(sock, `/sessions/${sid}/${action}`, null)
    expect([r.status, errorOf(r)]).toEqual([409, "not_live"])
  }
})

test("a steer reaches a running reply and a prompt check can refuse", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  h.hooks.promptCheck.push((_s, text) => (text === "nope" ? "not that" : null))
  fake.script({ content: "Working", hold: 30 }, { content: "Done." })
  const sid = await open(h, sock)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hi" })).json()).toEqual({ ok: true })
  await fake.waitForRequests(1, 30_000)

  for (const action of ["prompt", "steer"]) {
    const r = await post(sock, `/sessions/${sid}/${action}`, { text: "nope" })
    expect([r.status, r.json()]).toEqual([422, { error: "refused", message: "not that" }])
    expect(r.text).not.toContain("nope")
  }
  expect((await post(sock, `/sessions/${sid}/steer`, { text: "Also Rome." })).json()).toEqual({ ok: true })
  fake.release()
  const requests = await fake.waitForRequests(2, 30_000)
  expect(JSON.stringify(requests[1]!.messages)).toContain("Also Rome.")
  expect(JSON.stringify(fake.requests())).not.toContain("nope")
})

/** Sends `body` as JSON with `method` (PATCH or DELETE), or no body when it is null. */
function send(sock: string, method: string, target: string, body: unknown, headers: Record<string, string> = {}) {
  if (body === null) return request(sock, method, target, { headers })
  return request(sock, method, target, {
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
}

/** The route of message `id` waiting in session `sid`'s inbox or queue. */
const inbox = (sid: string, id: string) => `/sessions/${sid}/inbox/${encodeURIComponent(id)}`

test("a queued message waits for the next turn, and its approver steers it now, queues it again or takes it back", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const company = h.office.paths.company
  addHuman(company, "ava")
  const [ava, ceo] = [newToken(), newToken()]
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, CEO, "mac", ceo)
  const { sock } = await served(h.office, { tokens: true })
  fake.script({ content: "Working", hold: 30 }, { content: "Done." })
  const sid = await open(h, sock, bearer(ceo))
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hi" }, bearer(ceo))).json()).toEqual({ ok: true })
  await fake.waitForRequests(1, 30_000)
  const users = async () =>
    (await messagesOf(sock, sid, bearer(ceo)))
      .filter((m) => m.role === "user")
      .map((m) => ({ id: m.id, text: (m.parts[0] as { text: string }).text, unread: m.unread, queued: m.queued }))
  const find = async (text: string) => (await users()).find((m) => m.text === text)!
  for (const [text, by] of [["later", ceo], ["also Rome", ceo], ["from ava", ava]] as const) {
    const route = text === "later" ? "queue" : "steer"
    expect((await post(sock, `/sessions/${sid}/${route}`, { text }, bearer(by))).json()).toEqual({ ok: true })
  }
  const queued = await find("later")
  expect(queued).toMatchObject({ unread: true, queued: true })
  expect(await find("also Rome")).toMatchObject({ unread: true, queued: false })
  // Only the approver moves or takes back a message, and only their own.
  let r = await send(sock, "PATCH", inbox(sid, queued.id), { delivery: "steer" }, bearer(ava))
  expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
  r = await send(sock, "DELETE", inbox(sid, queued.id), null, bearer(ava))
  expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
  r = await send(sock, "DELETE", inbox(sid, (await find("from ava")).id), null, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([404, "not_found"])
  const [run] = queued.id.split(":")
  for (const id of [`${run}:000000999999`, `${ULID}:000000000001`, "nonsense"]) {
    r = await send(sock, "DELETE", inbox(sid, id), null, bearer(ceo))
    expect([r.status, errorOf(r)]).toEqual([404, "not_found"])
  }
  r = await send(sock, "PATCH", inbox(sid, queued.id), { delivery: "sideways" }, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([422, "invalid_body"])
  // Steer now: it leaves the queue for the inbox, under a new id.
  const MOVED = { moved: true, why: null, text: null }
  r = await send(sock, "PATCH", inbox(sid, queued.id), { delivery: "steer" }, bearer(ceo))
  expect([r.status, r.json()]).toEqual([200, MOVED])
  const steered = await find("later")
  expect(steered).toMatchObject({ unread: true, queued: false })
  expect(steered.id).not.toBe(queued.id)
  // The old id was taken back: it is moved no more, even to where it went.
  r = await send(sock, "DELETE", inbox(sid, queued.id), null, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([409, "already_withdrawn"])
  r = await send(sock, "PATCH", inbox(sid, queued.id), { delivery: "steer" }, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([409, "already_withdrawn"])
  // A message already where it goes stays.
  r = await send(sock, "PATCH", inbox(sid, steered.id), { delivery: "steer" }, bearer(ceo))
  expect([r.status, r.json(), (await find("later")).id]).toEqual([200, MOVED, steered.id])
  // Back to the queue, then taken back.
  r = await send(sock, "PATCH", inbox(sid, steered.id), { delivery: "queue" }, bearer(ceo))
  expect([r.status, r.json()]).toEqual([200, MOVED])
  const again = await find("later")
  expect(again).toMatchObject({ unread: true, queued: true })
  r = await send(sock, "DELETE", inbox(sid, again.id), null, bearer(ceo))
  expect([r.status, r.json()]).toEqual([200, { ok: true }])
  expect((await users()).map((m) => m.text)).toEqual(["hi", "also Rome", "from ava"])
  fake.release()
  // The steers the reply never read are the next turn's; a message read can't be taken back or moved.
  await waitFor(async () => (await users()).every((m) => !m.unread), { what: "the steers read" })
  expect(JSON.stringify(fake.requests())).not.toContain("later")
  const rome = await find("also Rome")
  // Read already: refused, even where it is.
  const late = [["DELETE", null], ["PATCH", { delivery: "queue" }], ["PATCH", { delivery: "steer" }]] as const
  for (const [method, body] of late) {
    r = await send(sock, method, inbox(sid, rome.id), body, bearer(ceo))
    expect([r.status, errorOf(r)]).toEqual([409, "already_read"])
  }
  expect((await post(sock, `/sessions/${sid}/end`, null, bearer(ceo))).json()).toEqual({ ok: true })
  await waitFor(() => h.store.getSession(sid)!.status === "ended", { what: "the end" })
  r = await send(sock, "DELETE", inbox(sid, rome.id), null, bearer(ceo))
  expect([r.status, errorOf(r)]).toEqual([409, "not_live"])
})

test("a message's sender reads back its images, unread, taken back or read; no one else does, nor a part it hasn't, nor a file gone", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const company = h.office.paths.company
  addHuman(company, "ava")
  const [ava, ceo] = [newToken(), newToken()]
  giveDevice(company, "ava", "pc", ava)
  giveDevice(company, CEO, "mac", ceo)
  const { sock } = await served(h.office, { tokens: true })
  fake.script({ content: "Working", hold: 30 }, { content: "Seen." })
  const sid = await open(h, sock, bearer(ceo))
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hi" }, bearer(ceo))).json()).toEqual({ ok: true })
  await fake.waitForRequests(1, 30_000)
  const png = { data: PNG, mime: "image/png", name: "shot.png" }
  const gif = { data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", mime: "image/gif", name: null }
  const sends = [
    ["steer", "look", [png, gif], ceo],
    ["queue", "later", [gif], ceo],
    ["steer", "from ava", [png], ava],
  ] as const
  for (const [route, text, attachments, by] of sends) {
    const r = await post(sock, `/sessions/${sid}/${route}`, { text, attachments }, bearer(by))
    expect([route, text, r.json()]).toEqual([route, text, { ok: true }])
  }
  const users = (await messagesOf(sock, sid, bearer(ceo))).filter((m) => m.role === "user")
  const find = (text: string) => users.find((m) => (m.parts[0] as { text?: string }).text === text)!
  const [look, later, fromAva] = [find("look"), find("later"), find("from ava")]
  const file = (id: string, k: string, token: string) =>
    request(sock, "GET", `/sessions/${sid}/messages/${encodeURIComponent(id)}/files/${k}`, { headers: bearer(token) })
  const read = async (id: string, k: string, token = ceo) => {
    const r = await file(id, k, token)
    return r.status === 200 ? r.json() : [r.status, errorOf(r)]
  }
  expect(await read(look.id, "1")).toEqual(png)
  expect(await read(look.id, "2")).toEqual(gif)
  expect(await read(fromAva.id, "1", ava)).toEqual(png)
  // Only the sender: anyone else is told there is no such message.
  expect(await read(fromAva.id, "1")).toEqual([404, "not_found"])
  expect(await read(look.id, "1", ava)).toEqual([404, "not_found"])
  for (const k of ["0", "3", "x"]) expect(await read(look.id, k)).toEqual([404, "not_found"])
  const [run] = look.id.split(":")
  for (const id of [`${run}:000000999999`, `${ULID}:000000000001`, "nonsense"]) {
    expect(await read(id, "1")).toEqual([404, "not_found"])
  }
  // Taken back, as a move that fails leaves it.
  expect((await send(sock, "DELETE", inbox(sid, later.id), null, bearer(ceo))).json()).toEqual({ ok: true })
  expect(await read(later.id, "1")).toEqual(gif)
  fake.release()
  await waitFor(async () => (await messagesOf(sock, sid, bearer(ceo))).every((m) => !m.unread), { what: "the steers read" })
  expect(await read(look.id, "1")).toEqual(png)
  // A file gone is told apart.
  const gifPath = look.parts.find((part) => part.type === "file" && part.mime === "image/gif") as { path: string }
  fs.rmSync(path.join(h.office.paths.runs, run!, gifPath.path))
  expect(await read(look.id, "2")).toEqual([404, "media_gone"])
  expect(await read(look.id, "1")).toEqual(png)
})

test("a queued message is the next turn's, whether the reply ends or Esc stops it", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  fake.script({ content: "Working", hold: 30 }, { content: "Booked.", hold: 30 }, { content: "Car too." })
  const sid = await open(h, sock)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "Plan the trip." })).json()).toEqual({ ok: true })
  await fake.waitForRequests(1, 30_000)
  expect((await post(sock, `/sessions/${sid}/queue`, { text: "Then book it." })).json()).toEqual({ ok: true })
  fake.release()
  const [, second] = await fake.waitForRequests(2, 30_000)
  expect(JSON.stringify(fake.requests()[0]!.messages)).not.toContain("Then book it.")
  expect(JSON.stringify(second!.messages)).toContain("Then book it.")
  // Esc stops the reply; the turn after it takes what waits in the queue.
  expect((await post(sock, `/sessions/${sid}/queue`, { text: "And a car." })).json()).toEqual({ ok: true })
  expect((await post(sock, `/sessions/${sid}/interrupt`, null)).json()).toEqual({ ok: true })
  const requests = await fake.waitForRequests(3, 30_000)
  expect(JSON.stringify(requests[2]!.messages)).toContain("And a car.")
  await waitFor(() => chatStatus(h, sid) === "idle", { what: "the last turn" })
  const users = (await messagesOf(sock, sid)).filter((m) => m.role === "user")
  expect(users.map((m) => [(m.parts[0] as { text: string }).text, m.unread, m.queued])).toEqual([
    ["Plan the trip.", false, false],
    ["Then book it.", false, false],
    ["And a car.", false, false],
  ])
})

test("Esc names the newest message its view shows: a turn that ended before it landed leaves the next one to answer", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  fake.script({ content: "Working", hold: 30 }, { content: "Booked.", hold: 30 })
  const sid = await open(h, sock)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "Plan the trip." })).json()).toEqual({ ok: true })
  await fake.waitForRequests(1, 30_000)
  expect((await post(sock, `/sessions/${sid}/queue`, { text: "Then book it." })).json()).toEqual({ ok: true })
  // The view shows the reply at work, and the queued message unread; the reply ends before the Esc lands.
  const seen = (await messagesOf(sock, sid)).findLast((m) => !m.unread)!.id
  fake.release()
  await fake.waitForRequests(2, 30_000)
  expect((await post(sock, `/sessions/${sid}/interrupt`, { seen })).json()).toEqual({ ok: true })
  fake.release()
  await waitFor(() => chatStatus(h, sid) === "idle", { what: "the queued turn" })
  const replies = (await messagesOf(sock, sid)).filter((m) => m.role === "assistant")
  expect(replies.map((m) => (m.parts.at(-1) as { text: string }).text)).toEqual(["Working", "Booked."])
})

test("a chat whose flow keeps no queue refuses a queued message, and a move there leaves the steer a steer", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: { "shared/flows/chat.yaml": UNQUEUED_CHAT_FLOW } })
  const { sock } = await served(h.office)
  fake.script({ content: "Working", hold: 30 }, { content: "Done." })
  const sid = await open(h, sock)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hi" })).json()).toEqual({ ok: true })
  await fake.waitForRequests(1, 30_000)
  let r = await post(sock, `/sessions/${sid}/queue`, { text: "later" })
  expect([r.status, errorOf(r)]).toEqual([422, "not_supported"])
  expect((await post(sock, `/sessions/${sid}/steer`, { text: "Also Rome." })).json()).toEqual({ ok: true })
  const text = (m: Message) => (m.parts[0] as { text?: string } | undefined)?.text
  const rome = async () => (await messagesOf(sock, sid)).find((m) => text(m) === "Also Rome.")!
  const steered = await rome()
  r = await send(sock, "PATCH", inbox(sid, steered.id), { delivery: "queue" })
  expect([r.status, errorOf(r)]).toEqual([422, "not_supported"])
  // Refused before anything was taken back: it is where it was, for the reply to read.
  const kept = await rome()
  expect([kept.id, kept.unread, kept.queued]).toEqual([steered.id, true, false])
  expect((await messagesOf(sock, sid)).map(text)).not.toContain("later")
  fake.release()
  const requests = await fake.waitForRequests(2, 30_000)
  expect(JSON.stringify(requests[1]!.messages)).toContain("Also Rome.")
})

test("codex sessions keep no queue: queueing, moving or taking back a message is 422 not supported", async () => {
  const h = makeCodex()
  h.office.harness = h.sessions
  const { sock } = await served(h.office)
  h.fake.script([])
  const sid = await start(h, h.workspace)
  const message = inbox(sid, `${ULID}:000000000001`)
  for (const r of [
    await post(sock, `/sessions/${sid}/queue`, { text: "later" }),
    await send(sock, "PATCH", message, { delivery: "steer" }),
    await send(sock, "DELETE", message, null),
  ]) {
    expect([r.status, errorOf(r)]).toEqual([422, "not_supported"])
  }
})

test("a blank message or a bad model name never reaches a live chat", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { sock } = await served(h.office)
  fake.script({ content: "Hi there." })
  const sid = await open(h, sock)
  const before = fake.requests().length
  for (const action of ["prompt", "steer"]) {
    for (const text of ["  ", "\n", "\u0000"]) {
      const r = await post(sock, `/sessions/${sid}/${action}`, { text })
      expect([r.status, r.json()]).toEqual([422, { error: "invalid_body", message: "text: isn't in the right format" }])
    }
  }
  const model = h.store.getSession(sid)!.model
  for (const bad of [" ", "stub ", "x".repeat(300)]) {
    const r = await post(sock, `/sessions/${sid}/model`, { connection: "office", model: bad })
    expect([r.status, errorOf(r)]).toEqual([422, "invalid_body"])
  }
  expect(h.store.getSession(sid)!.model).toBe(model)
  // A message that shows is still sent as typed, trailing space and all.
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "hello " })).json()).toEqual({ ok: true })
  await settled(h, sock, sid, 2)
  expect(fake.requests().length).toBe(before + 1)
  expect(said(await messagesOf(sock, sid))[0]).toEqual(["user", "hello ", CEO])
})

const BROKEN_SPECS: [string, Error, number, string][] = [
  ["RuntimeError", new Error("sentinel"), 500, "start_failed"],
  // The folder vanished after the start's check.
  ["HarnessError", new HarnessError(422, "invalid_body", "the folder is gone"), 422, "invalid_body"],
]

test.each(BROKEN_SPECS)("a spec that cant be built fails the session [%s]", async (_case, error, code, name) => {
  const h = await makeHarness(await fakeLlm())
  const lines: string[] = []
  const { sock } = await served(h.office, { log: (line) => lines.push(line) })
  const ended: string[] = []
  h.hooks.sessionEnded.push((s) => void ended.push(s.status))
  spyOn(h.harness, "spec").mockRejectedValue(error)
  const r = await post(sock, "/sessions", { person: "minh", cwd: h.folder })
  expect([r.status, errorOf(r)]).toEqual([code, name])
  const [s, ...rest] = h.store.listSessions()
  expect(rest).toEqual([])
  await waitFor(() => ended.length > 0, { what: "the session to end" })
  expect([s!.status, ended]).toEqual(["failed", ["failed"]])
  const late = await post(sock, `/sessions/${s!.id}/prompt`, { text: "hi" })
  expect([late.status, errorOf(late)]).toEqual([409, "not_live"])
  // The office log names the error's type only; neither it nor the reply holds the error's text.
  expect(h.logs.some((line) => line.includes(`can't start (${error.name})`))).toBe(true)
  expect([...h.logs, ...lines].join("\n")).not.toContain("sentinel")
  expect(r.text).not.toContain("sentinel")
})

test("a new chat in a folder the office cant open or name is a 422 that names no path", async () => {
  const h = await makeHarness(await fakeLlm())
  const lines: string[] = []
  const { sock } = await served(h.office, { log: (line) => lines.push(line) })
  const { folders, restore } = unusableFolders()
  try {
    for (const [, cwd, message] of [...folders, ["missing", path.join(tempDir(), "gone"), "cwd is not a folder"]]) {
      const r = await post(sock, "/sessions", { person: "minh", cwd })
      expect([r.status, r.json()]).toEqual([422, { error: "invalid_body", message }])
      expect(r.text).not.toContain(path.basename(cwd!))
    }
  } finally {
    restore()
  }
  const log = [...h.logs, ...lines].join("\n")
  expect(log).not.toContain("internal error")
  expect(log).not.toContain("d".repeat(250))
  expect(log).not.toContain("a".repeat(300))
  expect(h.store.listSessions()).toEqual([])
})

test("a start that fails on a missing file logs its errno code, not its message", async () => {
  const h = await makeHarness(await fakeLlm())
  const lines: string[] = []
  const { sock } = await served(h.office, { log: (line) => lines.push(line) })
  const gone = Object.assign(new Error("ENOENT: sentinel '/old/checkout/fs_helper.ts'"), {
    code: "ENOENT",
    syscall: "realpath",
    path: "/old/checkout/fs_helper.ts",
  })
  spyOn(h.harness, "spec").mockRejectedValue(gone)
  const r = await post(sock, "/sessions", { person: "minh", cwd: h.folder })
  expect([r.status, errorOf(r)]).toEqual([500, "start_failed"])
  expect(h.logs.some((line) => line.endsWith("can't start (Error ENOENT realpath)"))).toBe(true)
  for (const text of [...h.logs, ...lines, r.text]) {
    expect(text).not.toContain("sentinel")
    expect(text).not.toContain("/old/checkout")
  }
})

/** [label, target, body, status, error code]. */
const BAD_CHAT_REQUESTS: [string, string, unknown, number, string][] = [
  ["create nobody 404", "/sessions", { person: "nobody", cwd: "/tmp" }, 404, "not_found"],
  ["create a human 422", "/sessions", { person: "ngocbh", cwd: "/tmp" }, 422, "not_an_agent"],
  ["create relative cwd 422", "/sessions", { person: "minh", cwd: "relative" }, 422, "invalid_body"],
  ["create codex 422", "/sessions", { person: "minh", cwd: "/tmp", harness: "codex" }, 422, "unsupported_harness"],
  ["create root cwd 422", "/sessions", { person: "minh", cwd: "/" }, 422, "unsafe_workspace"],
  ["prompt missing 404", `/sessions/${ULID}/prompt`, { text: "hi" }, 404, "not_found"],
  ["prompt empty 422", `/sessions/${ULID}/prompt`, { text: "" }, 422, "invalid_body"],
  ["interrupt missing 404", `/sessions/${ULID}/interrupt`, null, 404, "not_found"],
  ["interrupt seen a number 422", `/sessions/${ULID}/interrupt`, { seen: 7 }, 422, "invalid_body"],
  ["end missing 404", `/sessions/${ULID}/end`, null, 404, "not_found"],
  ["cost cap missing 404", `/sessions/${ULID}/cost-cap`, { cost_cap_usd: 1 }, 404, "not_found"],
  ["model missing 404", `/sessions/${ULID}/model`, { connection: "office", model: "stub" }, 404, "not_found"],
  ["model empty 422", `/sessions/${ULID}/model`, { connection: "office", model: "" }, 422, "invalid_body"],
  ["model absent 422", `/sessions/${ULID}/model`, { connection: "office" }, 422, "invalid_body"],
  ["answer missing 404", `/questions/${ULID}/answer`, { answer: "x", answer_kind: "text" }, 404, "not_found"],
]

test.each(BAD_CHAT_REQUESTS)("chat routes refuse bad requests [%s]", async (_case, target, body, code, name) => {
  const h = await makeHarness(await fakeLlm())
  const { sock } = await served(h.office)
  const r = await post(sock, target, body)
  expect([r.status, errorOf(r)]).toEqual([code, name])
  // A 422 says which field failed, never its value: no handle, and no path at all.
  if (code === 422 && target === "/sessions") {
    const { message } = r.json() as { message: string }
    expect(message).not.toContain((body as { person: string }).person)
    expect(message).not.toContain("/")
  }
})
