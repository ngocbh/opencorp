/** A chat whose run lost its login pauses: it keeps its run, says why once, and goes on once the login is back, or
 *  after Esc or /model ends the reply. */
import fs from "node:fs"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { OFFICE } from "@opencorp/protocol"
import type { Scheduler } from "@ngocbh/yian/platform"
import {
  CHECK_MS,
  goneNote,
  memoryNote,
  reloginNote,
  REREAD_MS,
  type SessionActor,
  stuckNote,
  unusableNote,
} from "../../../src/features/chat/session_actor.ts"
import type { Frame } from "../../../src/runtime/worker/channel.ts"
import type { FakeLLM } from "../../../src/testing/fake_llm.ts"
import { REVIEW_SOP, person } from "../../company/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { CEO } from "../../server/helpers.ts"
import {
  ASK_QUESTION,
  beforeNextJob,
  card,
  type ChatOffice,
  chatOffice,
  errors,
  fakeLlm,
  LAN,
  makeActor,
  makeHarness,
  newSession,
  noWorkersLeft,
  reopen,
  running,
  say,
  type ScriptedWorker,
  scriptedWorker,
  session,
  state,
  status,
  texts,
  waitingResult,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** What a chat whose connection `second` is gone says, on an office whose default is `office`. */
const GONE = goneNote("second", "office/stub")

/** What it says once it moved to the default. */
const MOVED = "Connection 'second' was removed; this chat now uses office/stub."

/** The state of a session that waits on the CEO, who opened it or answers for it, and over no cap. */
const WAITS: ReturnType<typeof state> = { status: "waiting", waiting_on: [CEO], capped: false }

/** What `promise` was refused with: its status and code; empty when it wasn't. */
function refusal(promise: Promise<unknown>): Promise<unknown[]> {
  return promise.then(
    () => [],
    (error) => [error.status, error.code],
  )
}

/** Waits until session `sid` is paused: it waits, says `note`, and no worker runs. */
async function paused(o: ChatOffice, actor: SessionActor, sid: string, note: string): Promise<void> {
  await waitFor(() => session(o, sid).model_note === note && status(o, sid) === "waiting" && !actor.hasWorker, {
    what: `the pause: ${note}`,
  })
}

/** Saves connection `second` again on `fake`, on `stub-2`, under a new id. */
function addSecond(o: ChatOffice, fake: FakeLLM): Promise<unknown> {
  return fake.provider({ store: o.office.connections.store.path, name: "second", model: "stub-2" })
}

/** How many of the messages in `fake`'s last request hold `text`. */
function timesAsked(fake: FakeLLM, text: string): number {
  const messages = fake.requests().at(-1)!.messages as unknown[]
  return messages.filter((message) => JSON.stringify(message).includes(text)).length
}

/** The newest message session `sid`'s view shows that isn't unread, which Esc names (the client's `escFence`). */
function shown(o: ChatOffice, sid: string): string | null {
  const read = o.transcript.messages(sid, session(o, sid).run_ids).filter((message) => !message.unread)
  return read.map((message) => message.id).sort().at(-1) ?? null
}

/** A chat on connection `second` that answered once, then lost it as its next turn began: past the office's checks,
 *  as another process removes it, or a subscription's goes between two model calls. Its turn took "stuck words". */
async function stuck(fake: FakeLLM, options: { connections?: Record<string, string> } = {}) {
  const o = await chatOffice(fake, { connections: { second: "stub-2", ...options.connections } })
  const sid = await newSession(o, { connection: "second" })
  const actor = makeActor(o, sid, { checkMs: 20 })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  fake.script({ content: "from two" })
  expect(await say(o, actor, sid, "first words")).toBe("from two")
  await waitFor(() => !actor.hasWorker, { what: "the run call to end" })
  beforeNextJob(o, () => o.office.connections.store.remove("second"))
  await actor.prompt("stuck words")
  await paused(o, actor, sid, GONE)
  return { o, actor, sid, runId: actor.runId! }
}

test("a chat whose connection goes as a reply needs it pauses in its run, and Esc ends that reply: the next message runs on the default", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid, runId } = await stuck(fake)
  expect([state(o, sid), session(o, sid).connection]).toEqual([WAITS, "second"])
  expect(errors(o, sid)).toEqual([GONE])
  expect(o.logs.filter((line) => line.includes("paused:"))).toEqual([`session ${sid}: paused: its run's connection is gone`])
  expect(fake.requests()).toHaveLength(1)
  expect(await actor.interrupt({ seen: shown(o, sid) })).toBe(true)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the turn's end" })
  expect([session(o, sid).connection, session(o, sid).model_note]).toEqual([OFFICE, MOVED])
  fake.script({ content: "from one" })
  expect(await say(o, actor, sid, "next words")).toBe("from one")
  // The same run, with the message the stuck reply never answered in its history.
  expect(session(o, sid).run_ids).toEqual([runId])
  expect(fake.requests().at(-1)!.model).toBe("stub")
  for (const text of ["first words", "stuck words", "next words"]) expect(timesAsked(fake, text)).toBe(1)
  expect(errors(o, sid)).toEqual([GONE])
})

test("a paused chat keeps its connection through a message, another's change and an office restart, and finishes the reply on it by itself", async () => {
  const fake = await fakeLlm()
  const { o, actor: first, sid, runId } = await stuck(fake, { connections: { third: "stub-3" } })
  // The run takes it, and says nothing more.
  expect(await first.prompt("meanwhile words")).toBe("queued")
  await paused(o, first, sid, GONE)
  const jobs = o.jobs.length
  await o.office.connections.store.remove("third")
  await waitFor(() => o.jobs.length > jobs, { what: "the try" })
  await paused(o, first, sid, GONE)
  const actor = await reopen(o, first)
  await actor.restore()
  await paused(o, actor, sid, GONE)
  expect([state(o, sid), session(o, sid).connection, errors(o, sid)]).toEqual([WAITS, "second", [GONE]])
  fake.script({ content: "from the new two" }, { content: "the last" })
  await addSecond(o, fake)
  await waitFor(() => texts(o, sid).length > 1 && status(o, sid) === "idle" && !actor.hasWorker, { what: "the reply" })
  expect(session(o, sid)).toMatchObject({ run_ids: [runId], connection: "second", model_note: reloginNote("second") })
  expect(await say(o, actor, sid, "last words")).toBe("the last")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub-2", "stub-2", "stub-2"])
  for (const text of ["first words", "stuck words", "meanwhile words", "last words"]) expect(timesAsked(fake, text)).toBe(1)
  expect(errors(o, sid)).toEqual([GONE])
})

test("Esc in a paused chat ends only the reply at work: a message sent meanwhile gets its own, on the default", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid, runId } = await stuck(fake)
  await actor.prompt("meanwhile words")
  await paused(o, actor, sid, GONE)
  fake.script({ content: "from one" })
  expect(await actor.interrupt({ seen: shown(o, sid) })).toBe(true)
  await waitFor(() => texts(o, sid).at(-1) === "from one" && status(o, sid) === "idle", { what: "the reply" })
  expect([session(o, sid).run_ids, session(o, sid).model_note, fake.requests().length]).toEqual([[runId], MOVED, 2])
  expect(fake.requests().at(-1)!.model).toBe("stub")
  for (const text of ["stuck words", "meanwhile words"]) expect(timesAsked(fake, text)).toBe(1)
})

test("/model in a paused chat ends the stuck reply as Esc does, and the next message runs on the choice", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid, runId } = await stuck(fake, { connections: { third: "stub-3" } })
  await actor.setModel("third", null)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the turn's end" })
  // The switch alone starts no reply.
  expect([fake.requests().length, session(o, sid).model_note]).toEqual([1, null])
  fake.script({ content: "from three" })
  expect(await say(o, actor, sid, "next words")).toBe("from three")
  expect([fake.requests().at(-1)!.model, session(o, sid).run_ids]).toEqual(["stub-3", [runId]])
  for (const text of ["stuck words", "next words"]) expect(timesAsked(fake, text)).toBe(1)
})

test("End in a paused chat ends it in its run", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid, runId } = await stuck(fake)
  await actor.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect([session(o, sid).run_ids, o.office.store.getRun(runId)!.endReason, fake.requests().length]).toEqual([[runId], null, 1])
})

/** Has paused chat `actor` tried again with `second` still gone, by adding connection `third`, until the try is at
 *  work. */
async function tried(o: ChatOffice, actor: SessionActor, sid: string, fake: FakeLLM): Promise<void> {
  await fake.provider({ store: storeFile(o), name: "third", model: "stub-3" })
  await waitFor(() => actor.hasWorker && status(o, sid) === "busy", { what: "the try" })
}

test("End as a paused chat is tried again ends it in its run", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid, runId } = await stuck(fake)
  await tried(o, actor, sid, fake)
  await actor.end()
  await waitFor(() => ["ended", "failed"].includes(status(o, sid)), { what: "the end" })
  expect([status(o, sid), errors(o, sid), session(o, sid).run_ids]).toEqual(["ended", [GONE], [runId]])
})

test("/model as a paused chat is tried again keeps its note until it ends the reply, as while it waits", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid, runId } = await stuck(fake)
  await tried(o, actor, sid, fake)
  expect((await actor.setModel("third", null)).model_note).toBe(GONE)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the turn's end" })
  fake.script({ content: "from three" })
  expect(await say(o, actor, sid, "next words")).toBe("from three")
  expect([session(o, sid).run_ids, session(o, sid).model_note, errors(o, sid)]).toEqual([[runId], null, [GONE]])
})

test("Esc, then /model at once, leaves the chat on the pick, with no note of the default", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid, runId } = await stuck(fake, { connections: { third: "stub-3" } })
  await Promise.all([actor.interrupt({ seen: shown(o, sid) }), actor.setModel("third", null)])
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the turn's end" })
  expect(session(o, sid)).toMatchObject({ connection: "third", model_note: null })
  fake.script({ content: "from three" })
  expect(await say(o, actor, sid, "next words")).toBe("from three")
  expect([fake.requests().at(-1)!.model, session(o, sid).run_ids, session(o, sid).model_note]).toEqual(["stub-3", [runId], null])
})

test("Esc as a paused chat is tried again ends the reply, and a message sent with it gets its own, on the default", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid, runId } = await stuck(fake)
  fake.script({ content: "from one" })
  await tried(o, actor, sid, fake)
  const sent = actor.prompt("try words")
  expect(await actor.interrupt({ seen: shown(o, sid) })).toBe(true)
  expect(await sent).toBe("queued")
  await waitFor(() => texts(o, sid).at(-1) === "from one" && status(o, sid) === "idle", { what: "the reply" })
  expect(session(o, sid)).toMatchObject({ run_ids: [runId], connection: OFFICE, model_note: MOVED })
  expect([fake.requests().at(-1)!.model, timesAsked(fake, "try words")]).toEqual(["stub", 1])
})

test("an answer given after the connection went is kept in the run, which reads it once the login is back", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: LAN, connections: { second: "stub-2" } })
  fake.script(ASK_QUESTION, { content: "answered" })
  const s = await h.harness.startSession("minh", h.folder, { connection: "second", openedBy: "lan" })
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  await h.harness.prompt(s.id, "ask me", { by: "lan" })
  const q = await card(h, s.id, "ask_question")
  await waitFor(() => !running(h.registry, s.id), { what: "the run at rest" })
  await h.office.connections.remove("second")
  expect((await h.harness.answer(q.id, "A", "option", { by: "lan" })).status).toBe("answered")
  await waitFor(() => session(h, s.id).model_note === GONE && status(h, s.id) === "waiting", { what: "the pause" })
  expect([state(h, s.id).waiting_on, h.store.getQuestion(q.id)!.status]).toEqual([["lan"], "consumed"])
  await addSecond(h, fake)
  await waitFor(() => texts(h, s.id).at(-1) === "answered" && status(h, s.id) === "idle", { what: "the reply" })
  expect([session(h, s.id).run_ids.length, session(h, s.id).model_note, errors(h, s.id)]).toEqual([1, reloginNote("second"), [GONE]])
})

test("only a paused chat's own people end its stuck reply, by Esc or /model", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: LAN, connections: { second: "stub-2" } })
  const s = await h.harness.startSession("minh", h.folder, { connection: "second", openedBy: CEO })
  await waitFor(() => status(h, s.id) === "idle" && !running(h.registry, s.id), { what: "the first turn" })
  beforeNextJob(h, () => h.office.connections.store.remove("second"))
  await h.harness.prompt(s.id, "stuck words", { by: CEO })
  await waitFor(() => session(h, s.id).model_note === GONE && status(h, s.id) === "waiting", { what: "the pause" })
  const jobs = h.jobs.length
  expect(await refusal(h.harness.interrupt(s.id, { by: "lan" }))).toEqual([403, "not_your_chat"])
  expect(await refusal(h.harness.setModel(s.id, OFFICE, "stub", { by: "lan" }))).toEqual([403, "not_your_chat"])
  expect([h.jobs.length, status(h, s.id)]).toEqual([jobs, "waiting"])
  await h.harness.interrupt(s.id, { by: CEO })
  await waitFor(() => status(h, s.id) === "idle", { what: "the turn's end" })
})

test("a side chat whose login goes pauses, and only its question's addressee ends its stuck reply", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: LAN, connections: { second: "stub-2" }, questions: true })
  fake.script(ASK_QUESTION, { content: "Quota." })
  const s = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  await h.harness.prompt(s.id, "ask me", { by: CEO })
  const q = await card(h, s.id, "ask_question")
  const { id: side } = await h.office.cards!.openSide(q.id, "why?")
  await waitFor(() => texts(h, side).length === 1 && status(h, side) === "idle" && !running(h.registry, side), {
    what: "the side reply",
  })
  await h.harness.setModel(side, "second", "stub-2", { by: q.addressee })
  beforeNextJob(h, () => h.office.connections.store.remove("second"))
  await h.harness.prompt(side, "stuck words", { by: q.addressee })
  await waitFor(() => status(h, side) === "waiting" && !running(h.registry, side), { what: "the pause" })
  expect([session(h, side).model_note, session(h, side).waiting_on]).toEqual([GONE, [q.addressee]])
  expect(await refusal(h.harness.interrupt(side, { by: "lan" }))).toEqual([403, "not_your_chat"])
  expect(await refusal(h.harness.setModel(side, OFFICE, "stub", { by: "lan" }))).toEqual([403, "forbidden"])
  await h.harness.interrupt(side, { by: q.addressee })
  await waitFor(() => status(h, side) === "idle", { what: "the turn's end" })
  fake.script({ content: "Per hour." })
  await h.harness.prompt(side, "how often?", { by: q.addressee })
  await waitFor(() => texts(h, side).at(-1) === "Per hour." && status(h, side) === "idle", { what: "the next reply" })
  expect([session(h, side).run_ids.length, timesAsked(fake, "stuck words")]).toEqual([1, 1])
})

test("over the cap a chat whose login went only takes what it is given, and pauses once the cap is raised", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script(ASK_QUESTION, { content: "answered" })
  const s = await h.harness.startSession("minh", h.folder, { connection: "second", openedBy: CEO })
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  await h.harness.prompt(s.id, "ask me", { by: CEO })
  const q = await card(h, s.id, "ask_question")
  await waitFor(() => !running(h.registry, s.id), { what: "the run at rest" })
  await h.office.connections.remove("second")
  // Over the company's $5 cap.
  h.store.updateSession(s.id, { cost: 6 })
  await h.harness.answer(q.id, "A", "option", { by: CEO })
  await waitFor(() => h.store.getQuestion(q.id)!.status === "consumed" && !running(h.registry, s.id), {
    what: "the run to take the answer",
  })
  expect([state(h, s.id).capped, errors(h, s.id).includes(GONE)]).toEqual([true, false])
  await h.harness.setCostCap(s.id, 10, { by: CEO })
  await waitFor(() => session(h, s.id).model_note === GONE && status(h, s.id) === "waiting", { what: "the pause" })
  expect([state(h, s.id), fake.requests().length]).toEqual([WAITS, 1])
  // Over the cap again, the login's return spends nothing.
  h.store.updateSession(s.id, { cost: 11 })
  const jobs = h.jobs.length
  await addSecond(h, fake)
  await new Promise((resolve) => setTimeout(resolve, 2 * CHECK_MS))
  expect([h.jobs.length, fake.requests().length]).toEqual([jobs, 1])
  await h.harness.setCostCap(s.id, 20, { by: CEO })
  await waitFor(() => texts(h, s.id).at(-1) === "answered" && status(h, s.id) === "idle", { what: "the reply" })
  expect(session(h, s.id).run_ids).toHaveLength(1)
})

// Connections that can't be read.

/** The file `o`'s office keeps its connections in. */
function storeFile(o: ChatOffice): string {
  return o.office.connections.store.path
}

test("a store the run can't read pauses the chat, and the reply finishes by itself once it can", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { checkMs: 20 })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the first turn" })
  // Readable by others: yian's store refuses it.
  beforeNextJob(o, () => fs.chmodSync(storeFile(o), 0o644))
  await actor.prompt("first words")
  await paused(o, actor, sid, unusableNote())
  expect([state(o, sid), errors(o, sid), fake.requests().length]).toEqual([WAITS, [unusableNote()], 0])
  // No worker can start to take an Esc.
  expect(await refusal(actor.interrupt())).toEqual([503, "cant_wake"])
  expect(state(o, sid)).toEqual(WAITS)
  fake.script({ content: "read now" })
  fs.chmodSync(storeFile(o), 0o600)
  await waitFor(() => texts(o, sid).at(-1) === "read now" && status(o, sid) === "idle", { what: "the reply" })
  expect([session(o, sid).run_ids.length, session(o, sid).model_note, errors(o, sid)]).toEqual([1, null, [unusableNote()]])
  expect(timesAsked(fake, "first words")).toBe(1)
})

test("a worker that dies while the connections can't be read leaves the chat paused, not failed, and its reply goes on once they can", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { checkMs: 20 })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the first turn" })
  const pgids: number[] = []
  o.afterSpawn((worker) => void pgids.push(worker.pgid))
  // A worker of its own, so its death is the reply's.
  await o.registry.close(sid)
  fake.script({ content: "lost", hold: true }, { content: "read now" })
  await actor.prompt("first words")
  await fake.waitForRequests(1, 30_000)
  fs.chmodSync(storeFile(o), 0o644)
  process.kill(-pgids[0]!, "SIGKILL")
  await paused(o, actor, sid, unusableNote())
  fake.release()
  fs.chmodSync(storeFile(o), 0o600)
  await waitFor(() => texts(o, sid).at(-1) === "read now" && status(o, sid) === "idle", { what: "the reply" })
  expect([session(o, sid).run_ids.length, timesAsked(fake, "first words")]).toEqual([1, 1])
})

// Scripted workers: the turns a real run can't be made to take.

/** A session on `o`'s scripted workers whose run took the message "b" (its reply: `reply`), over `scheduler`. */
async function tookMessage(o: ChatOffice, over: { scheduler?: Scheduler } = {}) {
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, over)
  await actor.start()
  const first = workers[0]!
  first.handlers.event(first.worker, { type: "event", name: "RunStarted", data: { run_id: actor.runId } })
  const reply = actor.prompt("b").then(String, (error) => `${error.status} ${error.code}`)
  await waitFor(() => first.deliveries.length === 1, { what: "the message" })
  first.handlers.deliverReply(first.worker, { type: "deliver_reply", id: first.deliveries[0]!.id, seq: 7 })
  return { actor, sid, workers, reply }
}

/** Has `scripted` report `frame` and exit 1. */
function fails(scripted: ScriptedWorker, frame: Frame): void {
  scripted.handlers.error(scripted.worker, frame)
  scripted.handlers.exited(scripted.worker, 1)
}

/** Answers each delivery `scripted` was given as its run's, then ends its run call at rest. */
function restsWith(scripted: ScriptedWorker, runId: string): void {
  for (const [i, d] of scripted.given().entries()) {
    scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id: d.id, seq: 20 + i, closed: [] })
  }
  scripted.handlers.result(scripted.worker, waitingResult(runId))
  scripted.handlers.exited(scripted.worker, 0)
}

/** The `error` frame of a run that found its connection `name` gone or changed (`code`), `bound` when a call went out
 *  on it. */
function connectionFault(name: string, code = "provider.connection_changed", bound = true): Frame {
  return { type: "error", message: "ConnectionFault", traceback: "", connection_fault: { code, connection: name, bound } }
}

/** The `error` frame of a run whose memory `notes` has no login to embed with, its provider's default `embedder`. */
const NO_EMBEDDER: Frame = {
  ...connectionFault("embedder", "provider.connection_missing", false),
  connection_fault: { code: "provider.connection_missing", connection: "embedder", bound: false, memory: "notes" },
}

/** The `error` frame of a run that couldn't read the office's connections: busy, when `retryable`. */
function storeFault(retryable: boolean): Frame {
  return { type: "error", message: "AuthError: no", traceback: "", storage_fault: { retryable, damaged: false } }
}

/** A scheduler whose sleeps the test ends, one at a time; `live` lists those not aborted or ended. */
function steppedScheduler() {
  const sleeps: { ms: number; wake: () => void; signal?: AbortSignal; done: boolean }[] = []
  const scheduler: Scheduler = {
    now: () => Date.now(),
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason)
        const sleep = { ms, signal, done: false, wake: () => ((sleep.done = true), resolve()) }
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
        sleeps.push(sleep)
      }),
  }
  const live = (ms: number) => sleeps.filter((sleep) => sleep.ms === ms && !sleep.done && !sleep.signal?.aborted)
  return { scheduler, live }
}

/** A chat whose run rested at its turn, then took the message "b", on `workers[1]`. */
async function cutLater(o: ChatOffice, over: { scheduler?: Scheduler } = {}) {
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, over)
  await actor.start()
  const runId = actor.runId!
  workers[0]!.handlers.event(workers[0]!.worker, { type: "event", name: "RunStarted", data: { run_id: runId } })
  restsWith(workers[0]!, runId)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "its turn" })
  const reply = actor.prompt("b")
  await waitFor(() => workers.length === 2, { what: "the message's run call" })
  const { handlers, worker, given } = workers[1]!
  for (const [i, d] of given().entries()) handlers.deliverReply(worker, { type: "deliver_reply", id: d.id, seq: 10 + i, closed: [] })
  await reply
  return { actor, sid, workers, runId }
}

/** The ways a reply is cut off and tried again, each by the frame its worker sends, if any. */
const CUTS: [string, Frame | null][] = [
  ["its connection was saved again", connectionFault(OFFICE)],
  ["the connections were busy", storeFault(true)],
  ["its worker was lost", null],
]

test.each(CUTS)("a chat reads as working until the reply it tries again ends [%s]", async (_, frame) => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers, runId } = await cutLater(o, { scheduler })
  const { handlers, worker } = workers[1]!
  const works = async () => {
    await actor.resettle()
    expect(status(o, sid)).toBe("busy")
  }
  if (frame !== null) handlers.error(worker, frame)
  await works()
  handlers.exited(worker, 1)
  if (frame?.storage_fault !== undefined) {
    await waitFor(() => live(1000).length === 1, { what: "the moment before the next try" })
    await works()
    live(1000)[0]!.wake()
  }
  await waitFor(() => workers.length === 3, { what: "the next try" })
  await works()
  restsWith(workers[2]!, runId)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "its turn" })
  expect([workers.length, errors(o, sid)]).toEqual([3, []])
})

test("a chat whose reply its cost cap stopped reads as working while a raise finishes it", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers, runId } = await cutLater(o)
  o.office.store.updateSession(sid, { cost: 6 })
  await actor.checkCap()
  workers[1]!.handlers.result(workers[1]!.worker, { type: "result", status: "stopped", run_id: runId })
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the stop" })
  await actor.setCostCap(10_000)
  await waitFor(() => workers.length === 3, { what: "the reply to go on" })
  await actor.resettle()
  expect(status(o, sid)).toBe("busy")
  restsWith(workers[2]!, runId)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "its turn" })
})

test.each([
  ["delivered its message", null],
  ["found its connections busy", storeFault(true)],
  ["found its run held", { type: "error", message: "RunBusyError: held", traceback: "" }],
] as [string, Frame | null][])("over the cost cap a chat at rest has nothing for Esc to stop as a worker that only delivers ends [it %s]", async (_, frame) => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers, runId } = await cutLater(o)
  restsWith(workers[1]!, runId)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "its turn" })
  o.office.store.updateSession(sid, { cost: 6 })
  await actor.checkCap()
  const sent = actor.prompt("c")
  await waitFor(() => workers.length === 3, { what: "the delivery" })
  const { handlers, worker, job, given } = workers[2]!
  expect(job.advance).toBe(false)
  for (const d of given()) handlers.deliverReply(worker, { type: "deliver_reply", id: d.id, seq: 30, closed: [] })
  if (frame === null) handlers.result(worker, waitingResult(runId))
  else handlers.error(worker, frame)
  expect([await actor.interrupt(), status(o, sid)]).toEqual([false, "waiting"])
  handlers.exited(worker, 0)
  expect(await sent).toBe("queued")
})

test.each(CUTS)("Esc just as a reply is cut off goes to the run call that tries it again [%s]", async (_, frame) => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers, runId } = await cutLater(o, { scheduler })
  const { handlers, worker } = workers[1]!
  if (frame !== null) handlers.error(worker, frame)
  const esc = actor.interrupt()
  await actor.resettle()
  handlers.exited(worker, 1)
  if (frame?.storage_fault !== undefined) {
    await waitFor(() => live(1000).length === 1, { what: "the moment before the next try" })
    live(1000)[0]!.wake()
  }
  await waitFor(() => workers.length === 3, { what: "the next try" })
  expect(new Set(workers[2]!.given().map((d) => d.op))).toEqual(new Set(["interrupt"]))
  restsWith(workers[2]!, runId)
  expect(await esc).toBe(true)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "its turn" })
  expect(workers).toHaveLength(3)
})

test("a rebind yian refuses for the thinking a reply is in pauses the chat, and Esc goes to the same run with no rebind", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await tookMessage(o)
  const runId = actor.runId!
  fails(workers[0]!, connectionFault(OFFICE))
  await waitFor(() => workers.length === 2, { what: "the rebind" })
  expect(workers[1]!.job.rebind).toEqual({ [OFFICE]: OFFICE })
  const refused = { type: "result", status: "not_resumed", run_id: runId, error_type: "RebindRefused", rebind_refused: "rebind.thinking" }
  workers[1]!.handlers.result(workers[1]!.worker, refused)
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await paused(o, actor, sid, stuckNote(OFFICE))
  expect(o.logs).toContain(`session ${sid}: its run can't move to connection "office" (rebind.thinking)`)
  const esc = actor.interrupt()
  await waitFor(() => workers.length === 3, { what: "the Esc's run call" })
  expect(workers[2]!.job).toMatchObject({ kind: "advance", run_id: runId, rebind: {} })
  const given = workers[2]!.given()
  expect(new Set(given.map((d) => d.op))).toEqual(new Set(["interrupt"]))
  restsWith(workers[2]!, runId)
  expect(await esc).toBe(true)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the turn's end" })
  expect([session(o, sid).run_ids, session(o, sid).model_note]).toEqual([[runId], null])
})

test("a run that stops again on a connection it was tried again on pauses: one try, and no more until the connections change", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  const check = async () => {
    await waitFor(() => live(CHECK_MS).length === 1, { what: "the check" })
    live(CHECK_MS)[0]!.wake()
  }
  for (const n of [0, 1]) {
    await waitFor(() => workers.length === n + 1, { what: `worker ${n + 1}` })
    fails(workers[n]!, connectionFault(OFFICE, "provider.connection_missing"))
  }
  await paused(o, actor, sid, stuckNote(OFFICE))
  for (let n = 0; n < 3; n++) await check()
  await waitFor(() => live(CHECK_MS).length === 1, { what: "the check after" })
  expect([workers.length, errors(o, sid)]).toEqual([2, [stuckNote(OFFICE)]])
  await fake.provider({ store: storeFile(o), name: "late", model: "stub-late" })
  await check()
  await waitFor(() => workers.length === 3, { what: "the try after the change" })
  expect([workers[2]!.job.rebind, workers[2]!.given()]).toEqual([{}, []])
})

test("a chat whose every fresh run finds its connection another kind of login pauses after three, until its connections change", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await tookMessage(o)
  for (const n of [0, 1, 2, 3]) {
    await waitFor(() => workers.length === n + 1, { what: `worker ${n + 1}` })
    // Not bound: the run's first reply found it.
    fails(workers[n]!, connectionFault(OFFICE, "provider.connection_changed", false))
  }
  await paused(o, actor, sid, stuckNote(OFFICE))
  expect(workers.map(({ job }) => job.kind)).toEqual(["chat", "chat", "chat", "chat"])
  expect([session(o, sid).run_ids.length, errors(o, sid)]).toEqual([4, [stuckNote(OFFICE)]])
})

test("connections that stay busy pause the chat, which is tried again each minute, until it ends", async () => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers, reply } = await tookMessage(o, { scheduler })
  expect(await reply).not.toContain("503")
  /** Fails the next worker and the two tries after it, each busy. */
  const busy = async (from: number) => {
    for (const n of [from, from + 1, from + 2]) {
      await waitFor(() => workers.length === n + 1, { what: `worker ${n + 1}` })
      // The run has the message: no try carries it again.
      if (n > 0) expect(workers[n]!.given()).toEqual([])
      fails(workers[n]!, storeFault(true))
      if (n === from + 2) break
      await waitFor(() => live(1000).length === 1, { what: "the moment before the next try" })
      live(1000)[0]!.wake()
    }
    await paused(o, actor, sid, unusableNote())
  }
  await busy(0)
  // Nothing in the store changes when it is free again, so a minute says when to try.
  for (let waited = CHECK_MS; waited <= REREAD_MS; waited += CHECK_MS) {
    expect(workers).toHaveLength(3)
    await waitFor(() => live(CHECK_MS).length === 1, { what: "the next check" })
    live(CHECK_MS)[0]!.wake()
  }
  await busy(3)
  expect([errors(o, sid), workers.length]).toEqual([[unusableNote()], 6])
  // An office stop ends the checks.
  await waitFor(() => live(CHECK_MS).length === 1, { what: "the check of the next pause" })
  await actor.close()
  expect(live(CHECK_MS)).toEqual([])
})

test("a paused chat's check ends with the chat, and starts nothing while the connections stay as they are", async () => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  fails(workers[0]!, connectionFault("gone", "provider.connection_missing"))
  await paused(o, actor, sid, goneNote("gone", "office/stub"))
  for (let n = 0; n < 3; n++) {
    await waitFor(() => live(CHECK_MS).length === 1, { what: "the check" })
    live(CHECK_MS)[0]!.wake()
  }
  await waitFor(() => live(CHECK_MS).length === 1, { what: "the check after" })
  expect([workers.length, status(o, sid)]).toEqual([1, "waiting"])
  await actor.fail()
  expect(live(CHECK_MS)).toEqual([])
})

test("a message that came as the run stopped goes to it before the chat pauses", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await tookMessage(o)
  // Reported, its worker not gone yet: the message waits for the next run call.
  workers[0]!.handlers.error(workers[0]!.worker, connectionFault("gone", "provider.connection_missing"))
  const late = actor.prompt("late words")
  // A command after it, refused: the actor has the message once this answers.
  await actor.answer("no-such-question", "x", "text").catch(() => {})
  workers[0]!.handlers.exited(workers[0]!.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the run call that takes it" })
  const sends = workers[1]!.given().filter((d) => d.op === "send" && d.inbox === "messages")
  expect(sends).toHaveLength(1)
  workers[1]!.handlers.deliverReply(workers[1]!.worker, { type: "deliver_reply", id: sends[0]!.id, seq: 8 })
  expect(await late).toBeDefined()
  fails(workers[1]!, connectionFault("gone", "provider.connection_missing"))
  await paused(o, actor, sid, goneNote("gone", "office/stub"))
  expect([workers.length, errors(o, sid)]).toEqual([2, [goneNote("gone", "office/stub")]])
})

test("a run that can't go on as its chat ends fails the chat, rather than leave it ending", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await tookMessage(o)
  void actor.end()
  await waitFor(() => workers[0]!.deliveries.length > 1, { what: "the end" })
  fails(workers[0]!, connectionFault("gone", "provider.connection_missing"))
  // The run never took the End: one more run call gives it.
  await waitFor(() => workers.length === 2, { what: "the End's run call" })
  expect(workers[1]!.given().map((d) => d.op)).toContain("close")
  fails(workers[1]!, connectionFault("gone", "provider.connection_missing"))
  await waitFor(() => status(o, sid) === "failed", { what: "the failed end" })
  expect(session(o, sid).run_ids).toHaveLength(1)
})

test("a memory with no login pauses the chat with a note naming it, and any change to the connections tries it again", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  fails(workers[0]!, NO_EMBEDDER)
  const note = memoryNote("notes", "embedder")
  await paused(o, actor, sid, note)
  expect(note).toBe(
    "This chat waits: its memory 'notes' has no login to embed with (connection 'embedder'). It goes on by itself " +
      "once the office's owner restores it.",
  )
  await fake.provider({ store: storeFile(o), name: "embedder", model: "stub-e" })
  await waitFor(() => live(CHECK_MS).length === 1, { what: "the check" })
  live(CHECK_MS)[0]!.wake()
  await waitFor(() => workers.length === 2, { what: "the try again" })
  expect(workers[1]!.job).toMatchObject({ kind: "advance", rebind: {} })
  workers[1]!.handlers.result(workers[1]!.worker, waitingResult(actor.runId!))
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await waitFor(() => status(o, sid) === "idle", { what: "the run at its turn" })
  expect([session(o, sid).model_note, errors(o, sid)]).toEqual([null, [note]])
})

test("while a paused chat is tried again it shows busy, and its one check tries a change made meanwhile after it", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  const note = memoryNote("notes", "embedder")
  /** Ends the one sleep of the check, and waits for its next. */
  const check = async () => {
    await waitFor(() => live(CHECK_MS).length === 1, { what: "the check" })
    live(CHECK_MS)[0]!.wake()
    await waitFor(() => live(CHECK_MS).length === 1, { what: "the check after" })
  }
  fails(workers[0]!, NO_EMBEDDER)
  await paused(o, actor, sid, note)
  await fake.provider({ store: storeFile(o), name: "third", model: "stub-3" })
  await check()
  expect([workers.length, status(o, sid)]).toEqual([2, "busy"])
  await fake.provider({ store: storeFile(o), name: "embedder", model: "stub-e" })
  await check()
  expect([workers.length, status(o, sid)]).toEqual([2, "busy"])
  fails(workers[1]!, NO_EMBEDDER)
  await paused(o, actor, sid, note)
  await check()
  expect([workers.length, errors(o, sid)]).toEqual([3, [note]])
})

test("workers that die in separate tries of a paused chat don't fail it", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  const gone = connectionFault("gone", "provider.connection_missing")
  fails(workers[0]!, gone)
  for (const n of [1, 3]) {
    await paused(o, actor, sid, goneNote("gone", "office/stub"))
    await fake.provider({ store: storeFile(o), name: `new-${n}`, model: "stub-n" })
    await waitFor(() => live(CHECK_MS).length === 1, { what: "the check" })
    live(CHECK_MS)[0]!.wake()
    await waitFor(() => workers.length === n + 1, { what: "the try" })
    // Dead with no outcome: the next worker takes over, and finds the login still gone.
    workers[n]!.handlers.exited(workers[n]!.worker, 137)
    await waitFor(() => workers.length === n + 2, { what: "the worker after" })
    fails(workers[n + 1]!, gone)
  }
  await paused(o, actor, sid, goneNote("gone", "office/stub"))
})

test("Esc as busy connections are tried again goes to the next try when its worker didn't take it, and works in the moment between", async () => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  const given = (n: number) => new Set(workers[n]!.given().map((d) => d.op))
  fails(workers[0]!, storeFault(true))
  await waitFor(() => live(1000).length === 1, { what: "the moment before the next try" })
  expect(status(o, sid)).toBe("busy")
  const esc = actor.interrupt()
  await waitFor(() => workers.length === 2, { what: "the Esc's run call" })
  expect(given(1)).toEqual(new Set(["interrupt"]))
  fails(workers[1]!, storeFault(true))
  await waitFor(() => live(1000).length === 2, { what: "the moment after" })
  live(1000)[1]!.wake()
  await waitFor(() => workers.length === 3, { what: "the next try" })
  expect(given(2)).toEqual(new Set(["interrupt"]))
  restsWith(workers[2]!, actor.runId!)
  expect(await esc).toBe(true)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the turn's end" })
  // The first moment ends, with nothing left to try.
  live(1000)[0]!.wake()
  await actor.resettle()
  expect([workers.length, errors(o, sid)]).toEqual([3, []])
})

/** Has `scripted` report that its run called a model, and with `done` that the call gave a reply. */
function calls(scripted: ScriptedWorker, done = false): void {
  const call = { node_id: "chat#1/reply", n: 1, purpose: "chat", provider: "vllm", model: "stub", connection: null }
  const name = done ? "ModelCallFinished" : "ModelCallStarted"
  const data = done ? { ...call, usage: null, error: null } : call
  scripted.handlers.event(scripted.worker, { type: "event", name, data })
}

test("once a paused chat's run calls a model again, /model leaves that reply to finish, and the chat's note with it", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { connections: { third: "stub-3" } })
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  fails(workers[0]!, connectionFault("gone", "provider.connection_missing"))
  await paused(o, actor, sid, goneNote("gone", "office/stub"))
  await fake.provider({ store: storeFile(o), name: "gone", model: "stub-g" })
  await waitFor(() => live(CHECK_MS).length === 1, { what: "the check" })
  live(CHECK_MS)[0]!.wake()
  await waitFor(() => workers.length === 2, { what: "the try" })
  fails(workers[1]!, connectionFault("gone"))
  await waitFor(() => workers.length === 3, { what: "the rebind" })
  calls(workers[2]!)
  await actor.setModel("third", null)
  // Only the /model action, for the next turn.
  expect(workers[2]!.deliveries.map((d) => d.op)).toEqual(["send"])
  calls(workers[2]!, true)
  restsWith(workers[2]!, actor.runId!)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the turn's end" })
  // Not that the chat goes on with the login it just left.
  expect(session(o, sid)).toMatchObject({ connection: "third", model_note: null })
})

test("a paused chat's reply that loses its login again after it called a model pauses again, its note said once", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  fails(workers[0]!, NO_EMBEDDER)
  const note = memoryNote("notes", "embedder")
  for (const n of [1, 2]) {
    await paused(o, actor, sid, note)
    await fake.provider({ store: storeFile(o), name: `other-${n}`, model: "stub-o" })
    await waitFor(() => live(CHECK_MS).length === 1, { what: "the one check" })
    live(CHECK_MS)[0]!.wake()
    await waitFor(() => workers.length === n + 1, { what: "the try" })
    calls(workers[n]!)
    fails(workers[n]!, NO_EMBEDDER)
  }
  await paused(o, actor, sid, note)
  expect(errors(o, sid)).toEqual([note])
})

test("after Esc in a paused chat, /model leaves the reply to the message sent meanwhile", async () => {
  const o = await chatOffice(await fakeLlm(), { connections: { third: "stub-3" } })
  const { actor, sid, workers } = await tookMessage(o)
  fails(workers[0]!, connectionFault("gone", "provider.connection_missing"))
  await paused(o, actor, sid, goneNote("gone", "office/stub"))
  void actor.interrupt()
  await waitFor(() => workers.length === 2, { what: "the Esc's run call" })
  calls(workers[1]!)
  await actor.setModel("third", null)
  expect(workers[1]!.deliveries.map((d) => d.op)).toEqual(["send"])
  restsWith(workers[1]!, actor.runId!)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the turn's end" })
})

test.each(["can't start", "finds the run held by another process"])("a chat whose try after busy connections %s isn't left busy", async (how) => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  fails(workers[0]!, storeFault(true))
  await waitFor(() => live(1000).length === 1, { what: "the moment before the next try" })
  if (how === "can't start") {
    o.registry.spawn = () => Promise.reject(new Error("EAGAIN: no process"))
    live(1000)[0]!.wake()
  } else {
    live(1000)[0]!.wake()
    for (const n of [1, 2]) {
      await waitFor(() => workers.length === n + 1, { what: "the next try" })
      fails(workers[n]!, { type: "error", message: "RunBusyError: held", traceback: "" })
    }
  }
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "its turn" })
  expect(live(1000)).toEqual([])
})

test("Esc on an SOP thread as busy connections are tried again ends its turn", async () => {
  const { scheduler, live } = steppedScheduler()
  const files = {
    ...LAN,
    "people/minh/review.yaml": REVIEW_SOP,
    "people/minh/person.yaml": person("minh", { manager: "lan", sops: [{ flow: "review.yaml" }] }),
  }
  const h = await makeHarness(await fakeLlm(), { files, scheduler })
  const workers = scriptedWorker(h)
  const thread = await h.harness.startSop("review", { change: "PR 12" }, { by: CEO, handle: "minh", cwd: h.folder })
  await waitFor(() => workers.length === 1, { what: "its run" })
  const [runId] = session(h, thread.id).run_ids
  workers[0]!.handlers.event(workers[0]!.worker, { type: "event", name: "RunStarted", data: { run_id: runId } })
  fails(workers[0]!, storeFault(true))
  await waitFor(() => live(1000).length === 1 && status(h, thread.id) === "busy", {
    what: "the moment before the next try",
  })
  void h.harness.interrupt(thread.id, { by: CEO })
  await waitFor(() => workers.length === 2, { what: "the Esc's run call" })
  expect(workers[1]!.given().map((d) => d.op)).toEqual(["interrupt"])
  restsWith(workers[1]!, runId!)
  await waitFor(() => status(h, thread.id) === "idle", { what: "its turn" })
})

test("a paused chat that goes on in a fresh run isn't paused any more: /model leaves the fresh run's reply", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { scheduler, live } = steppedScheduler()
  const { actor, sid, workers } = await tookMessage(o, { scheduler })
  const runId = actor.runId!
  fails(workers[0]!, connectionFault("late", "provider.connection_missing"))
  await paused(o, actor, sid, goneNote("late", "office/stub"))
  await fake.provider({ store: storeFile(o), name: "late", model: "stub-late" })
  await waitFor(() => live(CHECK_MS).length === 1, { what: "the check" })
  live(CHECK_MS)[0]!.wake()
  await waitFor(() => workers.length === 2, { what: "the try" })
  fails(workers[1]!, connectionFault("late"))
  await waitFor(() => workers.length === 3, { what: "the rebind" })
  const refused = { type: "result", status: "not_resumed", run_id: runId, error_type: "RebindRefused", rebind_refused: "rebind.provider" }
  workers[2]!.handlers.result(workers[2]!.worker, refused)
  workers[2]!.handlers.exited(workers[2]!.worker, 0)
  await waitFor(() => workers.length === 4, { what: "the fresh run" })
  await actor.setModel("late", null)
  expect([workers[3]!.job.kind, workers[3]!.deliveries.map((d) => d.op)]).toEqual(["chat", ["send"]])
})
