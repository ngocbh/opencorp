import { expect, test } from "bun:test"
import type { Event, Instrument, LiveEvent, Message, Question, Session } from "@opencorp/protocol"
import type { OfficeClient } from "../src/client"
import { OfficeError } from "../src/errors"
import type { StreamEvent } from "../src/sse"
import { applyLive, applyMeta, emptyState, openQuestions, putNewest, putOlder, replay, sessionsIn } from "../src/store"
import { createOfficeSync, type OfficeStatus } from "../src/sync"

const S = "S1"
const session = (over: Partial<Session> = {}): Session => ({
  id: S,
  person: "minh",
  harness: "yian",
  office: "laptop",
  cwd: "/tmp/proj",
  repo_commit: "c",
  status: "idle",
  kind: "main",
  created_at: "t0",
  updated_at: "t1",
  ...over,
})
const meta = (type: Event["type"], data: object, subject = (data as { id: string }).id): Event => ({
  id: "E",
  type,
  at: "t",
  subject_id: subject,
  data: data as Record<string, unknown>,
})
const text = (id: string, t: string) => ({ id, type: "text" as const, text: t })
const msg = (id: string, parts = [text("p1", "he")]): Message => ({
  id,
  session_id: S,
  role: "assistant",
  parts,
  created_at: "t",
})
const live = (type: LiveEvent["type"], data: object): LiveEvent => ({
  type,
  session_id: S,
  data: data as Record<string, unknown>,
})
const synced = () => {
  const s = emptyState()
  s.messages[S] = []
  return s
}
const texts = (m: Message) => m.parts.map((p) => (p as { text: string }).text)

test("session events upsert, newest-updated first, and never go back in time", () => {
  const s = emptyState()
  applyMeta(s, meta("session.created", session()))
  applyMeta(s, meta("session.created", session({ id: "S2", updated_at: "t2" })))
  expect(s.sessions.map((x) => x.id)).toEqual(["S2", S])
  applyMeta(s, meta("session.updated", session({ status: "busy", updated_at: "t3" })))
  applyMeta(s, meta("session.updated", session({ status: "idle", updated_at: "t2" }))) // stale
  expect(s.sessions[0]).toMatchObject({ id: S, status: "busy" })
})

test("each meta type lands in its slice; unknown types are ignored", () => {
  const s = emptyState()
  applyMeta(s, meta("question.created", { id: "Q", session_id: S, status: "open", created_at: "t", updated_at: "t" }))
  applyMeta(s, meta("profile.updated", { person: "minh", text: "x", version: "v" }, "minh"))
  applyMeta(s, meta("work_item.created", { id: "W", title: "w", updated_at: "t" }))
  applyMeta(s, meta("profile_proposal.created", { id: "P", person: "minh" }))
  const comment = { id: "C", work_item_id: "W", author: "minh", body: "b", created_at: "t" }
  applyMeta(s, meta("comment.created", comment))
  applyMeta(s, meta("comment.created", comment))
  applyMeta(s, { ...meta("session.created", session()), type: "person.hired" as Event["type"] })
  expect(openQuestions(s, S).map((q) => q.id)).toEqual(["Q"])
  expect([s.profiles.minh.version, s.comments.W.length, s.sessions.length]).toEqual(["v", 1, 0])
  expect([s.workItems.W.title, s.proposals.P.person]).toEqual(["w", "minh"])
})

test("openQuestions: only open ones for the session, oldest first; sessionsIn: main sessions in a folder", () => {
  const s = emptyState()
  const q = (id: string, over: object) =>
    applyMeta(
      s,
      meta("question.created", { id, session_id: S, status: "open", created_at: id, updated_at: id, ...over }),
    )
  q("Q2", {})
  q("Q1", {})
  q("Q3", { status: "answered" })
  q("Q4", { session_id: "S2" })
  expect(openQuestions(s, S).map((x) => x.id)).toEqual(["Q1", "Q2"])
  applyMeta(s, meta("session.created", session()))
  applyMeta(s, meta("session.created", session({ id: "S2", kind: "side" })))
  applyMeta(s, meta("session.created", session({ id: "S3", cwd: "/elsewhere" })))
  expect(sessionsIn(s, "/tmp/proj").map((x) => x.id)).toEqual([S])
})

test("message.updated merges parts by id and keeps parts the event lacks", () => {
  const s = synced()
  applyLive(s, live("message.updated", msg("M", [text("p1", "a"), text("p2", "b")])))
  applyLive(s, live("message.updated", msg("M", [text("p2", "B"), text("p3", "c")])))
  expect(texts(s.messages[S][0])).toEqual(["a", "B", "c"])
})

test("messages stay in id order; sessions not synced are skipped", () => {
  const s = synced()
  applyLive(s, live("message.updated", msg("M2")))
  applyLive(s, live("message.updated", msg("M1")))
  applyLive(s, { ...live("message.updated", msg("X")), session_id: "OTHER" })
  expect(s.messages[S].map((m) => m.id)).toEqual(["M1", "M2"])
  expect(s.messages.OTHER).toBeUndefined()
})

test("a delta before its part is ignored; after part.updated it appends", () => {
  const s = synced()
  applyLive(s, live("message.updated", msg("M", [])))
  applyLive(s, live("part.delta", { message_id: "M", part_id: "p1", text: "lo" }))
  expect(s.messages[S][0].parts).toEqual([])
  applyLive(s, live("part.updated", { message_id: "M", part: text("p1", "hel") }))
  applyLive(s, live("part.delta", { message_id: "M", part_id: "p1", text: "lo" }))
  expect(s.messages[S][0].parts).toEqual([text("p1", "hello")])
})

test("part.updated for an unknown message creates it; deltas to non-text parts are ignored", () => {
  const s = synced()
  const tool = { id: "t1", type: "tool", call_id: "c", tool: "shell", state: "running", input: { command: "ls" } }
  applyLive(s, live("part.updated", { message_id: "M", part: tool }))
  applyLive(s, live("part.delta", { message_id: "M", part_id: "t1", text: "x" }))
  expect(s.messages[S][0]).toMatchObject({ id: "M", role: "assistant", parts: [tool] })
})

test("malformed live data is skipped", () => {
  const s = synced()
  applyLive(s, live("message.updated", { id: "M" }))
  applyLive(s, live("part.updated", { message_id: "M", part: "nope" }))
  applyLive(s, live("part.delta", { message_id: "M", part_id: 3, text: "x" }))
  expect(s.messages[S]).toEqual([])
})

test("malformed meta data is skipped", () => {
  const s = emptyState()
  applyMeta(s, meta("session.updated", { id: 3 }, "S1"))
  applyMeta(s, meta("session.created", { ...session(), updated_at: undefined }))
  applyMeta(s, meta("question.created", { id: "Q" }))
  applyMeta(s, meta("work_item.updated", { title: "x" }, "W"))
  applyMeta(s, meta("comment.created", { id: "C" }))
  applyMeta(s, { ...meta("profile_proposal.created", {}, "P"), data: "nope" as never })
  applyMeta(s, { ...meta("profile.updated", {}), subject_id: undefined as never })
  applyMeta(s, { ...meta("session.updated", session()), type: undefined as never })
  expect(s).toEqual(emptyState())
})

test("replay: a buffered delta for a snapshot part is dropped, not doubled", () => {
  const s = synced()
  s.messages[S] = [msg("M", [text("p1", "hello")])] // the snapshot already has "lo"
  replay(s, [{ type: "live", event: live("part.delta", { message_id: "M", part_id: "p1", text: "lo" }) }])
  expect(s.messages[S][0].parts).toEqual([text("p1", "hello")])
})

test("replay: deltas after a buffered full part apply; meta events apply", () => {
  const s = synced()
  s.messages[S] = [msg("M", [text("p1", "he")])]
  replay(s, [
    { type: "live", event: live("part.delta", { message_id: "M", part_id: "p1", text: "l" }) },
    { type: "live", event: live("part.updated", { message_id: "M", part: text("p1", "hel") }) },
    { type: "live", event: live("part.delta", { message_id: "M", part_id: "p1", text: "lo" }) },
    { type: "meta", id: "E", event: meta("session.updated", session({ status: "busy", updated_at: "t9" })) },
  ])
  expect(s.messages[S][0].parts).toEqual([text("p1", "hello")])
  expect(s.sessions[0].status).toBe("busy")
})

const instrument = (id: string, over: Partial<Instrument> = {}): Instrument => ({
  id,
  session_id: S,
  kind: "terminal",
  name: "shell 1",
  driver: "minh",
  profile: "workspace",
  interactive: true,
  size: { cols: 80, rows: 24 },
  status: "running",
  command: "make",
  created_at: "t0",
  updated_at: "t1",
  ...over,
})

test("instrument.updated adds or replaces a session's instrument", () => {
  const s = synced()
  applyLive(s, live("instrument.updated", instrument("I2", { name: "shell 2" })))
  applyLive(s, live("instrument.updated", instrument("I1")))
  expect(s.instruments[S].map((i) => i.id)).toEqual(["I1", "I2"])
  applyLive(s, live("instrument.updated", instrument("I1", { status: "waiting", waiting: "secret", updated_at: "t3" })))
  applyLive(s, live("instrument.updated", instrument("I1", { status: "idle", updated_at: "t2" }))) // stale
  expect(s.instruments[S].map((i) => [i.id, i.status, i.waiting])).toEqual([
    ["I1", "waiting", "secret"],
    ["I2", "running", undefined],
  ])
  // A session not synced, an instrument of another session, and malformed data are skipped.
  applyLive(s, { ...live("instrument.updated", instrument("X", { session_id: "OTHER" })), session_id: "OTHER" })
  applyLive(s, live("instrument.updated", instrument("Y", { session_id: "OTHER" })))
  applyLive(s, live("instrument.updated", { id: "Z", session_id: S }))
  expect(s.instruments.OTHER).toBeUndefined()
  expect(s.instruments[S].map((i) => i.id)).toEqual(["I1", "I2"])
  expect(s.messages[S]).toEqual([])
})

test("instrument.removed drops a session's instrument", () => {
  const s = synced()
  applyLive(s, live("instrument.updated", instrument("I1")))
  applyLive(s, live("instrument.updated", instrument("I2", { name: "shell 2" })))
  applyLive(s, live("instrument.removed", { id: "I1", session_id: S }))
  expect(s.instruments[S].map((i) => i.id)).toEqual(["I2"])
  // One it doesn't have, one named for another session, and malformed data change nothing.
  applyLive(s, live("instrument.removed", { id: "I9", session_id: S }))
  applyLive(s, live("instrument.removed", { id: "I2", session_id: "OTHER" }))
  applyLive(s, live("instrument.removed", { id: 2, session_id: S }))
  applyLive(s, { ...live("instrument.removed", { id: "I2", session_id: "OTHER" }), session_id: "OTHER" })
  expect(s.instruments[S].map((i) => i.id)).toEqual(["I2"])
  expect(s.instruments.OTHER).toBeUndefined()
})

test("message.removed drops a session's message", () => {
  const s = synced()
  for (const id of ["M1", "M2"]) {
    const message = { id, session_id: S, role: "user", author: null, created_at: "t", parts: [] }
    applyLive(s, live("message.updated", message))
  }
  applyLive(s, live("message.removed", { id: "M1", session_id: S }))
  expect(s.messages[S].map((m) => m.id)).toEqual(["M2"])
  // One it doesn't have, one named for another session, and malformed data change nothing.
  applyLive(s, live("message.removed", { id: "M9", session_id: S }))
  applyLive(s, live("message.removed", { id: "M2", session_id: "OTHER" }))
  applyLive(s, live("message.removed", { id: 2, session_id: S }))
  expect(s.messages[S].map((m) => m.id)).toEqual(["M2"])
})

test("message.removed with a message puts that one in its place in the same step", () => {
  const s = synced()
  const user = (id: string, text: string, unread: boolean) => {
    const parts = [{ id: `${id}p`, type: "text", text }]
    return { id, session_id: S, role: "user", author: null, unread, created_at: "t", parts }
  }
  applyLive(s, live("message.updated", user("M1", "hi", false)))
  applyLive(s, live("message.updated", user("M7", "rome", true)))
  applyLive(s, live("message.removed", { id: "M7", session_id: S, message: user("M3", "rome", true) }))
  expect(s.messages[S].map((m) => [m.id, m.unread])).toEqual([["M1", false], ["M3", true]])
  // One shown already is brought up to date, never twice.
  applyLive(s, live("message.removed", { id: "M9", session_id: S, message: user("M3", "rome", false) }))
  expect(s.messages[S].map((m) => [m.id, m.unread])).toEqual([["M1", false], ["M3", false]])
})

const ids = (s: ReturnType<typeof emptyState>) => s.messages[S]!.map((m) => m.id)

test("the newest page is a session's messages, and its next the cursor of the older ones", () => {
  const s = emptyState()
  putNewest(s, S, { messages: [msg("M3"), msg("M4")], next: "c3" })
  expect([ids(s), s.messageCursor[S]]).toEqual([["M3", "M4"], "c3"])
  putNewest(s, "S2", { messages: [msg("M0")], next: null })
  expect(s.messageCursor.S2).toBeUndefined()
})

test("an older page goes before the held messages, once, and drops a message they hold already", () => {
  const s = emptyState()
  putNewest(s, S, { messages: [msg("M3"), msg("M4")], next: "c3" })
  // A live message arrived while the page loaded; the page also holds M3, which stays as held.
  applyLive(s, live("message.updated", msg("M5")))
  const held = s.messages[S]![0]
  expect(putOlder(s, S, { messages: [msg("M1"), msg("M2"), msg("M3", [text("p1", "stale")])], next: "c1" }, "c3")).toBe(
    true,
  )
  expect([ids(s), s.messageCursor[S]]).toEqual([["M1", "M2", "M3", "M4", "M5"], "c1"])
  expect(s.messages[S]![2]).toBe(held)
  // The same page again: its cursor is no longer the held one.
  expect(putOlder(s, S, { messages: [msg("M1"), msg("M2")], next: "c1" }, "c3")).toBe(false)
  expect(putOlder(s, S, { messages: [msg("M0")], next: null }, "c1")).toBe(true)
  expect(ids(s)).toEqual(["M0", "M1", "M2", "M3", "M4", "M5"])
  expect(s.messageCursor[S]).toBeUndefined()
})

test("an older page runs its publish callback only when it goes in", () => {
  const s = emptyState()
  putNewest(s, S, { messages: [msg("M3")], next: "c3" })
  const calls: string[] = []
  putOlder(s, S, { messages: [msg("M1")], next: null }, "stale", () => calls.push("stale"))
  putOlder(s, S, { messages: [msg("M2"), msg("M3")], next: null }, "c3", (added) => calls.push(`put ${added}`))
  expect(calls).toEqual(["put 1"])
  expect(putOlder(s, "S9", { messages: [msg("M2")], next: null }, "c3")).toBe(false)
})

test("a newest page read again keeps the older messages held before it, and their cursor", () => {
  const s = emptyState()
  putNewest(s, S, { messages: [msg("M3"), msg("M4")], next: "c3" })
  putOlder(s, S, { messages: [msg("M1"), msg("M2")], next: "c1" }, "c3")
  // A reconnect reads the newest page again: M4 changed and M5 came meanwhile.
  putNewest(s, S, { messages: [msg("M4", [text("p1", "new")]), msg("M5")], next: "c4" })
  expect(ids(s)).toEqual(["M1", "M2", "M3", "M4", "M5"])
  expect([s.messageCursor[S], texts(s.messages[S]![3]!)]).toEqual(["c1", ["new"]])
})

test("a newest page that doesn't reach the held messages replaces them, with its own cursor", () => {
  const s = emptyState()
  putNewest(s, S, { messages: [msg("M3"), msg("M4")], next: "c3" })
  putNewest(s, S, { messages: [msg("M8"), msg("M9")], next: "c8" })
  expect([ids(s), s.messageCursor[S]]).toEqual([["M8", "M9"], "c8"])
  putNewest(s, S, { messages: [msg("M7"), msg("M8")], next: "c7" }, { replace: true })
  expect([ids(s), s.messageCursor[S]]).toEqual([["M7", "M8"], "c7"])
  // A whole transcript replaces what is held, and leaves no cursor.
  putNewest(s, S, { messages: [msg("M1")], next: null })
  expect(ids(s)).toEqual(["M1"])
  expect(s.messageCursor[S]).toBeUndefined()
})

test("a live message older than the held page, while older ones aren't loaded, waits for its page", () => {
  const s = emptyState()
  putNewest(s, S, { messages: [msg("M3"), msg("M4")], next: "c3" })
  applyLive(s, live("message.updated", msg("M1")))
  applyLive(s, live("part.updated", { message_id: "M2", part: text("p9", "x") }))
  expect(ids(s)).toEqual(["M3", "M4"])
  putOlder(s, S, { messages: [msg("M1"), msg("M2")], next: null }, "c3")
  applyLive(s, live("message.updated", msg("M0")))
  expect(ids(s)).toEqual(["M0", "M1", "M2", "M3", "M4"])
})

test("an instrument of a kind the client doesn't know isn't kept", () => {
  const s = synced()
  applyLive(s, live("instrument.updated", instrument("I1", { kind: "browser" as Instrument["kind"] })))
  expect(s.instruments[S]).toBeUndefined()
  applyLive(s, live("instrument.updated", instrument("I2", { kind: "claude" })))
  expect(s.instruments[S].map((i) => [i.id, i.kind])).toEqual([["I2", "claude"]])
})

/**
 * A sync on a client that answers only what `routes` holds, keyed `<method> <path>`, and whose event stream the test
 * drives with `send`; `clean` upper-cases, so what it touched shows.
 */
function stubSync(routes: Record<string, () => unknown> = {}) {
  const state = emptyState()
  let handler: ((e: StreamEvent) => void) | undefined
  const answer = (key: string) => async () => {
    const route = routes[key]
    if (!route) throw new OfficeError(404, "no_route", `no route ${key}`)
    return route()
  }
  const client = {
    events: {
      subscribe: (h: (e: StreamEvent) => void) => {
        handler = h
        return { close() {}, reconnect() {} }
      },
    },
    sessions: {
      get: (id: string) => answer(`GET /sessions/${id}`)(),
      // The whole transcript, as one page.
      messagePage: async (id: string) => ({ messages: await answer(`GET /sessions/${id}/messages`)(), next: null }),
      instruments: (id: string) => answer(`GET /sessions/${id}/instruments`)(),
    },
    questions: { list: (opts: { session: string }) => answer(`GET /questions?session=${opts.session}`)() },
  } as unknown as OfficeClient
  const statuses: OfficeStatus[] = []
  const sync = createOfficeSync({
    client,
    snapshot: async () => () => {},
    state: () => state,
    mutate: (fn) => fn(state),
    onStatus: (status) => statuses.push(status),
    clean: (text) => text.toUpperCase(),
  })
  sync.start()
  handler!({ type: "connected" })
  return {
    state,
    sync,
    send: (e: StreamEvent) => handler!(e),
    online: async () => {
      while (!statuses.includes("online")) await new Promise((resolve) => setTimeout(resolve, 1))
    },
  }
}

test("instrument.output is handed to listeners, not kept in the store", async () => {
  const { state, sync, send, online } = stubSync()
  await online()
  const got: LiveEvent[] = []
  sync.on("instrument.output", (e) => got.push(e))
  // Raw terminal bytes, base64: the screen as it is, which nothing cleans.
  const output = live("instrument.output", { instrument_id: "I1", offset: 0, data: "G1szMW1vaxtbMG0NCg==" })
  const before = structuredClone(state)
  send({ type: "live", event: output })
  send({ type: "live", event: { ...output, session_id: "OTHER" } })
  expect(got.map((e) => [e.session_id, e.data])).toEqual([
    [S, output.data],
    ["OTHER", output.data],
  ])
  expect(state).toEqual(before)
  const s = synced()
  applyLive(s, output)
  expect(s).toEqual(synced())
  sync.stop()
})

test("an instrument's note is cleaned as a message is, its instrument's name too; its id stays as sent", async () => {
  const note: Message = {
    id: "N1",
    session_id: S,
    role: "user",
    author: null,
    instrument: { id: "01JA1X0000000000000000000A", name: "shell 1" },
    parts: [{ id: "n1", type: "text", text: "shell 1: `make` ended, exit 2" }],
    created_at: "t",
  }
  const routes: Record<string, () => unknown> = {
    [`GET /sessions/${S}`]: () => session(),
    [`GET /sessions/${S}/messages`]: () => [note],
    [`GET /questions?session=${S}`]: () => [] as Question[],
    [`GET /sessions/${S}/instruments`]: () => [],
  }
  const { state, sync, send, online } = stubSync(routes)
  await online()
  await sync.syncSession(S)
  const cleaned = { ...note, instrument: { id: "01JA1X0000000000000000000A", name: "SHELL 1" } }
  expect(state.messages[S]).toEqual([{ ...cleaned, parts: [{ id: "n1", type: "text", text: "SHELL 1: `MAKE` ENDED, EXIT 2" }] }])
  send({ type: "live", event: live("message.updated", { ...note, id: "N2" }) })
  expect(state.messages[S]![1]!.instrument).toEqual({ id: "01JA1X0000000000000000000A", name: "SHELL 1" })
  sync.stop()
})

test("a synced session's instruments are read with its messages, and an office that serves none has none", async () => {
  const listed = [
    instrument("I1", { command: "make", error: "no tty" }),
    instrument("I3", { kind: "browser" as Instrument["kind"] }),
  ]
  const routes: Record<string, () => unknown> = {
    [`GET /sessions/${S}`]: () => session(),
    [`GET /sessions/${S}/messages`]: () => [],
    [`GET /questions?session=${S}`]: () => [] as Question[],
    [`GET /sessions/${S}/instruments`]: () => listed,
    "GET /sessions/S2": () => session({ id: "S2" }),
    "GET /sessions/S2/messages": () => [],
    "GET /questions?session=S2": () => [],
  }
  const { state, sync, send, online } = stubSync(routes)
  await online()
  await sync.syncSession(S)
  // What it shows is cleaned as names and messages are; ids, states and the driver stay as sent. A kind the client
  // doesn't know is left out.
  expect(state.instruments[S]).toEqual([{ ...listed[0], name: "SHELL 1", command: "MAKE", error: "NO TTY" }])
  send({ type: "live", event: live("instrument.updated", instrument("I2", { command: "ls -la", updated_at: "t2" })) })
  expect(state.instruments[S].map((i) => [i.id, i.command])).toEqual([["I1", "MAKE"], ["I2", "LS -LA"]])
  await sync.syncSession("S2")
  expect(state.instruments.S2).toEqual([])
  sync.stop()
})

test("a file part's path, mime and name are cleaned as text is, in a loaded page and a live update; its id stays as sent", async () => {
  const file = { id: "f1", type: "file" as const, path: "shots/paste.png", mime: "image/png", name: null }
  const message: Message = { id: "M1", session_id: S, role: "user", author: null, parts: [file], created_at: "t" }
  const routes: Record<string, () => unknown> = {
    [`GET /sessions/${S}`]: () => session(),
    [`GET /sessions/${S}/messages`]: () => [message],
    [`GET /questions?session=${S}`]: () => [] as Question[],
    [`GET /sessions/${S}/instruments`]: () => [],
  }
  const { state, sync, send, online } = stubSync(routes)
  await online()
  await sync.syncSession(S)
  expect(state.messages[S]![0]!.parts)
    .toStrictEqual([{ id: "f1", type: "file", path: "SHOTS/PASTE.PNG", mime: "IMAGE/PNG", name: null }])
  const part = { ...file, id: "f2", path: "b.jpg", mime: "image/jpeg", name: "shot.jpg", size: 10, missing: true }
  send({ type: "live", event: live("part.updated", { message_id: "M1", part }) })
  expect(state.messages[S]![0]!.parts[1]).toEqual({
    id: "f2", type: "file", path: "B.JPG", mime: "IMAGE/JPEG", name: "SHOT.JPG", size: 10, missing: true,
  })
  sync.stop()
})
