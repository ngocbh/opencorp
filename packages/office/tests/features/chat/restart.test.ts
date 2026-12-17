/** A new office picks each live session up from where yian's log says its run stands (Python's
 *  `tests/chat/test_restart.py`). */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import {
  complete,
  inspectRun,
  interrupt,
  iterRunRecords,
  type PoolCommitRecord,
  type RunLogEntry,
} from "@ngocbh/yian/run"
import { now, OFFICE, Question } from "@opencorp/protocol"
import { goneNote, reloginNote, type SessionActor, stuckNote, unusableNote } from "../../../src/features/chat/session_actor.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { type LiveCalls, Transcript } from "../../../src/features/chat/transcript.ts"
import { YES } from "../../../src/runtime/questions/approval.ts"
import { formatAnswer } from "../../../src/runtime/questions/format.ts"
import {
  COULDNT_RESUME,
  COULDNT_START,
  OFFICE_STOPPED,
} from "../../../src/runtime/runs/outcomes.ts"
import { SCHEMA } from "../../../src/runtime/runs/reader.ts"
import { newId } from "../../../src/runtime/store/store.ts"
import type { ScriptedReply } from "../../../src/testing/fake_llm.ts"
import type { Frame } from "../../../src/runtime/worker/channel.ts"
import type { OfficeTool, WorkerHandlers } from "../../../src/runtime/worker/rpc.ts"
import type { Worker } from "../../../src/runtime/worker/spawn.ts"
import { sameProcess, startTime } from "../../../src/util/proc.ts"
import { CEO } from "../../server/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { makeRegistry } from "../../runtime/worker/helpers.ts"
import {
  ASK_QUESTION,
  ASKED,
  GATE_ANSWER,
  GATE_FILES,
  PICK,
  TIMED_CHAT,
  asleep,
  card,
  type ChatOffice,
  chatOffice,
  errors,
  EMPTY,
  expectSessionPages,
  fakeLlm,
  followWorkers,
  type HarnessOffice,
  makeActor,
  makeHarness,
  neverStarted,
  newSession,
  noWorkersLeft,
  reopen,
  replyRunning,
  relogin,
  running,
  say,
  scriptedWorker,
  session,
  startActor,
  state,
  status,
  texts,
  unreadAtRestart,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** The office stops while `actor`'s worker runs: the actor closes, and the registry stops its worker, leaving the
 *  run stopped. Returns a new actor over the session, not yet restored. */
async function stopMidReply(o: ChatOffice, actor: SessionActor): Promise<SessionActor> {
  actor.close()
  await o.registry.close(actor.sessionId)
  return makeActor(o, actor.sessionId)
}

/** Sends `text` while the fake holds the reply's model call; resolves once the call arrived. */
async function heldReply(fake: Awaited<ReturnType<typeof fakeLlm>>, actor: SessionActor, text: string): Promise<void> {
  const before = fake.requests().length
  await actor.prompt(text)
  await fake.waitForRequests(before + 1, 30_000)
}

test("a reply stopped at its call on a connection switched from and removed since pauses at restore, in its run", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { connections: { second: "stub-2", third: "stub-3" } })
  const { actor: first, sid } = await startActor(o)
  const runId = session(o, sid).run_ids[0]!
  await first.setModel("second", null)
  fake.script({ content: "held on two", hold: true })
  await heldReply(fake, first, "a")
  expect(fake.requests().at(-1)!.model).toBe("stub-2")
  // A switch while the call is out: the run's row says third, and no call on second has finished.
  await first.setModel("third", null)
  await waitFor(() => o.office.store.getRun(runId)!.connection === "third", { what: "the switch told to the run" })
  const second = await stopMidReply(o, first)
  fake.release()
  await o.office.connections.remove("second")
  await second.restore()
  await waitFor(() => status(o, sid) === "waiting" && !second.hasWorker, { what: "the pause" })
  expect([session(o, sid).run_ids, session(o, sid).model_note]).toEqual([[runId], goneNote("second", "third/stub-3")])
  // Esc ends the reply, and the next runs on the connection switched to.
  await second.interrupt()
  await waitFor(() => status(o, sid) === "idle" && !second.hasWorker, { what: "the turn's end" })
  fake.script({ content: "on three" })
  expect(await say(o, second, sid, "b")).toBe("on three")
  expect([fake.requests().at(-1)!.model, session(o, sid).run_ids]).toEqual(["stub-3", [runId]])
})

/** A 1x1 GIF, as base64. */
const GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

/** The file `o`'s office keeps its connections in. */
function storeFile(o: ChatOffice): string {
  return o.office.connections.store.path
}

/** What a command settled with: its value, or the status and code of the error it was refused with. */
function outcome(promise: Promise<unknown>): Promise<string> {
  return promise.then(String, (error) => `${error.status} ${error.code}`)
}

/** Whether the last model request of `fake` mentions `text`. */
function lastAsked(fake: Awaited<ReturnType<typeof fakeLlm>>, text: string): boolean {
  return JSON.stringify(fake.requests().at(-1)?.messages ?? []).includes(text)
}

test("restore leaves a run waiting at its turn asleep with no worker", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  const o = await chatOffice(fake)
  const { actor, sid } = await asleep(o)
  const runId = actor.runId
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(actor.hasWorker).toBe(false)
  expect(state(o, sid)).toEqual({ status: "idle", waiting_on: [], capped: false })
  expect(await say(o, actor, sid, "a")).toBe("one")
  expect(session(o, sid).run_ids).toEqual([runId!])
})

test("a message to a waiting run survives an office restart and is answered after it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "lost", hold: true }, { content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  const runId = first.runId!
  await heldReply(fake, first, "a")
  // The model's request shows only the worker's side; a steer needs the actor to have seen the reply start.
  await replyRunning(o)
  // Sent while the reply is held: the run's log has it.
  expect(await first.prompt("b")).toBe("steer")
  const actor = await stopMidReply(o, first)
  fake.release()
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.slice(before)).toEqual(["advance"])
  await waitFor(() => texts(o, sid).length >= 1 && status(o, sid) === "idle" && !actor.hasWorker, {
    what: "the replies after the restart",
  })
  await waitFor(() => fake.requests().some((r) => JSON.stringify(r.messages).includes("\\nb\\n")), {
    what: "the message reaching the model",
  })
  expect(texts(o, sid, "user")).toEqual(["a", "b"])
  expect(session(o, sid).run_ids).toEqual([runId])
  expectSessionPages(o, sid)
})

test("restore advances a run with an answer that never reached it", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "A it is." })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await first.prompt("hi")
  const q = await card(o, sid, "ask_question")
  await waitFor(() => status(o, sid) === "waiting" && !first.hasWorker, { what: "asleep on the question" })
  const actor = await reopen(o, first)
  // Stored just before the office died, so no complete took it to the run.
  o.office.store.answerQuestion(q.id, "A", "text", { person: CEO })
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.slice(before)).toEqual(["advance"])
  expect(o.jobs.at(-1)!.deliver).toMatchObject([{ op: "complete", call_id: q.call_id }])
  await waitFor(() => texts(o, sid).includes("A it is.") && status(o, sid) === "idle", { what: "the reply" })
  expect(o.office.store.getQuestion(q.id)!.status).toBe("consumed")
})

/** A model turn that runs `command` in the terminal's shell. */
function shellCall(command: string): ScriptedReply {
  return { tool_calls: [{ name: "terminal_run", arguments: { command, why: "as asked" } }] }
}

test("an approval card survives an office restart, and Yes after it runs the command once", async () => {
  const fake = await fakeLlm()
  fake.script(shellCall("ls"), { content: "Listed." })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  o.office.store.updateSession(sid, { mode: "ask" })
  o.pipes.run = async () => ({ output: "a.txt\n", exit: 0 })
  await first.prompt("list it")
  const q = await card(o, sid, "approval")
  await waitFor(() => status(o, sid) === "waiting" && !first.hasWorker, { what: "asleep on the card" })
  const actor = await reopen(o, first)
  const before = o.kinds.length
  await actor.restore()
  // Asleep, its card still open and held by yian: nothing ran, nothing asked again.
  expect(o.kinds.length).toBe(before)
  expect(o.office.store.getQuestion(q.id)!.status).toBe("open")
  expect(state(o, sid)).toMatchObject({ status: "waiting", waiting_on: [CEO] })
  await actor.answer(q.id, YES, "option", { by: CEO })
  await waitFor(() => texts(o, sid).includes("Listed.") && status(o, sid) === "idle", { what: "the reply" })
  expect(o.pipes.commands).toEqual(["ls"])
  // The terminal's reply, as the model's request holds it: its output and its exit.
  expect(lastAsked(fake, JSON.stringify('"output":"$ ls\\na.txt\\n"').slice(1, -1))).toBe(true)
  expect(lastAsked(fake, JSON.stringify('"exit":0').slice(1, -1))).toBe(true)
  expect(o.office.store.getQuestion(q.id)!.status).toBe("consumed")
})

test("a stop while an approved command runs never runs it again: the re-sent call answers from the shell's record", async () => {
  const fake = await fakeLlm()
  fake.script(shellCall("make deploy"), { content: "I'll check first." })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  o.office.store.updateSession(sid, { mode: "ask" })
  // The command runs until it is stopped.
  o.pipes.run = (_command, signal) =>
    new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exit: null }), { once: true }))
  await first.prompt("deploy it")
  const q = await card(o, sid, "approval")
  await waitFor(() => status(o, sid) === "waiting" && !first.hasWorker, { what: "asleep on the card" })
  await first.answer(q.id, YES, "option", { by: CEO })
  await waitFor(() => o.pipes.commands.length === 1, { what: "the command to run" })
  // The released command runs in the run's own worker, which the office's stop ends with it.
  const actor = await stopMidReply(o, first)
  await actor.restore()
  await waitFor(() => texts(o, sid).includes("I'll check first.") && status(o, sid) === "idle", { what: "the reply" })
  expect(o.pipes.commands).toHaveLength(1)
  // The call is resumable: the resumed run sends it again, and the terminal, which ran it, answers from its record.
  expect(lastAsked(fake, "`make deploy` ended with no exit code: it was stopped when the office stopped")).toBe(true)
  expect(lastAsked(fake, "The tool call was interrupted; its outcome is unknown.")).toBe(false)
  expect(o.office.store.getQuestion(q.id)!.status).toBe("consumed")
})

/** Run `job`'s delivery options for a call from this process, as its worker would make them on `fake`. */
function offline(job: { pin: string }, fake: Awaited<ReturnType<typeof fakeLlm>>) {
  return { env: (name: string) => fake.env()[name], codeRoot: job.pin }
}

test("restore sends again an answer the run took just before the office died, and it is consumed", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "A it is." })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await first.prompt("hi")
  const q = await card(o, sid, "ask_question")
  await waitFor(() => status(o, sid) === "waiting" && !first.hasWorker, { what: "asleep on the question" })
  const actor = await reopen(o, first)
  // The worker wrote the answer to the log, as its answerer's, and the office died before it read the reply.
  const answered = o.office.store.answerQuestion(q.id, "A", "text", { person: CEO })
  const job = o.jobs.at(-1)!
  const by = { kind: "user", name: CEO } as const
  const wrote = await complete(job.log, q.call_id!, { output: formatAnswer(answered) }, { ...offline(job, fake), by })
  expect(wrote).toBeNumber()
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.slice(before)).toEqual(["advance"])
  expect(o.jobs.at(-1)!.deliver).toMatchObject([{ op: "complete", call_id: q.call_id }])
  await waitFor(() => texts(o, sid).includes("A it is.") && status(o, sid) === "idle", { what: "the reply" })
  await waitFor(() => o.office.store.getQuestion(q.id)!.status === "consumed", { what: "the answer taken" })
})

test("restore loses an answer whose call closed before the office died", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "spare" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await first.prompt("hi")
  const q = await card(o, sid, "ask_question")
  await waitFor(() => status(o, sid) === "waiting" && !first.hasWorker, { what: "asleep on the question" })
  const actor = await reopen(o, first)
  // An Esc closed the call in the log; the answer was stored, and the office died before either was read.
  const job = o.jobs.at(-1)!
  const { calls } = await interrupt(job.log, "messages", offline(job, fake))
  expect(calls.map((call) => call.callId)).toEqual([q.call_id!])
  o.office.store.answerQuestion(q.id, "A", "text", { person: CEO })
  await actor.restore()
  expect(o.jobs.at(-1)!.deliver).toMatchObject([{ op: "complete", call_id: q.call_id }])
  await waitFor(() => o.office.store.getQuestion(q.id)!.status === "stale", { what: "the answer lost" })
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the run at its next turn" })
})

test("an answer that never reached a run over its cap goes with the advance a raise starts", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "A it is." })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await first.prompt("hi")
  const q = await card(o, sid, "ask_question")
  await waitFor(() => status(o, sid) === "waiting" && !first.hasWorker, { what: "asleep on the question" })
  const actor = await reopen(o, first)
  o.office.store.answerQuestion(q.id, "A", "text", { person: CEO })
  // Over the company's $5 cap.
  o.office.store.updateSession(sid, { cost: 6 })
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(state(o, sid)).toMatchObject({ status: "waiting", capped: true })
  await actor.setCostCap(20)
  expect(o.kinds.slice(before)).toEqual(["advance"])
  expect(o.jobs.at(-1)!).toMatchObject({ advance: true, deliver: [{ op: "complete", call_id: q.call_id }] })
  await waitFor(() => texts(o, sid).includes("A it is.") && status(o, sid) === "idle", { what: "the reply" })
})

test("a capped session is not advanced at restore", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "lost", hold: true }, { content: "back" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await heldReply(fake, first, "a")
  const actor = await stopMidReply(o, first)
  fake.release()
  // Over the company's $5 cap.
  o.office.store.updateSession(sid, { cost: 6 })
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(actor.hasWorker).toBe(false)
  expect(state(o, sid)).toEqual({ status: "waiting", waiting_on: [CEO], capped: true })
  await actor.setCostCap(20)
  expect(o.kinds.slice(before)).toEqual(["advance"])
  await waitFor(() => texts(o, sid).includes("back") && status(o, sid) === "idle", { what: "the resumed reply" })
})

test("restore reconciles a waiting runs questions with its pending calls", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION)
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  const runId = first.runId!
  // The office died before it stored the model's question: the call is pending with none.
  const ask = spyOn(o.answers, "ask").mockImplementation((question) => question)
  await first.prompt("hi")
  await waitFor(() => fake.requests().length === 1 && !first.hasWorker, { what: "the run waiting on its call" })
  ask.mockRestore()
  expect(o.office.store.listQuestions({ sessionId: sid })).toEqual([])
  // And a question whose call the run no longer waits on.
  const t = now()
  const gone = o.office.store.addQuestion(
    Question.parse({
      id: newId(),
      session_id: sid,
      run_id: runId,
      node_id: null,
      call_id: `${runId}/gone`,
      source: "ask_question",
      asker: "minh",
      addressee: CEO,
      question: "Gone?",
      status: "open",
      created_at: t,
      updated_at: t,
    }),
  )
  const actor = await reopen(o, first)
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(o.office.store.getQuestion(gone.id)!.status).toBe("stale")
  const open = o.office.store.listQuestions({ sessionId: sid, status: "open" })
  expect(open.map((q) => [q.source, q.question])).toEqual([["ask_question", "Which?"]])
  expect(open[0]!.call_id!.startsWith(`${runId}/`)).toBe(true)
  expect(state(o, sid)).toEqual({ status: "waiting", waiting_on: [CEO], capped: false })
})

test("restore arms the wake at timer of a waiting run", async () => {
  const fake = await fakeLlm()
  fake.script(PICK, { content: "No answer, so A." })
  const o = await chatOffice(fake, { files: { "shared/flows/chat.yaml": TIMED_CHAT } })
  // The first office's timer never fires.
  const frozen = {
    now: () => Date.now(),
    sleep: (_ms: number, signal?: AbortSignal) =>
      new Promise<void>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
  }
  const sid = await newSession(o)
  const first = makeActor(o, sid, { scheduler: frozen })
  await first.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  await first.prompt("hi")
  await card(o, sid, "ask")
  await waitFor(() => status(o, sid) === "waiting" && !first.hasWorker, { what: "asleep on the question" })
  first.close()
  // The office's own clock: the worker times the call out by the real time.
  const actor = makeActor(o, sid)
  const before = o.kinds.length
  await actor.restore()
  await waitFor(() => texts(o, sid).includes("No answer, so A.") && status(o, sid) === "idle", {
    what: "the reply after the timeout",
  })
  expect(o.kinds.slice(before)).toEqual(["advance"])
  expect(lastAsked(fake, "timed out: no answer")).toBe(true)
})

test("a run that ended while its session was live sleeps and its next message starts a fresh seeded run", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  const old = first.runId!
  await first.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  o.office.store.updateSession(sid, { status: "idle" })
  const actor = await reopen(o, first)
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(state(o, sid)).toEqual({ status: "idle", waiting_on: [], capped: false })
  expect(await say(o, actor, sid, "b")).toBe("two")
  expect(o.kinds.slice(before)).toEqual(["chat"])
  const runIds = session(o, sid).run_ids
  expect(runIds).toEqual([old, actor.runId!])
  // The old run keeps yian's end; the fresh run links to it.
  expect(o.office.store.getRun(old)?.endReason ?? null).toBeNull()
  expect(o.office.store.getRun(actor.runId!)?.replacesRunId).toBe(old)
  expect(o.jobs.at(-1)!.seed).toMatchObject({ log: path.join(o.office.paths.runs, old, "log.jsonl") })
  // The fresh run carried the conversation.
  expect(lastAsked(fake, "one")).toBe(true)
})

test("a message over the cap to a session whose run yian ended is held for the fresh run a raise starts", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  const old = first.runId!
  await first.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  // The office died after the run ended, before the session's end was stored.
  o.office.store.updateSession(sid, { status: "idle" })
  const actor = await reopen(o, first)
  // Over the company's $5 cap.
  o.office.store.updateSession(sid, { cost: 6 })
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(await actor.prompt("b")).toBe("queued")
  expect(o.kinds.length).toBe(before)
  expect(actor.hasWorker).toBe(false)
  expect(o.office.store.getRun(old)?.endReason ?? null).toBeNull()
  await actor.setCostCap(20)
  expect(o.kinds.slice(before)).toEqual(["chat"])
  await waitFor(() => texts(o, sid).includes("two") && status(o, sid) === "idle", { what: "the held message's reply" })
  expect(session(o, sid).run_ids).toEqual([old, actor.runId!])
  // The old run keeps yian's end; the fresh run links to it.
  expect(o.office.store.getRun(old)?.endReason ?? null).toBeNull()
  expect(o.office.store.getRun(actor.runId!)?.replacesRunId).toBe(old)
  expect(o.jobs.at(-1)!.seed).toMatchObject({ log: path.join(o.office.paths.runs, old, "log.jsonl") })
  // The fresh run carried the conversation and the held message.
  expect(lastAsked(fake, "one")).toBe(true)
  expect(lastAsked(fake, "\\nb\\n")).toBe(true)
})

test("a fresh run's start with held image messages past the start frame's bytes still starts, and every message reaches the model", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" }, { content: "three" }, { content: "four" })
  const o = await chatOffice(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  await first.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  // The office died after the run ended, before the session's end was stored.
  o.office.store.updateSession(sid, { status: "idle" })
  await reopen(o, first).then((actor) => actor.close())
  const image = (data: string) => ({ bytes: Buffer.from(data, "base64"), mime: "image/gif" as const, name: null })
  const gifs = [GIF, `${GIF.slice(0, -4)}AQA7`, `${GIF.slice(0, -4)}AgA7`].map(image)
  // Room for one held message's send, which names its image's file under the runs folder, and not for two, however
  // long the temp folder's path.
  const actor = makeActor(o, sid, { startBytes: 600 + o.office.paths.runs.length })
  o.office.store.updateSession(sid, { cost: 6 })
  await actor.restore()
  for (const [n, gif] of gifs.entries()) expect(await actor.prompt(`look ${n}`, { images: [gif] })).toBe("queued")
  await actor.setCostCap(20)
  await waitFor(() => texts(o, sid).length >= 2 && status(o, sid) === "idle", { what: "the held messages' replies" })
  expect(o.jobs.at(-1)!.kind).toBe("chat")
  expect(o.jobs.at(-1)!.deliver.length).toBeLessThan(gifs.length)
  const asked = JSON.stringify(fake.requests().slice(1).map((request) => request.messages))
  for (const gif of gifs) expect(asked).toContain(`data:image/gif;base64,${Buffer.from(gif.bytes).toString("base64")}`)
})

test("an unreadable run log sleeps and its next message starts a fresh run", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  const old = first.runId!
  const actor = await reopen(o, first)
  // Emptied: yian can't inspect it.
  fs.writeFileSync(path.join(o.office.paths.runs, old, "log.jsonl"), "")
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(status(o, sid)).toBe("idle")
  expect(o.logs.some((line) => line.includes(sid) && line.includes("(RangeError)"))).toBe(true)
  // Ended at restore: no run view finds it with no outcome while the session sleeps.
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  expect(await say(o, actor, sid, "b")).toBe("two")
  expect(o.kinds.slice(before)).toEqual(["chat"])
  // Its log can't be read, so the fresh run has no history to take.
  expect(o.jobs.at(-1)!.seed).toBeNull()
  expect(session(o, sid).run_ids).toEqual([old, actor.runId!])
})

test("a run log of an older schema sleeps, ended couldnt resume, and Run Logs names its schema; the next message starts afresh", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  const old = first.runId!
  const actor = await reopen(o, first)
  // As the yian before an update wrote it: yian reads only its own schema.
  const log = path.join(o.office.paths.runs, old, "log.jsonl")
  fs.writeFileSync(log, fs.readFileSync(log, "utf8").replaceAll(`"schema":${SCHEMA},`, `"schema":${SCHEMA - 1},`))
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(status(o, sid)).toBe("idle")
  expect(o.logs.some((line) => line.includes(sid) && line.includes("(RunLogSchemaError)"))).toBe(true)
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  expect(o.office.runs.page().runs.find((r) => r.run_id === old)).toMatchObject({ status: "failed", reason: COULDNT_RESUME })
  expect(await o.office.runs.detail(old)).toMatchObject({
    log_state: "unsupported_schema",
    log_message: `This log uses run-log schema ${SCHEMA - 1}, which is older than this office supports`,
  })
  // Its messages can't be read, so an office started after the update shows none of them.
  expect(new Transcript(o.office.paths.runs).messages(sid, [old])).toEqual([])
  expect(await say(o, actor, sid, "b")).toBe("two")
  expect(o.kinds.slice(before)).toEqual(["chat"])
  expect(o.jobs.at(-1)!.seed).toBeNull()
  expect(session(o, sid).run_ids).toEqual([old, actor.runId!])
})

test("a run log cut inside its run start sleeps, ended couldnt resume, and its next message starts an unseeded run", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  const old = first.runId!
  const actor = await reopen(o, first)
  // Only its run_started record: yian reads it unstarted, and nothing can move it on.
  const log = path.join(o.office.paths.runs, old, "log.jsonl")
  fs.writeFileSync(log, `${fs.readFileSync(log, "utf8").split("\n")[0]!}\n`)
  expect(inspectRun(log).status).toBe("unstarted")
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(status(o, sid)).toBe("idle")
  expect(o.logs).toContainEqual(`session ${sid}: its run's log ends inside its run start`)
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  expect(o.office.runs.page().runs.find((r) => r.run_id === old)).toMatchObject({
    status: "failed",
    reason: COULDNT_RESUME,
  })
  expect(await say(o, actor, sid, "b")).toBe("two")
  expect(o.kinds.slice(before)).toEqual(["chat"])
  // Its inputs were never recorded, so the fresh run has no history to take.
  expect(o.jobs.at(-1)!.seed).toBeNull()
  expect(session(o, sid).run_ids).toEqual([old, actor.runId!])
})

test("a run log that was never written sleeps and its next message starts a fresh run", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  const old = first.runId!
  const actor = await reopen(o, first)
  neverStarted(o.office, old)
  const before = o.kinds.length
  const errors = spyOn(console, "error")
  try {
    await actor.restore()
    expect(o.kinds.length).toBe(before)
    expect(status(o, sid)).toBe("idle")
    // Recorded at restore, so Run Logs lists it failed now, not interrupted until the next message.
    expect(o.office.store.getRun(old)).toMatchObject({ endReason: COULDNT_START, endedAt: expect.any(String) })
    expect(o.office.runs.page().runs.find((r) => r.run_id === old)).toMatchObject({
      status: "failed",
      reason: COULDNT_START,
    })
    expect(errors.mock.calls.some((call) => String(call[0]).includes("has no recorded outcome"))).toBe(false)
  } finally {
    errors.mockRestore()
  }
  expect(await say(o, actor, sid, "a")).toBe("one")
  expect(o.kinds.slice(before)).toEqual(["chat"])
  expect(session(o, sid).run_ids).toEqual([old, actor.runId!])
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_START)
})

test("a started run whose folder is gone at restore couldnt resume, and its fresh run isnt seeded", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" }, { content: "three" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  await waitFor(() => !first.hasWorker, { what: "the run to rest" })
  // A second run, so an older run with a log is there to seed from.
  fs.appendFileSync(path.join(o.office.paths.runs, first.runId!, "log.jsonl"), "garbage\n")
  expect(await say(o, first, sid, "b")).toBe("two")
  const started = first.runId!
  const actor = await reopen(o, first)
  fs.rmSync(path.join(o.office.paths.runs, started), { recursive: true })
  await actor.restore()
  expect(status(o, sid)).toBe("idle")
  expect(o.office.store.getRun(started)?.endReason).toBe(COULDNT_RESUME)
  expect(o.logs).toContainEqual(`session ${sid}: its run's log is gone`)
  const before = o.jobs.length
  expect(await say(o, actor, sid, "c")).toBe("three")
  expect(o.jobs.slice(before).map((job) => [job.kind, job.seed])).toEqual([["chat", null]])
  expect(o.office.store.getRun(started)?.endReason).toBe(COULDNT_RESUME)
})

test("end on a restored session whose folder is gone fails it", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  for (const logged of [false, true]) {
    const s = await h.harness.startSession("minh", h.folder)
    await waitFor(() => status(h, s.id) === "idle" && !running(h.registry, s.id), { what: "the first turn" })
    const old = session(h, s.id).run_ids.at(-1)!
    const log = path.join(h.office.paths.runs, old, "log.jsonl")
    // Restore builds no run spec for a run with no log, nor for one whose log can't be read.
    if (logged) fs.writeFileSync(log, "")
    else neverStarted(h.office, old)
    await h.reopen()
    await h.harness.restore()
    expect(status(h, s.id)).toBe("idle")
    fs.renameSync(h.folder, `${h.folder}.moved`)
    try {
      await expect(h.harness.end(s.id)).rejects.toMatchObject({ status: 422 })
    } finally {
      fs.renameSync(`${h.folder}.moved`, h.folder)
    }
    expect(status(h, s.id)).toBe("failed")
    expect(h.store.getRun(old)?.endReason).toBe(logged ? COULDNT_RESUME : COULDNT_START)
  }
})

/** Moves the session folder of `h` away; the returned function moves it back, as the test's end does if it didn't. */
function moveFolder(h: HarnessOffice): () => void {
  const moved = `${h.folder}.moved`
  fs.renameSync(h.folder, moved)
  const back = () => {
    if (fs.existsSync(moved)) fs.renameSync(moved, h.folder)
  }
  onTestFinished(back)
  return back
}

/** Checks a message to session `sid` is refused 422 `code` without naming `folder`, and leaves the session idle. */
async function refusedForFolder(h: HarnessOffice, sid: string, code: string, folder: string): Promise<void> {
  const error = await h.harness.prompt(sid, "while gone").then(
    () => null,
    (error: unknown) => error,
  )
  expect(error).toMatchObject({ status: 422, code })
  expect((error as Error).message).not.toContain(folder)
  expect(status(h, sid)).toBe("idle")
}

/** A started session of `h`, idle with no worker running. */
async function idleSession(h: HarnessOffice): Promise<string> {
  const s = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, s.id) === "idle" && !running(h.registry, s.id), { what: "the first turn" })
  return s.id
}

test("a chat whose folder is gone at restore still switches its model, and finds no message it doesn't hold", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  const o = await chatOffice(fake)
  const { actor, sid } = await asleep(o)
  fs.rmSync(session(o, sid).cwd, { recursive: true })
  await actor.restore()
  // None of these builds the chat's spec, which its folder would refuse.
  const switched = await actor.setModel(OFFICE, "stub-2")
  expect([switched.connection, switched.model]).toEqual([OFFICE, "stub-2"])
  expect(await outcome(actor.withdraw(newId(), { by: CEO }))).toBe("404 not_found")
  expect(await outcome(actor.setDelivery(newId(), "queue", { by: CEO }))).toBe("404 not_found")
})

test("a run waiting at its turn whose folder is gone at restore sleeps until its folder is back", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  const h = await makeHarness(fake)
  const sid = await idleSession(h)
  const runIds = session(h, sid).run_ids
  await h.reopen()
  const back = moveFolder(h)
  const before = h.kinds.length
  await h.harness.restore()
  expect(status(h, sid)).toBe("idle")
  expect(h.kinds.length).toBe(before)
  expect(running(h.registry, sid)).toBe(false)
  await refusedForFolder(h, sid, "invalid_body", h.folder)
  back()
  await h.harness.prompt(sid, "b")
  await waitFor(() => texts(h, sid).includes("one") && status(h, sid) === "idle", { what: "the reply" })
  expect(h.kinds.slice(before)).toEqual(["advance"])
  expect(session(h, sid).run_ids).toEqual(runIds)
})

test("a reply the stop cut, whose folder is gone at restore, resumes once its folder is back", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "slow", hold: true }, { content: "two" }, { content: "three" })
  const h = await makeHarness(fake)
  const sid = await idleSession(h)
  const runIds = session(h, sid).run_ids
  await h.harness.prompt(sid, "a")
  await fake.waitForRequests(1, 30_000)
  // The office stops mid-reply: the run is left stopped.
  await h.reopen()
  fake.release()
  const back = moveFolder(h)
  const before = h.kinds.length
  await h.harness.restore()
  expect(status(h, sid)).toBe("idle")
  expect(h.kinds.length).toBe(before)
  await refusedForFolder(h, sid, "invalid_body", h.folder)
  back()
  await h.harness.prompt(sid, "b")
  // The stopped run resumes; no fresh run replaces it.
  expect(h.kinds.slice(before)[0]).toBe("advance")
  await waitFor(() => texts(h, sid).includes("two") && status(h, sid) === "idle" && !running(h.registry, sid), {
    what: "the resumed reply",
  })
  expect(fake.requests().some((r) => JSON.stringify(r.messages).includes("\\nb\\n"))).toBe(true)
  expect(session(h, sid).run_ids).toEqual(runIds)
})

test("an unsafe folder at restore leaves the session asleep", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  const h = await makeHarness(fake)
  const sid = await idleSession(h)
  const cwd = session(h, sid).cwd
  await h.reopen()
  // Its folder is now inside the office's own files.
  h.store.updateSession(sid, { cwd: h.office.paths.company })
  const before = h.kinds.length
  await h.harness.restore()
  expect(status(h, sid)).toBe("idle")
  expect(h.kinds.length).toBe(before)
  const company = fs.realpathSync(h.office.paths.company)
  await refusedForFolder(h, sid, "unsafe_workspace", company)
  // Restore's own line names the error's type, never a path; only the refusal's line names the paths.
  const restored = h.logs.filter((line) => line.includes(sid) && line.includes("at restore"))
  expect(restored).toEqual([`session ${sid}: its folder can't be used at restore (HarnessError)`])
  const named = h.logs.filter((line) => line.includes(company))
  expect(named.length).toBeGreaterThan(0)
  expect(named.every((line) => line.startsWith(`session ${sid}: a session folder was refused: `))).toBe(true)
  h.store.updateSession(sid, { cwd })
  await h.harness.prompt(sid, "b")
  await waitFor(() => texts(h, sid).includes("one") && status(h, sid) === "idle", { what: "the reply" })
})

test("a waiting runs questions are reconciled at the first message once its folder is back", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION)
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  const runId = first.runId!
  // The office died before it stored the model's question: the call is pending with none.
  const ask = spyOn(o.answers, "ask").mockImplementation((question) => question)
  await first.prompt("hi")
  await waitFor(() => fake.requests().length === 1 && !first.hasWorker, { what: "the run waiting on its call" })
  ask.mockRestore()
  // And a question whose call the run no longer waits on.
  const t = now()
  const gone = o.office.store.addQuestion(
    Question.parse({
      id: newId(),
      session_id: sid,
      run_id: runId,
      node_id: null,
      call_id: `${runId}/gone`,
      source: "ask_question",
      asker: "minh",
      addressee: CEO,
      question: "Gone?",
      status: "open",
      created_at: t,
      updated_at: t,
    }),
  )
  await reopen(o, first)
  let folderGone = true
  const actor = makeActor(o, sid, {
    spec: async (s) => {
      if (folderGone) throw new HarnessError(422, "invalid_body", "cwd is not a folder")
      return o.ctx.spec(s)
    },
  })
  const before = o.kinds.length
  await actor.restore()
  expect(status(o, sid)).not.toBe("failed")
  expect(o.kinds.length).toBe(before)
  expect(o.office.store.getQuestion(gone.id)!.status).toBe("open")
  expect(o.office.store.listQuestions({ sessionId: sid }).map((q) => q.question)).toEqual(["Gone?"])
  folderGone = false
  fake.script({ content: "A it is." })
  await actor.prompt("A")
  // Reconciled before the message: the stale question gone, the pending call's stored and answered by it.
  expect(o.office.store.getQuestion(gone.id)!.status).toBe("stale")
  const asked = o.office.store.listQuestions({ sessionId: sid }).filter((q) => q.question === "Which?")
  expect(asked).toHaveLength(1)
  expect(asked[0]!.answer).toBe("A")
  await waitFor(() => texts(o, sid).includes("A it is.") && status(o, sid) === "idle", { what: "the reply" })
  expect(o.office.store.getQuestion(asked[0]!.id)!.status).toBe("consumed")
})

test("an ending session whose folder is gone at restore still fails", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "slow", hold: true })
  const h = await makeHarness(fake)
  const sid = await idleSession(h)
  const runId = session(h, sid).run_ids.at(-1)!
  await h.harness.prompt(sid, "a")
  await fake.waitForRequests(1, 30_000)
  await h.reopen()
  fake.release()
  // The office stopped as the session was ending; left open it could never be ended.
  h.store.updateSession(sid, { status: "ending" })
  moveFolder(h)
  await h.harness.restore()
  expect(status(h, sid)).toBe("failed")
  expect(h.store.getRun(runId)?.endReason).toBe(COULDNT_RESUME)
})

test("a session whose connection cant be resolved at restore waits for it, and its reply goes on once it can", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "slow", hold: true })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await heldReply(fake, first, "a")
  const runId = first.runId!
  await stopMidReply(o, first)
  const actor = makeActor(o, sid, { checkMs: 20 })
  // The store can't be used any more, as a removed sign-in.
  fs.chmodSync(storeFile(o), 0o644)
  const before = o.kinds.length
  await actor.restore()
  expect([status(o, sid), session(o, sid).model_note, errors(o, sid)]).toEqual(["waiting", unusableNote(), [unusableNote()]])
  expect(o.kinds.length).toBe(before)
  fake.release()
  fake.script({ content: "read now" })
  fs.chmodSync(storeFile(o), 0o600)
  await waitFor(() => texts(o, sid).at(-1) === "read now" && status(o, sid) === "idle", { what: "the reply" })
  expect([session(o, sid).run_ids, session(o, sid).model_note]).toEqual([[runId], null])
})

test("a chat at rest whose run has a message it never took waits too when its connections can't be read at restore", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "lost", hold: true }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await first.prompt("a")
  await waitFor(() => texts(o, sid).length === 1 && status(o, sid) === "idle", { what: "the first reply" })
  await heldReply(fake, first, "b")
  first.close()
  process.kill(-o.registry.get(sid)!.pgid, "SIGKILL")
  await waitFor(() => o.registry.get(sid) === undefined, { what: "the worker to exit" })
  const actor = makeActor(o, sid, { checkMs: 20 })
  // As if the kill had come before the run took the message.
  const log = path.join(o.office.paths.runs, session(o, sid).run_ids[0]!, "log.jsonl")
  const lines = fs.readFileSync(log, "utf8").split("\n")
  const sent = lines.findLastIndex((line) => line.includes('"__start__.') && line.includes('"b"'))
  fs.writeFileSync(log, `${lines.slice(0, sent + 1).join("\n")}\n`)
  fs.chmodSync(storeFile(o), 0o644)
  await actor.restore()
  expect([status(o, sid), errors(o, sid)]).toEqual(["waiting", [unusableNote()]])
  fs.chmodSync(storeFile(o), 0o600)
  await waitFor(() => texts(o, sid).at(-1) === "two" && status(o, sid) === "idle", { what: "the reply" })
  expect([fake.requests().length, session(o, sid).run_ids.length]).toEqual([3, 1])
})

test("an ending session whose run yian ended ends at restore", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  const old = first.runId!
  await first.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  // The office died after the run succeeded, before the session's end was stored.
  o.office.store.updateSession(sid, { status: "ending" })
  const actor = await reopen(o, first)
  const ended: [string, string][] = []
  o.hooks.sessionEnded.push((s) => void ended.push([s.id, s.status]))
  const before = o.kinds.length
  await actor.restore()
  expect(status(o, sid)).toBe("ended")
  expect(o.kinds.length).toBe(before)
  expect(o.office.store.getRun(old)?.endReason ?? null).toBeNull()
  await waitFor(() => ended.length > 0, { what: "the session ended" })
  expect(ended).toEqual([[sid, "ended"]])
})

test("an ending session whose run yian failed ends at restore with yian's failure", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500, hold: true })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  const old = first.runId!
  await heldReply(fake, first, "a")
  // The fresh run that would replace the failed reply's can't start: the failed run stays the session's.
  const resolve = spyOn(o.office.connections, "resolve").mockRejectedValue(new Error("the connection can't be read"))
  fake.release()
  await waitFor(() => status(o, sid) === "failed", { what: "the failed session" })
  resolve.mockRestore()
  // The office died after the run failed, before the session's end was stored.
  o.office.store.updateSession(sid, { status: "ending" })
  const actor = await reopen(o, first)
  const finished: (Frame | null)[] = []
  o.hooks.runFinished.push((_s, runId, frame) => void (runId === old && finished.push(frame)))
  await actor.restore()
  expect(status(o, sid)).toBe("failed")
  expect(o.office.store.getRun(old)?.endReason ?? null).toBeNull()
  await waitFor(() => finished.length > 0, { what: "the run finished" })
  // Yian's failure, in a worker result frame's form.
  expect(finished[0]).toMatchObject({ status: "failed", run_id: old, failure: { node_id: expect.any(String) } })
})

/** A started session whose run yian ended (its session's end was never stored, so it is idle), under a new actor not
 *  yet restored; `old` is that run. */
async function endedWhileLive(o: ChatOffice): Promise<{ actor: SessionActor; sid: string; old: string }> {
  const { actor: first, sid } = await startActor(o)
  const old = first.runId!
  await first.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  o.office.store.updateSession(sid, { status: "idle" })
  return { actor: await reopen(o, first), sid, old }
}

test("end on a session whose run yian ended ends it without a fresh run", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, old } = await endedWhileLive(o)
  await actor.restore()
  const ended: string[] = []
  o.hooks.sessionEnded.push((s) => void ended.push(s.status))
  const before = o.kinds.length
  await actor.end()
  expect(status(o, sid)).toBe("ended")
  await waitFor(() => ended.length > 0, { what: "the session ended" })
  expect(ended).toEqual(["ended"])
  expect(o.kinds.length).toBe(before)
  expect(session(o, sid).run_ids).toEqual([old])
  expect(o.office.store.getRun(old)?.endReason ?? null).toBeNull()
})

test("fail on a session whose run yian ended writes no end reason", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, old } = await endedWhileLive(o)
  await actor.restore()
  const ended: string[] = []
  o.hooks.sessionEnded.push((s) => void ended.push(s.status))
  const before = o.kinds.length
  await actor.fail()
  expect(status(o, sid)).toBe("failed")
  await waitFor(() => ended.length > 0, { what: "the session ended" })
  // Time for a hard stop's cancel job to have spawned.
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(o.kinds.length).toBe(before)
  expect(o.office.store.getRun(old)?.endReason ?? null).toBeNull()
})

test("a question on a run yian ended goes stale at restore, answered or not, and the session is idle", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, old } = await endedWhileLive(o)
  // An office that died before it handled the call's close left its card open and the session waiting on it.
  const t = now()
  const asked = (name: string) => o.office.store.addQuestion(
    Question.parse({
      id: newId(),
      session_id: sid,
      run_id: old,
      node_id: null,
      call_id: `${old}/${name}`,
      source: "ask_question",
      asker: "minh",
      addressee: CEO,
      question: "Which?",
      status: "open",
      created_at: t,
      updated_at: t,
    }),
  )
  const open = asked("open")
  // Nor did it hand the run an answer it had stored.
  const unread = asked("unread")
  o.office.store.answerQuestion(unread.id, "A", "text", { person: CEO })
  o.office.store.updateSession(sid, { status: "waiting", waiting_on: [CEO] })
  const before = o.kinds.length
  await actor.restore()
  expect([open, unread].map(({ id }) => o.office.store.getQuestion(id)!.status)).toEqual(["stale", "stale"])
  expect(state(o, sid)).toEqual({ status: "idle", waiting_on: [], capped: false })
  expect(o.kinds.length).toBe(before)
})

/** Has the office of `h` hear nothing more from its workers once the returned function is called, as an office that
 *  died while a worker went on. */
function deafen(h: HarnessOffice): () => void {
  let dead = false
  const deaf = (handlers: WorkerHandlers<Worker>) => {
    for (const name of ["event", "deliverReply", "result", "error", "exited", "parked"] as const) {
      const own = handlers[name]!.bind(handlers) as (...args: unknown[]) => void
      Object.assign(handlers, { [name]: (...args: unknown[]) => (dead ? undefined : own(...args)) })
    }
    return handlers
  }
  const { spawn, next } = h.registry
  h.registry.spawn = (job, dir, handlers, options) => spawn(job, dir, deaf(handlers), options)
  h.registry.next = (worker, job, handlers) => next(worker, job, deaf(handlers))
  return () => void (dead = true)
}

test("an answer a run took as the office died stays taken when that run has succeeded", async () => {
  const h = await makeHarness(await fakeLlm(), { files: GATE_FILES })
  const die = deafen(h)
  const s = await h.harness.startSession("minh", h.folder)
  const q = await card(h, s.id, "ask")
  await waitFor(() => !running(h.registry, s.id), { what: "the run to wait" })
  die()
  await h.harness.answer(q.id, GATE_ANSWER, "option")
  const log = path.join(h.office.paths.runs, session(h, s.id).run_ids[0]!, "log.jsonl")
  await waitFor(() => inspectRun(log).status === "succeeded", { what: "the run to succeed" })
  await h.reopen()
  await h.harness.restore()
  expect(h.store.getQuestion(q.id)).toMatchObject({ status: "consumed", answer: GATE_ANSWER })
})

const QUOTED: ScriptedReply = { tool_calls: [{ name: "toolbox_quote", arguments: {} }] }
const ASKS = { rules: [{ effect: "ask", kind: "tool", pattern: "host toolbox quote" }] }

test.each([
  ["ask_question", ASK_QUESTION, "B"],
  ["approval", QUOTED, YES],
] as const)("an %s card whose answer a reply read stays taken as the chat ends over its cap", async (source, asks, said) => {
  const fake = await fakeLlm()
  onTestFinished(() => fake.release())
  fake.script(asks, { content: "never seen", hold: true })
  const quote: OfficeTool = { description: "Quotes a price.", parameters: EMPTY, call: async () => "5" }
  const h = await makeHarness(fake, { files: { "rules.yaml": JSON.stringify(ASKS) }, groups: { toolbox: { quote } } })
  const die = deafen(h)
  const s = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  await h.harness.prompt(s.id, "hi")
  const q = await card(h, s.id, source)
  await waitFor(() => status(h, s.id) === "waiting" && !running(h.registry, s.id), { what: "the run to wait" })
  die()
  await h.harness.answer(q.id, said, "option")
  await fake.waitForRequests(2)
  h.store.updateSession(s.id, { cost: 6 })
  await h.reopen()
  await h.harness.restore()
  await h.harness.end(s.id)
  await waitFor(() => status(h, s.id) === "ended", { what: "the end" })
  expect(h.store.getQuestion(q.id)).toMatchObject({ status: "consumed", answer: said })
})

test("a restart settles the answers of a session that finished as the office stopped", async () => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const { id: sid } = await h.harness.startSession("minh", h.folder)
  const { worker, handlers, job } = workers[0]!
  const callId = `${job.run_id}/c1`
  await handlers.toolCall(worker, "company", "ask_question", ASKED, callId)
  const q = h.store.getQuestionByCall(callId)!
  await h.harness.answer(q.id, "A", "text")
  await h.harness.abandon(sid, OFFICE_STOPPED)
  // Its worker had the answer, and never said whether the run took it.
  expect([status(h, sid), h.store.getQuestion(q.id)!.status]).toEqual(["ended", "answered"])
  await h.reopen()
  await h.harness.restore()
  expect(h.store.getQuestion(q.id)!.status).toBe("stale")
})

test("restore fails a live session that never got a run", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { actor: other, sid } = await asleep(o)
  // The office died before its run.
  const orphan = await newSession(o)
  const ended: [string, string][] = []
  o.hooks.sessionEnded.push((s) => void ended.push([s.id, s.status]))
  const actor = makeActor(o, orphan)
  await Promise.all([actor.restore(), other.restore()])
  expect(status(o, orphan)).toBe("failed")
  await waitFor(() => ended.length > 0, { what: "the session ended" })
  expect(ended).toEqual([[orphan, "failed"]])
  expect(actor.hasWorker || other.hasWorker).toBe(false)
  expect(status(o, sid)).toBe("idle")
})

test("a restart in a reply whose login is of another kind now pauses the chat; Esc ends the reply, and the chat goes on there", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "lost", hold: true }, { api: "responses", content: "three" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  const run = first.runId!
  await heldReply(fake, first, "b")
  const actor = await stopMidReply(o, first)
  fake.release()
  // Another kind of login took the office's name while it was down: the reply can't move to it.
  await relogin(o, fake)
  await actor.restore()
  await waitFor(() => status(o, sid) === "waiting" && !actor.hasWorker, { what: "the pause" })
  expect(session(o, sid).model_note).toBe(stuckNote(OFFICE))
  await actor.interrupt()
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the reply's end" })
  expect(await say(o, actor, sid, "c")).toBe("three")
  // The reply is read from the run's log, which may come before its worker says that the call went well.
  await waitFor(() => session(o, sid).model_note === reloginNote(OFFICE), { what: "the note" })
  expect(session(o, sid).run_ids).toEqual([run])
  const asked = JSON.stringify(fake.requests().at(-1)?.input ?? [])
  expect(["one", "\"b\"", "\"c\""].map((text) => asked.includes(text))).toEqual([true, true, true])
  expect(fake.requests()).toHaveLength(3)
})

test("a resume refused after a tool spec change carries history", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "lost", hold: true }, { content: "two" }, { content: "three" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  const old = first.runId!
  await heldReply(fake, first, "b")
  first.close()
  await o.registry.close(sid)
  fake.release()
  // The new office serves one more toolbox tool: yian refuses to resume the run with another tool spec.
  const extra = { description: "Does something new.", parameters: EMPTY, call: () => "ok" }
  const actor = makeActor(o, sid, {
    spec: async (s) => {
      const spec = await o.ctx.spec(s)
      return {
        ...spec,
        groups: (c) => {
          const built = spec.groups(c)
          return { ...built, toolbox: { ...built.toolbox, extra } }
        },
      }
    },
  })
  const before = o.kinds.length
  await actor.restore()
  await waitFor(() => o.kinds.length === before + 2 && !actor.hasWorker && status(o, sid) === "idle", {
    what: "the fresh run at its turn",
  })
  expect(o.kinds.slice(before)).toEqual(["advance", "chat"])
  expect(session(o, sid).run_ids).toEqual([old, actor.runId!])
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  expect(o.jobs.at(-1)!.seed).toMatchObject({ log: path.join(o.office.paths.runs, old, "log.jsonl") })
  await say(o, actor, sid, "c")
  expect(lastAsked(fake, "one")).toBe(true)
})

test("restore twice does nothing the second time", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "lost", hold: true }, { content: "back" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await heldReply(fake, first, "a")
  const actor = await stopMidReply(o, first)
  fake.release()
  const before = o.kinds.length
  await actor.restore()
  await waitFor(() => texts(o, sid).includes("back") && status(o, sid) === "idle" && !actor.hasWorker, {
    what: "the resumed reply",
  })
  await actor.restore()
  expect(o.kinds.slice(before)).toEqual(["advance"])
})

// Python's test_restart.py, in its words.

/** Kills `sid`'s live worker's process group, as a crash would. */
function kill(o: ChatOffice, sid: string): void {
  process.kill(-o.registry.get(sid)!.pgid, "SIGKILL")
}

/** An office tool, `block` in the toolbox (`groups`, for `chatOffice`), whose call never returns; `entered`
 *  resolves once it is called. */
function blocker(): { groups: Record<string, Record<string, OfficeTool>>; entered: Promise<void> } {
  let called!: () => void
  const entered = new Promise<void>((resolve) => (called = resolve))
  const block: OfficeTool = {
    description: "Blocks.",
    parameters: EMPTY,
    call: () => {
      called()
      return new Promise<never>(() => {})
    },
  }
  return { groups: { toolbox: { block } }, entered }
}

/** A model turn that calls the toolbox's `block`. */
const BLOCK: ScriptedReply = { tool_calls: [{ name: "toolbox_block", arguments: {} }] }

/** Session `sid`'s assistant parts, each as its type and its text or state, with `live` giving the calls in
 *  flight. */
function parts(o: ChatOffice, sid: string, live?: LiveCalls): [string, string][] {
  return o.transcript
    .messages(sid, session(o, sid).run_ids, live)
    .filter((message) => message.role === "assistant")
    .flatMap((message) =>
      message.parts.map((part): [string, string] =>
        part.type === "text" ? ["text", part.text] : [part.type, part.type === "tool" ? part.state : ""],
      ),
    )
}

test("a killed worker resumes the same run", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "lost", hold: true }, { content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  const runId = actor.runId!
  await heldReply(fake, actor, "a")
  const before = o.kinds.length
  kill(o, sid)
  await waitFor(() => texts(o, sid).includes("one") && status(o, sid) === "idle" && !actor.hasWorker, {
    what: "the resumed reply",
  })
  // The advance resumed the run, which waits at its turn again.
  expect(o.kinds.slice(before)).toEqual(["advance"])
  expect(state(o, sid)).toEqual({ status: "idle", waiting_on: [], capped: false })
  expect(await say(o, actor, sid, "b")).toBe("two")
  expect(session(o, sid).run_ids).toEqual([runId])
  expect(texts(o, sid, "user")).toContain("a")
})

test("a second kill in a row fails the session", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "lost", hold: true }, { content: "lost again", hold: true })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await heldReply(fake, actor, "a")
  const first = o.registry.get(sid)!
  const before = o.jobs.length
  kill(o, sid)
  await fake.waitForRequests(2, 30_000)
  expect(o.registry.get(sid)).not.toBe(first)
  kill(o, sid)
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  // The failure hard-stops the run with a cancel job the finish doesn't await, so only the respawns count.
  expect(o.jobs.slice(before).filter((job) => job.advance).map((job) => job.kind)).toEqual(["advance"])
  // Left open for the manager.
  const item = session(o, sid).work_item_id!
  expect(o.office.store.getWorkItem(item)!.status).toBe("in_progress")
})

test("a new office leaves an idle session asleep until its next message", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  expect(await say(o, first, sid, "a")).toBe("one")
  const actor = await reopen(o, first)
  // Left for the next office.
  expect(status(o, sid)).toBe("idle")
  const before = o.kinds.length
  await actor.restore()
  expect(o.kinds.length).toBe(before)
  expect(actor.hasWorker).toBe(false)
  expect(status(o, sid)).toBe("idle")
  // The message wakes it.
  expect(await say(o, actor, sid, "b")).toBe("two")
  expect(session(o, sid).run_ids).toHaveLength(1)
})

test("max turns counts turns from before a worker restart", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "lost", hold: true }, { content: "two" })
  const o = await chatOffice(fake, { defaults: { max_turns: 2 } })
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  await heldReply(fake, actor, "b")
  kill(o, sid)
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(texts(o, sid)).toEqual(["one", "two"])
})

test("an office that dies mid turn is reaped and its run resumed", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "never seen", hold: true }, { content: "Resumed." })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  const runId = first.runId!
  await heldReply(fake, first, "a")
  const old = o.registry.get(sid)!
  // The office died: nothing of it acts on its worker again, which still holds the run.
  first.close()
  // The next office's registry.
  const actor = makeActor(o, sid, { workers: followWorkers(makeRegistry(o.office.store)) })
  // Its spawn reaps the dead office's worker, then resumes the run.
  await actor.restore()
  expect(await old.wait(10_000)).not.toBeNull()
  fake.release()
  await waitFor(() => texts(o, sid).at(-1) === "Resumed." && status(o, sid) === "idle", {
    what: "the resumed turn",
  })
  expect(session(o, sid).run_ids).toEqual([runId])
  expect(lastAsked(fake, "\\na\\n")).toBe(true)
})

test("a worker that cant start at a wake fails only that wake", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "for b" }, { content: "for a" })
  const o = await chatOffice(fake)
  const [one, two] = [await asleep(o), await asleep(o)]
  await Promise.all([one.actor.restore(), two.actor.restore()])
  o.failNextSpawn()
  await expect(one.actor.prompt("a")).rejects.toMatchObject({ status: 503, code: "cant_wake" })
  await waitFor(() => !one.actor.hasWorker, { what: "the failed wake" })
  expect(status(o, one.sid)).toBe("idle")
  expect(await say(o, two.actor, two.sid, "b")).toBe("for b")
  // The failed one wakes once it can.
  expect(await say(o, one.actor, one.sid, "a")).toBe("for a")
})

test("a session whose restore fails fails alone and the others restore", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "read it" })
  const h = await makeHarness(fake)
  const sids: string[] = []
  for (let i = 0; i < 3; i++) {
    const s = await h.harness.startSession("minh", h.folder)
    await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
    sids.push(s.id)
  }
  const [broken, resumed, idle] = sids as [string, string, string]
  // Two runs restore must advance, and one at its turn; the first's run can't be built.
  await unreadAtRestart(h, broken, resumed)
  const spec = h.harness.spec.bind(h.harness)
  spyOn(h.harness, "spec").mockImplementation(async (session) => {
    if (session.id === broken) throw new Error("the store can't read this session")
    return spec(session)
  })
  // Doesn't throw.
  await h.harness.restore()
  expect(status(h, broken)).toBe("failed")
  await waitFor(() => texts(h, resumed).includes("read it") && status(h, resumed) === "idle", {
    what: "the resumed reply",
  })
  expect(status(h, idle)).toBe("idle")
  expect(h.registry.get(idle)).toBeUndefined()
})

test("a worker that dies again after good turns resumes again", async () => {
  const fake = await fakeLlm()
  fake.script(
    { content: "lost", hold: true },
    { content: "r0" },
    { content: "r1" },
    { content: "r2" },
    { content: "lost again", hold: true },
    { content: "r3" },
  )
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await heldReply(fake, actor, "t0")
  kill(o, sid)
  await waitFor(() => texts(o, sid).includes("r0") && status(o, sid) === "idle", { what: "the resume" })
  expect(await say(o, actor, sid, "t1")).toBe("r1")
  expect(await say(o, actor, sid, "t2")).toBe("r2")
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  await heldReply(fake, actor, "t3")
  kill(o, sid)
  await waitFor(() => texts(o, sid).at(-1) === "r3" && status(o, sid) === "idle", { what: "the second resume" })
  expect(texts(o, sid)).toEqual(["r0", "r1", "r2", "r3"])
})

test("a session ending when the office stops ends after restore", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "slow", hold: true }, { content: "done" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await heldReply(fake, first, "a")
  // The office stops before the worker sees the end.
  o.registry.get(sid)!.deliver = async () => true
  await first.end()
  expect(status(o, sid)).toBe("ending")
  const actor = await stopMidReply(o, first)
  fake.release()
  await actor.restore()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
})

test("a killed worker leaves no part unfinished", async () => {
  const fake = await fakeLlm()
  const gate = blocker()
  fake.script(BLOCK, { content: "Done.", hold: true })
  const o = await chatOffice(fake, { groups: gate.groups })
  const { actor, sid } = await startActor(o)
  await actor.prompt("a")
  await gate.entered
  expect(parts(o, sid, actor)).toEqual([["tool", "running"]])
  kill(o, sid)
  // The resumed run closed the call its crash cut; its next model call is the live reply, empty until it streams.
  await fake.waitForRequests(2, 30_000)
  const resumed = JSON.stringify([
    ["tool", "interrupted"],
    ["text", ""],
  ])
  // The live reply opens when its model call's event reaches the actor, which may follow the request.
  await waitFor(() => JSON.stringify(parts(o, sid, actor)) === resumed, { what: "the resumed reply" })
  fake.release()
  await waitFor(() => status(o, sid) === "idle" && texts(o, sid).includes("Done."), { what: "the reply" })
  expect(parts(o, sid, actor)).toEqual([
    ["tool", "interrupted"],
    ["text", "Done."],
  ])
})

/** Cuts run `runId`'s log, under `o`, just after the take commit of turn `node`, as a worker that died between the
 *  commit and its success leaves it, and drops what the transcript read of the log. */
function cutAfterTake(o: ChatOffice, runId: string, node: string): RunLogEntry[] {
  const log = path.join(o.office.paths.runs, runId, "log.jsonl")
  let end = -1
  for (const entry of iterRunRecords(log)) {
    const take = entry.kind === "pool_commit" && (entry.envelope.record as PoolCommitRecord).take !== null
    if (take && entry.nodeId === node) {
      end = entry.end
      break
    }
  }
  expect(end).toBeGreaterThan(0)
  fs.truncateSync(log, end)
  o.transcript.forget([runId])
  return [...iterRunRecords(log)]
}

/** Session `sid`'s user messages, each as its text and whether it waits unread, in the queue or the inbox. */
function sent(o: ChatOffice, sid: string): [string, "read" | "queued" | "unread"][] {
  return o.transcript
    .messages(sid, session(o, sid).run_ids)
    .filter((message) => message.role === "user")
    .map((message) => {
      const text = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
      return [text, message.unread !== true ? "read" : message.queued === true ? "queued" : "unread"]
    })
}

test("a take-back after a crash cut a turn between its take and its success finds the message read, and the resumed turn answers it once", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "lost", hold: true }, { content: "for a" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  const runId = first.runId!
  await heldReply(fake, first, "a")
  const actor = await stopMidReply(o, first)
  fake.release()
  cutAfterTake(o, runId, "chat#0/heard")
  const [a] = o.transcript.messages(sid, [runId]).filter((message) => message.role === "user")
  // No success accepted the take, so the office shows it unread and asks the run, which says it was read: the take
  // holds it through the resume, which makes the same commit again, so the withdraw takes nothing.
  expect(sent(o, sid)).toEqual([["a", "unread"]])
  const before = o.kinds.length
  expect(await outcome(actor.withdraw(a!.id, { by: CEO }))).toBe("409 already_read")
  expect(o.kinds.slice(before)).toEqual(["advance"])
  await waitFor(() => texts(o, sid).includes("for a") && status(o, sid) === "idle", { what: "the resumed reply" })
  expect(lastAsked(fake, "\\na\\n")).toBe(true)
  expect(sent(o, sid)).toEqual([["a", "read"]])
  expect(texts(o, sid)).toEqual(["for a"])
  expectSessionPages(o, sid)
})

test("a message sent while the worker was down, after a crash cut a turn between its take and its success, goes to the next turn", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "lost", hold: true }, { content: "for a", hold: true }, { content: "for b" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  const runId = first.runId!
  await heldReply(fake, first, "a")
  const actor = await stopMidReply(o, first)
  fake.release()
  const kept = cutAfterTake(o, runId, "chat#0/heard")
  // Its wake applies it before the run resumes, so the resumed take, which takes only what its commit took, leaves it.
  expect(await actor.queue("b")).toBe("queued")
  await fake.waitForRequests(2, 30_000)
  const after = [...iterRunRecords(path.join(o.office.paths.runs, runId, "log.jsonl"))].slice(kept.length)
  expect(after.slice(0, 2).map((entry) => [entry.kind, entry.nodeId])).toEqual([
    ["pool_commit", "__start__"],
    ["run_resumed", null],
  ])
  const taken = (entries: RunLogEntry[]) =>
    entries.flatMap((entry) => (entry.envelope.record as PoolCommitRecord).take?.events.map(Number) ?? [])
  expect(taken(after.filter((entry) => entry.nodeId === "chat#0/heard"))).toEqual(taken(kept.slice(-1)))
  expect([lastAsked(fake, "\\na\\n"), lastAsked(fake, "\\nb\\n")]).toEqual([true, false])
  await replyRunning(o)
  expect(sent(o, sid)).toEqual([
    ["a", "read"],
    ["b", "queued"],
  ])
  fake.release()
  await waitFor(() => texts(o, sid).includes("for b") && status(o, sid) === "idle", { what: "the next turn" })
  expect(lastAsked(fake, "\\nb\\n")).toBe(true)
  expect(texts(o, sid)).toEqual(["for a", "for b"])
  expect(sent(o, sid)).toEqual([
    ["a", "read"],
    ["b", "read"],
  ])
  expectSessionPages(o, sid)
})

test("a stopping office leaves no part unfinished", async () => {
  const fake = await fakeLlm()
  const gate = blocker()
  fake.script(BLOCK, { content: "never seen", hold: true })
  const o = await chatOffice(fake, { groups: gate.groups })
  const { actor, sid } = await startActor(o)
  await actor.prompt("a")
  await gate.entered
  // The registry's stop reaches the worker before the closed actor's answer to the call, so the call gets no result.
  await stopMidReply(o, actor)
  expect(parts(o, sid, actor)).toEqual([["tool", "interrupted"]])
})

test("restore interrupts tool parts a dead office left running", async () => {
  const fake = await fakeLlm()
  const gate = blocker()
  fake.script(BLOCK, { content: "Resumed." })
  const o = await chatOffice(fake, { groups: gate.groups })
  const { actor: first, sid } = await startActor(o)
  await first.prompt("a")
  await gate.entered
  // The office died, and its worker with it.
  first.close()
  kill(o, sid)
  await waitFor(() => o.registry.get(sid) === undefined, { what: "the worker gone" })
  // Nothing runs the run, so the log's call with no result is cut.
  expect(parts(o, sid)).toEqual([["tool", "interrupted"]])
  const actor = makeActor(o, sid)
  await actor.restore()
  await waitFor(() => status(o, sid) === "idle" && texts(o, sid).includes("Resumed."), { what: "the resumed reply" })
  expect(parts(o, sid, actor)).toEqual([
    ["tool", "interrupted"],
    ["text", "Resumed."],
  ])
})

test("an office restarted while workers were parked reaps them and restores each session", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const started = [await startActor(o), await startActor(o)]
  const parked: { pid: number; started: number | null }[] = []
  for (const { sid } of started) {
    await waitFor(() => o.registry.get(sid)?.parked === true, { what: "the worker to park" })
    const { pid } = o.registry.get(sid)!
    parked.push({ pid, started: startTime(pid) })
  }
  // The office died: a new office has its own registry and actors, while the old workers still run.
  const registry = o.newRegistry()
  const actors = started.map(({ sid }) => makeActor(o, sid, { workers: registry }))
  for (const actor of actors) await actor.restore()
  for (const [i, reply] of ["one", "two"].entries()) {
    const sid = started[i]!.sid
    expect(await say(o, actors[i]!, sid, reply)).toBe(reply)
    expect(session(o, sid).run_ids).toHaveLength(1)
    expect(sameProcess(parked[i]!.pid, parked[i]!.started!)).toBe(false)
  }
})
