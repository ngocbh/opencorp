/** The session actor's host loop rules that have no Python test of their own. */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { stringify } from "yaml"
import { loadFlow, runFlow } from "@ngocbh/yian"
import { ApiKeyCredentials, ConnectionStore, OAuthCredentials } from "@ngocbh/yian/llm_clients"
import { inspectRun, iterRunRecords, type Message as RunMessage, type RunLogEntry } from "@ngocbh/yian/run"
import { type Scheduler, SLEEP_CHUNK_MS } from "@ngocbh/yian/platform"
import { type LiveEvent, type Message, OFFICE, Question } from "@opencorp/protocol"
import {
  type ActorContext,
  CHECK_MS,
  INDEX_WAIT_MS,
  INTERRUPTED_CALL,
  type SessionActor,
  goneNote,
  memoryNote,
  reboundNote,
  reloginNote,
  unusableNote,
  type Wait,
} from "../../../src/features/chat/session_actor.ts"
import { MAIN_CHAT } from "../../../src/company/chat_flow.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { PING } from "../../../src/runtime/bus.ts"
import { YES } from "../../../src/runtime/questions/approval.ts"
import { ASK_QUESTION_CALL } from "../../../src/runtime/questions/ask.ts"
import { INTERRUPTED, MAX_ANSWER_BYTES } from "../../../src/runtime/questions/format.ts"
import {
  CARD_CLOSED,
  COULDNT_RESUME,
  COULDNT_START,
  ENDED_OVER_CAP,
  REBIND_REFUSED,
  WORKER_STOPPED,
} from "../../../src/runtime/runs/outcomes.ts"
import { newId, type QuestionRecord, StoreUnwritable } from "../../../src/runtime/store/store.ts"
import { LLM_CONFIG } from "../../../src/testing/fake_llm.ts"
import { type Delivery, MESSAGE_MOVED, STOP_REASON } from "../../../src/runtime/worker/job.ts"
import { type Worker, WorkerExists } from "../../../src/runtime/worker/spawn.ts"
import type { Frame } from "../../../src/runtime/worker/channel.ts"
import { shownMessage } from "../../../src/runtime/worker/main.ts"
import { errorName, type OfficeTool, type WorkerHandlers } from "../../../src/runtime/worker/rpc.ts"
import { CEO } from "../../server/helpers.ts"
import { person, TASK_SOP } from "../../company/helpers.ts"
import {
  readHeld,
  readMoves,
  readTakenBack,
  readUntoldEsc,
  writeMoves,
  writeTakenBack,
} from "../../../src/features/chat/moves.ts"
import { advanceJob, agentFlow, run as runJob } from "../../runtime/worker/helpers.ts"
import { fold } from "../codex/helpers.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import {
  advance as advanceChat,
  ASK_QUESTION,
  ASKED,
  PICK,
  TIMED_CHAT,
  asleep,
  callFinished,
  capGate,
  capItem,
  card,
  CHAT_FILES,
  type ChatOffice,
  CHAT_FLOW,
  chatOffice,
  EMPTY,
  errors,
  expectSessionPages,
  fakeLlm,
  fakeLogin,
  free,
  interrupts,
  LAN,
  lingering,
  livingWorkers,
  logPrefix,
  makeActor,
  makeHarness,
  message,
  newSession,
  noWorkersLeft,
  PRICES,
  PRICEY,
  reopen,
  replyRunning,
  relogin,
  resave,
  running,
  runLog,
  say,
  type ScriptedWorker,
  scriptedWorker,
  send as sendDelivery,
  session,
  startActor,
  state,
  status,
  TAKE,
  TemplateOffice,
  texts,
  UNQUEUED_CHAT_FLOW,
  waitingChat,
  waitingResult,
} from "./helpers.ts"

setDefaultTimeout(60_000)

/** End's closes of a template chat: its inbox, then its queue, which its turn's take reads too. */
const CLOSES = [{ op: "close", inbox: "messages" }, { op: "close", inbox: "queued" }]
afterAll(noWorkersLeft)

/** What a command settled with: its value, or the status and code of the error it was refused with. */
function outcome(promise: Promise<unknown>): Promise<string> {
  return promise.then(String, (error) => `${error.status} ${error.code}`)
}

test("turns count finished replies once", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  expect(session(o, sid).turns).toBe(0)
  await say(o, actor, sid, "a")
  await say(o, actor, sid, "b")
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  expect(session(o, sid).turns).toBe(2)
})

test("the status is busy as soon as a message is accepted", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "held", hold: true })
  const o = await chatOffice(fake)
  const { actor, sid } = await asleep(o)
  expect(status(o, sid)).toBe("idle")
  await actor.prompt("hi")
  expect(status(o, sid)).toBe("busy")
  await fake.waitForRequests(1, 30_000)
  fake.release()
  await waitFor(() => status(o, sid) === "idle" && texts(o, sid).includes("held"), { what: "the reply" })
})

test("the status is busy when a message is accepted after the result", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const { worker, handlers, deliveries } = workers[0]!
  handlers.event(worker, { type: "event", name: "NodeWaiting", data: { node_id: "chat#0/heard", call_ids: ["c1"] } })
  await waitFor(() => status(o, sid) === "idle", { what: "idle at the turn" })
  const sent = actor.prompt("hi")
  await waitFor(() => deliveries.length === 1, { what: "the send" })
  const take = { node: "chat#0/heard", call_id: "c1", tool: "take", inbox: "messages", deadline: null, settled: false }
  const waiting = { type: "result", status: "waiting", run_id: runId, output: null, failure: null, waits: [take] }
  handlers.result(worker, waiting)
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 7 })
  expect(await sent).toBe("turn")
  // The worker's exit spawns the advance that reads it.
  expect(status(o, sid)).toBe("busy")
})

test("a message sent while the next turn's history is compacted is a turn and makes the session busy", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const { worker, handlers, deliveries } = workers[0]!
  const frame = (name: string, node_id: string, data: Record<string, unknown> = {}) =>
    handlers.event(worker, { type: "event", name, data: { node_id, ...data } })
  // The turn's context runs beside its take, which already waits.
  frame("NodeStarted", "chat#0/context")
  frame("NodeStarted", "chat#0/heard")
  frame("NodeWaiting", "chat#0/heard", { call_ids: ["c1"] })
  frame("NodeExpanded", "chat#0/context")
  frame("NodeStarted", "chat#0/context/compacted")
  await waitFor(() => status(o, sid) === "idle", { what: "idle at the turn" })
  const sent = actor.prompt("hi")
  await waitFor(() => deliveries.length === 1, { what: "the send" })
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 7 })
  expect(await sent).toBe("turn")
  // The take is still to wake, but it has the message: no longer at the turn.
  expect(status(o, sid)).toBe("busy")
})

/** A started chat whose flow runs another node beside each turn's take, held at work until the fake model's
 *  `release`. `turn` waits until the chat shows its turn, after `asked` model requests; `kill` then kills its worker,
 *  with the model ready for that node's work again. */
async function atTurnAtWork() {
  const fake = await fakeLlm()
  const chatYaml = "shared/flows/chat.yaml"
  const take = "      # The turn: everything sent to either inbox"
  const aside = `      aside:
        kind: agent
        output: !Optional(str)
        system_prompt: "Tidy up."
        prompt: "Tidy."
`
  const flow = String(CHAT_FILES[chatYaml])
  expect(flow).toContain(take)
  const o = await chatOffice(fake, { files: { ...CHAT_FILES, [chatYaml]: flow.replace(take, aside + take) } })
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  const tidy = { match: "Tidy up.", content: "Tidy.", hold: true }
  const turn = async (asked: number) => {
    await fake.waitForRequests(asked)
    await waitFor(() => status(o, sid) === "idle", { what: "the chat at its turn" })
  }
  const kill = () => {
    fake.script(tidy)
    process.kill(-o.registry.get(sid)!.pgid, "SIGKILL")
  }
  fake.script(tidy)
  await actor.start()
  return { fake, o, sid, actor, tidy, turn, kill }
}

test("a chat at its turn with another node at work still reads idle after an office restart", async () => {
  const { fake, o, sid, actor, tidy, turn } = await atTurnAtWork()
  await turn(1)
  const { pgid } = o.registry.get(sid)!
  actor.close()
  process.kill(-pgid, "SIGKILL")
  await waitFor(() => o.registry.get(sid) === undefined, { what: "the worker to exit" })
  fake.script(tidy)
  const next = makeActor(o, sid)
  await next.restore()
  await fake.waitForRequests(2)
  expect(status(o, sid)).toBe("idle")
  fake.release()
  await waitFor(() => !next.hasWorker, { what: "the chat at rest" })
  expect(status(o, sid)).toBe("idle")
})

test("a chat whose worker is lost at its turn, another node at work beside its take, still reads idle", async () => {
  const { fake, o, sid, actor, tidy, turn, kill } = await atTurnAtWork()
  const lose = async (asked: number) => {
    await turn(asked)
    const lost = o.registry.get(sid)!.pgid
    kill()
    await fake.waitForRequests(asked + 1)
    expect(o.registry.get(sid)!.pgid).not.toBe(lost)
    expect(status(o, sid)).toBe("idle")
    fake.release()
    await waitFor(() => !actor.hasWorker, { what: "the chat at rest" })
    expect(status(o, sid)).toBe("idle")
  }
  await lose(1)
  fake.script({ match: "hello", content: "Hi." }, tidy)
  await actor.prompt("hello")
  await waitFor(() => texts(o, sid).includes("Hi."), { what: "the reply" })
  await lose(4)
})

test("a chat whose worker is lost at its turn, another node at work, while the connections can't be read pauses, and goes on once they can be", async () => {
  const { fake, o, sid, actor, turn, kill } = await atTurnAtWork()
  await turn(1)
  const store = o.office.connections.store.path
  fs.chmodSync(store, 0o644)
  kill()
  await waitFor(() => !actor.hasWorker && status(o, sid) !== "idle", { what: "the chat without a worker" })
  expect([status(o, sid), errors(o, sid)]).toEqual(["waiting", [unusableNote()]])
  fs.chmodSync(store, 0o600)
  await fake.waitForRequests(2)
  await waitFor(() => status(o, sid) === "idle", { what: "the chat at its turn again" })
})

test("End over the cost cap on a chat whose worker was lost at its turn, another node at work, calls no model", async () => {
  const { fake, o, sid, actor, turn, kill } = await atTurnAtWork()
  await turn(1)
  o.office.store.updateSession(sid, { cost: 6 })
  kill()
  await waitFor(() => !actor.hasWorker, { what: "the chat without a worker" })
  await actor.end()
  expect([status(o, sid), fake.requests().length]).toEqual(["ended", 1])
  expect(o.office.store.getRun(actor.runId!)?.endReason).toBe(ENDED_OVER_CAP)
})

/** A scripted actor's session: `frame` tells it an event, `call` an agent's flow call as yian sends it (the agent
 *  grows the call's scope, then waits on the call), and `sent` the reply a message gets once the worker took it. */
async function flowCalls() {
  const o = await chatOffice(await fakeLlm())
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const { worker, handlers, deliveries } = workers[0]!
  const frame = (name: string, data: Record<string, unknown>) => handlers.event(worker, { type: "event", name, data })
  const call = (agent: string, callId: string) => {
    frame("NodeExpanded", { node_id: agent, grow: { seed: null, prune: [] }, call_id: callId })
    frame("NodeWaiting", { node_id: agent, call_ids: [callId] })
  }
  const sent = async (text: string) => {
    const reply = actor.prompt(text)
    await waitFor(() => deliveries.length > 0, { what: "the send" })
    handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries.shift()!.id, seq: 7 })
    return await reply
  }
  return { o, sid, actor, deliveries, frame, call, sent }
}

const REPLY = "chat#0/reply"

test("a message sent while the reply waits on its flow call steers it, through a failure, a success and an interrupt", async () => {
  const { o, sid, frame, call, sent } = await flowCalls()
  frame("NodeStarted", { node_id: REPLY })
  call(REPLY, "c1")
  frame("NodeStarted", { node_id: `${REPLY}/lookup#0/find` })
  await waitFor(() => status(o, sid) === "busy", { what: "busy while the reply's flow runs" })
  expect(await sent("during the call")).toBe("steer")
  // A failure inside the flow ends its scope; yian wakes the reply to read the error.
  frame("NodeFailed", { failure: { node_id: `${REPLY}/lookup#0/find` }, call_id: "c1", scope: `${REPLY}/lookup#0` })
  frame("NodeWoken", { node_id: REPLY, timed_out: [] })
  expect(await sent("after the failure")).toBe("steer")
  call(REPLY, "c2")
  frame("NodeStarted", { node_id: `${REPLY}/lookup#1/find` })
  frame("NodeSucceeded", { node_id: `${REPLY}/lookup#1/find` })
  frame("NodeWoken", { node_id: REPLY, timed_out: [] })
  expect(await sent("after the wake")).toBe("steer")
  call(REPLY, "c3")
  frame("NodeStarted", { node_id: `${REPLY}/lookup#2/find` })
  frame("Interrupted", { inbox: "messages", nodes: [REPLY], scopes: [`${REPLY}/lookup#2`] })
  frame("NodeWoken", { node_id: REPLY, timed_out: [] })
  expect(await sent("after the interrupt")).toBe("steer")
  frame("NodeSucceeded", { node_id: REPLY, interrupted: true })
  frame("NodeStarted", { node_id: "chat#1/heard" })
  frame("NodeWaiting", { node_id: "chat#1/heard", call_ids: ["t1"] })
  await waitFor(() => status(o, sid) === "idle", { what: "idle at the next turn" })
  expect(await sent("the next turn")).toBe("turn")
})

test("a reply waits on its flow call while an agent in that flow waits on a flow of its own, and it still steers", async () => {
  const { frame, call, sent } = await flowCalls()
  const inner = `${REPLY}/lookup#0/dig`
  frame("NodeStarted", { node_id: REPLY })
  call(REPLY, "c1")
  frame("NodeStarted", { node_id: inner })
  call(inner, "c2")
  frame("NodeStarted", { node_id: `${inner}/deep#0/x` })
  expect(await sent("one")).toBe("steer")
  frame("NodeFailed", { failure: { node_id: `${inner}/deep#0/x` }, call_id: "c2", scope: `${inner}/deep#0` })
  frame("NodeWoken", { node_id: inner, timed_out: [] })
  expect(await sent("two")).toBe("steer")
  frame("NodeSucceeded", { node_id: inner })
  frame("NodeWoken", { node_id: REPLY, timed_out: [] })
  expect(await sent("three")).toBe("steer")
})

test.each([
  [
    "fails",
    "NodeFailed",
    { failure: { node_id: `${REPLY}/lookup#0/find` }, call_id: "c1", scope: `${REPLY}/lookup#0` },
  ],
  ["is interrupted", "Interrupted", { inbox: "messages", nodes: [REPLY], scopes: [`${REPLY}/lookup#0`] }],
])("a reply whose flow call %s no longer counts as replying for it, even before its wake", async (_, name, data) => {
  const { frame, call, sent } = await flowCalls()
  frame("NodeStarted", { node_id: REPLY })
  call(REPLY, "c1")
  frame("NodeStarted", { node_id: `${REPLY}/lookup#0/find` })
  expect(await sent("one")).toBe("steer")
  frame(name, data)
  expect(await sent("two")).toBe("queued")
})

test("End while the reply waits on its flow call interrupts the reply before closing its inbox", async () => {
  const { actor, deliveries, frame, call } = await flowCalls()
  frame("NodeStarted", { node_id: REPLY })
  call(REPLY, "c1")
  await actor.end()
  expect(deliveries.map((d) => d.op)).toEqual(["interrupt", "close", "close"])
})

test("End after a message, before the actor sees the turn's reply start, interrupts as well as closes", async () => {
  const { actor, deliveries, frame, sent } = await flowCalls()
  frame("NodeWaiting", { node_id: "chat#0/heard", call_ids: ["c1"] })
  // The take has the message; no frame says yet that the reply started.
  expect(await sent("one more thing")).toBe("turn")
  await actor.end()
  // No frame has shown the reply at work, so its fold may be ahead: the fold's steer inbox is interrupted too.
  expect(deliveries.map((d) => [d.op, (d as { inbox?: string }).inbox, (d as { until?: string }).until ?? null])).toEqual([
    ["interrupt", "messages", "turn"],
    ["interrupt", "fold_stop", "turn"],
    ["close", "messages", null],
    ["close", "queued", null],
  ])
})

test("End as a turn starts stops its reply before it runs on: the session ends without it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "The whole reply.", hold: true })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  // End right away: the actor has seen nothing of the turn the message starts. The held reply is stopped, never
  // released: without the interrupt it would hold the session open.
  await actor.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(texts(o, sid)).not.toContain("The whole reply.")
  fake.release()
})

/** The template chat with a `lookup` def the reply may call as a tool, whose own agent answers. */
const LOOKUP_CHAT = CHAT_FLOW
  .replace("\ndefs:\n", [
    "",
    "defs:",
    "  lookup:",
    "    description: Look a topic up.",
    "    input:",
    "      topic: !str",
    "    nodes:",
    "      find:",
    "        kind: agent",
    "        input:",
    "          topic: ${input.topic}",
    "        output: !str",
    '        prompt: "Look up ${topic}"',
    "    output: ${find.output}",
    "",
  ].join("\n"))
  .replace(
    "tools: [toolbox, workspace, terminal, codex, claude, github, company, sop]",
    "tools: [toolbox, workspace, terminal, codex, claude, github, company, sop, lookup]",
  )

test("a message sent while a real reply's flow call runs steers the reply, on the events yian sends", async () => {
  expect(LOOKUP_CHAT).toContain("company, sop, lookup]")
  expect(LOOKUP_CHAT).toContain("\ndefs:\n  lookup:\n")
  const fake = await fakeLlm()
  fake.script(
    { tool_calls: [{ id: "call-a", name: "lookup", arguments: { topic: "the build" } }] },
    { match: "Look up the build", content: "it is red", hold: true },
    { content: "The build is red." },
  )
  const o = await chatOffice(fake, { files: { "shared/flows/chat.yaml": LOOKUP_CHAT } })
  const { actor, sid } = await startActor(o)
  expect(await actor.prompt("how is the build?")).toBe("turn")
  // The flow's agent holds its model call: the reply waits on its flow call meanwhile.
  await fake.waitForRequests(2, 30_000)
  expect(await actor.prompt("and the tests?")).toBe("steer")
  fake.release()
  await waitFor(() => texts(o, sid).includes("The build is red.") && status(o, sid) === "idle", { what: "the reply" })
})

test("a prompt whose send comes back unsent after close is refused as stopping", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const scripted = workers[0]!
  let unsent!: (sent: boolean) => void
  scripted.accept = () => new Promise((resolve) => (unsent = resolve))
  const sent = actor.prompt("hi")
  await waitFor(() => scripted.deliveries.length === 1, { what: "the send" })
  actor.close()
  unsent(false)
  await expect(sent).rejects.toMatchObject({ status: 503, code: "stopping" })
  expect(o.kinds).toEqual(["chat"])
})

test("a send the worker answered is not sent again when its frame reports the channel closed", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const scripted = workers[0]!
  let unsent!: (sent: boolean) => void
  scripted.accept = () => new Promise((resolve) => (unsent = resolve))
  const sent = actor.prompt("hi")
  await waitFor(() => scripted.deliveries.length === 1, { what: "the send" })
  // The worker took it and answered, then the channel closed before the frame's write reported back.
  scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id: scripted.deliveries[0]!.id, seq: 4 })
  scripted.handlers.result(scripted.worker, waitingResult(runId))
  unsent(false)
  scripted.handlers.exited(scripted.worker, 0)
  expect(await sent).toBe("queued")
  // Queued after the exit: the exit job has run when it answers.
  await expect(actor.answer("no-such-question", "x", "text")).rejects.toMatchObject({ status: 404 })
  expect(o.kinds).toEqual(["chat"])
})

test("a reply reason or error type that does not read as one never reaches a log or an error", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const scripted = workers[0]!
  const junk = `Not a reason: ${"x".repeat(1000)}`
  const refused = actor.prompt("hi")
  await waitFor(() => scripted.deliveries.length === 1, { what: "the send" })
  const refusedId = scripted.deliveries[0]!.id
  scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id: refusedId, refused: junk })
  const refusal = await refused.catch((error: Error) => error)
  expect(refusal).toMatchObject({ status: 422, code: "refused" })
  // The run started a node, so a failed delivery is answered at once.
  scripted.handlers.event(scripted.worker, { type: "event", name: "NodeStarted", data: { node_id: "chat#0/reply" } })
  const failed = actor.prompt("again")
  await waitFor(() => scripted.deliveries.length === 2, { what: "the second send" })
  const failedId = scripted.deliveries[1]!.id
  scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id: failedId, failed: junk })
  const failure = await failed.catch((error: Error) => error)
  expect(failure).toMatchObject({ status: 503, code: "cant_wake" })
  for (const text of [String((refusal as Error).message), String((failure as Error).message), ...o.logs]) {
    expect(text).not.toContain("Not a reason")
  }
  expect(o.logs.some((line) => line.includes("was refused (refused)"))).toBe(true)
  expect(o.logs.some((line) => line.includes("failed (Error)"))).toBe(true)
})

test("a start after the registry closed is refused as stopping", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await o.registry.closeAll()
  await expect(actor.start()).rejects.toMatchObject({ status: 503, code: "stopping" })
  expect(status(o, sid)).toBe("starting")
  for (const runId of session(o, sid).run_ids) expect(o.office.store.getRun(runId)?.endReason).toBeNull()
})

test("the user message is published live under its send id", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "hello" })
  const o = await chatOffice(fake)
  const live: LiveEvent[] = []
  o.hooks.turnContext.push(() => "[context]")
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { bus: { publishLive: (event) => void live.push(event) } })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  await actor.prompt("hi")
  // Published before the caller hears back.
  const published = live.filter((event) => event.type === "message.updated")
  expect(published).toHaveLength(1)
  await waitFor(() => texts(o, sid).includes("hello") && status(o, sid) === "idle", { what: "the reply" })
  const message = o.transcript.messages(sid, session(o, sid).run_ids).find((m) => m.role === "user")!
  // Whether the turn had taken it yet when it was published is the run's timing; the relay sends it again once read.
  const { created_at: _, unread: ___, ...shown } = message
  const { created_at: __, unread, ...sent } = published[0]!.data as typeof message
  expect(sent).toEqual(shown)
  expect(typeof unread).toBe("boolean")
  expect(sent).toMatchObject({ role: "user", author: CEO, parts: [{ type: "text", text: "hi" }] })
  expect(published[0]!.session_id).toBe(sid)
})

test("a message whose read state can't be told is still published, read, and the error's type logged", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "hello" })
  const o = await chatOffice(fake)
  const live: LiveEvent[] = []
  const sid = await newSession(o)
  const unreadable = () => {
    throw new RangeError("the log can't be read")
  }
  const transcript = { ...spyTranscript(o, []), unread: unreadable }
  const actor = makeActor(o, sid, { transcript, bus: { publishLive: (event) => void live.push(event) } })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  await actor.prompt("hi")
  const published = live.filter((event) => event.type === "message.updated").map((event) => event.data)
  expect(published).toMatchObject([{ role: "user", unread: false, parts: [{ text: "hi" }] }])
  expect(o.logs).toContain(`session ${sid}: whether a message was read can't be told (RangeError); it shows read`)
})

test("a message sent while the reply runs is published unread, and again, read, once the reply reads it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Working", hold: true }, { content: "Rome." })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  const sub = o.office.bus.subscribe(sid)
  onTestFinished(() => sub.close())
  await actor.prompt("Plan the trip.")
  await fake.waitForRequests(1, 30_000)
  // Once the actor knows the reply runs, a message steers it; the held call can't read it, since the reply reads a
  // steer before its next model call.
  await replyRunning(o)
  expect(await actor.prompt("Also mention Rome.")).toBe("steer")
  const events: LiveEvent[] = []
  const drain = async () => {
    while (sub.queued > 0) {
      const item = await sub.next(0)
      if (item !== null && item !== PING && item[0] === "live") events.push(item[1])
    }
  }
  await drain()
  const steer = (event: LiveEvent) =>
    event.type === "message.updated" && JSON.stringify(event.data.parts).includes("Also mention Rome.")
  expect(events.filter(steer).map((event) => event.data.unread)).toEqual([true])
  fake.release()
  await waitFor(() => texts(o, sid).includes("Rome.") && status(o, sid) === "idle", { what: "the reply" })
  await drain()
  expect(events.filter(steer).map((event) => event.data.unread)).toEqual([true, false])
  const shown = o.transcript.messages(sid, session(o, sid).run_ids).filter((m) => m.role === "user")
  const id = events.find(steer)!.data.id
  expect(shown.map((m) => [m.id === id, m.unread])).toEqual([
    [false, false],
    [true, false],
  ])
})

test("Esc while the reply works stops it, and the owner's unread steer and queued message are its next turn, each once", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "never shown", hold: true }, { content: "On both." })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  const sub = o.office.bus.subscribe(sid)
  onTestFinished(() => sub.close())
  await actor.prompt("Plan the trip.")
  await fake.waitForRequests(1, 30_000)
  await replyRunning(o)
  expect(await actor.prompt("Also mention Rome.")).toBe("steer")
  expect(await actor.queue("Then book the hotel.")).toBe("queued")
  await actor.interrupt()
  fake.release()
  await waitFor(() => texts(o, sid).includes("On both.") && status(o, sid) === "idle" && !actor.hasWorker, {
    what: "the next turn",
  })
  // The stopped reply wrote nothing; the next model call reads both, in the order sent.
  expect(fake.requests()).toHaveLength(2)
  expect(texts(o, sid)).not.toContain("never shown")
  const next = JSON.stringify(fake.requests()[1]!.messages)
  const at = ["Also mention Rome.", "Then book the hotel."].map((text) => next.indexOf(text))
  expect(at[0]).toBeGreaterThan(-1)
  expect(at[0]).toBeLessThan(at[1]!)
  // None was taken back: nothing removed, each published unread and again, read, under the id it was sent as.
  const events: LiveEvent[] = []
  while (sub.queued > 0) {
    const item = await sub.next(0)
    if (item !== null && item !== PING && item[0] === "live") events.push(item[1])
  }
  expect(events.filter((event) => event.type === "message.removed")).toEqual([])
  const users = o.transcript.messages(sid, session(o, sid).run_ids).filter((m) => m.role === "user")
  expect(texts(o, sid, "user")).toEqual(["Plan the trip.", "Also mention Rome.", "Then book the hotel."])
  for (const text of ["Also mention Rome.", "Then book the hotel."]) {
    const shown = users.find((m) => JSON.stringify(m.parts).includes(text))!
    const published = events.filter(
      (event) => event.type === "message.updated" && JSON.stringify(event.data.parts).includes(text),
    )
    expect(published.map((event) => [event.data.id === shown.id, event.data.unread])).toEqual([
      [true, true],
      [true, false],
    ])
  }
  expectSessionPages(o, sid)
})

test("a moved message drops its old copy only when the run it names is the session's", async () => {
  const o = await chatOffice(await fakeLlm())
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const { worker, handlers } = workers[0]!
  const removed = () => o.lives.filter((event) => event.type === "message.removed").map((event) => event.data.id)
  const moved = (run: string, from: number) => {
    handlers.event(worker, { type: "event", name: MESSAGE_MOVED, data: { run_id: run, from, seq: null } })
  }
  // A run that isn't the session's, then the session's: the actor handles them in order.
  moved("01JZZZZZZZZZZZZZZZZZZZZZZZ", 3)
  moved(runId, 4)
  await waitFor(() => removed().length > 0, { what: "the old copy dropped" })
  expect(removed()).toEqual([`${runId}:${String(4).padStart(12, "0")}`])
})

test("live calls is empty while a worker runs the run and null otherwise", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  expect(actor.calls("r1")).toBeNull()
  await actor.start()
  const runId = actor.runId!
  expect(actor.calls(runId)).toEqual([])
  expect(actor.calls("another-run")).toBeNull()
  const { worker, handlers } = workers[0]!
  const take = { node: "chat#0/heard", call_id: "c1", tool: "take", inbox: "messages", deadline: null, settled: false }
  const waiting = { type: "result", status: "waiting", run_id: runId, output: null, failure: null, waits: [take] }
  handlers.result(worker, waiting)
  handlers.exited(worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  expect(actor.calls(runId)).toBeNull()
  expect(o.kinds).toEqual(["chat"])
})

test("a chat turn streams its reply live as the transcript shows it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one two three four five", hold: true })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  const sub = o.office.bus.subscribe(sid)
  onTestFinished(() => sub.close())
  await actor.prompt("hi")
  const runId = actor.runId!
  await fake.waitForRequests(1, 30_000)
  await waitFor(() => o.live.calls(runId)?.length === 1, { what: "the reply call live" })
  expect(actor.calls(runId)).toEqual(o.live.calls(runId)!)
  expect(actor.calls(runId)).toMatchObject([{ text: "" }])
  fake.release()
  await waitFor(() => texts(o, sid).includes("one two three four five"), { what: "the reply" })
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  const events: LiveEvent[] = []
  while (sub.queued > 0) {
    const item = await sub.next(0)
    if (item !== null && item !== PING && item[0] === "live") events.push(item[1])
  }
  expect(events.some((event) => event.type === "part.delta")).toBe(true)
  // The actor publishes the user message with its send time; the transcript has the log's.
  const timeless = (messages: Message[]) => messages.map(({ created_at: _, ...message }) => message)
  const shown = o.transcript.messages(sid, session(o, sid).run_ids, actor)
  expect(shown.map((message) => message.role)).toEqual(["user", "assistant"])
  expect(timeless(fold(events))).toEqual(timeless(shown))
})

/** The office's live relay, recording each `detach` and `forget` in `seen`. */
function spyLive(o: ChatOffice, seen: string[]): ActorContext["live"] {
  return {
    frame: (worker, frame) => o.live.frame(worker, frame),
    calls: (runId) => o.live.calls(runId),
    unreadShown: (runId, id) => o.live.unreadShown(runId, id),
    detach: (worker) => {
      seen.push("detach")
      o.live.detach(worker)
    },
    forget: (runIds) => {
      seen.push(`forget ${[...runIds].join(" ")}`)
      o.live.forget(runIds)
    },
  }
}

/** The office's transcript, recording each `forget` in `seen` without forgetting. */
function spyTranscript(o: ChatOffice, seen: string[]): ActorContext["transcript"] {
  return {
    forget: (runIds) => void seen.push(`transcript ${[...runIds].join(" ")}`),
    unread: (runId, seq) => o.transcript.unread(runId, seq),
    sentMessage: (sessionId, runId, seq) => o.transcript.sentMessage(sessionId, runId, seq),
    heldBefore: (runId, seq) => o.transcript.heldBefore(runId, seq),
    send: (runId, seq) => o.transcript.send(runId, seq),
    withdrawn: (runId, inbox, seq) => o.transcript.withdrawn(runId, inbox, seq),
    sends: (runId) => o.transcript.sends(runId),
    keyed: (runId, key) => o.transcript.keyed(runId, key),
    shown: (runId, id) => o.transcript.shown(runId, id),
    takes: (runId) => o.transcript.takes(runId),
    messages: (sessionId, runIds, live) => o.transcript.messages(sessionId, runIds, live),
    unsent: (...args) => o.transcript.unsent(...args),
    waiting: (...args) => o.transcript.waiting(...args),
    copies: (...args) => o.transcript.copies(...args),
    hasRead: (runId, key) => o.transcript.hasRead(runId, key),
  }
}

test("a finished session forgets its live runs only after its worker exits", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const seen: string[] = []
  const live = spyLive(o, seen)
  const transcript = spyTranscript(o, seen)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { live, transcript })
  await actor.start()
  await actor.fail()
  expect(status(o, sid)).toBe("failed")
  expect(seen).toEqual([])
  const { worker, handlers } = workers[0]!
  handlers.exited(worker, 0)
  const runs = session(o, sid).run_ids.join(" ")
  expect(seen).toEqual(["detach", `transcript ${runs}`, `forget ${runs}`])
  // A finish queued before the exit job: it runs after the exit handler, so it forgets.
  seen.length = 0
  const sid2 = await newSession(o)
  const second = makeActor(o, sid2, { live, transcript })
  await second.start()
  const runId = second.runId!
  expect(second.calls(runId)).toEqual([])
  // The first run's cancel got no reply, so its hard stop spawned a cancel job too.
  const next = workers.find((w) => w.job.session_id === sid2)!
  const failing = second.fail()
  next.handlers.exited(next.worker, 0)
  // The worker is gone before the exit job runs: no call of it is live.
  expect(second.calls(runId)).toBeNull()
  await failing
  const runs2 = session(o, sid2).run_ids.join(" ")
  expect(seen).toEqual(["detach", `transcript ${runs2}`, `forget ${runs2}`])
})

test("a finished actors lingering worker forgets only the runs it finished at its exit", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const seen: string[] = []
  const live = spyLive(o, seen)
  const transcript = spyTranscript(o, seen)
  const sid = await newSession(o)
  const old = makeActor(o, sid, { live, transcript })
  await old.start()
  const first = old.runId!
  await old.fail()
  // Reopened while the failed run's worker still lingers: a new actor starts a new run.
  o.office.store.updateSession(sid, { status: "starting" })
  const fresh = makeActor(o, sid, { live, transcript })
  await fresh.start()
  expect(session(o, sid).run_ids).toEqual([first, fresh.runId!])
  const { worker, handlers } = workers[0]!
  handlers.exited(worker, 0)
  expect(seen).toEqual(["detach", `transcript ${first}`, `forget ${first}`])
})

test("turn text changes what the turn gets but not the transcript", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const seen: [string, string, boolean][] = []
  o.hooks.turnContext.push((s, text, { has }) => {
    seen.push([s.id, text, has("[context]")])
    return seen.length === 1 ? "[context]" : null
  })
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "hi")).toBe("one")
  expect(await say(o, actor, sid, "again")).toBe("two")
  const [firstAsk, secondAsk] = fake.requests()
  expect(JSON.stringify(firstAsk!.messages)).toContain("[context]")
  expect(JSON.stringify(firstAsk!.messages)).toContain("hi")
  expect(JSON.stringify((secondAsk!.messages as unknown[]).at(-1))).not.toContain("[context]")
  expect(texts(o, sid, "user")).toEqual(["hi", "again"])
  expect(seen).toEqual([
    [sid, "hi", false],
    [sid, "again", true],
  ])
})

test("esc on a session asleep while its agent waits on a call spawns one advance that cuts it", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "spare" })
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await first.prompt("hi")
  const q = await card(o, sid, "ask_question")
  await waitFor(() => status(o, sid) === "waiting", { what: "waiting on the question" })
  const actor = await reopen(o, first)
  const before = o.kinds.length
  await actor.interrupt()
  // The closed call answered the question before Esc returned.
  const got = o.office.store.getQuestion(q.id)!
  expect([got.status, got.answer, got.answer_kind]).toEqual(["consumed", INTERRUPTED, "interrupted"])
  expect(o.jobs.at(-1)!.deliver.map((d) => d.op)).toEqual(["interrupt"])
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the run at its next turn" })
  expect(o.kinds.slice(before)).toEqual(["advance"])
})

test("only the question's addressee answers it: anyone else is refused, and their message leaves it open", async () => {
  const fake = await fakeLlm()
  const toLan = { tool_calls: [{ name: "company_ask_question", arguments: { question: "Which?", to: "@lan" } }] }
  fake.script(toLan, { content: "Lan says A." })
  const o = await chatOffice(fake, { files: LAN })
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  const q = await card(o, sid, "ask_question")
  // Its work item is the chat's own, the question's context: it files none for lan.
  expect([q.addressee, q.addressee_session, q.work_item_id]).toEqual(["lan", null, session(o, sid).work_item_id])
  await waitFor(() => !actor.hasWorker && status(o, sid) === "waiting", { what: "asleep on the question" })
  expect(state(o, sid).waiting_on).toEqual(["lan"])
  // The chat's own person (the CEO, its opener) isn't asked: refused, and their typed text is a message.
  for (const by of [CEO, "kai", null]) {
    await expect(actor.answer(q.id, "B", "text", { by })).rejects.toMatchObject({ status: 403, code: "forbidden" })
  }
  expect(await actor.prompt("B")).not.toBe("answer")
  expect(await actor.prompt("C", { by: "lan" })).not.toBe("answer")
  expect(o.office.store.getQuestion(q.id)!.status).toBe("open")
  const answered = await actor.answer(q.id, "A", "text", { by: "lan" })
  expect([answered.answer, answered.answered_by]).toEqual(["A", "lan"])
  await waitFor(() => texts(o, sid).includes("Lan says A.") && status(o, sid) === "idle", { what: "the reply" })
  expect(JSON.stringify(fake.requests().at(-1)!.messages)).toContain('@lan answered: \\"A')
})

test("a message answers the models open question", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "A it is." })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  const q = await card(o, sid, "ask_question")
  // The worker exits after its waiting result, so the answer goes to the next job.
  await waitFor(() => status(o, sid) === "waiting" && !actor.hasWorker, { what: "asleep on the question" })
  expect(await actor.prompt("A")).toBe("answer")
  const got = o.office.store.getQuestion(q.id)!
  expect([got.status, got.answer, got.answer_kind, got.answered_by]).toEqual(["consumed", "A", "text", CEO])
  expect(o.jobs.at(-1)!.deliver).toMatchObject([{ op: "complete", call_id: q.call_id }])
  await waitFor(() => texts(o, sid).includes("A it is.") && status(o, sid) === "idle", { what: "the reply" })
  expect(JSON.stringify(fake.requests().at(-1)!.messages)).toContain('@ngocbh answered: \\"A')
  // The answer isn't a message of the transcript.
  expect(texts(o, sid, "user")).toEqual(["hi"])
})

test("a blank model question is a tool error the model reads, and the reply goes on", async () => {
  const fake = await fakeLlm()
  const blank = { name: "company_ask_question", arguments: { question: "  ", options: [] } }
  fake.script({ tool_calls: [blank] }, { content: "Asked." })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "hi")).toBe("Asked.")
  expect(o.office.store.listQuestions({ sessionId: sid })).toEqual([])
  const messages = fake.requests().at(-1)!.messages as { role: string }[]
  const tool = messages.find((message) => message.role === "tool")
  expect(JSON.stringify(tool)).toContain("the question is blank: write the question to ask")
})

test("a model's ask_user, from a flow that still grants it, is refused: the model reads to use ask_question", async () => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "ask_user", arguments: { question: "Which?" } }] }, { content: "Asked." })
  const granted = CHAT_FLOW.replace("claude, github, company, sop]", "claude, github, company, sop, ask_user]")
  expect(granted).toContain("company, sop, ask_user]")
  const o = await chatOffice(fake, { files: { "shared/flows/chat.yaml": granted } })
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "hi")).toBe("Asked.")
  expect(o.office.store.listQuestions({ sessionId: sid })).toEqual([])
  const messages = fake.requests().at(-1)!.messages as { role: string }[]
  const tool = messages.find((message) => message.role === "tool")
  expect(JSON.stringify(tool)).toContain("use ask_question")
})

test("a message with text that is not valid is refused before anything sees it", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const { worker, handlers, deliveries } = workers[0]!
  const hooked: string[] = []
  o.hooks.promptCheck.push(() => void hooked.push("promptCheck"))
  o.hooks.turnContext.push(() => void hooked.push("turnContext"))
  // With no question open, and with one the message would answer.
  await expect(actor.prompt("x\ud800y")).rejects.toMatchObject({ status: 422, code: "refused" })
  const callId = `${actor.runId}/c1`
  await handlers.toolCall(worker, "company", "ask_question", ASKED, callId)
  const refusal = await actor.prompt("x\ud800y").catch((error: Error) => error)
  expect(refusal).toMatchObject({ status: 422, code: "refused" })
  expect((refusal as Error).message.isWellFormed()).toBe(true)
  expect(o.office.store.getQuestionByCall(callId)!.status).toBe("open")
  expect(deliveries).toEqual([])
  expect(hooked).toEqual([])
})

test("a message that loses the question to a card answer is the next message", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const callId = `${actor.runId}/c1`
  const { worker, handlers, deliveries } = workers[0]!
  await handlers.toolCall(worker, "company", "ask_question", { ...ASKED, options: ["A", "B"] }, callId)
  const sent = actor.prompt("A")
  await waitFor(() => deliveries.length === 1, { what: "the answer" })
  expect(deliveries[0]).toMatchObject({ op: "complete", call_id: callId })
  // A card's complete settled the call first.
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, refused: "call_settled" })
  await waitFor(() => deliveries.length === 2, { what: "the message" })
  expect(deliveries[1]).toMatchObject({ op: "send", event: { parts: [{ type: "text", text: "A" }] } })
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[1]!.id, seq: 3 })
  expect(await sent).toBe("queued")
  // The answer never reached the call.
  expect(o.office.store.getQuestionByCall(callId)!.status).toBe("stale")
})

test("a message refused because the run holds its key, the office's for a run or a person's, is one the run has", async () => {
  const o = await chatOffice(await fakeLlm())
  const workers = scriptedWorker(o)
  const actor = makeActor(o, await newSession(o))
  await actor.start()
  const { worker, handlers, deliveries } = workers[0]!
  const taken = actor.takeFromThread("It ended.", { key: "sop-end:t1", by: { kind: "run", name: "review r1", run: "R1" } })
  await waitFor(() => deliveries.length === 1, { what: "the thread's end" })
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, refused: "key_reused" })
  expect(await taken).toBe(true)
  // Any other refusal is one.
  const closed = actor.takeFromThread("Again.", { key: "ask:q1", by: { kind: "run", name: "review r1", run: "R1" } })
  await waitFor(() => deliveries.length === 2, { what: "the thread's question" })
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[1]!.id, refused: "inbox_closed" })
  await expect(closed).rejects.toMatchObject({ status: 409 })
  const typed = actor.prompt("hello")
  await waitFor(() => deliveries.length === 3, { what: "the person's message" })
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[2]!.id, refused: "key_reused" })
  expect(await typed).toBe("queued")
})

/** A started actor on scripted workers whose first worker's run asked `ASKED` on call `c1`. */
async function askedOnce(o: ChatOffice) {
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const callId = `${runId}/c1`
  const first = workers[0]!
  await first.handlers.toolCall(first.worker, "company", "ask_question", ASKED, callId)
  const q = o.office.store.getQuestionByCall(callId)!
  return { workers, sid, actor, runId, callId, q, first }
}

/** The run's unsettled wait on the model's `ask_question` call `callId`. */
function askWait(callId: string): Wait {
  return { ...TAKE, node: "chat#0/reply", call_id: callId, tool: ASK_QUESTION_CALL, inbox: null }
}

/** `scripted`'s reply to `delivery`. */
function replyTo(scripted: ScriptedWorker, delivery: Delivery, fields: Record<string, unknown>): void {
  scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id: delivery.id, ...fields })
}

/** Resolves once every command queued on `actor` before it has run: a command refused at once. */
async function drained(actor: SessionActor): Promise<void> {
  await actor.answer("no-such-question", "x", "text").catch(() => {})
}

test.each(["call_settled", "ended"])("a card answer whose complete is refused %s goes stale", async (reason) => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first } = await askedOnce(o)
  expect((await actor.answer(q.id, "A", "text")).status).toBe("answered")
  expect(first.deliveries).toMatchObject([{ op: "complete", call_id: q.call_id }])
  replyTo(first, first.deliveries[0]!, { refused: reason })
  await waitFor(() => o.office.store.getQuestion(q.id)!.status === "stale", { what: "the answer lost" })
  await drained(actor)
  expect(first.deliveries).toHaveLength(1)
})

test.each(["invalid_value", "too_large"])(
  "a card answer whose complete is refused %s goes stale and its call gets an error",
  async (reason) => {
    const o = await chatOffice(await fakeLlm())
    const { actor, q, first, callId } = await askedOnce(o)
    await actor.answer(q.id, "Secret-answer", "text")
    replyTo(first, first.deliveries[0]!, { refused: reason })
    await waitFor(() => first.deliveries.length === 2, { what: "the error complete" })
    expect(o.office.store.getQuestion(q.id)!.status).toBe("stale")
    expect(first.deliveries[1]).toEqual({
      id: expect.any(String),
      op: "complete",
      call_id: callId,
      result: { error: `the answer couldn't be delivered (${reason})` },
    })
    // Refused in turn (the call settled meanwhile): nothing more goes out.
    replyTo(first, first.deliveries[1]!, { refused: "call_settled" })
    await drained(actor)
    expect(first.deliveries).toHaveLength(2)
    expect(o.office.store.getQuestion(q.id)!.status).toBe("stale")
    expect(JSON.stringify([first.deliveries[1], o.logs])).not.toContain("Secret-answer")
  },
)

test("a refusal of an answer the run already took changes nothing", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first } = await askedOnce(o)
  await actor.answer(q.id, "A", "text")
  o.office.store.setQuestionStatus(q.id, "consumed")
  replyTo(first, first.deliveries[0]!, { refused: "invalid_value" })
  await drained(actor)
  expect(o.office.store.getQuestion(q.id)!.status).toBe("consumed")
  expect(first.deliveries).toHaveLength(1)
})

test.each([
  [{ seq: null }, "consumed"],
  [{ refused: "unknown_call" }, "stale"],
])("a card answer a running worker refused as an unknown call goes with the next advance [%o]", async (again, end) => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, workers, runId, callId } = await askedOnce(o)
  await actor.answer(q.id, "A", "text")
  // The call may not be pending yet: the answer stands.
  replyTo(first, first.deliveries[0]!, { refused: "unknown_call" })
  await drained(actor)
  expect(o.office.store.getQuestion(q.id)!.status).toBe("answered")
  first.handlers.result(first.worker, waitingResult(runId, [askWait(callId)]))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => workers.length === 2, { what: "the advance" })
  const second = workers[1]!
  expect(second.job.deliver).toMatchObject([{ op: "complete", call_id: callId }])
  replyTo(second, second.job.deliver[0]!, again)
  await waitFor(() => o.office.store.getQuestion(q.id)!.status === end, { what: `the answer ${end}` })
})

test("a card answer a new worker's job refuses as an unknown call goes stale at once", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, workers, runId, callId } = await askedOnce(o)
  first.handlers.result(first.worker, waitingResult(runId, [askWait(callId)]))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  await actor.answer(q.id, "A", "text")
  await waitFor(() => workers.length === 2, { what: "the advance" })
  const second = workers[1]!
  expect(second.job.deliver).toMatchObject([{ op: "complete", call_id: callId }])
  replyTo(second, second.job.deliver[0]!, { refused: "unknown_call" })
  await waitFor(() => o.office.store.getQuestion(q.id)!.status === "stale", { what: "the answer lost" })
  second.handlers.result(second.worker, waitingResult(runId))
  second.handlers.exited(second.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  await drained(actor)
  expect(o.kinds).toEqual(["chat", "advance"])
})

test("an answer whose re-send failed waits for the next spawn", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, workers, runId, callId } = await askedOnce(o)
  await actor.answer(q.id, "A", "text")
  replyTo(first, first.deliveries[0]!, { refused: "unknown_call" })
  first.handlers.result(first.worker, waitingResult(runId, [askWait(callId)]))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => workers.length === 2, { what: "the re-send" })
  const second = workers[1]!
  replyTo(second, second.job.deliver[0]!, { failed: "OSError" })
  second.handlers.result(second.worker, waitingResult(runId, [askWait(callId)]))
  second.handlers.exited(second.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  await drained(actor)
  // No spin: the answer goes with whatever spawns next.
  expect(workers).toHaveLength(2)
  expect(o.office.store.getQuestion(q.id)!.status).toBe("answered")
})

test.each([
  [{ seq: null }, "consumed"],
  [{ refused: "unknown_call" }, "stale"],
])("an answered question whose call no wait lists is sent once with the next advance [%o]", async (again, end) => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, workers, runId, callId } = await askedOnce(o)
  // Its answer's reply never reached the actor (the office died, or the reply was lost).
  o.office.store.answerQuestion(q.id, "A", "text", "office")
  first.handlers.result(first.worker, waitingResult(runId))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => workers.length === 2, { what: "the advance" })
  const second = workers[1]!
  expect(second.job.deliver).toMatchObject([{ op: "complete", call_id: callId }])
  replyTo(second, second.job.deliver[0]!, again)
  await waitFor(() => o.office.store.getQuestion(q.id)!.status === end, { what: `the answer ${end}` })
  second.handlers.result(second.worker, waitingResult(runId))
  second.handlers.exited(second.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  await drained(actor)
  expect(workers).toHaveLength(2)
})

test("a message whose answer the running worker refused as an unknown call is also its next message", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first } = await askedOnce(o)
  const sent = actor.prompt("A")
  await waitFor(() => first.deliveries.length === 1, { what: "the answer" })
  replyTo(first, first.deliveries[0]!, { refused: "unknown_call" })
  await waitFor(() => first.deliveries.length === 2, { what: "the message" })
  expect(first.deliveries[1]).toMatchObject({ op: "send", event: { parts: [{ type: "text", text: "A" }] } })
  replyTo(first, first.deliveries[1]!, { seq: 3 })
  expect(await sent).toBe("queued")
  // A re-send decides whether the call took it.
  expect(o.office.store.getQuestion(q.id)!.status).toBe("answered")
})

test("an answer too large for the run's log is refused before it is stored", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first } = await askedOnce(o)
  const big = "x".repeat(MAX_ANSWER_BYTES)
  await expect(actor.answer(q.id, big, "text")).rejects.toMatchObject({ status: 422, code: "too_large" })
  await expect(actor.prompt(big)).rejects.toMatchObject({ status: 422, code: "too_large" })
  expect(o.office.store.getQuestion(q.id)!.status).toBe("open")
  expect(first.deliveries).toEqual([])
})

test("an answer to the model's question during end is refused as ending", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first } = await askedOnce(o)
  await actor.end()
  await expect(actor.answer(q.id, "A", "text")).rejects.toMatchObject({ status: 409, code: "ending" })
  expect(first.deliveries.map((d) => d.op)).toEqual(["interrupt", "close", "close"])
  expect(o.office.store.getQuestion(q.id)!.status).toBe("open")
})

test("an answer while esc is under way is refused, and the question ends interrupted", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, callId } = await askedOnce(o)
  const cut = actor.interrupt()
  await waitFor(() => first.deliveries.length === 1, { what: "the interrupt" })
  const refusal = await actor.answer(q.id, "A", "text").catch((error: Error) => error)
  expect(refusal).toMatchObject({ status: 409, code: "not_open", message: `question ${q.id} is being interrupted` })
  // A message in the window is a message, not the answer.
  const sent = actor.prompt("x")
  await waitFor(() => first.deliveries.length === 2, { what: "the message" })
  expect(first.deliveries.map((d) => d.op)).toEqual(["interrupt", "send"])
  replyTo(first, first.deliveries[0]!, { seq: null, closed: [callId] })
  await cut
  const got = o.office.store.getQuestion(q.id)!
  expect([got.status, got.answer, got.answer_kind, got.answered_by]).toEqual([
    "consumed",
    INTERRUPTED,
    "interrupted",
    null,
  ])
  replyTo(first, first.deliveries[1]!, { seq: 4 })
  expect(await sent).toBe("queued")
})

test("an answer after an esc the worker never answered is taken, and lost if the call settled", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, workers, runId, callId } = await askedOnce(o)
  const cut = actor.interrupt()
  await waitFor(() => first.deliveries.length === 1, { what: "the interrupt" })
  first.handlers.result(first.worker, waitingResult(runId, [askWait(callId)]))
  first.handlers.exited(first.worker, 0)
  await cut
  expect((await actor.answer(q.id, "A", "text")).status).toBe("answered")
  await waitFor(() => workers.length === 2, { what: "the advance" })
  const second = workers[1]!
  replyTo(second, second.job.deliver[0]!, { refused: "call_settled" })
  await waitFor(() => o.office.store.getQuestion(q.id)!.status === "stale", { what: "the answer lost" })
})

test("a card's stop interrupts only while its question is open and no esc is under way", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, runId, callId } = await askedOnce(o)
  const cut = actor.interrupt()
  await waitFor(() => first.deliveries.length === 1, { what: "the interrupt" })
  await expect(actor.interrupt({ question: q.id })).rejects.toMatchObject({ status: 409, code: "not_open" })
  replyTo(first, first.deliveries[0]!, { seq: null, closed: [callId] })
  await cut
  await expect(actor.interrupt({ question: q.id })).rejects.toMatchObject({ status: 409, code: "not_open" })
  expect(first.deliveries).toHaveLength(1)
  await first.handlers.toolCall(first.worker, "company", "ask_question", ASKED, `${runId}/c2`)
  const q2 = o.office.store.getQuestionByCall(`${runId}/c2`)!
  await actor.end()
  await expect(actor.interrupt({ question: q2.id })).rejects.toMatchObject({ status: 409, code: "ending" })
})

test("a message queued before a card's stop answers the question, and the stop is refused", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first } = await askedOnce(o)
  const sent = actor.prompt("A")
  await expect(actor.interrupt({ question: q.id })).rejects.toMatchObject({ status: 409, code: "not_open" })
  expect(first.deliveries.map((d) => d.op)).toEqual(["complete"])
  replyTo(first, first.deliveries[0]!, { seq: 2 })
  expect(await sent).toBe("answer")
  expect(o.office.store.getQuestion(q.id)!.status).toBe("consumed")
})

test("end interrupts a model call whose question is answered but not taken", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, workers, runId, callId } = await askedOnce(o)
  first.handlers.result(first.worker, waitingResult(runId, [askWait(callId)]))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  o.office.store.answerQuestion(q.id, "A", "text", "office")
  await actor.end()
  await waitFor(() => workers.length === 2, { what: "the end's advance" })
  expect(workers[1]!.job.deliver.map((d) => d.op).slice(-3)).toEqual(["interrupt", "close", "close"])
})

test("a card answer is completed and consumed", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "B it is." })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  const q = await card(o, sid, "ask_question")
  // The worker exits after its waiting result, so the answer goes to the next job.
  await waitFor(() => status(o, sid) === "waiting" && !actor.hasWorker, { what: "asleep on the question" })
  const before = o.kinds.length
  const stored = await actor.answer(q.id, "B", "option", { by: CEO })
  expect([stored.status, stored.answer, stored.answered_by]).toEqual(["answered", "B", CEO])
  await waitFor(() => o.office.store.getQuestion(q.id)!.status === "consumed", { what: "the answer taken" })
  await waitFor(() => texts(o, sid).includes("B it is.") && status(o, sid) === "idle", { what: "the reply" })
  expect(o.kinds.slice(before)).toEqual(["advance"])
  expect(o.jobs.at(-1)!.deliver).toMatchObject([
    { op: "complete", call_id: q.call_id, result: { output: expect.stringContaining('@ngocbh chose "B"') } },
  ])
})

test("a message whose answer is unanswered at close is kept, and waits for the run's next call", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const { worker, handlers, deliveries } = workers[0]!
  await handlers.toolCall(worker, "company", "ask_question", { ...ASKED, options: ["A", "B"] }, `${actor.runId}/c1`)
  const sent = actor.prompt("A")
  await waitFor(() => deliveries.length === 1, { what: "the answer" })
  expect(deliveries[0]).toMatchObject({ op: "complete" })
  actor.close()
  expect(await sent).toBe("queued")
  expect(o.office.store.listQuestions({ sessionId: sid }).map((q) => [q.status, q.answer])).toEqual([["answered", "A"]])
})

test("an answer whose spawn failed goes with the next advance and is consumed", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "B it is." }, { content: "spare" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  const q = await card(o, sid, "ask_question")
  await waitFor(() => status(o, sid) === "waiting" && !actor.hasWorker, { what: "asleep on the question" })
  o.failNextSpawn()
  await actor.answer(q.id, "B", "option", { by: CEO })
  expect(actor.hasWorker).toBe(false)
  expect(o.office.store.getQuestion(q.id)!.status).toBe("answered")
  await actor.prompt("next")
  expect(o.jobs.at(-1)!.deliver).toMatchObject([
    { op: "complete", call_id: q.call_id, result: { output: expect.stringContaining('@ngocbh chose "B"') } },
    { op: "send", event: { parts: [{ type: "text", text: "next" }] } },
  ])
  await waitFor(() => o.office.store.getQuestion(q.id)!.status === "consumed", { what: "the answer taken" })
  await waitFor(() => texts(o, sid).includes("B it is.") && status(o, sid) === "idle", { what: "the reply" })
  expect(texts(o, sid, "user")).toEqual(["hi", "next"])
})

/** Adds an approval card for call `name` of `actor`'s run in session `sid`, as the gate stores one for a held call. */
function heldCard(o: ChatOffice, actor: SessionActor, sid: string, name = "held"): QuestionRecord {
  const t = new Date().toISOString()
  const runId = actor.runId!
  return o.office.store.addQuestion(
    Question.parse({
      id: newId(), session_id: sid, run_id: runId, node_id: null, call_id: `${runId}/${name}`, source: "approval",
      asker: "minh", addressee: CEO, question: "rm -rf build", status: "open", created_at: t, updated_at: t,
      approval: { kind: "command", tool: "terminal_run", action: "rm -rf build", reason: "Ask mode" },
    }),
  )
}

/** `askedOnce`, with the question answered on its card and an approval card approved: each answer is on its way to the
 *  first worker, which replies to neither. `cards` are the statuses of the two. */
async function answeredTwice(o: ChatOffice) {
  const asked = await askedOnce(o)
  const { actor, sid, q, first } = asked
  const held = heldCard(o, actor, sid)
  expect((await actor.answer(q.id, "A", "text")).status).toBe("answered")
  expect((await actor.answer(held.id, YES, "option")).status).toBe("answered")
  expect(first.deliveries.map((d) => d.op)).toEqual(["complete", "release"])
  const cards = () => [q.id, held.id].map((id) => o.office.store.getQuestion(id)!.status)
  return { ...asked, held, cards }
}

test("the answers a session that finishes took but its run never read go stale", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, sid, first, cards } = await answeredTwice(o)
  // Its worker dies twice, the retry given both answers again: the session fails.
  first.handlers.exited(first.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the retry" })
  expect(workers[1]!.job.deliver.map((d) => d.op)).toEqual(["complete", "release"])
  expect(cards()).toEqual(["answered", "answered"])
  workers[1]!.handlers.exited(workers[1]!.worker, 1)
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  expect(cards()).toEqual(["stale", "stale"])
})

test.each([
  ["says the run took it", { seq: 9 }, "consumed"],
  ["says the run had ended", { refused: "ended" }, "stale"],
  ["exits without a word of it", null, "stale"],
])("an answer on its way as its session finishes waits for the worker, which %s", async (_, reply, end) => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, first, cards } = await answeredTwice(o)
  await actor.fail()
  expect(status(o, sid)).toBe("failed")
  // The approved command may have run: its card isn't called unanswered before the worker says.
  expect(cards()).toEqual(["answered", "answered"])
  if (reply !== null) for (const d of first.deliveries.slice(0, 2)) replyTo(first, d, reply)
  first.handlers.exited(first.worker, 0)
  await waitFor(() => cards().every((s) => s === end), { what: `the answers ${end}` })
})

test("Stop on an SOP thread leaves no answer its run never read", async () => {
  const { h, workers, sid } = await scriptedThread(await fakeLlm())
  const first = workers[0]!
  const callId = `${first.job.run_id}/c1`
  await first.handlers.toolCall(first.worker, "company", "ask_question", ASKED, callId)
  const q = h.store.getQuestionByCall(callId)!
  expect((await h.harness.answer(q.id, "A", "text")).status).toBe("answered")
  await h.harness.end(sid)
  expect(h.store.getSession(sid)!.status).toBe("ended")
  first.handlers.exited(first.worker, 0)
  await waitFor(() => h.store.getQuestion(q.id)!.status === "stale", { what: "the answer lost" })
})

test("a stored answer no delivery carries goes stale as its session finishes, as an open question does", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, runId, sid } = await askedOnce(o)
  const held = heldCard(o, actor, sid)
  first.handlers.result(first.worker, waitingResult(runId, [askWait(q.call_id!)]))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  // Stored with no complete sent, as when the answer's spawn failed.
  o.office.store.answerQuestion(q.id, "A", "text", "office")
  await actor.fail()
  expect(o.office.store.getQuestion(q.id)!.status).toBe("stale")
  // Answered as the session finished, before its end's hooks: refused, not taken and dropped.
  await expect(actor.answer(held.id, YES, "option")).rejects.toMatchObject({ status: 409, code: "not_open" })
})

test("an answer held by a run found busy twice is kept, and goes with the next message", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, workers, runId, callId } = await askedOnce(o)
  first.handlers.result(first.worker, waitingResult(runId, [askWait(callId)]))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  await actor.answer(q.id, "A", "text")
  for (const n of [1, 2]) {
    await waitFor(() => workers.length === n + 1, { what: `worker ${n + 1}` })
    const { worker, handlers } = workers[n]!
    handlers.error(worker, { type: "error", message: `RunBusyError: run ${runId} is running`, traceback: "" })
    handlers.exited(worker, 1)
  }
  await waitFor(() => !actor.hasWorker, { what: "the retry to exit" })
  await drained(actor)
  // The run waits still, and its next run call reads the answer.
  expect(o.office.store.getQuestion(q.id)!.status).toBe("answered")
  const sent = actor.prompt("next")
  await waitFor(() => workers.length === 4, { what: "the next run call" })
  expect(workers[3]!.job.deliver).toMatchObject([{ op: "complete", call_id: callId }, { op: "send" }])
  for (const [n, d] of workers[3]!.job.deliver.entries()) replyTo(workers[3]!, d, { seq: 20 + n })
  await sent
  expect(o.office.store.getQuestion(q.id)!.status).toBe("consumed")
})

test("an answer held at the cost cap goes stale as its run's reply fails, not only after a raise", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, q, first, runId } = await askedOnce(o)
  o.office.store.updateSession(sid, { cost: 6 })
  // Over the cap it waits for a job that only delivers.
  expect((await actor.answer(q.id, "A", "text")).status).toBe("answered")
  expect(first.deliveries).toEqual([])
  first.handlers.result(first.worker, failedReply(runId))
  first.handlers.exited(first.worker, 1)
  await waitFor(() => errors(o, sid).length === 1 && !actor.hasWorker, { what: "the failed reply" })
  // The run is over, and its fresh run waits for a raise.
  expect(session(o, sid).run_ids).toEqual([runId])
  expect(o.office.store.getQuestion(q.id)!.status).toBe("stale")
})

test("an office stop keeps an answer its run hasn't read, for the restart to send", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, cards } = await answeredTwice(o)
  actor.close()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(cards()).toEqual(["answered", "answered"])
})

/** An office whose `slow` tool call never returns, recording what the actor's handlers answer each tool call with:
 *  `called` resolves once the call starts. */
async function slowCallOffice(fake: Awaited<ReturnType<typeof fakeLlm>>) {
  let entered!: () => void
  const called = new Promise<void>((resolve) => (entered = resolve))
  const slow: OfficeTool = {
    description: "Waits until the test ends.",
    parameters: EMPTY,
    call: () => {
      entered()
      return new Promise(() => {})
    },
  }
  const o = await chatOffice(fake, { groups: { toolbox: { slow } } })
  const replies: Promise<unknown>[] = []
  const recorded = (handlers: WorkerHandlers<Worker>) => {
    const toolCall = handlers.toolCall.bind(handlers)
    handlers.toolCall = (w, group, name, args, callId) => {
      const reply = toolCall(w, group, name, args, callId)
      replies.push(Promise.resolve(reply))
      return reply
    }
    return handlers
  }
  const { spawn, next } = o.registry
  o.registry.spawn = (job, sessionDir, handlers, options) => spawn(job, sessionDir, recorded(handlers), options)
  o.registry.next = (worker, job, handlers) => next(worker, job, recorded(handlers))
  return { o, called, replies }
}

/** A chat that has answered "one", in the moment when its run call is over and its worker hasn't left; `go` lets it
 *  leave. `on` gives what its run call does besides (`lingering`). `seen` is the newest message a view of it shows. */
async function betweenCalls(on: (actor: SessionActor) => Parameters<ReturnType<typeof lingering>["hold"]>[0] = () => ({})) {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Two." })
  const o = await chatOffice(fake)
  const worker = lingering(o)
  const { actor, sid } = await startActor(o)
  await waitFor(() => !actor.hasWorker, { what: "the first worker to leave" })
  worker.hold(on(actor))
  // Not `say`: what `on` does may leave the chat busy again before a poll sees it idle.
  await actor.prompt("one")
  await waitFor(worker.waits, { what: "the run call's end" })
  expect(texts(o, sid)).toEqual(["One."])
  return { o, fake, actor, sid, seen: newestSeen(o, sid), go: worker.go }
}

test.each([
  ["their own message stops its reply", CEO, "prompt", ["[interrupted]"]],
  ["another's message they haven't seen leaves its reply alone", "lan", "prompt", ["Two."]],
  ["a message they queued leaves its reply alone", CEO, "queue", ["Two."]],
] as const)("between two run calls, a person's Esc after %s", async (_what, by, how, replies) => {
  const { o, fake, actor, sid, seen, go } = await betweenCalls()
  const sent = actor[how]("two", { by })
  const esc = actor.interrupt({ seen, by: CEO })
  await actor.resettle()
  expect(status(o, sid)).toBe("busy")
  go()
  expect([await sent, await esc]).toEqual(["turn", how === "prompt"])
  await waitFor(() => texts(o, sid).length === 2 && status(o, sid) === "idle" && !actor.hasWorker, { what: "its end" })
  expect([texts(o, sid), texts(o, sid, "user")]).toEqual([["One.", ...replies], ["one", "two"]])
  expect([fake.requests().length, errors(o, sid)]).toEqual([replies[0] === "Two." ? 2 : 1, []])
})

test.each([
  ["waits for the next one", "held"],
  ["is on its way to the worker", "sent"],
  ["reached the run after it", "late"],
])("an Esc on a message that %s as a run call ends goes behind it, recorded until a run has it", async (_what, how) => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const { worker, handlers, deliveries } = workers[0]!
  const folder = o.office.paths.sessionDir(sid)
  const sends = () => actor.prompt("b", { by: CEO })
  const early = how === "held" ? null : sends()
  if (early !== null) await waitFor(() => deliveries.length === 1, { what: "the message" })
  handlers.result(worker, waitingResult(actor.runId!))
  if (how === "late") handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 9 })
  const sent = early ?? sends()
  const esc = actor.interrupt({ by: CEO })
  await actor.resettle()
  expect(readUntoldEsc(folder)).toEqual({ run_id: actor.runId!, by: CEO, seen: null, due: true, after: 0 })
  handlers.exited(worker, 0)
  await waitFor(() => workers.length === 2, { what: "the next run call" })
  const given = workers[1]!.given()
  const by = { kind: "user", name: CEO }
  const stops = ["messages", "fold_stop"].map((inbox) => ({ op: "interrupt", inbox, by }))
  expect(given).toMatchObject([...(how === "late" ? [] : [{ op: "send" }]), ...stops])
  for (const { id } of given) workers[1]!.handlers.deliverReply(workers[1]!.worker, { type: "deliver_reply", id, seq: 12 })
  await sent
  expect([await esc, readUntoldEsc(folder)]).toEqual([true, null])
})

test("an Esc on a message its run took just before the run call ended stops its reply", async () => {
  // The message comes as the chat is back at its turn, and the Esc with the run call's result.
  const { o, fake, actor, sid, go } = await betweenCalls((chat) => ({
    waiting: () => void chat.prompt("two", { by: CEO }),
    ended: () => void chat.interrupt({ by: CEO }),
  }))
  await actor.resettle()
  go()
  await waitFor(() => texts(o, sid).length === 2 && status(o, sid) === "idle" && !actor.hasWorker, { what: "its end" })
  expect([texts(o, sid), texts(o, sid, "user")]).toEqual([["One.", "[interrupted]"], ["one", "two"]])
  expect([fake.requests().length, errors(o, sid)]).toEqual([1, []])
})

test("an Esc records whether a message waited for the turn about to read it", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const { worker, handlers, deliveries } = workers[0]!
  const due = () => readUntoldEsc(o.office.paths.sessionDir(sid))!.due
  void outcome(actor.interrupt({ by: CEO }))
  await actor.resettle()
  expect(due()).toBe(false)
  const sent = actor.prompt("b", { by: CEO })
  await waitFor(() => deliveries.some((d) => d.op === "send"), { what: "the message" })
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries.find((d) => d.op === "send")!.id, seq: 9 })
  await sent
  void outcome(actor.interrupt({ by: CEO }))
  await actor.resettle()
  expect(due()).toBe(true)
})

test.each(["at rest", "over its cost cap"])("between two run calls, an Esc on a chat %s starts nothing", async (how) => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const { worker, handlers } = workers[0]!
  handlers.result(worker, waitingResult(actor.runId!))
  await actor.resettle()
  if (how !== "at rest") {
    o.office.store.updateSession(sid, { cost: 6 })
    void outcome(actor.prompt("b"))
  }
  expect(await actor.interrupt()).toBe(false)
  expect(readUntoldEsc(o.office.paths.sessionDir(sid))).toBeNull()
  handlers.exited(worker, 0)
  await waitFor(() => !actor.hasWorker || workers.length === 2, { what: "the worker to leave" })
  await actor.resettle()
  expect(workers.slice(1).map((w) => w.given().map((d) => d.op))).toEqual(how === "at rest" ? [] : [["send"]])
})

test.each(["an answer", "a Yes", "an answer its run took"])("between two run calls, an Esc after %s stops the reply that reads it", async (what) => {
  const o = await chatOffice(await fakeLlm())
  const { actor, q, first, workers, sid } = await askedOnce(o)
  const [answer, took] = [what !== "a Yes", what === "an answer its run took"]
  const asked = answer ? q : heldCard(o, actor, sid)
  const wait = { ...TAKE, node: "chat#0/reply", call_id: asked.call_id!, tool: "company_ask_question", inbox: null }
  const ends = () => first.handlers.result(first.worker, waitingResult(actor.runId!, [{ ...wait, settled: took }]))
  if (!took) ends()
  await actor.answer(asked.id, answer ? "A" : YES, answer ? "text" : "option")
  if (took) {
    const { id } = first.deliveries.at(-1)!
    first.handlers.deliverReply(first.worker, { type: "deliver_reply", id, seq: 9 })
    ends()
  }
  void outcome(actor.interrupt())
  await actor.resettle()
  first.handlers.exited(first.worker, 0)
  await waitFor(() => workers.length === 2, { what: "the next run call" })
  const ops = workers[1]!.given().map((d) => d.op)
  expect(ops.slice(0, 2)).toEqual([took ? "interrupt" : answer ? "complete" : "release", "interrupt"])
})

/** The id of the newest message of session `sid` a view shows that isn't unread, as a client sends it with Esc. */
function newestSeen(o: ChatOffice, sid: string): string {
  return o.transcript.messages(sid, session(o, sid).run_ids).findLast((m) => !m.unread)!.id
}

test("Esc right after a send, from a view with no id for it yet, stops the turn that send starts", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "never" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "one")).toBe("One.")
  // The view shows the first reply; the person's next message reaches the office just before their Esc.
  const seen = newestSeen(o, sid)
  const sent = actor.prompt("two")
  await actor.interrupt({ seen })
  expect(await sent).toBe("turn")
  await waitFor(() => texts(o, sid).includes("[interrupted]") && status(o, sid) === "idle", { what: "the stopped turn" })
  expect(fake.requests()).toHaveLength(1)
  expect(texts(o, sid, "user")).toEqual(["one", "two"])
})

test("a message sent right after Esc gets a reply of its own, though the worker that stops the one before is only starting", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "On two." }, { content: "never" })
  const o = await chatOffice(fake)
  // No worker is kept, so all three reach the new one before its run goes on: the first take finds them together.
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { keepMs: 0 })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the first worker's exit" })
  expect(await Promise.all([actor.prompt("one"), actor.interrupt(), actor.prompt("two")])).toEqual(["turn", true, "queued"])
  await waitFor(() => texts(o, sid).includes("On two.") && status(o, sid) === "idle", { what: "the second turn" })
  expect(texts(o, sid)).toEqual(["[interrupted]", "On two."])
  expect(texts(o, sid, "user")).toEqual(["one", "two"])
  expect(fake.requests()).toHaveLength(1)
})

/** A session whose first reply ended, unseen, just before Esc from a view of it lands: a message queued during that
 *  reply has started the next turn, whose reply holds. Returns the actor, the session and the view's newest message. */
async function turnEndedBeforeEsc(fake: Awaited<ReturnType<typeof fakeLlm>>) {
  fake.script({ content: "One.", hold: true }, { content: "Booked.", hold: true }, { content: "spare" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("Plan the trip.")
  await fake.waitForRequests(1)
  await replyRunning(o)
  expect(await actor.queue("Then book it.")).toBe("queued")
  // The view shows the reply at work, and the queued message unread.
  const seen = newestSeen(o, sid)
  fake.release()
  await fake.waitForRequests(2)
  return { o, actor, sid, seen }
}

test("Esc landing after the turn its view showed ended leaves the queued message's turn to answer in full", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid, seen } = await turnEndedBeforeEsc(fake)
  await actor.interrupt({ seen })
  fake.release()
  await waitFor(() => texts(o, sid).includes("Booked.") && status(o, sid) === "idle", { what: "the queued turn" })
  expect(texts(o, sid)).toEqual(["One.", "Booked."])
  // The interrupt found that turn over: it appended nothing.
  expect(interrupts(runLog(o, sid))).toEqual([])
})

test("Esc from a view of another run is no fence: it stops the turn at work when it lands", async () => {
  const fake = await fakeLlm()
  const { o, actor, sid } = await turnEndedBeforeEsc(fake)
  await actor.interrupt({ seen: "01JF3Q8Z5V7W2X4Y6Z8A0B1C2D:000000000004" })
  fake.release()
  await waitFor(() => texts(o, sid).includes("[interrupted]") && status(o, sid) === "idle", { what: "the cut turn" })
  expect(texts(o, sid)).toEqual(["One.", "[interrupted]"])
})

test("Esc with nothing to stop returns quietly, its chat's spec never built", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await waitFor(() => !first.hasWorker, { what: "the worker to exit" })
  first.close()
  await waitFor(() => o.registry.get(sid) === undefined, { what: "the parked worker to exit" })
  let built = 0
  const actor = makeActor(o, sid, {
    spec: (session) => {
      built++
      return o.ctx.spec(session)
    },
  })
  await actor.interrupt()
  expect(built).toBe(0)
  expect(o.kinds).toEqual(["chat"])
})

test("esc answers an office call in flight", async () => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "toolbox_slow", arguments: {} }] }, { content: "spare" }, { content: "spare too" })
  const { o, called, replies } = await slowCallOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  await called
  const interrupts = o.workspace.interrupts
  await actor.interrupt()
  expect(await replies[0]).toBe(INTERRUPTED_CALL)
  expect(o.workspace.interrupts).toBeGreaterThan(interrupts)
  // The run goes on to its next turn.
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the run at its next turn" })
})

/** An office whose terminal's commands run until stopped (`o.pipes`), recording what the actor's handlers answer each
 *  tool call with; minh's rules allow `make *`. */
async function terminalCallOffice(fake: Awaited<ReturnType<typeof fakeLlm>>) {
  const rules = stringify({ rules: [{ effect: "allow", kind: "command", pattern: "make *" }] })
  const o = await chatOffice(fake, { files: { "people/minh/rules.yaml": rules } })
  o.pipes.run = (_command, signal) =>
    new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exit: null }), { once: true }))
  const replies: Promise<unknown>[] = []
  const recorded = (handlers: WorkerHandlers<Worker>) => {
    const toolCall = handlers.toolCall.bind(handlers)
    handlers.toolCall = (w, group, name, args, callId) => {
      const reply = toolCall(w, group, name, args, callId)
      replies.push(Promise.resolve(reply))
      return reply
    }
    return handlers
  }
  const { spawn, next } = o.registry
  o.registry.spawn = (job, sessionDir, handlers, options) => spawn(job, sessionDir, recorded(handlers), options)
  o.registry.next = (worker, job, handlers) => next(worker, job, recorded(handlers))
  return { o, replies }
}

test("Esc doesn't answer a terminal call early: it stops itself", async () => {
  const fake = await fakeLlm()
  const run = (command: string) => ({ tool_calls: [{ name: "terminal_run", arguments: { command, why: "builds" } }] })
  fake.script(
    run("make all"),
    run("./configure"),
    { match: "<command>", hold: true, tool_calls: [{ name: "Record", arguments: { verdict: "run", reason: "fine" } }] },
  )
  const { o, replies } = await terminalCallOffice(fake)
  const { actor, sid } = await startActor(o)
  // A command that runs: Esc's answer is the terminal's own reply, once it has stopped the command.
  await actor.prompt("build it")
  await waitFor(() => o.pipes.commands.length === 1 && replies.length === 1, { what: "the command" })
  await actor.interrupt()
  const ran = await replies[0]
  expect(ran).not.toBe(INTERRUPTED_CALL)
  expect(JSON.parse(String(ran))).toMatchObject({ shell: "shell 1", status: "idle", exit: null })
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the turn's end" })
  // A command in Auto's check is held before its call starts: Esc closes the hold, and the call never runs.
  await actor.prompt("configure it")
  await waitFor(() => fake.requests().some((r) => JSON.stringify(r.messages).includes("<command>")), {
    what: "the check",
  })
  await actor.interrupt()
  fake.release()
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the second turn's end" })
  expect(o.pipes.commands).toEqual(["make all"])
  expect(replies).toHaveLength(1)
})

test("Esc doesn't answer a Codex call early: the call hears the interrupt and its own reply is the result", async () => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "codex_send", arguments: {} }] }, { content: "spare" })
  let entered!: () => void
  const called = new Promise<void>((resolve) => (entered = resolve))
  const send: OfficeTool = {
    description: "Waits for the interrupt, then replies with the partial turn.",
    parameters: EMPTY,
    call: (_args, options) => {
      entered()
      const interrupted = options?.interrupted
      if (interrupted === undefined) return "no interrupt"
      return new Promise((resolve) =>
        interrupted.addEventListener("abort", () => resolve("Codex stopped: half done [interrupted]"), { once: true }),
      )
    },
  }
  const o = await chatOffice(fake, { groups: { codex: { send } } })
  const { actor, sid } = await startActor(o)
  await actor.prompt("hand it to Codex")
  await called
  await actor.interrupt()
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the turn's end" })
  // The run recorded the tool's own reply, never the actor's early answer, and the agent ended interrupted: the spare
  // reply was never asked for.
  const log = fs.readFileSync(path.join(o.office.paths.runs, actor.runId!, "log.jsonl"), "utf8")
  expect(log).toContain("Codex stopped: half done [interrupted]")
  expect(log).not.toContain(INTERRUPTED_CALL)
  expect(fake.requests()).toHaveLength(1)
})

test("Esc while the turn runs a tool cuts only that turn: the interrupt leaves no Stop, and the next turn answers", async () => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "codex_send", arguments: {} }] }, { content: "On it." })
  let entered!: () => void
  const called = new Promise<void>((resolve) => (entered = resolve))
  const send: OfficeTool = {
    description: "Waits for the interrupt, then replies.",
    parameters: EMPTY,
    call: (_args, options) => {
      entered()
      return new Promise((resolve) =>
        options!.interrupted!.addEventListener("abort", () => resolve("stopped [interrupted]"), { once: true }),
      )
    },
  }
  const o = await chatOffice(fake, { groups: { codex: { send } } })
  const { actor, sid } = await startActor(o)
  await actor.prompt("hand it to Codex")
  await called
  await actor.interrupt()
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the turn's end" })
  // Only the reply reading the inbox as Esc landed was cut: its turn's interrupt is used up. It is the owner's.
  const by = { kind: "user", name: CEO }
  expect(interrupts(runLog(o, sid))).toEqual([{ inbox: "messages", nodes: ["chat#0/reply"], by }])
  expect(fake.requests()).toHaveLength(1)
  await actor.prompt("and now?")
  await waitFor(() => texts(o, sid).includes("On it.") && status(o, sid) === "idle", { what: "the next turn" })
})

test("end answers an office call in flight and interrupts the workspace", async () => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "toolbox_slow", arguments: {} }] }, { content: "spare" }, { content: "spare too" })
  const { o, called, replies } = await slowCallOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  await called
  const interrupts = o.workspace.interrupts
  await actor.end()
  expect(o.workspace.interrupts).toBeGreaterThan(interrupts)
  // Answered by End itself, while the worker still waits on it, not at the worker's exit.
  const answered = replies[0]!.then((reply) => [reply, actor.hasWorker])
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise((resolve) => (timer = setTimeout(() => resolve("unanswered"), 5_000)))
  expect(await Promise.race([answered, late])).toEqual([INTERRUPTED_CALL, true])
  clearTimeout(timer)
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
})

test("a stored question fires question stored once", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "A it is." })
  const o = await chatOffice(fake)
  const stored: string[] = []
  o.hooks.questionStored.push((q) => void stored.push(q.id))
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  const q = await card(o, sid, "ask_question")
  await waitFor(() => status(o, sid) === "waiting", { what: "waiting on the question" })
  expect(stored).toEqual([q.id])
  await actor.prompt("A")
  await waitFor(() => texts(o, sid).includes("A it is.") && status(o, sid) === "idle", { what: "the reply" })
  expect(stored).toEqual([q.id])
})

test("exit typed ends the session", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const ended: string[] = []
  o.hooks.sessionEnded.push((s) => void ended.push(s.status))
  const { actor, sid } = await startActor(o)
  expect(await actor.prompt("/exit")).toBe("turn")
  await waitFor(() => status(o, sid) === "ended" && ended.length > 0, { what: "the end" })
  expect(ended).toEqual(["ended"])
  expect(fake.requests()).toEqual([])
  expect(texts(o, sid, "user")).toEqual([])
})

/** The owner's steer, as the run holds it at seq 7. */
const ROME: RunMessage = { role: "user", parts: [{ type: "text", text: "Also Rome." }], author: CEO }

/**
 * A scripted chat whose reply runs, its transcript showing the owner's steer unread at seq 7 of its run, and the log
 * showing the owner's withdraw took it once `taken` is set (what `withdrawn` reads). Returns the workers, the
 * session, the actor, the steer's message id and the session's folder.
 */
async function movingChat(o: ChatOffice) {
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const logged = { taken: false }
  const transcript: ActorContext["transcript"] = {
    forget: (runIds) => o.transcript.forget(runIds),
    unread: (runId, seq) => o.transcript.unread(runId, seq),
    sentMessage: (sessionId, runId, seq) => o.transcript.sentMessage(sessionId, runId, seq),
    heldBefore: (runId, seq) => o.transcript.heldBefore(runId, seq),
    send: (runId, seq) => (seq === 7 ? { inbox: "messages", by: CEO, state: "unread" } : o.transcript.send(runId, seq)),
    withdrawn: (_runId, inbox, seq) =>
      logged.taken && inbox === "messages" && seq === 7 ? { message: ROME, by: CEO } : null,
    sends: (runId) => o.transcript.sends(runId),
    keyed: (runId, key) => o.transcript.keyed(runId, key),
    shown: (runId, id) => o.transcript.shown(runId, id),
    takes: (runId) => o.transcript.takes(runId),
    messages: (sessionId, runIds, live) => o.transcript.messages(sessionId, runIds, live),
    unsent: (...args) => o.transcript.unsent(...args),
    waiting: (...args) => o.transcript.waiting(...args),
    copies: (...args) => o.transcript.copies(...args),
    hasRead: (runId, key) => o.transcript.hasRead(runId, key),
  }
  const actor = makeActor(o, sid, { transcript })
  await actor.start()
  const { worker, handlers } = workers[0]!
  handlers.event(worker, { type: "event", name: "NodeStarted", data: { node_id: "chat#0/reply" } })
  return { workers, sid, actor, logged, id: `${actor.runId}:000000000007`, folder: o.office.paths.sessionDir(sid) }
}

/** Answers the last delivery `scripted` got with `reply`. */
function answerLast(scripted: ScriptedWorker, reply: Record<string, unknown>): void {
  const delivery = scripted.given().at(-1)!
  scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id: delivery.id, ...reply })
}

/** What a named withdraw of seq 7 answers when it took the owner's steer. */
const TOOK_ROME = { seq: null, withdrawn: [{ seq: 7, value: ROME }], already_read: [], already_withdrawn: [] }

test("a move the worker answers already read is refused so, sends nothing, and leaves no move recorded", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, id, folder } = await movingChat(o)
  const moving = outcome(actor.setDelivery(id, "queue", { by: CEO }))
  const first = workers[0]!
  await waitFor(() => first.deliveries.length === 1, { what: "the withdraw" })
  const by = { kind: "user", name: CEO }
  expect(first.deliveries[0]).toMatchObject({ op: "withdraw", inbox: "messages", events: [7], by })
  // Recorded before the withdraw went.
  expect(readMoves(folder)).toMatchObject([{ seq: 7, from: "messages", to: "queued", by: CEO }])
  // A second move of it while the first runs is refused at once.
  expect(await outcome(actor.withdraw(id, { by: CEO }))).toBe("409 already_withdrawn")
  answerLast(first, { seq: null, withdrawn: [], already_read: [7], already_withdrawn: [] })
  expect(await moving).toBe("409 already_read")
  expect(first.deliveries).toHaveLength(1)
  expect(readMoves(folder)).toEqual([])
})

test("a move whose worker dies mid-withdraw finishes from the log: the next worker finds it taken, and it is queued", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, id, folder, logged } = await movingChat(o)
  const moving = actor.setDelivery(id, "queue", { by: CEO })
  const first = workers[0]!
  await waitFor(() => first.deliveries.length === 1, { what: "the withdraw" })
  // It took the steer, then died before it answered: the withdraw goes again with the next worker.
  logged.taken = true
  first.handlers.exited(first.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the next worker" })
  const second = workers[1]!
  expect(second.job.deliver).toMatchObject([{ op: "withdraw", inbox: "messages", events: [7] }])
  answerLast(second, { seq: null, withdrawn: [], already_read: [], already_withdrawn: [7] })
  // The message the log shows taken goes to the queue, keyed by the move.
  await waitFor(() => workers.at(-1)!.given().some((d) => d.op === "send"), { what: "the send to the queue" })
  const last = workers.at(-1)!
  expect(last.given().at(-1)).toMatchObject({ op: "send", inbox: "queued", event: ROME, key: `moved:${actor.runId}:7` })
  answerLast(last, { seq: 9 })
  expect(await moving).toEqual({ moved: true, why: null, text: null })
  expect(readMoves(folder)).toEqual([])
  expect(o.lives.some((e) => e.type === "message.removed" && (e.data as { id: string }).id === id)).toBe(true)
})

test("a send that fails after the withdraw puts the message back where it was, else gives its text back", async () => {
  for (const back of ["taken", "refused"] as const) {
    const o = await chatOffice(await fakeLlm())
    const { workers, actor, id, folder } = await movingChat(o)
    const moving = actor.setDelivery(id, "queue", { by: CEO })
    const first = workers[0]!
    await waitFor(() => first.deliveries.length === 1, { what: "the withdraw" })
    answerLast(first, TOOK_ROME)
    await waitFor(() => first.deliveries.length === 2, { what: "the send to the queue" })
    expect(first.deliveries[1]).toMatchObject({ op: "send", inbox: "queued", event: ROME })
    answerLast(first, { refused: "inbox_closed" })
    await waitFor(() => first.deliveries.length === 3, { what: "the send back" })
    // Recorded as going back before it went, so a restart now never sends it on as well.
    expect(readMoves(folder)).toMatchObject([{ seq: 7, back: true }])
    expect(first.deliveries[2]).toMatchObject({
      op: "send",
      inbox: "messages",
      event: ROME,
      key: `back:${actor.runId}:7`,
      by: { kind: "user", name: CEO },
    })
    answerLast(first, back === "taken" ? { seq: 10 } : { refused: "inbox_closed" })
    const why = "the session is ending"
    expect(await moving).toEqual({ moved: false, why, text: back === "taken" ? null : "Also Rome." })
    expect(readMoves(folder)).toEqual([])
  }
})

/** A started chat at rest, its actor closed as at an office stop and a new one made but not restored, with each of
 *  `texts` sent to its inbox by the owner, unread: the run's id, each send's seq, the session's folder, and how to
 *  apply deliveries to the run's log as a worker would. */
async function stoppedChat(o: ChatOffice, fake: Awaited<ReturnType<typeof fakeLlm>>, texts: string[]) {
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  const runId = actor.runId!
  const job = o.jobs.at(-1)!
  const next = await reopen(o, actor)
  const apply = async (deliver: Delivery[]) =>
    (await runJob(advanceJob(job, { advance: false, deliver }), new TemplateOffice(), { env: fake.env() })).replies
  const by = { kind: "user", name: CEO } as const
  const sent = await apply(texts.map((text, n) => ({ id: `s${n}`, op: "send", inbox: "messages", event: message(text, CEO), by })))
  const seqs = sent.map((reply) => reply.seq as number)
  const withdraw = (seq: number): Delivery => ({ id: `w${seq}`, op: "withdraw", inbox: "messages", events: [seq], by })
  return { sid, runId, next, seqs, apply, withdraw, folder: o.office.paths.sessionDir(sid) }
}

/** The sends the log of run `runId` holds under a move's key, as their inbox, key and sender. */
function movedSends(o: ChatOffice, runId: string): [string, string | null, unknown][] {
  return [...iterRunRecords(path.join(o.office.paths.runs, runId, "log.jsonl"), { kinds: ["pool_commit"] })]
    .map((entry) => entry.envelope.record as unknown as { key: string; sendKey: string | null; by: unknown })
    .filter((record) => /^(moved|back):/.test(record.sendKey ?? ""))
    .map((record) => [record.key, record.sendKey, record.by])
}

test("a move a stop cut between its withdraw and its send goes on at the next start, by the log's word", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { sid, runId, next, seqs, apply, withdraw, folder } = await stoppedChat(o, fake, ["Also Rome.", "And Florence."])
  const [rome, florence] = seqs as [number, number]
  // Both taken back by their moves' withdraws before the office stopped; Florence's move had begun going back.
  await apply([withdraw(rome), withdraw(florence)])
  writeMoves(folder, [
    // The file names someone else: the log's withdraw names who moved it.
    { run_id: runId, seq: rome, from: "messages", to: "queued", by: "lan", back: false },
    { run_id: runId, seq: florence, from: "messages", to: "queued", by: CEO, back: true },
    // Never taken back, and a run that isn't this session's: nothing goes for them.
    { run_id: runId, seq: rome + 50, from: "messages", to: "queued", by: CEO, back: false },
    { run_id: "01JZZZZZZZZZZZZZZZZZZZZZZZ", seq: rome, from: "messages", to: "queued", by: CEO, back: false },
  ])
  await next.restore()
  await waitFor(() => texts(o, sid).includes("two") && status(o, sid) === "idle", { what: "the moved messages' turn" })
  expect(JSON.stringify(fake.requests()[1]!.messages)).toContain("Also Rome.")
  expect(JSON.stringify(fake.requests()[1]!.messages)).toContain("And Florence.")
  expect(readMoves(folder)).toEqual([])
  // Rome goes on to the queue, signed by whoever the log says withdrew it; Florence only goes back.
  const by = { kind: "user", name: CEO }
  expect(movedSends(o, runId)).toEqual([
    ["__start__.queued", `moved:${runId}:${rome}`, by],
    ["__start__.messages", `back:${runId}:${florence}`, by],
  ])
  expect(texts(o, sid, "user").filter((text) => text === "Also Rome." || text === "And Florence.").sort()).toEqual([
    "Also Rome.",
    "And Florence.",
  ])
  expectSessionPages(o, sid)
})

test("an office stop between a move's withdraw and its send keeps the move, and the next start finishes it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { sid, runId, next, seqs, apply, withdraw, folder } = await stoppedChat(o, fake, ["Also Rome."])
  const [rome] = seqs as [number]
  const workers = scriptedWorker(o)
  await next.restore()
  const moving = outcome(next.setDelivery(`${runId}:${String(rome).padStart(12, "0")}`, "queue", { by: CEO }))
  await waitFor(() => workers.some((w) => w.given().some((d) => d.op === "withdraw")), { what: "the withdraw" })
  // The worker applies the withdraw, then the office stops before its answer comes.
  await apply([withdraw(rome)])
  next.close()
  expect(await moving).toBe("503 stopping")
  expect(readMoves(folder)).toMatchObject([{ run_id: runId, seq: rome, to: "queued" }])
  // The next start reads the log: the message was taken back, so it goes on to the queue.
  const third = makeActor(o, sid)
  await third.restore()
  await waitFor(() => workers.some((w) => w.given().some((d) => d.op === "send")), { what: "the send to the queue" })
  const scripted = workers.find((w) => w.given().some((d) => d.op === "send"))!
  const send = scripted.given().find((d) => d.op === "send")!
  expect(send).toMatchObject({ op: "send", inbox: "queued", key: `moved:${runId}:${rome}`, by: { kind: "user", name: CEO } })
  scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id: send.id, seq: rome + 5 })
  await waitFor(() => readMoves(folder).length === 0, { what: "the move's record dropped" })
})

test("end on a chat whose flow keeps no queue ends it: its queue's close is refused, and nothing waits", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  const o = await chatOffice(fake, { files: { "shared/flows/chat.yaml": UNQUEUED_CHAT_FLOW } })
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  await expect(actor.queue("later")).rejects.toMatchObject({ status: 422, code: "not_supported" })
  await actor.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  const log = path.join(o.office.paths.runs, actor.runId!, "log.jsonl")
  expect(inspectRun(log).status).toBe("succeeded")
  expect(o.logs.some((line) => line.includes("a close was refused (unknown_inbox)"))).toBe(true)
  expect(fake.requests()).toHaveLength(1)
})

test("end closes each inbox its turn's take reads, the chat's first, and the session ends", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  const o = await chatOffice(fake)
  const ended: string[] = []
  o.hooks.sessionEnded.push((s) => void ended.push(s.status))
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  await actor.end()
  await waitFor(() => status(o, sid) === "ended" && ended.length > 0, { what: "the end" })
  expect(ended).toEqual(["ended"])
  // The take waits on queued once messages is closed; the run ends once both are.
  const log = path.join(o.office.paths.runs, actor.runId!, "log.jsonl")
  const closed = [...iterRunRecords(log, { kinds: ["inbox_closed"] })]
    .map((entry) => (entry.envelope.record as unknown as { inbox: string }).inbox)
  expect(closed).toEqual(["messages", "queued"])
  expect(inspectRun(log).status).toBe("succeeded")
  expect(fake.requests()).toHaveLength(1)
})

test("the actor brings the run index up to date before it reports a runs end", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { scheduler } = steppedScheduler(Date.now())
  let calls = 0
  let updated!: (ok: boolean) => void
  const runIndex = {
    update: () => {
      calls += 1
      return new Promise<boolean>((resolve) => (updated = resolve))
    },
  }
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { runIndex, scheduler })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  expect(await actor.prompt("/exit")).toBe("turn")
  // The registry drops the worker at its exit; the actor's own exit job waits behind the update. The first turn's
  // waiting result asked for one update already.
  await waitFor(() => calls > 1 && o.registry.get(sid) === undefined, { what: "the update and the worker's exit" })
  expect(status(o, sid)).not.toBe("ended")
  updated(true)
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(calls).toBe(2)
})

test("a stuck run index update does not stall a runs end", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { scheduler, sleeps } = steppedScheduler(Date.now())
  let calls = 0
  const runIndex = {
    update: () => {
      calls += 1
      return new Promise<boolean>(() => {})
    },
  }
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { runIndex, scheduler })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  expect(await actor.prompt("/exit")).toBe("turn")
  await waitFor(() => sleeps.some(({ ms }) => ms === INDEX_WAIT_MS), { what: "the bounded wait" })
  expect(status(o, sid)).not.toBe("ended")
  sleeps.find(({ ms }) => ms === INDEX_WAIT_MS)!.wake()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(calls).toBe(2)
})

/** Resolves once `calls` stayed the same length for 100 ms: the node events' run.updated calls are over. */
async function quiet(calls: unknown[]): Promise<void> {
  for (let n = -1; n !== calls.length; ) {
    n = calls.length
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test("a turn's waiting result brings the run index up to date without holding the turn", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  let calls = 0
  const updates: ((ok: boolean) => void)[] = []
  const runIndex = {
    update: () => {
      calls += 1
      return new Promise<boolean>((resolve) => updates.push(resolve))
    },
  }
  const changed: string[] = []
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { runIndex, runChanged: (runId) => void changed.push(runId) })
  await actor.start()
  // Idle can come before the waiting result (history compaction may run beside the take), so wait for both.
  await waitFor(() => status(o, sid) === "idle" && calls === 1, { what: "the first turn" })
  // Still idle while the update is pending: the turn wasn't held for it.
  expect(status(o, sid)).toBe("idle")
  const runId = session(o, sid).run_ids.at(-1)!
  await quiet(changed)
  const before = changed.length
  updates[0]!(true)
  await waitFor(() => changed.length > before, { what: "the run's run.updated" })
  expect(changed.slice(before)).toEqual([runId])
})

test("a turn's index update that fails sends no run.updated", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const updates: ((ok: boolean) => void)[] = []
  const runIndex = { update: () => new Promise<boolean>((resolve) => updates.push(resolve)) }
  const changed: string[] = []
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { runIndex, runChanged: (runId) => void changed.push(runId) })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle" && updates.length === 1, { what: "the first turn" })
  await quiet(changed)
  const before = changed.length
  updates[0]!(false)
  await quiet(changed)
  expect(changed.length).toBe(before)
})

test("an ending update that outlasts the wait still sends the run's run.updated", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { scheduler, sleeps } = steppedScheduler(Date.now())
  const updates: ((ok: boolean) => void)[] = []
  const runIndex = { update: () => new Promise<boolean>((resolve) => updates.push(resolve)) }
  const changed: string[] = []
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { runIndex, scheduler, runChanged: (runId) => void changed.push(runId) })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  const runId = session(o, sid).run_ids.at(-1)!
  expect(await actor.prompt("/exit")).toBe("turn")
  await waitFor(() => sleeps.some(({ ms }) => ms === INDEX_WAIT_MS), { what: "the bounded wait" })
  sleeps.find(({ ms }) => ms === INDEX_WAIT_MS)!.wake()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  await quiet(changed)
  const before = changed.length
  updates.at(-1)!(true)
  await waitFor(() => changed.length > before, { what: "the late run.updated" })
  expect(changed.slice(before)).toEqual([runId])
})

test("an office connection's ChatGPT tokens, as they are when a run fails, never reach a reason a hook or the store", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const tokens = (n: number) =>
    new OAuthCredentials({
      accessToken: `office-access-${n}-0123456789`,
      refreshToken: `office-refresh-${n}-0123456789`,
      expiresAt: Date.now() / 1000 + 3600,
      accountId: "office-account-0123456789",
    })
  const store = o.office.connections.store
  await store.remove(OFFICE)
  await store.add(OFFICE, { provider: "openai", credentials: tokens(1), model: "gpt-5.5" })
  const workers = scriptedWorker(o)
  const seen: unknown[] = []
  o.hooks.runFinished.push((...args) => void seen.push(args))
  o.hooks.sessionEnded.push((...args) => void seen.push(args))
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const { worker, handlers } = workers[0]!
  // The run's own config asks for no reasoning summary: its /model choice does.
  expect(worker.job.llm_config).toEqual({ connection: OFFICE, provider: "openai", model: "gpt-5.5" })
  expect(worker.job.inputs.model).toEqual({ connection: OFFICE, provider: "openai", model: "gpt-5.5", reasoning: { summary: "auto" } })
  // yian refreshed the tokens during the run; the old access token may still be quoted.
  await store.add(OFFICE, { provider: "openai", credentials: tokens(2), model: "gpt-5.5" })
  const fresh = tokens(2)
  const old = tokens(1)
  const failure = {
    node_id: "chat",
    cause_type: "AuthError",
    message: `refused ${fresh.accessToken} ${"x".repeat(900)}`,
    details: [fresh.refreshToken, fresh.accountId, old.accessToken, old.refreshToken],
  }
  handlers.result(worker, { type: "result", status: "failed", run_id: runId, output: null, failure, waits: [] })
  handlers.exited(worker, 1)
  await waitFor(() => status(o, sid) === "failed" && seen.length === 2, { what: "the failure" })
  const [[, , frame]] = seen as [[unknown, string, { failure: typeof failure }]]
  expect(frame.failure.message).toStartWith("refused [redacted] xxx")
  expect(frame.failure.details).toEqual(["[redacted]", "[redacted]", "[redacted]", "[redacted]"])
  const stored = JSON.stringify([session(o, sid), o.office.store.getRun(runId)])
  for (const text of [JSON.stringify(seen), o.logs.join("\n"), stored]) {
    for (const secret of [fresh.accessToken, fresh.refreshToken, fresh.accountId, old.accessToken, old.refreshToken]) {
      expect(text).not.toContain(secret)
    }
  }
})

test("a reply on an office connection whose ChatGPT sign-in was refused says to sign in again with opencorp onboard", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const credentials = new OAuthCredentials({
    accessToken: "office-access-0123456789",
    refreshToken: "office-refresh-0123456789",
    expiresAt: Date.now() / 1000 + 3600,
    accountId: "office-account-0123456789",
  })
  await o.office.connections.store.remove(OFFICE)
  await o.office.connections.store.add(OFFICE, { provider: "openai", credentials, model: "gpt-5.5" })
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const { worker, handlers } = workers[0]!
  handlers.event(worker, { type: "event", name: "NodeStarted", data: { node_id: "chat#0/reply" } })
  const failure = { node_id: "chat#0/reply", code: "provider.auth", cause_type: "AuthError", message: "OpenAI refused the sign-in" }
  handlers.result(worker, { type: "result", status: "failed", run_id: actor.runId!, output: null, failure, waits: [] })
  handlers.exited(worker, 1)
  await waitFor(() => errors(o, sid).length === 1, { what: "the failed reply" })
  expect(errors(o, sid)[0]).toEndWith(
    "Your message is kept: send any message, such as \"go on\", to try again. Run `opencorp onboard` in a terminal to sign in again, or pick another model with /model.",
  )
})

test("a message after end is refused as ending", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const { worker, handlers, deliveries } = workers[0]!
  handlers.event(worker, { type: "event", name: "NodeWaiting", data: { node_id: "chat#0/heard", call_ids: ["c1"] } })
  await waitFor(() => status(o, sid) === "idle", { what: "idle at the turn" })
  await actor.end()
  expect(status(o, sid)).toBe("ending")
  await expect(actor.prompt("late")).rejects.toMatchObject({ status: 409, code: "ending" })
  await expect(actor.steer("late")).rejects.toMatchObject({ status: 409, code: "ending" })
  // A second end does nothing more.
  await actor.end()
  expect(deliveries.map((d) => d.op)).toEqual(["close", "close"])
})

test("the provider key never reaches a reason a hook a log or the store", async () => {
  const key = "sk-sentinel-5d1f0e7a93"
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { llmConfig: { ...LLM_CONFIG, api_key: key } })
  const workers = scriptedWorker(o)
  const live: LiveEvent[] = []
  const seen: unknown[] = []
  o.hooks.runFinished.push((...args) => void seen.push(args))
  o.hooks.sessionEnded.push((...args) => void seen.push(args))
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { bus: { publishLive: (event) => void live.push(event) } })
  await actor.start()
  const runId = actor.runId!
  const { worker, handlers } = workers[0]!
  // The key stays in the store: the worker's start frame names only the store.
  expect(JSON.stringify(worker.job)).not.toContain(key)
  expect(worker.job.connections).toBe(o.office.connections.store.path)
  // Not the reply: a failed reply starts a fresh run, and this run's failure fails the session.
  const failure = {
    node_id: "chat",
    cause_type: "AuthError",
    message: `bad key ${key} ${"x".repeat(900)}`,
    details: [{ input: { api_key: key } }, key],
  }
  const failed = { type: "result", status: "failed", run_id: runId, output: null, failure, waits: [] }
  handlers.result(worker, failed)
  handlers.exited(worker, 1)
  await waitFor(() => status(o, sid) === "failed" && seen.length === 2, { what: "the failure" })
  const [[, finishedRun, frame]] = seen as [[unknown, string, { failure: typeof failure }]]
  expect(finishedRun).toBe(runId)
  expect(frame.failure.message).toStartWith("bad key [redacted] xxx")
  expect(frame.failure.details).toEqual([{ input: { api_key: "[redacted]" } }, "[redacted]"])
  const stored = JSON.stringify([session(o, sid), o.office.store.getRun(runId)])
  for (const text of [JSON.stringify(seen), o.logs.join("\n"), JSON.stringify(live), stored]) {
    expect(text).not.toContain(key)
  }
})

test("a chat switched to a connection that sends a credential header scrubs that header's value", async () => {
  const header = "helicone-credential-7e30c2d9"
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const seen: unknown[] = []
  o.hooks.runFinished.push((...args) => void seen.push(args))
  const store = new ConnectionStore(o.office.connections.store.path)
  const login = fakeLogin(fake, { provider: "openai", model: "gpt-5.5" })
  await store.add("second", { ...login, credentials: new ApiKeyCredentials("sk-test-second-0000", { "Helicone-Auth": header }) })
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  await actor.setModel("second", null)
  const { worker, handlers } = workers[0]!
  // The run sends the header on its next call; the provider quotes it back in its error.
  const failure = { node_id: "chat", cause_type: "ProviderError", message: `bad auth ${header} ${"x".repeat(20)}` }
  handlers.result(worker, { type: "result", status: "failed", run_id: runId, output: null, failure, waits: [] })
  handlers.exited(worker, 1)
  await waitFor(() => status(o, sid) === "failed" && seen.length === 1, { what: "the failure" })
  const [[, , frame]] = seen as [[unknown, string, { failure: typeof failure }]]
  expect(frame.failure.message).toStartWith("bad auth [redacted] xxx")
  for (const text of [JSON.stringify(seen), o.logs.join("\n"), JSON.stringify(session(o, sid))]) {
    expect(text).not.toContain(header)
  }
})

/** Records the order `runFinished` and `sessionEnded` fire in. */
function hookOrder(o: ChatOffice): string[] {
  const fired: string[] = []
  o.hooks.runFinished.push(() => void fired.push("runFinished"))
  o.hooks.sessionEnded.push(() => void fired.push("sessionEnded"))
  return fired
}

test("a second worker death fails the session", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const fired = hookOrder(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  workers[0]!.handlers.exited(workers[0]!.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the retry" })
  expect(o.jobs[1]).toMatchObject({ kind: "advance", advance: true, deliver: [] })
  workers[1]!.handlers.exited(workers[1]!.worker, 1)
  await waitFor(() => workers.length === 3 && fired.length === 2, { what: "the hard stop" })
  expect(status(o, sid)).toBe("failed")
  expect(o.office.store.getRun(runId)?.endReason).toBe(WORKER_STOPPED)
  expect(o.kinds).toEqual(["chat", "advance", "advance"])
  expect(o.jobs[2]).toMatchObject({ advance: false, deliver: [{ op: "cancel" }] })
  expect(fired).toEqual(["runFinished", "sessionEnded"])
})

test("a run that stops on every advance fails after one retry", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const frames: unknown[] = []
  o.hooks.runFinished.push((_s, _runId, frame) => void frames.push(frame))
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const stopped = { type: "result", status: "stopped", run_id: runId, output: null, failure: null, waits: [] }
  workers[0]!.handlers.result(workers[0]!.worker, stopped)
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => workers.length === 2, { what: "the retry" })
  workers[1]!.handlers.result(workers[1]!.worker, stopped)
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await waitFor(() => workers.length === 3 && frames.length === 1, { what: "the hard stop" })
  expect(status(o, sid)).toBe("failed")
  expect(o.office.store.getRun(runId)?.endReason).toBe(WORKER_STOPPED)
  expect(o.kinds).toEqual(["chat", "advance", "advance"])
  expect(o.jobs[2]).toMatchObject({ advance: false, deliver: [{ op: "cancel" }] })
  // A stopped run isn't how the run ended: the office stops it.
  expect(frames).toEqual([null])
})

test("fail with a live worker cancels through it", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  await actor.fail()
  expect(status(o, sid)).toBe("failed")
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the cancel" })
  expect(workers[0]!.deliveries.map((d) => d.op)).toEqual(["cancel"])
  expect(o.kinds).toEqual(["chat"])
})

test("fail leaves a session whose stored status is no longer live", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid } = await startActor(o)
  const runId = actor.runId!
  // Ended in the store before this actor finished it.
  o.office.store.updateSession(sid, { status: "ended" })
  await actor.fail()
  expect(status(o, sid)).toBe("ended")
  expect(o.office.store.getRun(runId)!.endReason).toBeNull()
})

test("a cancel the live worker doesnt take is sent again by a hard stop at its exit", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  for (const took of [false, true]) {
    const sid = await newSession(o)
    const actor = makeActor(o, sid)
    await actor.start()
    const runId = actor.runId!
    const scripted = workers.at(-1)!
    await actor.abandon(CARD_CLOSED)
    await waitFor(() => scripted.deliveries.length === 1, { what: "the cancel" })
    const [cancel] = scripted.deliveries
    expect(cancel!.op).toBe("cancel")
    const before = o.kinds.length
    // A run that never resumed refuses it; a run that took it gives its seq.
    const reply = took ? { seq: 3, closed: [] } : { refused: "not_started" }
    scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id: cancel!.id, ...reply })
    scripted.handlers.exited(scripted.worker, 1)
    if (took) {
      // Time for a hard stop's cancel job to have spawned.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(o.kinds.length).toBe(before)
    } else {
      await waitFor(() => o.kinds.length === before + 1, { what: "the cancel job" })
      const job = o.jobs.at(-1)
      expect(job).toMatchObject({ kind: "advance", run_id: runId, advance: false, deliver: [{ op: "cancel" }] })
    }
  }
})

test("fail with a lingering waiting worker reports no run frame", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const frames: unknown[] = []
  o.hooks.runFinished.push((_s, _runId, frame) => void frames.push(frame))
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const { worker, handlers } = workers[0]!
  handlers.result(worker, waitingResult(runId))
  await actor.fail()
  await waitFor(() => frames.length === 1, { what: "run finished" })
  // A waiting result isn't how the run ended: the office stops it.
  expect(frames).toEqual([null])
  expect(o.office.store.getRun(runId)?.endReason).toBe(COULDNT_RESUME)
})

test("a hard stop waits for the lingering worker and skips a run with no log", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  // The stop job reads the run's connection right after its log check, inside the exit's job.
  const { connections } = o.ctx
  const resolve = connections.resolve.bind(connections)
  let resolves = 0
  connections.resolve = (...args) => {
    resolves += 1
    return resolve(...args)
  }
  // One session whose run has a log, then one whose run has none.
  for (const logged of [true, false]) {
    const sid = await newSession(o)
    const actor = makeActor(o, sid)
    await actor.start()
    const before = o.kinds.length
    // A run whose worker never started it has no log.
    if (!logged) fs.rmSync(path.join(o.office.paths.runs, actor.runId!, "log.jsonl"))
    const scripted = workers.at(-1)!
    // The worker read its last frame: the cancel isn't sent.
    scripted.accept = () => false
    await actor.fail()
    await waitFor(() => scripted.deliveries.length === 1, { what: "the cancel" })
    expect(o.kinds.length).toBe(before)
    const read = resolves
    scripted.handlers.exited(scripted.worker, 0)
    // Queued after the exit: the exit job has run when it answers.
    await expect(actor.end()).rejects.toMatchObject({ status: 409, code: "not_live" })
    if (logged) {
      expect(resolves).toBe(read + 1)
      await waitFor(() => o.kinds.length === before + 1, { what: "the cancel job" })
      expect(o.jobs.at(-1)).toMatchObject({ kind: "advance", advance: false, deliver: [{ op: "cancel" }] })
    } else {
      expect(resolves).toBe(read)
      expect(o.kinds.length).toBe(before)
    }
  }
})

test("a start after a replaced actors hard stop waits for it", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  // As the registry does: one worker per session at a time.
  const gone = new Set<unknown>()
  const spawn = o.registry.spawn.bind(o.registry)
  o.registry.spawn = async (job, ...rest) => {
    const last = workers.at(-1)
    if (last !== undefined && !gone.has(last.worker)) throw new WorkerExists(job.session_id)
    return spawn(job, ...rest)
  }
  const exit = (n: number, code: number) => {
    gone.add(workers[n]!.worker)
    workers[n]!.handlers.exited(workers[n]!.worker, code)
  }
  const sid = await newSession(o)
  const old = makeActor(o, sid)
  await old.start()
  exit(0, 1)
  await waitFor(() => workers.length === 2, { what: "the retry" })
  exit(1, 1)
  await waitFor(() => status(o, sid) === "failed", { what: "the session to fail" })
  // Reopened at once: the failed run's cancel job spawns under the session's id first.
  o.office.store.updateSession(sid, { status: "starting" })
  let waiting = false
  // Not a native promise, so both `await` and `Promise.race` call its `then` once the start waits on it.
  const after: PromiseLike<void> = {
    then: (ok, no) => {
      waiting = true
      return old.stopped.then(ok, no)
    },
  }
  const fresh = makeActor(o, sid)
  const starting = fresh.start({ after })
  await waitFor(() => workers.length === 3 && waiting, { what: "the cancel job and the start waiting for it" })
  expect(o.jobs[2]).toMatchObject({ kind: "advance", advance: false, deliver: [{ op: "cancel" }] })
  exit(2, 0)
  await starting
  await old.stopped
  expect(o.kinds).toEqual(["chat", "advance", "advance", "chat"])
  expect(session(o, sid).run_ids).toHaveLength(2)
  expect(o.logs.filter((line) => line.includes("WorkerExists"))).toEqual([])
})

test("a delivery acked after result is advanced", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const { worker, handlers, deliveries } = workers[0]!
  const sent = actor.prompt("hi")
  await waitFor(() => deliveries.length === 1, { what: "the send" })
  handlers.result(worker, waitingResult(runId))
  // The run took the send after its result: nobody would move it now.
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 4 })
  await sent
  handlers.exited(worker, 0)
  await waitFor(() => workers.length === 2, { what: "the re-advance" })
  expect(o.jobs[1]).toMatchObject({ kind: "advance", advance: true, deliver: [] })
  expect(status(o, sid)).toBe("busy")
})

test("a lost ack is resent and a lost interrupt is dropped", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const first = workers[0]!
  const sent = actor.prompt("hi")
  await waitFor(() => first.deliveries.length === 1, { what: "the send" })
  const cut = actor.interrupt()
  // The chat's inbox's interrupt, then its fold's: no frame has shown the reply at work.
  await waitFor(() => first.deliveries.length === 3, { what: "the interrupts" })
  expect(first.deliveries.map((d) => d.op)).toEqual(["send", "interrupt", "interrupt"])
  // The worker ends without answering any.
  first.handlers.result(first.worker, waitingResult(runId))
  first.handlers.exited(first.worker, 0)
  await cut
  await waitFor(() => workers.length === 2, { what: "the next worker" })
  const second = workers[1]!
  // The send goes again, under its own id; the interrupt would cut the next reply, so it doesn't.
  expect(second.job.deliver).toEqual([first.deliveries[0]!])
  second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: first.deliveries[0]!.id, seq: 5 })
  expect(await sent).toBe("queued")
})

test("an esc its worker never answered is resent when the worker dies", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const first = workers[0]!
  const sent = actor.prompt("hi")
  await waitFor(() => first.deliveries.length === 1, { what: "the send" })
  first.handlers.deliverReply(first.worker, { type: "deliver_reply", id: first.deliveries[0]!.id, seq: 4 })
  expect(await sent).toBe("queued")
  let answered = false
  const cut = actor.interrupt().then(() => void (answered = true))
  // The chat's inbox's interrupt, then its fold's.
  await waitFor(() => first.deliveries.length === 3, { what: "the interrupts" })
  // The worker dies before it answers the interrupts, with no outcome.
  first.handlers.exited(first.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the next worker" })
  const second = workers[1]!
  // Its advance resumes the reply the interrupts were meant to cut, so they go again.
  expect(second.job).toMatchObject({ kind: "advance", advance: true })
  expect(second.job.deliver).toEqual(first.deliveries.slice(1))
  expect(answered).toBe(false)
  second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: first.deliveries[1]!.id, seq: 6 })
  second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: first.deliveries[2]!.id, seq: null })
  await cut
  expect(answered).toBe(true)
})

test("an end its worker never answered resends its interrupt and close when the worker dies", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const first = workers[0]!
  first.handlers.event(first.worker, { type: "event", name: "NodeStarted", data: { node_id: "chat#0/reply" } })
  await actor.end()
  expect(first.deliveries.map((d) => d.op)).toEqual(["interrupt", "close", "close"])
  first.handlers.exited(first.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the next worker" })
  const second = workers[1]!
  // In order: the resumed reply is cut before its turn reads the inbox closed.
  expect(second.job.deliver).toEqual(first.deliveries)
  for (const [seq, d] of second.job.deliver.entries()) {
    second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: d.id, seq: 6 + seq })
  }
  const succeeded = { type: "result", status: "succeeded", run_id: runId, output: null, failure: null, waits: [] }
  second.handlers.result(second.worker, succeeded)
  second.handlers.exited(second.worker, 0)
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(o.kinds).toEqual(["chat", "advance"])
})

test("a settled wait is re-advanced once without progress", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const asked = { node: "chat#0/reply", call_id: "q1", tool: ASK_QUESTION_CALL, inbox: null, deadline: null, settled: true }
  const later = { ...asked, call_id: "q2" }
  /** Ends worker `n` waiting on `waits`. */
  const waitOn = (n: number, waits: Wait[]) => {
    const { worker, handlers } = workers[n]!
    handlers.result(worker, waitingResult(runId, waits))
    handlers.exited(worker, 0)
  }
  waitOn(0, [asked])
  await waitFor(() => workers.length === 2, { what: "the re-advance" })
  // It moved on to another settled wait: that's progress, so once more.
  waitOn(1, [later])
  await waitFor(() => workers.length === 3, { what: "the second re-advance" })
  waitOn(2, [later])
  await waitFor(() => o.logs.some((line) => line.includes("WARNING")), { what: "the warning" })
  expect(o.kinds).toEqual(["chat", "advance", "advance"])
  expect(o.jobs.slice(1).map((job) => job.deliver)).toEqual([[], []])
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  // The next command moves it again.
  const sent = actor.prompt("hi")
  await waitFor(() => workers.length === 4, { what: "the message's advance" })
  expect(workers[3]!.job.deliver.map((d) => d.op)).toEqual(["send"])
  const { worker, handlers, job } = workers[3]!
  handlers.deliverReply(worker, { type: "deliver_reply", id: job.deliver[0]!.id, seq: 6 })
  await sent
})

test("a busy run is retried once then answered run busy", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const start = Date.parse("2026-10-25T00:00:00.000Z")
  const { scheduler, sleeps } = steppedScheduler(start)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { scheduler })
  await actor.start()
  const runId = actor.runId!
  const take = { ...TAKE, deadline: new Date(start + 86_400_000).toISOString() }
  workers[0]!.handlers.result(workers[0]!.worker, waitingResult(runId, [take]))
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "asleep at the turn" })
  expect(sleeps).toHaveLength(1)
  const a = outcome(actor.prompt("a"))
  await waitFor(() => workers.length === 2, { what: "the advance" })
  const b = outcome(actor.prompt("b"))
  await waitFor(() => workers[1]!.deliveries.length === 1, { what: "the second send" })
  const cut = actor.interrupt()
  // The chat's inbox's interrupt, then its fold's.
  await waitFor(() => workers[1]!.deliveries.length === 3, { what: "the interrupts" })
  /** Worker `n` finds the run held by another process: each send fails, then its advance; `between` runs after
   *  its error, before its exit. */
  const busy = (n: number, between = () => {}) => {
    const { worker, handlers, job, deliveries } = workers[n]!
    for (const d of [...job.deliver, ...deliveries]) {
      if (d.op === "send") handlers.deliverReply(worker, { type: "deliver_reply", id: d.id, failed: "RunBusyError" })
    }
    handlers.error(worker, { type: "error", message: `RunBusyError: run ${runId} is running`, traceback: "" })
    between()
    handlers.exited(worker, 1)
  }
  busy(1)
  await cut
  await waitFor(() => workers.length === 3, { what: "the retry" })
  const sends = workers[1]!.given().filter((d) => d.op === "send")
  expect(o.jobs[2]).toMatchObject({ kind: "advance", deliver: sends })
  // A message after the second error waits in the next job, which never comes.
  let c!: Promise<string>
  busy(2, () => (c = outcome(actor.prompt("c"))))
  expect(await a).toBe("503 run_busy")
  expect(await b).toBe("503 run_busy")
  expect(await c).toBe("503 run_busy")
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  // The session stays as it was, its timer armed again.
  expect(o.kinds).toEqual(["chat", "advance", "advance"])
  expect(status(o, sid)).toBe("idle")
  await waitFor(() => sleeps.length === 2, { what: "the timer" })
})

test("the wake at timer advances a timed out question once", async () => {
  const fake = await fakeLlm()
  fake.script(PICK, { content: "No answer, so A." }, { content: "spare" })
  expect(TIMED_CHAT).toContain("company, sop, pick]")
  const o = await chatOffice(fake, { files: { "shared/flows/chat.yaml": TIMED_CHAT } })
  const { actor, sid } = await startActor(o)
  // A worker still at the first turn could take the message after its result, and its exit would spawn the
  // message's advance after the prompt returns.
  await waitFor(() => !actor.hasWorker, { what: "the first turn's worker to exit" })
  await actor.prompt("hi")
  // The message's advance has its worker once the prompt returns.
  expect(o.jobs.at(-1)!.deliver.map((d) => d.op)).toEqual(["send"])
  const before = o.kinds.length
  await waitFor(() => texts(o, sid).includes("No answer, so A.") && status(o, sid) === "idle", {
    what: "the reply after the timeout",
  })
  expect(o.kinds.slice(before)).toEqual(["advance"])
  const asked = o.office.store.listQuestions({ sessionId: sid, source: "ask" })
  expect(asked.map((q) => q.status)).toEqual(["stale"])
  expect(JSON.stringify(fake.requests().at(-1)!.messages)).toContain("timed out: no answer")
  await new Promise((resolve) => setTimeout(resolve, 3000))
  expect(o.kinds.slice(before)).toEqual(["advance"])
})

/** A scheduler whose clock the test sets and whose sleeps the test ends, one at a time. */
function steppedScheduler(start: number) {
  const sleeps: { ms: number; wake: () => void; signal?: AbortSignal }[] = []
  const clock = { now: start }
  const scheduler: Scheduler = {
    now: () => clock.now,
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason)
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
        sleeps.push({ ms, wake: resolve, signal })
      }),
  }
  return { scheduler, sleeps, clock }
}

/** What the store throws for a write when the disk is full. */
function diskFull(): Error {
  return new StoreUnwritable("SQLITE_FULL")
}

/** Makes `o`'s store transactions throw `error()` while `failing.on`; restored when the test finishes. */
function failTransactions(o: ChatOffice, error: () => Error = diskFull): { on: boolean } {
  const failing = { on: true }
  const { store } = o.office
  const transaction = store.transaction.bind(store)
  store.transaction = ((fn: () => unknown) => {
    if (failing.on) throw error()
    return transaction(fn)
  }) as typeof store.transaction
  onTestFinished(() => {
    store.transaction = transaction
  })
  return failing
}

/** A scripted session on `scheduler` whose run rested, then took a message: the session is busy, its worker
 *  `workers[1]`. */
async function busyScripted(o: ChatOffice, scheduler: Scheduler) {
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { scheduler })
  await actor.start()
  const first = workers[0]!
  first.handlers.result(first.worker, waitingResult(actor.runId!))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => status(o, sid) === "idle", { what: "the run to rest" })
  void outcome(actor.prompt("a"))
  await waitFor(() => workers.length === 2 && status(o, sid) === "busy", { what: "the advance" })
  const second = workers[1]!
  second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: second.given()[0]!.id, seq: 1 })
  return { actor, sid, workers }
}

test("a state write that fails is retried until the store can write", async () => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, sleeps } = steppedScheduler(Date.now())
  const { actor, sid, workers } = await busyScripted(o, scheduler)
  const failing = failTransactions(o)
  const { worker, handlers } = workers[1]!
  handlers.result(worker, waitingResult(actor.runId!))
  handlers.exited(worker, 0)
  await waitFor(() => sleeps.length === 1, { what: "the retry" })
  expect(sleeps[0]!.ms).toBe(1000)
  expect(status(o, sid)).toBe("busy")
  const full = () => o.logs.filter((line) => line.includes("SQLITE_FULL"))
  expect(full()).toEqual([`session ${sid}: no state after a result (SQLITE_FULL); retrying`])
  sleeps[0]!.wake()
  await waitFor(() => sleeps.length === 2, { what: "the next retry" })
  expect(sleeps[1]!.ms).toBe(2000)
  expect(full()).toHaveLength(1)
  failing.on = false
  sleeps[1]!.wake()
  await waitFor(() => status(o, sid) === "idle", { what: "the state written" })
  expect(o.logs).toContainEqual(`session ${sid}: its state is written again`)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(sleeps).toHaveLength(2)
})

test("close and finish stop the retry of a state write", async () => {
  for (const stop of ["close", "fail"] as const) {
    const o = await chatOffice(await fakeLlm())
    const { scheduler, sleeps } = steppedScheduler(Date.now())
    const { actor, workers } = await busyScripted(o, scheduler)
    failTransactions(o)
    const { worker, handlers } = workers[1]!
    handlers.result(worker, waitingResult(actor.runId!))
    handlers.exited(worker, 0)
    await waitFor(() => sleeps.length === 1, { what: "the retry" })
    if (stop === "close") await actor.close()
    else await actor.fail()
    expect(sleeps[0]!.signal?.aborted).toBe(true)
  }
})

test("a state write that fails for another reason isnt retried", async () => {
  const constraint = () => Object.assign(new Error("x"), { name: "SQLiteError", errno: 2067 })
  for (const [error, type] of [
    [() => new TypeError("x"), "TypeError"],
    [constraint, "SQLiteError"],
  ] as const) {
    const o = await chatOffice(await fakeLlm())
    const { scheduler, sleeps } = steppedScheduler(Date.now())
    const { actor, sid, workers } = await busyScripted(o, scheduler)
    failTransactions(o, error)
    const { worker, handlers } = workers[1]!
    handlers.result(worker, waitingResult(actor.runId!))
    handlers.exited(worker, 0)
    const exit = `session ${sid}: no state after a worker exit (${type})`
    await waitFor(() => o.logs.includes(exit), { what: "the log" })
    expect(o.logs).toContainEqual(`session ${sid}: no state after a result (${type})`)
    expect(sleeps).toEqual([])
  }
})

test("a retry that finds no state to write logs nothing and stops", async () => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, sleeps } = steppedScheduler(Date.now())
  const { actor, sid, workers } = await busyScripted(o, scheduler)
  const failing = failTransactions(o)
  const { worker, handlers } = workers[1]!
  handlers.result(worker, waitingResult(actor.runId!))
  handlers.exited(worker, 0)
  await waitFor(() => sleeps.length === 1, { what: "the retry" })
  failing.on = false
  o.office.store.updateSession(sid, { status: "ending" })
  sleeps[0]!.wake()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(o.logs.filter((line) => line.includes("written again"))).toEqual([])
  expect(sleeps).toHaveLength(1)
})

test("a finish whose store write fails is stored by a retry, and End answers store_unwritable meanwhile", async () => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, sleeps } = steppedScheduler(Date.now())
  const { actor, sid } = await busyScripted(o, scheduler)
  const ended: string[] = []
  o.hooks.sessionEnded.push((s) => void ended.push(s.status))
  const failing = failTransactions(o)
  await actor.fail()
  expect(status(o, sid)).toBe("busy")
  await waitFor(() => sleeps.length === 1, { what: "the retry" })
  expect(o.logs.filter((line) => line.includes("can't store the end"))).toEqual([
    `session ${sid}: can't store the end (SQLITE_FULL); retrying`,
  ])
  const refused = await actor.end().then(
    () => null,
    (error) => error,
  )
  expect(refused).toBeInstanceOf(HarnessError)
  expect(refused).toMatchObject({ status: 503, code: "store_unwritable" })
  sleeps[0]!.wake()
  await waitFor(() => sleeps.length === 2, { what: "the next retry" })
  expect(sleeps[1]!.ms).toBe(2000)
  failing.on = false
  sleeps[1]!.wake()
  await waitFor(() => status(o, sid) === "failed", { what: "the end stored" })
  expect(o.office.store.getRun(actor.runId!)?.endReason).toBe(COULDNT_RESUME)
  expect(o.logs).toContainEqual(`session ${sid}: its end is stored`)
  await waitFor(() => ended.length === 1, { what: "sessionEnded" })
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(ended).toEqual(["failed"])
  expect(sleeps).toHaveLength(2)
})

test("close stops the retry of a finish that wasnt stored", async () => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler, sleeps } = steppedScheduler(Date.now())
  const { actor, sid } = await busyScripted(o, scheduler)
  failTransactions(o)
  await actor.fail()
  await waitFor(() => sleeps.length === 1, { what: "the retry" })
  await actor.close()
  expect(sleeps[0]!.signal?.aborted).toBe(true)
  expect(status(o, sid)).toBe("busy")
})

test("an End whose store write fails can be tried again", async () => {
  const o = await chatOffice(await fakeLlm())
  const { scheduler } = steppedScheduler(Date.now())
  const { actor, sid, workers } = await busyScripted(o, scheduler)
  const { store } = o.office
  const update = store.updateSession.bind(store)
  let fails = 1
  store.updateSession = ((id: string, fields: Parameters<typeof update>[1]) => {
    if (fields.status === "ending" && fails-- > 0) throw diskFull()
    return update(id, fields)
  }) as typeof store.updateSession
  onTestFinished(() => {
    store.updateSession = update
  })
  expect(await actor.end().then(String, (error) => (error as StoreUnwritable).code)).toBe("SQLITE_FULL")
  expect(status(o, sid)).toBe("busy")
  void outcome(actor.prompt("still here"))
  await waitFor(() => workers[1]!.deliveries.length === 1, { what: "the message" })
  expect(workers[1]!.deliveries[0]!.op).toBe("send")
  await actor.end()
  expect(status(o, sid)).toBe("ending")
})

test("the wake at timer is armed in chunks and never advances early", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const start = Date.parse("2026-10-25T00:00:00.000Z")
  const { scheduler, sleeps, clock } = steppedScheduler(start)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { scheduler })
  await actor.start()
  const deadline = new Date(start + 30 * 86_400_000).toISOString()
  const asked = { node: "chat#0/reply", call_id: "q1", tool: ASK_QUESTION_CALL, inbox: null, deadline, settled: false }
  workers[0]!.handlers.result(workers[0]!.worker, waitingResult(actor.runId!, [asked]))
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => sleeps.length === 1, { what: "the timer" })
  // An early wake (a chunk ended, or the laptop slept less than the deadline) sleeps again.
  for (const step of [SLEEP_CHUNK_MS, 7 * 86_400_000]) {
    clock.now += step
    const n = sleeps.length
    sleeps.at(-1)!.wake()
    await waitFor(() => sleeps.length === n + 1, { what: "the next chunk" })
  }
  expect(sleeps.every(({ ms }) => ms > 0 && ms <= SLEEP_CHUNK_MS)).toBe(true)
  expect(o.kinds).toEqual(["chat"])
  clock.now = Date.parse(deadline)
  sleeps.at(-1)!.wake()
  await waitFor(() => workers.length === 2, { what: "the advance at the deadline" })
  expect(o.jobs[1]).toMatchObject({ kind: "advance", advance: true, deliver: [] })
  expect(status(o, sid)).toBe("busy")
})

test("a changed endpoint before a message moves the run there, its conversation kept", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  // Keyed, as the login saved again is: the same way to sign in.
  const o = await chatOffice(fake, { llmConfig: { ...LLM_CONFIG, api_key: "sk-test-old-0000" } })
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  const old = actor.runId!
  // The office connection now points at another endpoint.
  const moved = await fakeLlm()
  moved.script({ content: "two" })
  await resave(o, moved)
  const before = o.jobs.length
  expect(await say(o, actor, sid, "b")).toBe("two")
  // Its run call stops on the name, and the next moves the name to the new login.
  expect(o.jobs.slice(before).map((job) => [job.kind, job.rebind])).toEqual([
    ["advance", {}],
    ["advance", { [OFFICE]: OFFICE }],
  ])
  expect(session(o, sid).run_ids).toEqual([old])
  // The run took its conversation to the new endpoint; the old one got nothing more.
  expect(JSON.stringify(moved.requests().at(-1)!.messages)).toContain("one")
  expect(fake.requests()).toHaveLength(1)
})

test("a profile edited between two messages does not stop the next advance", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  const { git } = o.office
  fs.writeFileSync(path.join(git.root, "people/minh/memory/profile.md"), "# Minh, Engineer\n\nLikes tests.\n")
  await git.commit(["people/minh/memory/profile.md"], "Edit minh's profile")
  const before = o.kinds.length
  expect(await say(o, actor, sid, "b")).toBe("two")
  // The run's recorded profile is still served: the advance resumes it, with no fresh run.
  expect(o.kinds.slice(before)).toEqual(["advance"])
  expect(session(o, sid).run_ids).toHaveLength(1)
})

test("a reply has the profile in its system prompt, and a bad profile.md is left out, not a failure", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  /** The system prompt of the fake's `n`th request. */
  const system = (n: number) => String((fake.requests()[n]!.messages as { content: unknown }[])[0]!.content)
  expect(system(0)).toContain('<memory name="profile">\n# Minh, Engineer\n\n</memory>')
  // A profile.md that isn't UTF-8 isn't part of the memory: the chat goes on without it.
  const bad = Buffer.from("# M\xffinh\n", "latin1")
  const p = await chatOffice(fake, { files: { "people/minh/memory/profile.md": bad } })
  const started = await startActor(p)
  expect(await say(p, started.actor, started.sid, "b")).toBe("two")
  expect(system(1)).toContain('<memory name="profile">\n1 entry skipped: not part of the memory\n</memory>')
})

test("a run log with a bad line answers the next message from a fresh run", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  // Between turns: a worker still running its turn's other nodes would take the message itself.
  await waitFor(() => !actor.hasWorker, { what: "the run to rest" })
  const old = actor.runId!
  fs.appendFileSync(path.join(o.office.paths.runs, old, "log.jsonl"), "garbage\n")
  expect(await say(o, actor, sid, "b")).toBe("two")
  expect(o.kinds.at(-1)).toBe("chat")
  expect(actor.runId).not.toBe(old)
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  expect(status(o, sid)).toBe("idle")
  expect(texts(o, sid, "user")).toEqual(["a", "b"])
  expect(texts(o, sid)).toEqual(["one", "two"])
  const replaced = "its run's log can't be read (RangeError); a fresh run replaces it"
  expect(o.logs).toContainEqual(expect.stringContaining(replaced))
  expect(o.logs.filter((line) => line.includes("has no recorded outcome") || line.includes("garbage"))).toEqual([])
})

/** An `error` frame as a worker sends it for a throw it didn't expect. */
const ERROR_FRAME = { type: "error", message: "Error: x", traceback: "" }

/** The `error` frame of a worker whose run's log went from under it. */
const GONE_FRAME = {
  type: "error",
  message: "Error: ENOENT: no such file or directory, stat '/x/log.jsonl'",
  traceback: "",
  code: "ENOENT",
  syscall: "stat",
}

const LOG_LOST = "The reply failed (its run log is gone or can't be read). Send your message again."

const NO_HISTORY =
  "The model can't see this chat's earlier messages (its run log is gone or damaged); a fresh run answers without " +
  "them. If a message got no reply, send it again."

/** Session `sid` on `o`'s scripted workers, its first worker started and its run's `RunStarted` told. */
async function startedScripted(
  o: ChatOffice,
): Promise<{ actor: SessionActor; sid: string; workers: ScriptedWorker[] }> {
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const first = workers[0]!
  first.handlers.event(first.worker, { type: "event", name: "RunStarted", data: { run_id: actor.runId } })
  return { actor, sid, workers }
}

/** Removes run `runId`'s folder, then has `scripted` send `frame` and exit 1. */
function loseLogThenFail(o: ChatOffice, scripted: ScriptedWorker, runId: string, frame: Frame = GONE_FRAME): void {
  fs.rmSync(path.join(o.office.paths.runs, runId), { recursive: true, force: true })
  scripted.handlers.error(scripted.worker, frame)
  scripted.handlers.exited(scripted.worker, 1)
}

/** The `error` frame of a worker whose run couldn't read the office's connections: busy, when `retryable`. */
function storeFault(retryable: boolean, damaged = false): Frame {
  return {
    type: "error",
    message: "AuthError: the connection's sign-in can't be used",
    traceback: "",
    storage_fault: { retryable, damaged },
  }
}

test("connections busy as the run goes on are tried again twice, a moment apart, then the chat pauses with a note", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const reply = outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  for (const n of [0, 1, 2]) {
    await waitFor(() => workers.length === n + 1, { what: `worker ${n + 1}` })
    const { worker, handlers } = workers[n]!
    // Each try again carries the message.
    expect(workers[n]!.given().map((d) => d.op)).toEqual(["send"])
    handlers.error(worker, storeFault(true))
    handlers.exited(worker, 1)
  }
  await waitFor(() => errors(o, sid).length === 1 && !actor.hasWorker, { what: "the note" })
  expect(errors(o, sid)).toEqual([unusableNote()])
  expect([status(o, sid), workers.length]).toEqual(["waiting", 3])
  // The run never took the message, so its sender is told, and the TUI keeps the text.
  expect(await reply).toBe("503 cant_wake")
  expect(o.logs.filter((line) => line.includes("trying again"))).toHaveLength(2)
})

test("connections that can't be read as the run goes on pause the chat with a note at once", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  void outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  const { worker, handlers, deliveries } = workers[0]!
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 7 })
  handlers.error(worker, storeFault(false, true))
  handlers.exited(worker, 1)
  await waitFor(() => errors(o, sid).length === 1 && !actor.hasWorker, { what: "the note" })
  expect([errors(o, sid), status(o, sid), workers.length]).toEqual([[unusableNote()], "waiting", 1])
  // The owner reads why in the office log, by the error's type and what the store says of itself.
  expect(o.logs.filter((line) => line.includes("can't read the office's connections"))).toEqual([
    expect.stringContaining("(AuthError, damaged)"),
  ])
})

test("an error after a run started whose log is gone sleeps; the next message starts a fresh run", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const old = actor.runId!
  const first = workers[0]!
  await first.handlers.toolCall(first.worker, "company", "ask_question", ASKED, `${old}/c1`)
  loseLogThenFail(o, first, old)
  await waitFor(() => !actor.hasWorker && errors(o, sid).length > 0, { what: "the notice" })
  expect(status(o, sid)).toBe("idle")
  expect(errors(o, sid)).toEqual([LOG_LOST])
  expect(o.office.store.listQuestions({ runId: old, status: "open" })).toEqual([])
  expect(o.kinds).toEqual(["chat"])
  // Ended now: no run view finds it with no outcome while the session sleeps.
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  void outcome(actor.prompt("again"))
  await waitFor(() => workers.length === 2, { what: "the fresh run" })
  expect(workers[1]!.job).toMatchObject({ kind: "chat", seed: null })
  expect(workers[1]!.given().map((d) => d.op)).toEqual(["send"])
  expect(session(o, sid).run_ids).toEqual([old, actor.runId!])
  expect(errors(o, sid)).toEqual([LOG_LOST, NO_HISTORY])
  expect(o.logs).toContainEqual(expect.stringContaining("its run's log is gone or can't be read"))
  expect(o.logs.filter((line) => line.includes("has no recorded outcome") || line.includes("/x"))).toEqual([])
})

test("an error after a run started whose log is gone carries an unapplied message to a fresh run at once", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, workers } = await startedScripted(o)
  const old = actor.runId!
  const reply = outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  loseLogThenFail(o, workers[0]!, old)
  await waitFor(() => workers.length === 2, { what: "the fresh run" })
  const fresh = workers[1]!
  expect(fresh.job.kind).toBe("chat")
  expect(fresh.given().map((d) => d.op)).toEqual(["send"])
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  const send = fresh.given()[0]!
  fresh.handlers.deliverReply(fresh.worker, { type: "deliver_reply", id: send.id, seq: 1 })
  expect(await reply).toBe("queued")
})

test("an error before its run started ends it couldnt start; after, with a readable log, worker stopped", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const never = await newSession(o)
  const unstarted = makeActor(o, never)
  await unstarted.start()
  loseLogThenFail(o, workers[0]!, unstarted.runId!)
  await waitFor(() => status(o, never) === "failed", { what: "the failure" })
  expect(o.office.store.getRun(unstarted.runId!)?.endReason).toBe(COULDNT_START)

  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const scripted = workers.at(-1)!
  // A log yian can read, in place of the scripted worker's empty one.
  const real = await waitingChat(fake, "chat", {}, { runs: tempDir(), runId })
  fs.copyFileSync(real.log, path.join(o.office.paths.runs, runId, "log.jsonl"))
  scripted.handlers.event(scripted.worker, { type: "event", name: "RunStarted", data: { run_id: runId } })
  scripted.handlers.error(scripted.worker, ERROR_FRAME)
  scripted.handlers.exited(scripted.worker, 1)
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  expect(o.office.store.getRun(runId)?.endReason).toBe(WORKER_STOPPED)
  expect(errors(o, sid).filter((text) => text === LOG_LOST)).toEqual([])
})

test("a run log lost twice without a turn fails the session", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  void outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  loseLogThenFail(o, workers[0]!, actor.runId!)
  await waitFor(() => workers.length === 2, { what: "the fresh run" })
  const fresh = workers[1]!
  const runId = actor.runId!
  fresh.handlers.event(fresh.worker, { type: "event", name: "RunStarted", data: { run_id: runId } })
  loseLogThenFail(o, fresh, runId)
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  expect(o.office.store.getRun(runId)?.endReason).toBe(COULDNT_RESUME)
  expect(workers.length).toBe(2)
})

test("a fresh run whose log cant be made fails once, logging its errno and folder only", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  void outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  loseLogThenFail(o, workers[0]!, actor.runId!)
  await waitFor(() => workers.length === 2, { what: "the fresh run" })
  const runId = actor.runId!
  const message = "Error: EACCES: permission denied, mkdir '/secret/x'"
  loseLogThenFail(o, workers[1]!, runId, { type: "error", message, traceback: "", code: "EACCES", syscall: "mkdir" })
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  expect(o.office.store.getRun(runId)?.endReason).toBe(COULDNT_START)
  expect(workers.length).toBe(2)
  const log = path.join(o.office.paths.runs, runId, "log.jsonl")
  expect(o.logs).toContainEqual(
    `session ${sid}: its run ended (error: Error, EACCES from mkdir); its log ${log} was never made`,
  )
  expect(o.logs.filter((line) => line.includes("/secret"))).toEqual([])
})

test("a run yian won't start on a flow loaded under other settings fails its chat, which says which setting differs", async () => {
  const flow = await loadFlow(agentFlow("echo"), { env: () => undefined })
  const env = (name: string) => (name === "YIAN_AGENT_RETRIES" ? "5" : undefined)
  const log = path.join(tempDir(), "r1", "log.jsonl")
  const options = { log, env, llmConfig: LLM_CONFIG, connections: false as const }
  const refusal: unknown = await runFlow(flow, { message: "hi" }, options).catch((error: unknown) => error)
  const o = await chatOffice(await fakeLlm())
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  // What its worker sends of it, having made no log.
  const message = `${errorName(refusal)}: ${shownMessage(refusal, null)}`
  loseLogThenFail(o, workers[0]!, actor.runId!, { type: "error", message, traceback: "" })
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  const [said, ...more] = errors(o, sid)
  expect(more).toEqual([])
  expect(said).toStartWith("The session failed (DefaultsMismatchError: this flow was loaded under other YIAN_* values")
  expect(said).toContain("YIAN_AGENT_RETRIES was 2 and is 5 here")
  expect(said).toEndWith("). Start a new chat.")
  expect(o.office.store.getRun(actor.runId!)?.endReason).toBe(COULDNT_START)
})

test("the errno fields of an error frame reach the log only when they read as one", async () => {
  const o = await chatOffice(await fakeLlm())
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const frame = { type: "error", message: "Error: rm -rf", traceback: "", code: "rm -rf", syscall: "mkdir /x" }
  loseLogThenFail(o, workers[0]!, actor.runId!, frame)
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  expect(o.logs).toContainEqual(expect.stringContaining("its run ended (error: Error); its log "))
  expect(o.logs.filter((line) => line.includes("rm -rf") || line.includes("/x"))).toEqual([])
})

test("a run folder deleted between turns starts a fresh run, and the old run couldnt resume", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  // Between turns: a worker still running its turn's other nodes would take the message itself.
  await waitFor(() => !actor.hasWorker, { what: "the run to rest" })
  const old = actor.runId!
  fs.rmSync(path.join(o.office.paths.runs, old), { recursive: true })
  await actor.prompt("b")
  await waitFor(() => texts(o, sid).includes("two") && status(o, sid) === "idle", { what: "the reply to b" })
  expect(actor.runId).not.toBe(old)
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  expect(o.logs).toContainEqual(`session ${sid}: its run's log is gone`)
  expect(errors(o, sid)).toEqual([NO_HISTORY])
})

test("a deleted current run log isnt seeded from an older run", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const first = workers[0]!
  first.handlers.result(first.worker, notResumed(actor.runId!))
  first.handlers.exited(first.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the fresh run" })
  const fresh = workers[1]!
  const runId = actor.runId!
  expect(fresh.job.seed).not.toBeNull()
  fresh.handlers.event(fresh.worker, { type: "event", name: "RunStarted", data: { run_id: runId } })
  fresh.handlers.result(fresh.worker, waitingResult(runId))
  fresh.handlers.exited(fresh.worker, 0)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the run to rest" })
  fs.rmSync(path.join(o.office.paths.runs, runId), { recursive: true })
  void outcome(actor.prompt("c"))
  await waitFor(() => workers.length === 3, { what: "the next fresh run" })
  expect(workers[2]!.job).toMatchObject({ kind: "chat", seed: null })
  expect(o.office.store.getRun(runId)?.endReason).toBe(COULDNT_RESUME)
})

test("an error frame that isnt about the log fails the run without reading it, a damaged log too", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const runId = actor.runId!
  // A log yian refuses: reading it would take the lost-run path.
  fs.writeFileSync(path.join(o.office.paths.runs, runId, "log.jsonl"), "garbage\n")
  const first = workers[0]!
  const message = "Error: EACCES: permission denied, open '/x/tool'"
  first.handlers.error(first.worker, { type: "error", message, traceback: "", code: "EACCES", syscall: "open" })
  first.handlers.exited(first.worker, 1)
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  expect(o.office.store.getRun(runId)?.endReason).toBe(WORKER_STOPPED)
  expect(errors(o, sid).filter((text) => text === LOG_LOST)).toEqual([])
})

test("a RangeError frame on a log yian refuses takes the lost-run path", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const runId = actor.runId!
  fs.writeFileSync(path.join(o.office.paths.runs, runId, "log.jsonl"), "garbage\n")
  const first = workers[0]!
  first.handlers.error(first.worker, { type: "error", message: "RangeError: a bad line", traceback: "" })
  first.handlers.exited(first.worker, 1)
  await waitFor(() => !actor.hasWorker && errors(o, sid).length > 0, { what: "the notice" })
  expect(status(o, sid)).toBe("idle")
  expect(errors(o, sid)).toEqual([LOG_LOST])
  expect(o.office.store.getRun(runId)?.endReason).toBe(COULDNT_RESUME)
})

test("an advance whose log cant be read starts an unseeded fresh run, with a notice; a second loss fails", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const old = actor.runId!
  const first = workers[0]!
  first.handlers.result(first.worker, waitingResult(old))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => status(o, sid) === "idle", { what: "the run to rest" })
  void outcome(actor.prompt("b"))
  await waitFor(() => workers.length === 2, { what: "the advance" })
  const second = workers[1]!
  const send = second.given()[0]!
  second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: send.id, refused: "not_started" })
  const unreadable = { ...notResumed(old), error_type: "RangeError", unreadable: true }
  second.handlers.result(second.worker, unreadable)
  second.handlers.exited(second.worker, 1)
  await waitFor(() => workers.length === 3, { what: "the fresh run" })
  const fresh = workers[2]!
  expect(fresh.job).toMatchObject({ kind: "chat", seed: null })
  expect(fresh.given().map((d) => d.op)).toEqual(["send"])
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  expect(errors(o, sid)).toEqual([NO_HISTORY])
  const runId = actor.runId!
  fresh.handlers.event(fresh.worker, { type: "event", name: "RunStarted", data: { run_id: runId } })
  loseLogThenFail(o, fresh, runId)
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  expect(o.office.store.getRun(runId)?.endReason).toBe(COULDNT_RESUME)
  expect(workers.length).toBe(3)
})

/** A `not_resumed` result frame of run `runId`. */
function notResumed(runId: string): Record<string, unknown> {
  return { type: "result", status: "not_resumed", run_id: runId, error_type: "ResumeError" }
}

test("a not resumed advance starts a fresh run with the deliveries it never applied", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const seen: string[] = []
  const actor = makeActor(o, sid, { live: spyLive(o, seen) })
  await actor.start()
  const old = actor.runId!
  const first = workers[0]!
  // The model asks the user twice and its manager once, each on its own call.
  for (const n of [1, 2]) {
    await first.handlers.toolCall(first.worker, "company", "ask_question", { ...ASKED, question: `Which ${n}?` }, `${old}/c${n}`)
  }
  await first.handlers.toolCall(first.worker, "company", "ask_question", { question: "Budget?", to: "manager" }, `${old}/c3`)
  const asked = o.office.store.listQuestions({ sessionId: sid })
  expect(asked).toHaveLength(3)
  const waits = asked.map((q) => ({ ...TAKE, node: "chat#0/reply", call_id: q.call_id!, tool: ASK_QUESTION_CALL, inbox: null }))
  first.handlers.result(first.worker, waitingResult(old, waits))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  // A card answers the second question: its complete goes with the advance.
  const card2 = asked.find((q) => q.call_id === `${old}/c2`)!
  await actor.answer(card2.id, "B", "option")
  await waitFor(() => workers.length === 2, { what: "the advance" })
  const second = workers[1]!
  expect(second.job.deliver.map((d) => d.op)).toEqual(["complete"])
  // A message answers the first question; another message, an Esc and a third message follow.
  const a = outcome(actor.prompt("A"))
  await waitFor(() => second.deliveries.length === 1, { what: "the answer" })
  const b = outcome(actor.prompt("B"))
  await waitFor(() => second.deliveries.length === 2, { what: "the second message" })
  const cut = actor.interrupt()
  await waitFor(() => second.deliveries.length === 3, { what: "the interrupt" })
  const c = outcome(actor.prompt("C"))
  await waitFor(() => second.deliveries.length === 4, { what: "the third message" })
  expect(second.deliveries.map((d) => d.op)).toEqual(["complete", "send", "interrupt", "send"])
  const [, sendB, interrupt, sendC] = second.deliveries as [Delivery, Delivery, Delivery, Delivery]
  /** The worker's reply to `d`. */
  const reply = (d: Delivery, fields: Record<string, unknown>) =>
    second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: d.id, ...fields })
  // The interrupt reached the log; yian then refused the advance before appending anything.
  reply(interrupt, { seq: 3, closed: [] })
  reply(second.job.deliver[0]!, { refused: "not_started" })
  reply(sendB, { refused: "not_started" })
  reply(sendC, { failed: "OSError" })
  second.handlers.result(second.worker, notResumed(old))
  second.handlers.exited(second.worker, 1)
  await cut
  await waitFor(() => workers.length === 3, { what: "the fresh run" })
  const fresh = workers[2]!
  const runId = actor.runId!
  expect(runId).not.toBe(old)
  expect(fresh.job).toMatchObject({
    kind: "chat",
    run_id: runId,
    seed: { log: path.join(o.office.paths.runs, old, "log.jsonl"), cancel: true },
  })
  // What the run never applied, the first answer as its message; no interrupt and no card answer again.
  const said = fresh.job.deliver.map((d) =>
    d.op === "send" ? (d.event as { parts: { text: string }[] }).parts.at(-1)!.text : d.op,
  )
  expect(said).toEqual(["A", "B", "C"])
  expect(fresh.job.deliver.slice(1)).toEqual([sendB, sendC])
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
  expect(o.office.store.getRun(runId)?.replacesRunId).toBe(old)
  expect(session(o, sid).run_ids).toEqual([old, runId])
  // The replaced run's open question goes stale once the fresh run starts.
  const open3 = asked.find((q) => q.call_id === `${old}/c3`)!
  expect(o.office.store.getQuestion(open3.id)!.status).toBe("open")
  // The replaced run is forgotten once the fresh run starts, and only then.
  expect(seen.filter((entry) => entry.startsWith("forget"))).toEqual([])
  fresh.handlers.event(fresh.worker, { type: "event", name: "RunStarted", data: { run_id: runId } })
  await waitFor(() => o.office.store.getQuestion(open3.id)!.status === "stale", { what: "the stale question" })
  expect(seen.filter((entry) => entry.startsWith("forget"))).toEqual([`forget ${old}`])
  // The card's answer, which no run read, is lost.
  expect(o.office.store.getQuestion(card2.id)!.status).toBe("stale")
  fresh.job.deliver.forEach((d, n) => {
    fresh.handlers.deliverReply(fresh.worker, { type: "deliver_reply", id: d.id, seq: n + 1 })
  })
  expect([await a, await b, await c]).toEqual(["queued", "queued", "queued"])
})

test("an end whose advance is not resumed still closes the fresh run", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const old = actor.runId!
  workers[0]!.handlers.result(workers[0]!.worker, waitingResult(old))
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "asleep at the turn" })
  await actor.end()
  await waitFor(() => workers.length === 2, { what: "the end's advance" })
  const second = workers[1]!
  expect(second.job.deliver.map((d) => d.op)).toEqual(["close", "close"])
  // The close reached the old run's log, but the advance was refused.
  second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: second.job.deliver[0]!.id, seq: 2 })
  second.handlers.result(second.worker, notResumed(old))
  second.handlers.exited(second.worker, 1)
  await waitFor(() => workers.length === 3, { what: "the fresh run" })
  const fresh = workers[2]!
  // An ending chat answers nothing more.
  expect(fresh.job).toMatchObject({ kind: "chat", seed: { cut: "keep" } })
  expect(fresh.job.deliver.map((d) => d.op)).toEqual(["close", "close"])
  expect(status(o, sid)).toBe("ending")
  const ended = { type: "result", status: "succeeded", run_id: fresh.job.run_id, output: null, failure: null, waits: [] }
  fresh.handlers.deliverReply(fresh.worker, { type: "deliver_reply", id: fresh.job.deliver[0]!.id, seq: 1 })
  fresh.handlers.result(fresh.worker, ended)
  fresh.handlers.exited(fresh.worker, 0)
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(o.office.store.getRun(old)?.endReason).toBe(COULDNT_RESUME)
})

/** Makes `o`'s next scripted spawn throw before it starts a worker, recording nothing. */
function failNextScripted(o: ChatOffice): void {
  const spawn = o.registry.spawn
  o.registry.spawn = async () => {
    o.registry.spawn = spawn
    throw new Error("the spawn failed")
  }
}

/** The `error` frame of a worker whose run found its connection `name` gone or changed (`code`) as it went on;
 *  `bound` when a call of the run went out on it, then `provider`'s. */
function connectionFault(name: string, code = "provider.connection_changed", bound = true, provider: string | null = null): Frame {
  const message = `ConnectionFault: connection '${name}' changed since the run bound it`
  return { type: "error", message, traceback: "", connection_fault: { code, connection: name, provider, bound } }
}

/** The `result` frame of a worker whose rebind of run `runId` yian refused with `code`, the agents `atWork` on it. */
function rebindRefused(runId: string, code: string, atWork: string[] = []): Frame {
  return { type: "result", status: "not_resumed", run_id: runId, error_type: "RebindRefused", rebind_refused: code, at_work: atWork }
}

test("a run that stops on its connection added again under its name is moved there, its message kept", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const runId = actor.runId!
  const reply = outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  const { worker, handlers, deliveries } = workers[0]!
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 7 })
  handlers.error(worker, connectionFault(OFFICE))
  handlers.exited(worker, 1)
  await waitFor(() => workers.length === 2, { what: "the rebind" })
  // The same run, the name moved to the login it holds now; the run took the message, so nothing is sent again.
  expect(workers[1]!.job).toMatchObject({ kind: "advance", run_id: runId, rebind: { [OFFICE]: OFFICE } })
  expect(workers[1]!.given().filter((d) => d.op === "send")).toEqual([])
  workers[1]!.handlers.result(workers[1]!.worker, waitingResult(runId))
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the run at its turn" })
  await reply
  // The chat says the login behind the name changed.
  expect([session(o, sid).run_ids, session(o, sid).model_note, errors(o, sid)]).toEqual([[runId], reloginNote(OFFICE), []])
  expect(reloginNote(OFFICE)).toBe("The login behind connection 'office' changed; this chat goes on with the new one.")
  // The next run call binds each name as the run has it.
  void outcome(actor.prompt("c"))
  await waitFor(() => workers.length === 3, { what: "the next run call" })
  expect(workers[2]!.job.rebind).toEqual({})
})

test("a fault on a connection added after its worker started, which the chat switched to, advances its run again", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { actor, sid, workers } = await startedScripted(o)
  const runId = actor.runId!
  expect(workers[0]!.job.allow_connections).toEqual([OFFICE])
  await fake.provider({ store: o.office.connections.store.path, name: "late", model: "stub-late" })
  await actor.setModel("late", null)
  const reply = outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 2, { what: "the switch and the message" })
  const { worker, handlers, deliveries } = workers[0]!
  deliveries.forEach((d, i) => handlers.deliverReply(worker, { type: "deliver_reply", id: d.id, seq: 7 + i }))
  // The run's next turn binds the connection, which the worker's list didn't have.
  handlers.error(worker, connectionFault("late", "provider.connection_missing", false))
  handlers.exited(worker, 1)
  await waitFor(() => workers.length === 2, { what: "the next run call" })
  // The same run, on a worker that may use it; the message it took isn't sent again.
  expect(workers[1]!.job).toMatchObject({ kind: "advance", run_id: runId, rebind: {}, allow_connections: [OFFICE, "late"] })
  expect(workers[1]!.given().filter((d) => d.op === "send" && d.inbox === "messages")).toEqual([])
  workers[1]!.handlers.result(workers[1]!.worker, waitingResult(runId))
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the run at its turn" })
  await reply
  expect([session(o, sid).run_ids, session(o, sid).model_note, errors(o, sid)]).toEqual([[runId], null, []])
  expect(o.kinds.filter((kind) => kind === "chat")).toHaveLength(1)
})

/** A started chat with scripted workers, whose message `b` its run `old` has taken. */
async function replying() {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  void outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  const { worker, handlers, deliveries } = workers[0]!
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 7 })
  return { o, actor, sid, workers, old: actor.runId! }
}

/** Esc, its interrupts given to `scripted` and answered with `reply`, or not at all when null. */
async function esc(actor: SessionActor, { worker, handlers, deliveries }: ScriptedWorker, reply: Frame | null) {
  void outcome(actor.interrupt())
  const interrupts = () => deliveries.filter((d) => d.op === "interrupt")
  await waitFor(() => interrupts().length > 0, { what: "the interrupt" })
  for (const { id } of reply === null ? [] : interrupts()) {
    handlers.deliverReply(worker, { ...reply, type: "deliver_reply", id })
  }
}

test.each([
  ["that its run took before the message it stopped on", "taken", { seq: null }, "again"],
  ["that came as its run took that message", "taken", { seq: null, turn_over: true }, "keep"],
  ["that no worker took", "taken", null, "keep"],
  ["that came as its run stopped", "at the fault", null, "keep"],
  ["that came as its run refused the new login", "at the refusal", null, "keep"],
] as const)("after an Esc %s, the fresh run's seed says whether to answer the turn cut off", async (_what, when, reply, cut) => {
  const { actor, workers, old } = await replying()
  const [first] = workers
  if (when === "taken") await esc(actor, first!, reply)
  first!.handlers.error(first!.worker, connectionFault(OFFICE))
  // Esc before the worker's exit waits for what that brings.
  const late = when === "at the fault" ? outcome(actor.interrupt()) : null
  await actor.resettle()
  first!.handlers.exited(first!.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the rebind" })
  workers[1]!.handlers.result(workers[1]!.worker, rebindRefused(old, "rebind.provider"))
  const later = when === "at the refusal" ? outcome(actor.interrupt()) : late
  await actor.resettle()
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await waitFor(() => workers.length === 3, { what: "the fresh run" })
  expect(workers[2]!.job).toMatchObject({ kind: "chat", seed: { cut } })
  if (later !== null) expect(await later).toBe("true")
})

test("an Esc between a run's word that it can't go on and its worker's exit keeps the turn cut off", async () => {
  const { actor, workers, old } = await replying()
  workers[0]!.handlers.exited(workers[0]!.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the advance" })
  const refused = { type: "result", status: "not_resumed", run_id: old, error_type: "ResumeError" }
  workers[1]!.handlers.result(workers[1]!.worker, refused)
  const pressed = outcome(actor.interrupt())
  await actor.resettle()
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await waitFor(() => workers.length === 3, { what: "the fresh run" })
  expect(workers[2]!.job).toMatchObject({ kind: "chat", seed: { cut: "keep" } })
  expect(await pressed).toBe("true")
})

test.each([
  ["after an Esc its run took", "taken", false, "again", "again"],
  ["after an Esc no worker took", "unanswered", false, "keep", "keep"],
  ["after no Esc", null, false, "again", "again"],
  ["after no Esc, with one since", null, true, "again", "keep"],
  ["after an Esc its run took, with one since", "taken", true, "again", "keep"],
] as const)("a fresh run replaced before it had what it carries, %s, passes on what to do with the turn cut off, over an office restart too, after an Esc with the next message", async (_what, before, since, cut, next) => {
  for (const restarts of [true, false]) {
    const { o, sid, actor, workers, old } = await replying()
    if (before !== null) await esc(actor, workers[0]!, before === "taken" ? { seq: null } : null)
    workers[0]!.handlers.error(workers[0]!.worker, connectionFault(OFFICE))
    workers[0]!.handlers.exited(workers[0]!.worker, 1)
    await waitFor(() => workers.length === 2, { what: "the rebind" })
    workers[1]!.handlers.result(workers[1]!.worker, rebindRefused(old, "rebind.provider"))
    workers[1]!.handlers.exited(workers[1]!.worker, 0)
    await waitFor(() => workers.length === 3, { what: "the fresh run" })
    expect(workers[2]!.job.seed?.cut).toBe(cut)
    if (since) await esc(actor, workers[2]!, null)
    if (restarts) actor.close()
    workers[2]!.handlers.exited(workers[2]!.worker, 1)
    if (restarts) {
      const again = makeActor(o, sid)
      await again.restore()
      const waits = before !== null || since
      expect(workers).toHaveLength(waits ? 3 : 4)
      if (waits) void outcome(again.prompt("go on"))
    }
    await waitFor(() => workers.length === 4, { what: "the next fresh run" })
    expect([restarts, workers[3]!.job.kind, workers[3]!.job.seed?.cut]).toEqual([restarts, "chat", next])
  }
})

test("a rebind the run's flow refuses starts a fresh run, which answers the message, its note saying why", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const old = actor.runId!
  void outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  const { worker, handlers, deliveries } = workers[0]!
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 7 })
  handlers.error(worker, connectionFault(OFFICE))
  handlers.exited(worker, 1)
  await waitFor(() => workers.length === 2, { what: "the rebind" })
  workers[1]!.handlers.result(workers[1]!.worker, rebindRefused(old, "rebind.provider"))
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await waitFor(() => workers.length === 3, { what: "the fresh run" })
  expect(workers[2]!.job).toMatchObject({ kind: "chat", rebind: {}, seed: { cut: "again" } })
  const stored = session(o, sid)
  expect(stored.run_ids).toEqual([old, workers[2]!.job.run_id])
  expect(o.office.store.getRun(old)?.endReason).toBe(REBIND_REFUSED)
  expect(stored.model_note).toBe(reboundNote(OFFICE))
  expect(reboundNote(OFFICE)).toBe(
    "This chat continues on a fresh run because connection 'office' holds another kind of login now (another " +
      "provider, or another way to sign in).",
  )
})

test("a rebind refused for a reply at work pauses the chat, whatever this office saw of it", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid, workers } = await startedScripted(o)
  const old = actor.runId!
  void outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  const { worker, handlers, deliveries } = workers[0]!
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 7 })
  handlers.error(worker, connectionFault(OFFICE))
  handlers.exited(worker, 1)
  await waitFor(() => workers.length === 2, { what: "the rebind" })
  workers[1]!.handlers.result(workers[1]!.worker, rebindRefused(old, "rebind.provider", ["chat#0/reply"]))
  workers[1]!.handlers.exited(workers[1]!.worker, 0)
  await waitFor(() => !actor.hasWorker && session(o, sid).model_note !== null, { what: "the pause" })
  expect([session(o, sid).run_ids, workers.length]).toEqual([[old], 2])
})

test.each([
  // Read between the old login's end and the new one's start, the connection is missing.
  ["provider.connection_changed", "vllm", "chat"],
  ["provider.connection_missing", "vllm", "chat"],
  ["provider.connection_changed", "openai", "advance"],
])("a run whose flow names no provider, its connection %s from %s's to OpenAI's, goes on by %s: only the same provider's is rebound", async (code, provider, kind) => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { actor, workers } = await startedScripted(o)
  void outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  const { worker, handlers, deliveries } = workers[0]!
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 7 })
  await relogin(o, fake)
  handlers.error(worker, connectionFault(OFFICE, code, true, provider))
  handlers.exited(worker, 1)
  await waitFor(() => workers.length === 2, { what: "the next run call" })
  expect(workers[1]!.job).toMatchObject({ kind, rebind: kind === "chat" ? {} : { [OFFICE]: OFFICE } })
})

test("a connection an agent asks for that the office doesn't have pauses the chat, which goes on once it is added", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { checkMs: 20 })
  await actor.start()
  const { worker, handlers } = workers[0]!
  const runId = actor.runId!
  handlers.event(worker, { type: "event", name: "RunStarted", data: { run_id: runId } })
  void outcome(actor.prompt("b"))
  await waitFor(() => workers[0]!.deliveries.length === 1, { what: "the message" })
  handlers.deliverReply(worker, { type: "deliver_reply", id: workers[0]!.deliveries[0]!.id, seq: 7 })
  handlers.error(worker, connectionFault("pricey", "provider.connection_missing", false))
  handlers.exited(worker, 1)
  await waitFor(() => status(o, sid) === "waiting" && !actor.hasWorker, { what: "the pause" })
  expect([session(o, sid).model_note, workers.length]).toEqual([goneNote("pricey", "office/stub"), 1])
  await fake.provider({ store: o.office.connections.store.path, name: "pricey", model: "stub-9" })
  await waitFor(() => workers.length === 2, { what: "the try again" })
  // The run never bound it, so there is nothing to move.
  expect(workers[1]!.job).toMatchObject({ kind: "advance", run_id: runId, rebind: {}, allow_connections: [OFFICE, "pricey"] })
})

test("a fresh run that cant spawn at end stops the run it replaced", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const old = actor.runId!
  workers[0]!.handlers.event(workers[0]!.worker, { type: "event", name: "RunStarted", data: { run_id: old } })
  workers[0]!.handlers.result(workers[0]!.worker, waitingResult(old))
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "asleep at the turn" })
  // End's run call stops on the run's connection, now another kind of login, which yian won't move it to: a fresh
  // run, which can't spawn.
  const ended = outcome(actor.end())
  await waitFor(() => workers.length === 2, { what: "End's run call" })
  workers[1]!.handlers.error(workers[1]!.worker, connectionFault(OFFICE))
  workers[1]!.handlers.exited(workers[1]!.worker, 1)
  await waitFor(() => workers.length === 3, { what: "the rebind" })
  failNextScripted(o)
  workers[2]!.handlers.result(workers[2]!.worker, rebindRefused(old, "rebind.provider"))
  workers[2]!.handlers.exited(workers[2]!.worker, 0)
  await waitFor(() => status(o, sid) === "failed", { what: "the failed session" })
  await ended
  const fresh = actor.runId!
  expect(session(o, sid).run_ids).toEqual([old, fresh])
  expect(o.office.store.getRun(old)?.endReason).toBe(REBIND_REFUSED)
  // The fresh run never started.
  expect(o.office.store.getRun(fresh)?.endReason).toBe(COULDNT_START)
  // Nothing cancelled the old run: one cancel job for it; the fresh run never started.
  await waitFor(() => workers.length === 4, { what: "the cancel job" })
  expect(o.jobs.slice(3)).toMatchObject([{ run_id: old, advance: false, deliver: [{ op: "cancel" }] }])
})

test("an ending session whose fresh run cant spawn fails", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const old = actor.runId!
  workers[0]!.handlers.result(workers[0]!.worker, waitingResult(old))
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "asleep at the turn" })
  await actor.end()
  await waitFor(() => workers.length === 2, { what: "the end's advance" })
  const second = workers[1]!
  second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: second.job.deliver[0]!.id, seq: 2 })
  second.handlers.result(second.worker, notResumed(old))
  failNextScripted(o)
  second.handlers.exited(second.worker, 1)
  // Left ending it could never be ended.
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  // The fresh run never started.
  expect(o.office.store.getRun(actor.runId!)?.endReason).toBe(COULDNT_START)
  await expect(actor.end()).rejects.toMatchObject({ status: 409, code: "not_live" })
})

test("a fresh run carries a message answer as its message", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const old = actor.runId!
  const first = workers[0]!
  await first.handlers.toolCall(first.worker, "company", "ask_question", ASKED, `${old}/c1`)
  const waits = [{ ...TAKE, node: "chat#0/reply", call_id: `${old}/c1`, tool: ASK_QUESTION_CALL, inbox: null }]
  first.handlers.result(first.worker, waitingResult(old, waits))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  // The message answers the open question, but its run can't be resumed: a fresh run, which never asked it, gets the
  // text as a message.
  const a = outcome(actor.prompt("A"))
  await waitFor(() => workers.length === 2, { what: "the run call" })
  workers[1]!.handlers.result(workers[1]!.worker, notResumed(old))
  workers[1]!.handlers.exited(workers[1]!.worker, 1)
  await waitFor(() => workers.length === 3, { what: "the fresh run" })
  const fresh = workers[2]!
  expect(fresh.job.kind).toBe("chat")
  expect(fresh.job.deliver.map((d) => d.op)).toEqual(["send"])
  const sent = fresh.job.deliver[0] as Extract<Delivery, { op: "send" }>
  expect((sent.event as { parts: { text: string }[] }).parts.at(-1)!.text).toBe("A")
  fresh.handlers.deliverReply(fresh.worker, { type: "deliver_reply", id: fresh.job.deliver[0]!.id, seq: 1 })
  expect(await a).toBe("queued")
})

test("the wake at timer fires again after a busy run fails twice", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const start = Date.parse("2026-10-25T00:00:00.000Z")
  const { scheduler, sleeps, clock } = steppedScheduler(start)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { scheduler })
  await actor.start()
  const runId = actor.runId!
  const deadline = new Date(start + 3_600_000).toISOString()
  const asked = { node: "chat#0/reply", call_id: "q1", tool: ASK_QUESTION_CALL, inbox: null, deadline, settled: false }
  workers[0]!.handlers.result(workers[0]!.worker, waitingResult(runId, [asked]))
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => sleeps.length === 1, { what: "the timer" })
  clock.now = Date.parse(deadline)
  sleeps[0]!.wake()
  await waitFor(() => workers.length === 2, { what: "the advance at the deadline" })
  // That worker, and its retry, find the run held by another process.
  for (const n of [1, 2]) {
    const { worker, handlers } = workers[n]!
    handlers.error(worker, { type: "error", message: `RunBusyError: run ${runId} is running`, traceback: "" })
    handlers.exited(worker, 1)
    await waitFor(() => workers.length === n + 2, { what: `worker ${n + 1}` })
  }
  // The advance never ran: the timer is armed for the same deadline, which has come.
  expect(o.kinds).toEqual(["chat", "advance", "advance", "advance"])
  expect(o.jobs[3]).toMatchObject({ kind: "advance", advance: true, deliver: [] })
})

test("an ending session whose run is busy twice fails", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  workers[0]!.handlers.result(workers[0]!.worker, waitingResult(runId))
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "asleep at the turn" })
  await actor.end()
  // End's advance, then its retry, find the run held by another process.
  for (const n of [1, 2]) {
    await waitFor(() => workers.length === n + 1, { what: `worker ${n + 1}` })
    const { worker, handlers, job } = workers[n]!
    expect(job.deliver.map((d) => d.op)).toEqual(["close", "close"])
    handlers.error(worker, { type: "error", message: `RunBusyError: run ${runId} is running`, traceback: "" })
    handlers.exited(worker, 1)
  }
  // Left ending it could never be ended.
  await waitFor(() => status(o, sid) === "failed", { what: "the failure" })
  expect(o.office.store.getRun(runId)?.endReason).toBe(COULDNT_RESUME)
})

test("a capped session advances nothing and a raise answers what it queued", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const start = Date.parse("2026-10-25T00:00:00.000Z")
  const { scheduler, sleeps, clock } = steppedScheduler(start)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { scheduler })
  await actor.start()
  const runId = actor.runId!
  const deadline = new Date(start + 3_600_000).toISOString()
  const take = { ...TAKE, deadline }
  workers[0]!.handlers.result(workers[0]!.worker, waitingResult(runId, [take]))
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle" && sleeps.length === 1, {
    what: "asleep at the turn",
  })
  // Over the company's $5 while idle at the turn.
  o.office.store.updateSession(sid, { cost: 6 })
  const sent = actor.prompt("hi")
  await waitFor(() => workers.length === 2, { what: "the delivering job" })
  const second = workers[1]!
  // It only delivers: no model call may start over the cap.
  expect(second.job).toMatchObject({ kind: "advance", advance: false })
  expect(second.job.deliver.map((d) => d.op)).toEqual(["send"])
  second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: second.job.deliver[0]!.id, seq: 3 })
  expect(await sent).toBe("queued")
  second.handlers.result(second.worker, waitingResult(runId, [take]))
  second.handlers.exited(second.worker, 0)
  await waitFor(() => !actor.hasWorker && sleeps.length === 2, { what: "the timer armed again" })
  expect(state(o, sid)).toEqual({ status: "waiting", waiting_on: [CEO], capped: true })
  // The deadline comes: the timer doesn't advance a capped run.
  clock.now = Date.parse(deadline)
  sleeps.at(-1)!.wake()
  await waitFor(() => o.logs.some((line) => line.includes("timer waits for its cost cap to be raised")), {
    what: "the capped wake",
  })
  await actor.checkCap()
  expect(workers).toHaveLength(2)
  // The raise advances the run, which takes the queued message.
  const raised = await actor.setCostCap(20)
  expect(raised.cost_cap_usd).toBe(20)
  expect(workers).toHaveLength(3)
  const third = workers[2]!
  expect(third.job).toMatchObject({ kind: "advance", advance: true, deliver: [] })
  expect(status(o, sid)).toBe("busy")
  /** The third worker's run sends `name` for `node`. */
  const event = (name: string, data: Record<string, unknown>) =>
    third.handlers.event(third.worker, { type: "event", name, data })
  event("NodeWoken", { node_id: "chat#0/heard" })
  event("NodeSucceeded", { node_id: "chat#0/heard" })
  event("NodeStarted", { node_id: "chat#0/reply" })
  event("NodeSucceeded", { node_id: "chat#0/reply" })
  event("NodeWaiting", { node_id: "chat#1/heard", call_ids: ["c2"] })
  third.handlers.result(third.worker, waitingResult(runId, [{ ...TAKE, node: "chat#1/heard", call_id: "c2" }]))
  third.handlers.exited(third.worker, 0)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the reply" })
  expect(session(o, sid)).toMatchObject({ turns: 1, capped: false })
})

test("a new actor over a capped session sends without advancing", async () => {
  const fake = await fakeLlm()
  fake.script(free("late"))
  const o = await chatOffice(fake)
  const { actor, sid } = await asleep(o)
  o.office.store.updateSession(sid, { cost: 6 })
  const before = o.kinds.length
  expect(await actor.prompt("hi")).toBe("queued")
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  expect(o.jobs.slice(before)).toMatchObject([{ kind: "advance", advance: false }])
  expect(fake.requests()).toHaveLength(0)
  expect(state(o, sid)).toEqual({ status: "waiting", waiting_on: [CEO], capped: true })
  // The raise advances the run to the message it holds.
  await actor.setCostCap(20)
  await waitFor(() => texts(o, sid).includes("late") && status(o, sid) === "idle", { what: "the reply" })
  expect(o.kinds.slice(before)).toEqual(["advance", "advance"])
})

/** Starts a scripted session already over the company's $5 cap; its `chat` worker is `workers[0]`, still live. */
async function cappedStart(o: ChatOffice) {
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  o.office.store.updateSession(sid, { cost: 6 })
  const actor = makeActor(o, sid)
  await actor.start()
  return { workers, sid, actor, runId: actor.runId! }
}

/** The ops `scripted`'s worker was given, its job's and the ones sent while it ran. */
function ops(scripted: ScriptedWorker): string[] {
  return scripted.given().map((d) => d.op)
}

/** `scripted`'s worker acks every delivery it was given, rests waiting at the turn and exits. */
function rests(scripted: ScriptedWorker, runId: string): void {
  for (const d of scripted.given()) scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id: d.id, seq: 1 })
  scripted.handlers.result(scripted.worker, waitingResult(runId))
  scripted.handlers.exited(scripted.worker, 0)
}

test("over the cap a message sent while the run starts waits for a job that only delivers", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId } = await cappedStart(o)
  const sent = actor.prompt("hi")
  await drained(actor)
  // The start's chat job may call the model: the message stays out of it.
  expect(ops(workers[0]!)).toEqual([])
  rests(workers[0]!, runId)
  await waitFor(() => workers.length === 2, { what: "the delivering job" })
  expect(workers[1]!.job).toMatchObject({ kind: "advance", advance: false })
  expect(ops(workers[1]!)).toEqual(["send"])
  rests(workers[1]!, runId)
  expect(await sent).toBe("queued")
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  await actor.setCostCap(20)
  expect(workers).toHaveLength(3)
  expect(workers[2]!.job).toMatchObject({ kind: "advance", advance: true })
})

test("a busy retry of a chat job over the cap keeps messages out of it", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId } = await cappedStart(o)
  const sent = actor.prompt("hi")
  await drained(actor)
  const first = workers[0]!
  first.handlers.error(first.worker, { type: "error", message: `RunBusyError: run ${runId} is running`, traceback: "" })
  first.handlers.exited(first.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the retry" })
  expect(workers[1]!.job.kind).toBe("chat")
  expect(ops(workers[1]!)).toEqual([])
  rests(workers[1]!, runId)
  await waitFor(() => workers.length === 3, { what: "the delivering job" })
  expect(workers[2]!.job).toMatchObject({ kind: "advance", advance: false })
  expect(ops(workers[2]!)).toEqual(["send"])
  rests(workers[2]!, runId)
  expect(await sent).toBe("queued")
})

test("a message held from a busy retry is refused when the retry can't spawn", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId } = await cappedStart(o)
  const sent = outcome(actor.prompt("hi"))
  await drained(actor)
  failNextScripted(o)
  const first = workers[0]!
  first.handlers.error(first.worker, { type: "error", message: `RunBusyError: run ${runId} is running`, traceback: "" })
  first.handlers.exited(first.worker, 1)
  expect(await sent).toBe("503 cant_wake")
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  // Nothing of it is left for the next job.
  const again = actor.prompt("again")
  await waitFor(() => workers.length === 2, { what: "the delivering job" })
  expect(workers[1]!.job).toMatchObject({ kind: "advance", advance: false })
  expect(ops(workers[1]!)).toEqual(["send"])
  rests(workers[1]!, runId)
  expect(await again).toBe("queued")
})

test("esc over the cap while a message is only being delivered sends no interrupt", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId, sid } = await cappedStart(o)
  rests(workers[0]!, runId)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "waiting", { what: "held at the cap" })
  const sent = actor.prompt("hi")
  await waitFor(() => workers.length === 2, { what: "the delivering job" })
  const second = workers[1]!
  expect(second.job).toMatchObject({ kind: "advance", advance: false })
  // No reply runs: an interrupt would cut the reply the raise starts.
  await actor.interrupt()
  expect(ops(second)).toEqual(["send"])
  rests(second, runId)
  expect(await sent).toBe("queued")
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  await actor.setCostCap(20)
  expect(workers).toHaveLength(3)
  expect(workers[2]!.job).toMatchObject({ kind: "advance", advance: true, deliver: [] })
})

test("esc over the cap in a chat job's start window sends no interrupt", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId } = await cappedStart(o)
  const sent = actor.prompt("hi")
  await actor.interrupt()
  expect(ops(workers[0]!)).toEqual([])
  rests(workers[0]!, runId)
  await waitFor(() => workers.length === 2, { what: "the delivering job" })
  expect(ops(workers[1]!)).toEqual(["send"])
  rests(workers[1]!, runId)
  expect(await sent).toBe("queued")
})

test("after a raise in the start window esc stops the held message's reply as right after sending", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId } = await cappedStart(o)
  const sent = actor.prompt("hi")
  await actor.setCostCap(20)
  const cut = actor.interrupt()
  await drained(actor)
  // Nothing overtakes the held message.
  expect(ops(workers[0]!)).toEqual([])
  rests(workers[0]!, runId)
  await waitFor(() => workers.length === 2, { what: "the advance" })
  expect(workers[1]!.job).toMatchObject({ kind: "advance", advance: true })
  expect(ops(workers[1]!)).toEqual(["send", "interrupt", "interrupt"])
  rests(workers[1]!, runId)
  expect(await sent).toBe("queued")
  await cut
})

test("after a raise while a delivering worker runs esc reaches it after the send", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId, sid } = await cappedStart(o)
  rests(workers[0]!, runId)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "waiting", { what: "held at the cap" })
  const sent = actor.prompt("hi")
  await waitFor(() => workers.length === 2, { what: "the delivering job" })
  await actor.setCostCap(20)
  const cut = actor.interrupt()
  await waitFor(() => workers[1]!.deliveries.length === 2, { what: "the interrupts" })
  expect(ops(workers[1]!)).toEqual(["send", "interrupt", "interrupt"])
  rests(workers[1]!, runId)
  expect(await sent).toBe("queued")
  await cut
})

test("end over the cap in the start window stops the run and keeps the held message as not sent", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId, sid } = await cappedStart(o)
  const first = workers[0]!
  const stops = countStops(first)
  const sent = outcome(actor.prompt("hi"))
  await actor.end()
  expect(stops()).toBe(1)
  expect(first.deliveries.filter((d) => d.op === "send")).toEqual([])
  first.handlers.error(first.worker, STOPPED_ERROR)
  first.handlers.exited(first.worker, 1)
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(o.office.store.getRun(runId)?.endReason).toBe(ENDED_OVER_CAP)
  expect(await sent).toBe("queued")
  expect(readHeld(o.office.paths.sessionDir(sid))).toMatchObject({
    sends: [{ event: { parts: [{ text: "hi" }] }, by: { name: CEO } }],
    ended: true,
  })
  await waitFor(() => workers.length === 2, { what: "the cancel job" })
  expect(o.jobs.slice(1)).toMatchObject([{ run_id: runId, advance: false, deliver: [{ op: "cancel" }] }])
})

test("end over the cap after the start's worker rested closes after the held message", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId, sid } = await cappedStart(o)
  const first = workers[0]!
  const sent = actor.prompt("hi")
  await drained(actor)
  first.handlers.result(first.worker, waitingResult(runId))
  await actor.end()
  first.handlers.exited(first.worker, 0)
  await waitFor(() => workers.length === 2, { what: "the ending advance" })
  // The take reads the message and the closed inbox: the flow skips the reply.
  expect(workers[1]!.job).toMatchObject({ kind: "advance", advance: true })
  expect(ops(workers[1]!)).toEqual(["send", "close", "close"])
  const { worker, handlers } = workers[1]!
  for (const d of workers[1]!.given()) handlers.deliverReply(worker, { type: "deliver_reply", id: d.id, seq: 1 })
  expect(await sent).toBe("queued")
  handlers.result(worker, { type: "result", status: "succeeded", run_id: runId, output: null, failure: null, waits: [] })
  handlers.exited(worker, 0)
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
})

test("end after a raise in the start window closes after the held message", async () => {
  const o = await chatOffice(await fakeLlm())
  const { workers, actor, runId } = await cappedStart(o)
  const sent = actor.prompt("hi")
  await actor.setCostCap(20)
  await actor.end()
  expect(ops(workers[0]!)).toEqual([])
  rests(workers[0]!, runId)
  await waitFor(() => workers.length === 2, { what: "the ending advance" })
  expect(ops(workers[1]!)).toEqual(["send", "close", "close"])
  rests(workers[1]!, runId)
  expect(await sent).toBe("queued")
})

test("esc over the cap while the cut reply's node runs still interrupts it", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { prices: PRICES })
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const first = workers[0]!
  const stops = countStops(first)
  first.handlers.event(first.worker, { type: "event", name: "NodeStarted", data: { node_id: "chat#0/reply" } })
  modelCall(first, 6)
  // A chat's reply is cut at the cap, never its run stopped.
  await waitFor(() => first.deliveries.length === 1 && session(o, sid).capped, { what: "the cut at the cap" })
  expect(first.deliveries[0]).toMatchObject({ op: "interrupt", until: "now" })
  first.handlers.deliverReply(first.worker, { type: "deliver_reply", id: first.deliveries[0]!.id, seq: 1 })
  const cut = actor.interrupt()
  await waitFor(() => first.deliveries.length === 2, { what: "the interrupt" })
  expect(first.deliveries[1]).toMatchObject({ op: "interrupt", until: "turn" })
  first.handlers.deliverReply(first.worker, { type: "deliver_reply", id: first.deliveries[1]!.id, seq: 2 })
  await cut
  expect(stops()).toBe(0)
})

test("end over the cost cap on a waiting run closes it without a model call", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  o.office.store.updateSession(sid, { cost: 6 })
  const before = o.kinds.length
  await actor.end()
  // The one advance a capped session may run: the take reads both inboxes closed and the run succeeds.
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(o.jobs.slice(before)).toMatchObject([{ kind: "advance", advance: true, deliver: CLOSES }])
  expect(fake.requests()).toHaveLength(0)
})

test("end over the cost cap after a message sent while capped closes the run without a model call", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const frames: unknown[] = []
  o.hooks.runFinished.push((_s, _runId, frame) => void frames.push(frame))
  const { actor, sid } = await startActor(o)
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  const runId = actor.runId!
  o.office.store.updateSession(sid, { cost: 6 })
  const before = o.kinds.length
  expect(await actor.prompt("hi")).toBe("queued")
  await waitFor(() => !actor.hasWorker, { what: "the delivering worker to exit" })
  expect(o.jobs.slice(before)).toMatchObject([{ kind: "advance", advance: false, deliver: [{ op: "send" }] }])
  // The message settled the turn's take; the take reads it with both closes and the flow skips the reply.
  await actor.end()
  await waitFor(() => status(o, sid) === "ended" && frames.length === 1, { what: "the end" })
  expect(o.jobs.slice(before + 1)).toMatchObject([{ kind: "advance", advance: true, deliver: CLOSES }])
  expect(o.office.store.getRun(runId)?.endReason).not.toBe(ENDED_OVER_CAP)
  expect(frames).toMatchObject([{ type: "result", status: "succeeded" }])
  expect(fake.requests()).toHaveLength(0)
})

test("end over the cost cap after the cap cut the reply ends the session with no model call", async () => {
  const fake = await fakeLlm()
  fake.script(PRICEY, free("spare"))
  const gate = capGate()
  const o = await chatOffice(fake, { prices: PRICES, groups: gate.groups })
  const { actor, sid } = await startActor(o)
  gate.watch(o)
  await actor.prompt("hi")
  await waitFor(() => capItem(o) !== undefined && !actor.hasWorker && status(o, sid) === "waiting", {
    what: "the reply cut at the cap",
  })
  expect(gate.cuts()).toBe(1)
  const requests = fake.requests().length
  // The cut reply ended and its run rests at its turn: the run reads its inbox closed, and nothing spends.
  await actor.end()
  await waitFor(() => status(o, sid) === "ended" && !actor.hasWorker, { what: "the end" })
  expect(fake.requests()).toHaveLength(requests)
  expect(gate.stops()).toBe(0)
})

/** Starts a session on `o` whose reply to "hi" fails (`fake`'s held 500) after its cost reached the cap, and waits
 *  until the actor has handled the failure; returns the actor, the session, its failed run and the spawns so far. */
async function failedOverCap(
  o: ChatOffice,
  fake: Awaited<ReturnType<typeof fakeLlm>>,
): Promise<{ actor: SessionActor; sid: string; old: string; before: number }> {
  const { actor, sid } = await startActor(o)
  const old = actor.runId!
  expect(await actor.prompt("hi")).toBe("turn")
  await fake.waitForRequests(1, 30_000)
  // The reply's spending reached the cap before its next model call failed.
  o.office.store.updateSession(sid, { cost: 6 })
  const before = o.kinds.length
  fake.release()
  await waitFor(() => errors(o, sid).length === 1 && !actor.hasWorker && status(o, sid) === "waiting", {
    what: "the failed reply",
  })
  expect(errors(o, sid)[0]).toStartWith("The reply failed (")
  return { actor, sid, old, before }
}

test("a reply that fails over the cost cap holds its fresh run until the cap is raised", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500, hold: true }, free("Got it."))
  const o = await chatOffice(fake)
  const { actor, sid, old, before } = await failedOverCap(o, fake)
  // No fresh run yet: its reply would call the model over the cap.
  expect(o.kinds.slice(before)).toEqual([])
  expect(session(o, sid).run_ids).toEqual([old])
  await actor.checkCap()
  expect(capItem(o)).toBeDefined()
  expect(state(o, sid)).toEqual({ status: "waiting", waiting_on: [CEO], capped: true })
  // A message meanwhile is queued for the fresh run at once.
  expect(await actor.prompt("more")).toBe("queued")
  expect(o.kinds.slice(before)).toEqual([])
  await actor.setCostCap(20)
  expect(o.kinds.slice(before)).toEqual(["chat"])
  const runId = actor.runId!
  expect(runId).not.toBe(old)
  expect(o.office.store.getRun(runId)?.replacesRunId).toBe(old)
  expect(o.jobs.at(-1)).toMatchObject({ kind: "chat", run_id: runId, advance: true, deliver: [{ op: "send" }] })
  await waitFor(() => texts(o, sid).includes("Got it.") && status(o, sid) === "idle", { what: "the fresh reply" })
  expect(texts(o, sid, "user")).toEqual(["hi", "more"])
  // The message is still shown live once the fresh run takes it. One published unread comes again once read, under
  // its id.
  const shown = new Map<unknown, string>()
  for (const event of o.lives) {
    if (event.type === "message.removed") shown.delete(event.data.id)
    const message = (event.type === "message.removed" ? event.data.message : event.data) as typeof event.data
    if (event.type !== "part.updated" && message?.role === "user") {
      shown.set(message.id, (message.parts as { text: string }[]).at(-1)!.text)
    }
  }
  expect([...shown.values()]).toEqual(["hi", "more"])
  // The failure's notice says it is read, as every message the office builds does.
  const notices = o.lives.filter((event) => event.type === "message.updated" && event.data.role === "assistant")
  expect(notices.filter((event) => JSON.stringify(event.data.parts).includes('"error"')).map((e) => e.data.unread))
    .toEqual([false])
})

test("end while the fresh run of a failed reply is held starts no fresh run and calls no model", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500, hold: true })
  const o = await chatOffice(fake)
  const { actor, sid, old, before } = await failedOverCap(o, fake)
  const requests = fake.requests().length
  await actor.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  await actor.stopped
  expect(o.jobs.slice(before)).toEqual([])
  expect(actor.runId).toBe(old)
  expect(fake.requests()).toHaveLength(requests)
})

test("a message held for the fresh run of a failed reply reaches the next run when the fresh worker dies", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const old = actor.runId!
  o.office.store.updateSession(sid, { cost: 6 })
  const first = workers[0]!
  first.handlers.result(first.worker, failedReply(old))
  first.handlers.exited(first.worker, 1)
  await waitFor(() => errors(o, sid).length === 1 && !actor.hasWorker, { what: "the failed reply" })
  expect(await actor.prompt("more")).toBe("queued")
  await actor.setCostCap(20)
  expect(workers).toHaveLength(2)
  const fresh = workers[1]!
  expect(fresh.job.kind).toBe("chat")
  const [send] = fresh.job.deliver
  expect(send).toMatchObject({ op: "send" })
  // Gone before it said it has what the failed run left: another fresh run gets that, and the message its caller heard
  // was queued.
  fresh.handlers.exited(fresh.worker, 1)
  await waitFor(() => workers.length === 3, { what: "the retry" })
  expect(actor.runId).not.toBe(fresh.job.run_id)
  const { seed } = fresh.job as { seed?: object }
  expect(workers[2]!.job).toMatchObject({ kind: "chat", run_id: actor.runId, seed, deliver: [send] })
})

test("a held fresh run that cant start after the raise fails the session", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500, hold: true })
  const o = await chatOffice(fake)
  const frames: unknown[] = []
  o.hooks.runFinished.push((_s, _runId, frame) => void frames.push(frame))
  const { actor, sid, old, before } = await failedOverCap(o, fake)
  // The connection can't be resolved: the fresh run fails before anything is stored.
  fs.chmodSync(o.office.connections.store.path, 0o644)
  await actor.setCostCap(20)
  expect(status(o, sid)).toBe("failed")
  expect(o.kinds.slice(before)).toEqual([])
  expect(session(o, sid).run_ids).toEqual([old])
  expect(errors(o, sid).at(-1)).toStartWith("The session failed (")
  // Yian failed the run: no office end reason, and its failed result is how it ended.
  expect(o.office.store.getRun(old)?.endReason).toBeNull()
  await waitFor(() => frames.length === 1, { what: "the run's end" })
  expect(frames).toMatchObject([{ type: "result", status: "failed" }])
})

test("a session failed while the fresh run of a failed reply is held reports the failed run as yian ended it", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500, hold: true })
  const o = await chatOffice(fake)
  const frames: unknown[] = []
  o.hooks.runFinished.push((_s, _runId, frame) => void frames.push(frame))
  const { actor, sid, old, before } = await failedOverCap(o, fake)
  await actor.fail()
  expect(status(o, sid)).toBe("failed")
  expect(o.office.store.getRun(old)?.endReason).toBeNull()
  await waitFor(() => frames.length === 1, { what: "the run's end" })
  expect(frames).toMatchObject([{ type: "result", status: "failed" }])
  // Nothing to hard stop: yian ended the run.
  expect(o.kinds.slice(before)).toEqual([])
})

/** A `failed` result of run `runId` whose reply failed. */
function failedReply(runId: string): Record<string, unknown> {
  const failure = { node_id: "chat#0/reply", message: "boom" }
  return { type: "result", status: "failed", run_id: runId, output: null, failure, waits: [] }
}

/** Counts the stops sent to `scripted`'s worker. */
function countStops(scripted: ScriptedWorker): () => number {
  let stops = 0
  scripted.worker.stop = async () => {
    stops += 1
    return true
  }
  return () => stops
}

/** `scripted`'s run finishes a model call of `tokens` input tokens: $`tokens` at `PRICES`. */
function modelCall(scripted: ScriptedWorker, tokens: number): void {
  callFinished(scripted, "stub", { input_tokens: tokens, output_tokens: 0 })
}

/** The `error` frame of a run the office's stop cut short. */
const STOPPED_ERROR = { type: "error", message: `Error: ${STOP_REASON}`, traceback: "" }

test("a model call that finishes after the session finished is charged", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { prices: PRICES })
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const first = workers[0]!
  const stops = countStops(first)
  await actor.fail()
  expect(status(o, sid)).toBe("failed")
  // The worker still runs its reply's model call when the session fails.
  modelCall(first, 6)
  await waitFor(() => session(o, sid).cost === 6, { what: "the charge" })
  // Finished: nothing is left to stop or hold.
  await actor.checkCap().catch(() => {})
  expect(stops()).toBe(0)
  expect(capItem(o)).toBeUndefined()
})

/** A summarize thread of minh's, started by the CEO on an office whose model costs a dollar an input token, its workers
 *  scripted; resolves once its first worker runs. The cap stops a thread's run, where it cuts a chat's reply. */
async function scriptedThread(fake: Awaited<ReturnType<typeof fakeLlm>>) {
  const files = {
    "people/minh/summarize.yaml": TASK_SOP,
    "people/minh/person.yaml": person("minh", { sops: [{ flow: "summarize.yaml" }] }),
  }
  const h = await makeHarness(fake, { files, prices: PRICES })
  const workers = scriptedWorker(h)
  const { id: sid } = await h.harness.startSop("summarize", { task: "Sum up the week." }, {
    by: CEO,
    handle: "minh",
    cwd: h.folder,
  })
  await waitFor(() => workers.length === 1, { what: "the thread's worker" })
  return { h, workers, sid, raise: (usd: number) => h.harness.setCostCap(sid, usd, { by: CEO }) }
}

test("a thread's run the cap stopped is not a death when the cap is raised before its worker exits", async () => {
  const { h, workers, sid, raise } = await scriptedThread(await fakeLlm())
  const first = workers[0]!
  const stops = countStops(first)
  modelCall(first, 6)
  await waitFor(() => stops() === 1 && capItem(h) !== undefined, { what: "the stop at the cap" })
  await raise(20)
  expect(workers).toHaveLength(1)
  first.handlers.error(first.worker, STOPPED_ERROR)
  first.handlers.exited(first.worker, 1)
  // The raise came first: the stopped run resumes for real.
  await waitFor(() => workers.length === 2, { what: "the resumed worker" })
  expect(workers[1]!.job).toMatchObject({ kind: "advance", advance: true })
  // Its first death gets the one retry.
  workers[1]!.handlers.exited(workers[1]!.worker, 1)
  await waitFor(() => workers.length === 3, { what: "the retry" })
  expect(workers[2]!.job).toMatchObject({ kind: "advance", advance: true })
  expect(status(h, sid)).not.toBe("failed")
})

test("a thread's run the cap stopped resets the death bound", async () => {
  const { h, workers, sid, raise } = await scriptedThread(await fakeLlm())
  workers[0]!.handlers.exited(workers[0]!.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the retry" })
  const second = workers[1]!
  const stops = countStops(second)
  // The retry made progress: its run ran to the cap.
  modelCall(second, 6)
  await waitFor(() => stops() === 1 && capItem(h) !== undefined, { what: "the stop at the cap" })
  second.handlers.error(second.worker, STOPPED_ERROR)
  second.handlers.exited(second.worker, 1)
  await waitFor(() => !running(h.registry, sid) && workers.length === 2, { what: "the stopped worker to exit" })
  await raise(20)
  await waitFor(() => workers.length === 3, { what: "the resumed worker" })
  // A death after the raise is a first one again: it gets the one retry.
  workers[2]!.handlers.exited(workers[2]!.worker, 1)
  await waitFor(() => workers.length === 4, { what: "the retry after the raise" })
  expect(workers[3]!.job).toMatchObject({ kind: "advance", advance: true })
  expect(status(h, sid)).not.toBe("failed")
})

test("end while a reply runs then a call over the cap ends the session over its cap", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { prices: PRICES })
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const first = workers[0]!
  const stops = countStops(first)
  first.handlers.event(first.worker, { type: "event", name: "NodeStarted", data: { node_id: "chat#0/reply" } })
  await actor.end()
  expect(first.deliveries.map((d) => d.op)).toEqual(["interrupt", "close", "close"])
  expect(stops()).toBe(0)
  // The reply's model call crosses the cap before the interrupt cut it.
  modelCall(first, 6)
  await waitFor(() => stops() === 1, { what: "the stop at the cap" })
  first.handlers.error(first.worker, STOPPED_ERROR)
  first.handlers.exited(first.worker, 1)
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(o.office.store.getRun(runId)?.endReason).toBe(ENDED_OVER_CAP)
  await waitFor(() => workers.length === 2, { what: "the cancel job" })
  expect(o.jobs.slice(1)).toMatchObject([{ run_id: runId, advance: false, deliver: [{ op: "cancel" }] }])
})

test("end over the cap with a lingering worker and a settled wait ends the session over its cap", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const first = workers[0]!
  const stops = countStops(first)
  o.office.store.updateSession(sid, { cost: 6 })
  await actor.end()
  expect(stops()).toBe(1)
  // The run came to rest before the stop, with a call settled: an advance would wake the agent and spend.
  const settled = { node: "chat#0/reply", call_id: "q1", tool: ASK_QUESTION_CALL, inbox: null, deadline: null, settled: true }
  first.handlers.result(first.worker, waitingResult(runId, [settled]))
  first.handlers.exited(first.worker, 0)
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(o.office.store.getRun(runId)?.endReason).toBe(ENDED_OVER_CAP)
  await waitFor(() => workers.length === 2, { what: "the cancel job" })
  expect(o.jobs.slice(1)).toMatchObject([{ run_id: runId, advance: false, deliver: [{ op: "cancel" }] }])
})

/** A 1x1 PNG, as base64. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

/** The inbox (its pool key) of each send the log of run `runId` holds under the key a message the cap's cut took back
 *  goes back under, in log order. */
function sentBack(o: ChatOffice, runId: string): string[] {
  return [...iterRunRecords(path.join(o.office.paths.runs, runId, "log.jsonl"), { kinds: ["pool_commit"] })]
    .map((entry) => entry.envelope.record as unknown as { key: string; sendKey: string | null })
    .filter((record) => (record.sendKey ?? "").startsWith(`cap_held:${runId}:`))
    .map((record) => record.key)
}

/** The last message `o`'s clients were shown for session `sid` whose text is `text`. */
function shown(o: ChatOffice, sid: string, text: string): Message | undefined {
  return o.lives
    .filter((event) => event.type === "message.updated" && event.session_id === sid)
    .map((event) => event.data as Message)
    .findLast((message) => message.parts.some((part) => part.type === "text" && part.text === text))
}

/** The message of `messages` whose text is `text`. */
function withText(messages: readonly Message[], text: string): Message {
  return messages.find((m) => m.parts.some((part) => part.type === "text" && part.text === text))!
}

/** The text and `not_sent` of each user message of `messages`, in order. */
function userTexts(messages: readonly Message[]): [string | undefined, string | null][] {
  return messages
    .filter((message) => message.role === "user")
    .map((message) => [message.parts.find((part) => part.type === "text")?.text, message.not_sent ?? null])
}

/**
 * A chat over its cap whose cut took back the owner's unread messages (one to the inbox, one queued, one with an
 * image), which never went back, and whose delivering job for a message sent over the cap then crashed: no worker
 * runs and none is known to rest, so End ends it at once. Its office serves it through a harness, which has no actor
 * of it. Returns the fake, the office, its session, run, folder and actor.
 */
async function cutThenCrashed() {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  const o = await makeHarness(fake)
  const { actor, sid } = await startActor(o)
  expect(await say(o, actor, sid, "a")).toBe("one")
  const runId = actor.runId!
  const job = o.jobs.at(-1)!
  const next = await reopen(o, actor)
  const folder = o.office.paths.sessionDir(sid)
  const apply = (deliver: Delivery[]) =>
    runJob(advanceJob(job, { advance: false, deliver }), new TemplateOffice(), { env: fake.env() })
  const by = { kind: "user", name: CEO } as const
  const look = {
    role: "user",
    author: CEO,
    parts: [{ type: "text", text: "Look." }, { type: "media", mime: "image/png", data: PNG, name: "shot.png" }],
  }
  // The cap's cut takes them back, a withdraw of each inbox that names no send. The actor is restored before the
  // cut's record and the cost show, so nothing sends them back before End.
  await apply([
    { id: "s1", op: "send", inbox: "messages", event: message("Also Rome.", CEO), by },
    { id: "s2", op: "send", inbox: "queued", event: message("Then Florence.", CEO), by },
    { id: "s3", op: "send", inbox: "messages", event: look, by },
    { id: "w1", op: "withdraw", inbox: "messages", by },
    { id: "w2", op: "withdraw", inbox: "queued", by },
  ])
  await next.restore()
  writeTakenBack(folder, runId)
  o.office.store.updateSession(sid, { cost: 6 })
  const spawn = o.registry.spawn
  const reuse = o.registry.next
  const workers = scriptedWorker(o)
  const hi = next.prompt("hi")
  await waitFor(() => workers.length === 1, { what: "the delivering job" })
  const delivering = workers[0]!
  expect(delivering.job).toMatchObject({ advance: false, deliver: [{ op: "send" }] })
  const [applied] = (await apply(delivering.job.deliver)).replies
  delivering.handlers.deliverReply(delivering.worker, { type: "deliver_reply", ...applied })
  expect(await hi).toBe("queued")
  const crashed = { type: "result", status: "crashed", run_id: runId, output: null, failure: null, waits: [] }
  delivering.handlers.result(delivering.worker, crashed)
  delivering.handlers.exited(delivering.worker, 1)
  await waitFor(() => !next.hasWorker, { what: "the crash" })
  o.registry.spawn = spawn
  o.registry.next = reuse
  return { fake, o, sid, runId, folder, next }
}

/** Why a message of a chat that ended over its cap was never sent. */
const NOT_SENT = "the chat ended over its cost cap"
/** The owner's messages of `cutThenCrashed`'s chat once it ended over its cap: the one read, then every one never
 *  read, in the order sent, the cut's and the one sent over the cap alike. */
const ENDED_UNSENT: [string, string | null][] = [
  ["a", null],
  ["Also Rome.", NOT_SENT],
  ["Then Florence.", NOT_SENT],
  ["Look.", NOT_SENT],
  ["hi", NOT_SENT],
]

test("end over the cap shows what the cut took back as not sent, from the run's log, and sends none", async () => {
  const { fake, o, sid, runId, folder, next } = await cutThenCrashed()
  await next.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  await next.stopped
  expect(o.office.store.getRun(runId)?.endReason).toBe(ENDED_OVER_CAP)
  // Its hard stop only cancels: nothing goes back to the run, no turn reads anything, and no model call is made.
  expect(o.jobs.at(-1)).toMatchObject({ run_id: runId, advance: false, deliver: [{ op: "cancel" }] })
  expect(inspectRun(runLog(o, sid)).status).toBe("cancelled")
  expect([sentBack(o, runId), fake.requests().length]).toEqual([[], 1])
  // Its clients are shown them as never sent; the image is still there for its sender.
  for (const text of ["hi", "Also Rome.", "Then Florence.", "Look."]) {
    const seen = shown(o, sid, text)
    expect(seen).toMatchObject({ role: "user", author: CEO, unread: false, queued: false, not_sent: NOT_SENT })
  }
  const look = shown(o, sid, "Look.")!
  const image = look.parts.find((part) => part.type === "file")
  expect(image).toMatchObject({ type: "file", mime: "image/png", name: "shot.png", missing: false })
  expect(await o.harness.file(sid, look.id, 1, { by: CEO })).toEqual({ data: PNG, mime: "image/png", name: "shot.png" })
  expect(await outcome(o.harness.file(sid, look.id, 1, { by: "lan" }))).toBe("404 not_found")
  expect(readTakenBack(folder)).toBeNull()
  // An office restart sends none of them, and its clients load them as they were shown.
  const jobs = o.jobs.length
  next.close()
  await o.reopen()
  await makeActor(o, sid).restore()
  await Bun.sleep(200)
  expect([o.jobs.length, sentBack(o, runId).length, fake.requests().length]).toEqual([jobs, 0, 1])
  expect(userTexts(await o.harness.messages(sid))).toEqual(ENDED_UNSENT)
})

test("an office stop between End over the cap and the run's hard stop loses none of what the cut took", async () => {
  const { fake, o, sid, runId, folder, next } = await cutThenCrashed()
  // The office stops once the end is stored, its record dropped, before the hard stop runs.
  o.failNextSpawn()
  await next.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  await next.stopped
  expect(readTakenBack(folder)).toBeNull()
  expect(inspectRun(runLog(o, sid)).status).not.toBe("cancelled")
  next.close()
  // The next office restores no ended session: what its clients load still shows each message, never sent, and the
  // image is still there for its sender.
  await o.reopen()
  await makeActor(o, sid).restore()
  await Bun.sleep(200)
  const messages = await o.harness.messages(sid)
  expect(userTexts(messages)).toEqual(ENDED_UNSENT)
  expect((await o.harness.messagesPage(sid, 50, null))!.messages).toEqual(messages)
  const look = withText(messages, "Look.")
  expect(look.parts.map((part) => part.type)).toEqual(["text", "file"])
  expect(await o.harness.file(sid, look.id, 1, { by: CEO })).toEqual({ data: PNG, mime: "image/png", name: "shot.png" })
  expect([sentBack(o, runId), fake.requests().length]).toEqual([[], 1])
})

test("a message the cap's cut took back shows once, though its worker died before the office heard of it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One.", hold: true }, { content: "Two." })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  await fake.waitForRequests(1)
  await actor.queue("rome")
  // What a client that never loads again shows of the owner's messages.
  const live = () => {
    const held = new Map<unknown, string>()
    for (const { type, data } of o.lives) {
      if (type === "message.removed") held.delete(data.id)
      const message = (type === "message.removed" ? data.message : data) as typeof data | undefined
      if (type !== "part.updated" && message?.role === "user") held.set(message.id, JSON.stringify(message.parts))
    }
    return [...held]
  }
  expect(live().map(([, parts]) => parts.includes("rome"))).toEqual([false, true])
  const { handlers, pgid } = o.registry.get(sid)!
  const { deliverReply } = handlers
  handlers.deliverReply = (worker, frame) => {
    if (Array.isArray(frame.withdrawn) && frame.withdrawn.length > 0) process.kill(-pgid, "SIGKILL")
    else deliverReply.call(handlers, worker, frame)
  }
  o.office.store.updateSession(sid, { cost: 6 })
  await actor.checkCap()
  const queued = () => new Set(o.lives.filter(({ data }) => data.queued === true).map(({ data }) => data.id))
  await waitFor(() => queued().size === 2 && !actor.hasWorker, { what: "it to go back" })
  const shown = o.transcript.messages(sid, [actor.runId!]).filter((m) => m.role === "user")
  expect(live().map(([id]) => id)).toEqual(shown.map((m) => m.id))
  expect(shown).toHaveLength(2)
})

test("a finished session keeps no record of messages the cap took back", async () => {
  const o = await chatOffice(await fakeLlm())
  scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const folder = o.office.paths.sessionDir(sid)
  writeTakenBack(folder, actor.runId!)
  await actor.fail()
  expect(status(o, sid)).toBe("failed")
  expect(readTakenBack(folder)).toBeNull()
})

test("a model call's cache reads are charged at the cache read rate", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { prices: { stub: { input: 1_000_000, output: 0, cache_read: 100_000 } } })
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const first = workers[0]!
  callFinished(first, "stub", { input_tokens: 10, output_tokens: 0, cache_read_tokens: 8, cache_creation_tokens: null })
  await waitFor(() => session(o, sid).cost > 0, { what: "the charge" })
  expect(session(o, sid).cost).toBeCloseTo(2.8, 9)
})

test("a model call with no token counts is logged unpriced", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { prices: PRICES })
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const first = workers[0]!
  callFinished(first, "stub", { input_tokens: "6", output_tokens: null })
  await waitFor(() => o.logs.some((line) => line.includes("unpriced")), { what: "the log line" })
  expect(session(o, sid).cost).toBe(0)
})

const SRC = fileURLToPath(new URL("../../../src/", import.meta.url))
// The yian functions that drive a run: only a worker calls them, on the run it hosts.
const HOST_CALLS = new Set([
  "send", "complete", "release", "close", "interrupt", "cancel", "advance", "holdNotes", "cancelBackground",
  "disposeBackground",
])
const HOST_MODULES = new Set(["@ngocbh/yian", "@ngocbh/yian/run"])
// Modules that call host functions and run in the worker: only src/runtime/worker/ loads them.
const WORKER_ONLY = new Set(["runtime/worker/main", "runtime/worker/history"])
// Strings are matched so that a `//` or `/*` inside one isn't read as a comment.
const COMMENT = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g
// A static import's clause runs from `import` to `from`, across lines; a side-effect import names nothing.
const STATIC_IMPORT = /^[ \t]*import\s+(type\s+)?([^;"'`]*?)\s+from\s+["']([^"']+)["']/gm
const RE_EXPORT = /^[ \t]*export\s+(type\s+)?(\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s+["']([^"']+)["']/gm
const DYNAMIC_IMPORT = /\bimport\(\s*["'`]([^"'`]+)["'`]\s*\)/g

/** The yian host functions `text` imports or re-exports, and its loads of worker-only modules; `file` is relative to src. */
function hostImports(file: string, text: string): string[] {
  /** The src-relative module a relative `spec` names, without its extension; `null` for a package. */
  const local = (spec: string) =>
    spec.startsWith(".") ? path.posix.join(path.posix.dirname(file), spec).replace(/\.[jt]s$/, "") : null
  // Block comments keep their line breaks so that the next line still starts a line.
  const code = text.replace(COMMENT, (match, string) => string ?? match.replace(/[^\n]/g, ""))
  const found: string[] = []
  for (const [, typeOnly, clause, spec] of [...code.matchAll(STATIC_IMPORT), ...code.matchAll(RE_EXPORT)]) {
    if (typeOnly) continue
    const mod = local(spec!)
    if (mod && WORKER_ONLY.has(mod)) found.push(`${file}: ${mod}.ts`)
    if (!HOST_MODULES.has(spec!)) continue
    if (clause!.includes("*")) found.push(`${file}: * from ${spec}`)
    for (const specifier of (clause!.match(/\{([^}]*)\}/)?.[1] ?? "").split(",")) {
      const words = specifier.trim().split(/\s+/)
      if (words.length > 1 && words[0] === "type") continue
      if (HOST_CALLS.has(words[0]!)) found.push(`${file}: ${words[0]} from ${spec}`)
    }
  }
  for (const [, spec] of code.matchAll(DYNAMIC_IMPORT)) {
    const mod = local(spec!)
    // The office's own entry point loads the worker's main for the `__worker` mode.
    if (mod && WORKER_ONLY.has(mod) && !(file === "main.ts" && mod === "runtime/worker/main")) found.push(`${file}: ${mod}.ts`)
    if (HOST_MODULES.has(spec!)) found.push(`${file}: import(${spec})`)
  }
  return found
}

test("no office code outside the worker calls a yian host function", () => {
  expect(hostImports("a/b.ts", 'import {\n  loadFlow,\n  send as deliver,\n} from "@ngocbh/yian"')).toEqual([
    "a/b.ts: send from @ngocbh/yian",
  ])
  expect(hostImports("a/b.ts", 'import yian, { advance } from "@ngocbh/yian/run"')).toEqual([
    "a/b.ts: advance from @ngocbh/yian/run",
  ])
  expect(hostImports("a/b.ts", 'import * as run from "@ngocbh/yian/run"')).toEqual(["a/b.ts: * from @ngocbh/yian/run"])
  expect(hostImports("a/b.ts", 'const y = await import("@ngocbh/yian")')).toEqual(["a/b.ts: import(@ngocbh/yian)"])
  // Comments inside an import clause, one with an apostrophe.
  expect(hostImports("a/b.ts", 'import {\n  loadFlow,\n  // drives the run\n  advance,\n} from "@ngocbh/yian/run"')).toEqual([
    "a/b.ts: advance from @ngocbh/yian/run",
  ])
  expect(hostImports("a/b.ts", "import {\n  loadFlow, // the run's flow\n  send,\n} from \"@ngocbh/yian\"")).toEqual([
    "a/b.ts: send from @ngocbh/yian",
  ])
  expect(hostImports("a/b.ts", 'import { /* host */ cancel } from "@ngocbh/yian"')).toEqual([
    "a/b.ts: cancel from @ngocbh/yian",
  ])
  expect(hostImports("a/b.ts", 'const glob = "src/*"\nimport { send } from "@ngocbh/yian"\nconst end = "*/"')).toEqual([
    "a/b.ts: send from @ngocbh/yian",
  ])
  // Re-exports.
  expect(hostImports("a/b.ts", 'export { advance as run } from "@ngocbh/yian/run"')).toEqual([
    "a/b.ts: advance from @ngocbh/yian/run",
  ])
  expect(hostImports("a/b.ts", 'export * from "@ngocbh/yian"')).toEqual(["a/b.ts: * from @ngocbh/yian"])
  expect(hostImports("a/b.ts", 'export * as run from "@ngocbh/yian/run"')).toEqual(["a/b.ts: * from @ngocbh/yian/run"])
  // The worker-only modules, in each spelling.
  for (const spec of ["../runtime/worker/main.ts", "../runtime/worker/main.js", "../runtime/worker/main"])
    expect(hostImports("a/b.ts", `import { STOP } from "${spec}"`)).toEqual(["a/b.ts: runtime/worker/main.ts"])
  expect(hostImports("a/b.ts", 'await import("../runtime/worker/main.ts")')).toEqual(["a/b.ts: runtime/worker/main.ts"])
  expect(hostImports("runtime/worker/b.ts", 'import { readSeed } from "./history.js"')).toEqual([
    "runtime/worker/b.ts: runtime/worker/history.ts",
  ])
  expect(hostImports("a/b.ts", 'export { readSeed } from "../runtime/worker/history"')).toEqual([
    "a/b.ts: runtime/worker/history.ts",
  ])
  expect(hostImports("a/b.ts", 'export * from "../runtime/worker/history.ts"')).toEqual([
    "a/b.ts: runtime/worker/history.ts",
  ])
  for (const allowed of [
    'import type { send } from "@ngocbh/yian"',
    'import { type cancel, loadFlow } from "@ngocbh/yian"',
    'import { sendMessage } from "@ngocbh/yian"',
    'import { send } from "@ngocbh/yian/tools"',
    'import type { WorkerEnv } from "../runtime/worker/main.ts"',
    'import type { Seeded } from "../runtime/worker/history.ts"',
    'export type { FoldedRun } from "@ngocbh/yian/run"',
    'export { loadFlow } from "@ngocbh/yian"',
    '// import { send } from "@ngocbh/yian"',
    '/*\nimport { send } from "@ngocbh/yian"\n*/',
  ])
    expect(hostImports("a/b.ts", allowed)).toEqual([])
  expect(hostImports("main.ts", 'await import("./runtime/worker/main.ts")')).toEqual([])
  const files = fs
    .readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.startsWith("runtime/worker/"))
  expect(files).toContain("features/chat/session_actor.ts")
  expect(files.flatMap((file) => hostImports(file, fs.readFileSync(path.join(SRC, file), "utf8")))).toEqual([])
})

test("abandon after the session finished leaves its own end", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid } = await startActor(o)
  const runId = actor.runId!
  const ended: string[] = []
  o.hooks.sessionEnded.push((s) => void ended.push(s.status))
  // A finish queued before the abandon wins: its run keeps its own end.
  const failed = actor.fail()
  await actor.abandon("its card closed")
  await failed
  expect(status(o, sid)).toBe("failed")
  expect(o.office.store.getRun(runId)!.endReason).toBe(COULDNT_RESUME)
  await actor.abandon("later")
  expect(status(o, sid)).toBe("failed")
  expect(o.office.store.getRun(runId)!.endReason).toBe(COULDNT_RESUME)
  await waitFor(() => ended.length > 0, { what: "the end hook" })
  expect(ended).toEqual(["failed"])
})

// A kept worker: between turns the session's worker stays parked, and the next run call goes to it.

/** Session `sid`'s parked worker, once its run call has ended; fails if a worker runs. */
async function parkedWorker(o: ChatOffice, sid: string): Promise<Worker> {
  await waitFor(() => o.registry.get(sid)?.parked === true, { what: "the worker to park" })
  return o.registry.get(sid)!
}

test("a message to a waiting session goes to its parked worker", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  const first = await parkedWorker(o, sid)
  expect(actor.hasWorker).toBe(false)
  expect(await say(o, actor, sid, "a")).toBe("one")
  expect(await say(o, actor, sid, "b")).toBe("two")
  expect(await parkedWorker(o, sid)).toBe(first)
  expect(o.kinds).toEqual(["chat", "advance", "advance"])
  expect(o.reused()).toBe(2)
  expect(livingWorkers().filter((w) => w.pid === first.pid)).toHaveLength(1)
})

test("the idle timeout closes the parked worker and the next message spawns one", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" })
  const o = await chatOffice(fake)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { keepMs: 300 })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  const first = await parkedWorker(o, sid)
  expect(await first.wait(10_000)).toBe(0)
  expect(o.registry.get(sid)).toBeUndefined()
  expect(await say(o, actor, sid, "a")).toBe("one")
  expect(o.reused()).toBe(0)
  expect(o.kinds).toEqual(["chat", "advance"])
  expect(session(o, sid).run_ids).toHaveLength(1)
})

test("a parked worker is kept for 2 hours by default", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const sleeps: { ms: number; signal: AbortSignal | undefined; wake: () => void }[] = []
  const scheduler: Scheduler = {
    now: () => Date.now(),
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason)
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
        sleeps.push({ ms, signal, wake: resolve })
      }),
  }
  // The run index's bounded wait and the connection checks sleep too; only the idle timer's sleeps count here.
  const idle = () => sleeps.filter(({ ms }) => ms !== INDEX_WAIT_MS && ms !== CHECK_MS)
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { scheduler })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  const first = await parkedWorker(o, sid)
  await waitFor(() => idle().length === 1, { what: "the idle timer" })
  expect(idle()[0]!.ms).toBe(7_200_000)
  expect(await say(o, actor, sid, "a")).toBe("one")
  expect((await parkedWorker(o, sid)).pid).toBe(first.pid)
  await waitFor(() => idle().length === 2, { what: "the next idle timer" })
  expect(idle().map(({ ms }) => ms)).toEqual([7_200_000, 7_200_000])
  expect(idle()[0]!.signal!.aborted).toBe(true)
  expect(idle()[1]!.signal!.aborted).toBe(false)
  idle()[1]!.wake()
  expect(await first.wait(10_000)).toBe(0)
  expect(o.registry.get(sid)).toBeUndefined()
  expect(await say(o, actor, sid, "b")).toBe("two")
  expect((await parkedWorker(o, sid)).pid).not.toBe(first.pid)
  expect(o.kinds).toEqual(["chat", "advance", "advance"])
  expect(session(o, sid).run_ids).toHaveLength(1)
})

test("a parked worker killed between turns is not a death", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one" }, { content: "two" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  for (const reply of ["one", "two"]) {
    const parked = await parkedWorker(o, sid)
    process.kill(-parked.pgid, "SIGKILL")
    await waitFor(() => o.registry.get(sid) === undefined, { what: "the killed worker gone" })
    expect(await say(o, actor, sid, reply)).toBe(reply)
  }
  expect(status(o, sid)).toBe("idle")
  expect(session(o, sid).run_ids).toHaveLength(1)
  expect(o.reused()).toBe(0)
})

test("a switch to another connection closes the parked worker before the next run call spawns", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "on the second model" })
  const o = await chatOffice(fake, { connections: { second: "stub-2" } })
  const { actor, sid } = await startActor(o)
  const parked = await parkedWorker(o, sid)
  o.office.store.updateSession(sid, { connection: "second", model: "stub-2" })
  expect(await say(o, actor, sid, "a")).toBe("on the second model")
  // The same run, in a worker of the new connection's config.
  expect(o.kinds).toEqual(["chat", "advance"])
  expect(o.reused()).toBe(0)
  expect(parked.returncode).toBe(0)
  expect(session(o, sid).run_ids).toHaveLength(1)
  expect(o.logs.filter((line) => line.includes("WorkerExists"))).toEqual([])
})

test("end goes through the parked worker and the session ends", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid } = await startActor(o)
  const parked = await parkedWorker(o, sid)
  await actor.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  expect(o.reused()).toBe(1)
  expect(o.jobs.at(-1)!.deliver.map((d) => [d.op, (d as { inbox?: string }).inbox])).toEqual([
    ["close", "messages"],
    ["close", "queued"],
  ])
  expect(await parked.wait(10_000)).toBe(0)
  expect(o.registry.get(sid)).toBeUndefined()
})

test("over the cap a message goes as an advance false job and a raise advances on the parked worker", async () => {
  const fake = await fakeLlm()
  fake.script(free("after the raise"))
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  const parked = await parkedWorker(o, sid)
  // Over the company's $5 while idle at the turn.
  o.office.store.updateSession(sid, { cost: 6 })
  expect(await actor.prompt("hi")).toBe("queued")
  expect(o.jobs.at(-1)).toMatchObject({ kind: "advance", advance: false })
  expect(await parkedWorker(o, sid)).toBe(parked)
  expect(fake.requests()).toEqual([])
  await actor.setCostCap(20)
  await waitFor(() => texts(o, sid).includes("after the raise") && status(o, sid) === "idle", {
    what: "the reply after the raise",
  })
  expect(o.jobs.at(-1)).toMatchObject({ kind: "advance", advance: true })
  expect(o.reused()).toBe(2)
  expect(await parkedWorker(o, sid)).toBe(parked)
})

test("esc while the agent waits on a question interrupts through the parked worker", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "spare" })
  const o = await chatOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  const q = await card(o, sid, "ask_question")
  const parked = await parkedWorker(o, sid)
  const reused = o.reused()
  await actor.interrupt()
  const got = o.office.store.getQuestion(q.id)!
  expect([got.status, got.answer, got.answer_kind]).toEqual(["consumed", INTERRUPTED, "interrupted"])
  expect(o.jobs.at(-1)!.deliver.map((d) => d.op)).toEqual(["interrupt"])
  expect(o.reused()).toBe(reused + 1)
  await waitFor(() => status(o, sid) === "idle", { what: "the run at its next turn" })
  expect(await parkedWorker(o, sid)).toBe(parked)
})

test("the wake at timer advances on the parked worker", async () => {
  const fake = await fakeLlm()
  fake.script(PICK, { content: "No answer, so A." })
  const o = await chatOffice(fake, { files: { "shared/flows/chat.yaml": TIMED_CHAT } })
  const { actor, sid } = await startActor(o)
  await actor.prompt("hi")
  await card(o, sid, "ask")
  const parked = await parkedWorker(o, sid)
  const reused = o.reused()
  await waitFor(() => texts(o, sid).includes("No answer, so A.") && status(o, sid) === "idle", {
    what: "the reply after the timeout",
  })
  expect(o.reused()).toBe(reused + 1)
  expect(await parkedWorker(o, sid)).toBe(parked)
})

test("a delivery acked after a kept result is advanced on the parked worker", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake)
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const { worker, handlers, deliveries } = workers[0]!
  expect(workers[0]!.job.keep).toBe(true)
  const sent = actor.prompt("hi")
  await waitFor(() => deliveries.length === 1, { what: "the send" })
  handlers.result(worker, { ...waitingResult(runId), kept: true })
  // The run took the send after its result: nobody would move it now.
  handlers.deliverReply(worker, { type: "deliver_reply", id: deliveries[0]!.id, seq: 4 })
  await sent
  handlers.parked(worker)
  await waitFor(() => workers.length === 2, { what: "the re-advance" })
  expect(workers[1]!.worker).toBe(worker)
  expect(o.jobs[1]).toMatchObject({ kind: "advance", advance: true, deliver: [], keep: true })
  expect(status(o, sid)).toBe("busy")
})

test("a failed session releases its parked worker then runs its hard stop", async () => {
  const o = await chatOffice(await fakeLlm())
  const { actor, sid } = await startActor(o)
  const runId = actor.runId!
  const parked = await parkedWorker(o, sid)
  await actor.fail()
  expect(status(o, sid)).toBe("failed")
  await actor.stopped
  expect(parked.returncode).toBe(0)
  expect(o.jobs.at(-1)).toMatchObject({ kind: "advance", run_id: runId, advance: false, deliver: [{ op: "cancel" }] })
  expect(o.logs.filter((line) => line.includes("can't be stopped"))).toEqual([])
  expect(o.registry.get(sid)).toBeUndefined()
})

test("a connection saved again releases its sessions parked worker and leaves the others", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { connections: { second: "stub-2" } })
  const onOffice = await newSession(o)
  const onSecond = await newSession(o, { connection: "second" })
  for (const sid of [onOffice, onSecond]) {
    await makeActor(o, sid, { checkMs: 20 }).start()
    await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  }
  const rekeyed = await parkedWorker(o, onOffice)
  const kept = await parkedWorker(o, onSecond)
  // As `opencorp onboard` saves the office's connection again as another login, from outside the daemon.
  await resave(o, fake)
  expect(await rekeyed.wait(10_000)).toBe(0)
  expect(o.registry.get(onOffice)).toBeUndefined()
  // Several checks later, the other connection's worker is still parked.
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(o.registry.get(onSecond)).toBe(kept)
  expect(kept.parked).toBe(true)
})

test("a removed connection releases its sessions parked worker at once and leaves the others", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { connections: { second: "stub-2" } })
  const onOffice = await newSession(o)
  const onSecond = await newSession(o, { connection: "second" })
  const actors = []
  for (const sid of [onOffice, onSecond]) {
    const actor = makeActor(o, sid)
    actors.push(actor)
    await actor.start()
    await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  }
  const removed = await parkedWorker(o, onSecond)
  const kept = await parkedWorker(o, onOffice)
  await o.office.connections.remove("second")
  await Promise.all(actors.map((actor) => actor.connectionsChanged()))
  expect(removed.returncode).toBe(0)
  expect(o.registry.get(onSecond)).toBeUndefined()
  expect(o.registry.get(onOffice)).toBe(kept)
  expect(kept.parked).toBe(true)
})
