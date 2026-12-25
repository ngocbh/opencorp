/** Seeding a fresh chat run from the run it replaces. */
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { foldRunLog, inspectRun, interrupt, PoolCommitRecord, send as sendTo } from "@ngocbh/yian/run"
import { lockFile } from "@ngocbh/yian/platform"
import type { FakeLLM } from "../../../src/testing/fake_llm.ts"
import type { Frame } from "../../../src/runtime/worker/channel.ts"
import { type Delivery, type Job, MESSAGE_MOVED, SEED_GIVEN, type Seed } from "../../../src/runtime/worker/job.ts"
import type { OfficeTool } from "../../../src/runtime/worker/rpc.ts"
import { dueSends } from "../../../src/runtime/worker/unread_sends.ts"
import { endText } from "../../../src/runtime/worker/sop_ends.ts"
import type { QuestionRecord, SessionRecord } from "../../../src/runtime/store/store.ts"
import { askMessage } from "../../../src/features/chat/starter_asks.ts"
import { conversationOf } from "../../../src/features/chat/transcript.ts"
import { captureStderr, tempDir, waitFor } from "../../helpers.ts"
import {
  advanceJob,
  base,
  CODED,
  CODED_HELPERS,
  inProcessWorker,
  makeJob,
  makeRegistry,
  Recorder,
  run,
  runWorker,
  type TestWorker,
  writeFiles,
} from "./helpers.ts"
import {
  CHAT_FILES,
  EMPTY,
  fakeLlm,
  message,
  nextRun,
  send,
  TemplateOffice,
  templateJob,
  waitingAt,
  waitingChat,
} from "../../features/chat/helpers.ts"

setDefaultTimeout(30_000)

/** Keeps the lines of `log` up to and including the first one `match` accepts. */
function cutAfter(log: string, match: (line: string) => boolean): void {
  const lines = fs.readFileSync(log, "utf8").split("\n")
  const at = lines.findIndex(match)
  expect(at).toBeGreaterThanOrEqual(0)
  fs.writeFileSync(log, `${lines.slice(0, at + 1).join("\n")}\n`)
}

/** How yian ends what a reply had done that failed, was cut off, or an Esc stopped. */
const FAILED = "[this turn failed here]"
const CUT = "[this turn was cut off here]"
const STOPPED = "[interrupted by the user]"

/** The START inputs of the run `job` started, read from its log. */
async function startInputs(job: Job): Promise<Record<string, unknown>> {
  const { records } = await foldRunLog(job.log, { codeRoot: job.pin })
  const start = records.find(
    ({ entry, value }) =>
      value !== null && entry.envelope.record instanceof PoolCommitRecord && entry.envelope.record.key === "__start__",
  )
  return start!.value!.toObject() as Record<string, unknown>
}

/** The seed naming the run `job` started. */
function seedOf(job: Job, cancel = true, hold = false, cut: Seed["cut"] = "keep") {
  return { log: job.log, cancel, hold, cut }
}

/** Cuts the log of `job`'s run as the reply of its turn `n` starts, as its worker's death leaves it. */
function cutInReply(job: Job, n: number): void {
  cutAfter(job.log, (line) => line.includes('"node_started"') && line.includes(`"chat#${n}/reply"`))
}

/** The texts of the user messages in the `index`th model request. */
function userTexts(fake: FakeLLM, index: number): unknown[] {
  return (fake.requests()[index]!.messages as Record<string, unknown>[])
    .filter((m) => m.role === "user")
    .flatMap((m) => apart(m.content))
}

/** A user message's `content` as the texts it was sent from: Yian sends vLLM user messages in a row as one, a blank
 *  line between two texts. */
function apart(content: unknown): unknown[] {
  return typeof content === "string" ? content.split("\n\n") : [content]
}

/** The data of each `history_not_seeded` event `rec` recorded. */
function notSeeded(rec: Recorder): unknown[] {
  return rec.frames
    .filter((frame) => frame.type === "event" && frame.name === "history_not_seeded")
    .map((frame) => frame.data)
}

/** The `steer` steps the run log of `job` records. */
function steerSteps(job: Job): Record<string, unknown>[] {
  return fs
    .readFileSync(job.log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; payload: { step?: Record<string, unknown> } })
    .filter((record) => record.kind === "node_step" && record.payload.step?.kind === "steer")
    .map((record) => record.payload.step!)
}

/** A pin holding the template chat flow and the worker tests' CODED flow beside its helper file. */
function codedPin(): { pin: string; runs: string } {
  const root = tempDir()
  const pin = writeFiles(path.join(root, "pin"), {
    ...CHAT_FILES,
    "flows/coded.yaml": CODED,
    "flows/helpers.ts": CODED_HELPERS,
  })
  return { pin, runs: path.join(root, "runs") }
}

test("the seeded summary reaches the fresh runs reply, once, before the turns seeded with it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" }, { content: "ok" })
  const first = new TemplateOffice()
  const r1 = templateJob("chat", first, { summary: "SUMMARY-7" }, { deliver: [send("n1", "hi")] })
  expect((await run(r1, first, { env: fake.env() })).outcome?.status).toBe("waiting")
  // An empty summary input, so only the seed can bring SUMMARY-7 back.
  const r2 = nextRun(r1, {
    inputs: { ...r1.inputs, summary: "" },
    seed: seedOf(r1),
    deliver: [send("n1", "next")],
  })
  expect((await run(r2, new TemplateOffice(), { env: fake.env() })).outcome?.status).toBe("waiting")
  const [system, ...rest] = fake.requests()[1]!.messages as Record<string, unknown>[]
  expect([system!.role, system]).toEqual(["system", (fake.requests()[0]!.messages as unknown[])[0]])
  expect(rest.map((m) => m.role)).toEqual(["user", "assistant", "user"])
  const [summary, ...texts] = rest.flatMap((m) => apart(m.content))
  expect(summary).toEqual(expect.stringMatching(/: "SUMMARY-7"$/))
  expect(texts).toEqual(["hi", "ok", "next"])
})

test("an orphan turn end is skipped", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" }, { content: "ok" }, { content: "ok" })
  const first = new TemplateOffice()
  const r1 = templateJob("chat", first, {}, { deliver: [send("n1", "one")] })
  expect((await run(r1, first, { env: fake.env() })).outcome?.status).toBe("waiting")
  const second = await run(advanceJob(r1, { deliver: [send("n2", "two")] }), new TemplateOffice(), { env: fake.env() })
  expect(second.outcome?.waits).toMatchObject([{ node: "chat#2/heard" }])
  // A crash right after the second turn's end commit leaves it with no success naming it.
  cutAfter(r1.log, (line) => line.includes('"pool_commit"') && line.includes('"chat#1/__end__"'))
  const r2 = nextRun(r1, { seed: seedOf(r1, false), deliver: [send("n1", "next")] })
  expect((await run(r2, new TemplateOffice(), { env: fake.env() })).outcome?.status).toBe("waiting")
  // The turn never ended: its message is kept, its reply isn't.
  expect(userTexts(fake, 2)).toEqual(["one", "two", "next"])
})

test("a run that finished no turn passes on its own history input", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const first = new TemplateOffice()
  const r1 = templateJob("chat", first, { history: [[message("old words")]] })
  expect((await run(r1, first, { env: fake.env() })).outcome?.waits).toMatchObject([{ node: "chat#0/heard" }])
  // An empty history input, so only the seed can bring the old words back.
  const r2 = nextRun(r1, {
    inputs: { ...r1.inputs, history: [] },
    seed: seedOf(r1),
    deliver: [send("n1", "next")],
  })
  expect((await run(r2, new TemplateOffice(), { env: fake.env() })).outcome?.status).toBe("waiting")
  expect(userTexts(fake, 0)).toEqual(["old words", "next"])
})

test("a trailing empty turn is dropped", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const first = new TemplateOffice()
  const r1 = templateJob("chat", first, {}, { deliver: [send("n1", "hi")] })
  expect((await run(r1, first, { env: fake.env() })).outcome?.status).toBe("waiting")
  const closes = ["messages", "queued"].map((inbox) => ({ id: `close-${inbox}`, op: "close", inbox }) as const)
  const close = advanceJob(r1, { deliver: closes })
  const closed = await run(close, new TemplateOffice(), { env: fake.env() })
  expect(closed.outcome?.status).toBe("succeeded")
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  expect((await run(r2, new TemplateOffice(), { env: fake.env() })).outcome?.status).toBe("waiting")
  expect((await startInputs(r2)).history).toHaveLength(1)
})

test("a history that is not a conversation seeds nothing", async () => {
  const fake = await fakeLlm()
  const unanswered = {
    role: "assistant",
    parts: [{ type: "tool_call", id: "call-1", name: "toolbox_stub", arguments: {} }],
  }
  const first = new TemplateOffice()
  const r1 = templateJob("chat", first, { history: [[unanswered]] })
  expect((await run(r1, first, { env: fake.env() })).outcome?.waits).toMatchObject([{ node: "chat#0/heard" }])
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  const rec = await run(r2, new TemplateOffice(), { env: fake.env() })
  expect(rec.outcome?.status).toBe("waiting")
  expect(notSeeded(rec)).toEqual([{ error_type: "ConversationError" }])
  const inputs = await startInputs(r2)
  expect([inputs.history, inputs.summary]).toEqual([[], ""])
  expect(fake.requests()).toEqual([])
})

test("a replaced run whose code file is gone seeds an empty history", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const where = codedPin()
  const r1 = makeJob(where, "flows/coded.yaml", { inputs: {} })
  expect((await run(r1, new Recorder(), { env: fake.env() })).outcome?.status).toBe("waiting")
  fs.rmSync(path.join(where.pin, "flows", "helpers.ts"))
  const office = new TemplateOffice()
  const r2 = templateJob("chat", office, {}, {
    base: where,
    run_id: "r2",
    seed: seedOf(r1, false),
    deliver: [send("n1", "next")],
  })
  const rec = await run(r2, office, { env: fake.env() })
  expect(notSeeded(rec)).toEqual([{ error_type: "LoadError" }])
  expect((await startInputs(r2)).history).toEqual([])
  expect(rec.outcome?.waits).toMatchObject([{ node: "chat#1/heard" }])
  expect(userTexts(fake, 0)).toEqual(["next"])
})

test("a code root refusal does not seed the history", async () => {
  const fake = await fakeLlm()
  const a = base()
  const r1 = makeJob(a, "flows/coded.yaml", { inputs: {} })
  expect((await run(r1, new Recorder(), { env: fake.env() })).outcome?.status).toBe("waiting")
  // The fresh run's pin is another folder; its runs folder is A's, so r1's log path is unchanged.
  const b = writeFiles(path.join(tempDir(), "pin"), CHAT_FILES)
  const lines = captureStderr()
  const office = new TemplateOffice()
  const r2 = templateJob("chat", office, {}, { base: { pin: b, runs: a.runs }, run_id: "r2", seed: seedOf(r1) })
  const rec = await run(r2, office, { env: fake.env() })
  expect(rec.outcome?.status).toBe("waiting")
  expect(notSeeded(rec)).toEqual([{ error_type: "RangeError" }])
  expect((await startInputs(r2)).history).toEqual([])
  // r1 recorded A as its code root, so the cancel, held to B, is refused too.
  expect(inspectRun(r1.log).status).toBe("waiting")
  expect(lines.filter((line) => line.includes("the replaced run was not cancelled"))).toEqual([
    "opencorp __worker: the replaced run was not cancelled (RangeError)",
  ])
  expect(lines.filter((line) => [a.pin, b, r1.log].some((secret) => line.includes(secret)))).toEqual([])
})

test("a failed fold still moves the unread messages", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  const unread = advanceJob(r1, { advance: false, deliver: [send("m1", "m1")] })
  expect(waitingAt(await run(unread, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  // A recorded setting this yian doesn't know makes the fold refuse the log, so the unread send is read from the raw
  // records.
  const raw = fs.readFileSync(r1.log, "utf8")
  expect(raw).toContain('"defaults":{}')
  fs.writeFileSync(r1.log, raw.replace('"defaults":{}', '"defaults":{"no_such_setting":1}'))
  const r2 = nextRun(r1, { seed: seedOf(r1, false) })
  const rec = await run(r2, new TemplateOffice(), { env: fake.env() })
  expect(rec.outcome?.status).toBe("waiting")
  expect(notSeeded(rec)).toEqual([{ error_type: "DefaultsMismatchError" }])
  expect((await startInputs(r2)).history).toEqual([])
  const texts = userTexts(fake, 0)
  expect(texts.at(-1)).toBe("m1")
  expect(texts.filter((text) => text === "m1")).toHaveLength(1)
})

test("a held seed gives the fresh run what the old one never read only at rest, for the next advance", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  await run(advanceJob(r1, { advance: false, deliver: [send("m1", "m1"), send("m2", "m2")] }), new TemplateOffice(), {
    env: fake.env(),
  })
  const r2 = nextRun(r1, { seed: seedOf(r1, true, true) })
  const rec = new TemplateOffice()
  const { outcome } = await run(r2, rec, { env: fake.env() })
  expect(fake.requests()).toHaveLength(0)
  expect(sentTo(r2)).toEqual(["m1", "m2"])
  expect(rec.frames.filter((frame) => frame.name === MESSAGE_MOVED)).toHaveLength(2)
  // Its turn has something to take, which tells the office that an advance is due.
  expect(outcome).toMatchObject({ status: "waiting", waits: [expect.objectContaining({ settled: true })] })
  await run(advanceJob(r2, { seed: null }), new TemplateOffice(), { env: fake.env() })
  expect(fake.requests()).toHaveLength(1)
  const asked = JSON.stringify(fake.requests()[0]!.messages)
  for (const text of ["m1", "m2"]) expect(asked.split(text)).toHaveLength(2)
})

test.each([
  ["nothing to move", false, false],
  ["a message to move", true, false],
  ["nothing to move, and is held", false, true],
  ["a message to move, and is held", true, true],
])("a fresh run with %s says it has what it carries once its start, and each message, is in its log", async (_, moves, hold) => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  if (moves) await run(advanceJob(r1, { advance: false, deliver: [send("m1", "m1")] }), new TemplateOffice(), { env: fake.env() })
  // Its job's own message goes in after them: until then another fresh run may take its place.
  const own = hold ? [] : [send("m2", "m2")]
  const rec = new TemplateOffice()
  const heard: unknown[] = []
  const { event, deliverReply } = rec
  rec.event = (worker, frame) => void (heard.push(frame.name), event.call(rec, worker, frame))
  rec.deliverReply = (worker, frame) => void (heard.push("reply"), deliverReply.call(rec, worker, frame))
  await run(nextRun(r1, { seed: seedOf(r1, true, hold), deliver: own }), rec, { env: fake.env() })
  const order = heard.filter((name) => name === SEED_GIVEN || name === "reply")
  expect(order).toEqual<unknown[]>([SEED_GIVEN, ...own.map(() => "reply")])
  const said = rec.frames.map((frame) => frame.name).filter((name) => ["RunStarted", MESSAGE_MOVED, SEED_GIVEN].includes(name as string))
  // The moved one's own frame follows the one that says it all is in.
  expect(said.toSorted()).toEqual(["RunStarted", ...(moves ? [MESSAGE_MOVED] : []), SEED_GIVEN].toSorted())
  expect(said[0]).toBe("RunStarted")
})

test.each([
  ["the fresh run's reply at once, ahead of a message that waits for the old run's cancel", true],
  ["the turn of the message before it when no reply is at work", false],
])("an Esc stops %s", async (_, works) => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  const before = advanceJob(r1, { advance: false, deliver: [send("m1", "m1")] })
  if (works) await run(before, new TemplateOffice(), { env: fake.env() })
  // Held, it makes the old run's cancel wait some hundred ms, then fail.
  const lock = lockFile(`${r1.log}.lock`)
  onTestFinished(() => lock.release())
  const rec = new TemplateOffice()
  const heard: unknown[] = []
  const { event, deliverReply } = rec
  rec.event = (worker, frame) => void (heard.push(frame.name), event.call(rec, worker, frame))
  rec.deliverReply = (worker, frame) => void (heard.push(frame.id), deliverReply.call(rec, worker, frame))
  const r2 = nextRun(r1, {
    seed: seedOf(r1),
    deliver: [send("m2", "m2"), { id: "esc", op: "interrupt", inbox: "messages", until: "turn" }],
  })
  await run(r2, rec, { env: fake.env() })
  const order = heard.filter((name) => name === SEED_GIVEN || name === "m2" || name === "esc")
  expect(order).toEqual<unknown[]>(works ? ["esc", SEED_GIVEN, "m2"] : [SEED_GIVEN, "m2", "esc"])
  const next = await run(advanceJob(r2, { seed: null, deliver: [] }), new TemplateOffice(), { env: fake.env() })
  expect(waitingAt(next)).toEqual([`chat#${works ? 2 : 1}/heard`])
  // Each stopped reply ends before its model is asked; that to a message behind it isn't stopped.
  const asked = fake.requests().map((request) => JSON.stringify(request.messages).split("m2").length - 1)
  expect(asked).toEqual(works ? [1] : [])
})

test.each([
  ["yian's note that it failed", [message(FAILED)], "tries"],
  ["the same words from a person", [message(FAILED, "minh")], null],
  ["yian's note that it was cut off", [message(CUT)], null],
  ["yian's mark of an Esc", [message(STOPPED)], null],
  ["no note", [], null],
])("a turn that ends with %s counts as a failed try only by that first one", async (_, end, left_out) => {
  const fake = await fakeLlm()
  fake.script({ error: 500 })
  const history = [[message("rome", "minh"), ...end], [message("go on", "minh"), message(FAILED)]]
  const office = new TemplateOffice()
  const rec = await run(templateJob("chat", office, { history }, { deliver: [send("m1", "and now?")] }), office, { env: fake.env() })
  expect(rec.outcome).toMatchObject({ status: "failed", left_out })
})

test("unread sends of a failed run reach the fresh run once in order", async () => {
  const fake = await fakeLlm()
  onTestFinished(() => fake.release())
  fake.script({ hold: true, error: 400 }, { content: "ok" }, { content: "ok" })
  const r1 = await waitingChat(fake)
  const office = new TemplateOffice()
  const worker = await inProcessWorker(advanceJob(r1, { deliver: [send("s1", "go")] }), office, {
    env: fake.env(),
  })
  await fake.waitForRequests(1, 30_000)
  for (const text of ["q1", "q2"]) {
    expect(await worker.deliver(send(text, text))).toBe(true)
    await waitFor(() => office.replies.some((reply) => reply.id === text), { timeout: 10_000, what: "the send" })
  }
  expect(office.replies.map((reply) => [reply.id, typeof reply.seq])).toEqual([
    ["s1", "number"],
    ["q1", "number"],
    ["q2", "number"],
  ])
  fake.release()
  expect(await worker.wait()).not.toBeNull()
  expect(office.outcome?.status).toBe("failed")
  const second = new TemplateOffice()
  const r2 = nextRun(r1, { seed: seedOf(r1), deliver: [send("n1", "next")] })
  expect((await run(r2, second, { env: fake.env() })).outcome?.status).toBe("waiting")
  // The moved messages go ahead of the job's own delivery.
  const texts = userTexts(fake, 1)
  expect(texts.slice(-3)).toEqual(["q1", "q2", "next"])
  expect(["q1", "q2", "next", "go"].map((text) => texts.filter((t) => t === text).length)).toEqual([1, 1, 1, 0])
  expect(second.replies.map((reply) => reply.id)).toEqual(["n1"])
  // Each moved message is named by its seq in the replaced run and in the fresh one, so the office shows it once.
  const sentAt = (id: string) => office.replies.find((reply) => reply.id === id)!.seq
  const moved = second.frames.filter((frame) => frame.name === MESSAGE_MOVED).map((frame) => frame.data)
  expect(moved).toEqual([
    { run_id: r1.run_id, from: sentAt("q1"), seq: expect.any(Number) },
    { run_id: r1.run_id, from: sentAt("q2"), seq: expect.any(Number) },
  ])
})

test("unread sends of a refused advance reach the fresh run once in order", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  const toolbox = [{ name: "stub", description: "Does something else.", parameters: EMPTY }]
  const refused = advanceJob(r1, {
    groups: { ...r1.groups, toolbox },
    deliver: [send("a", "a"), send("b", "b")],
  })
  const rec = await run(refused, new TemplateOffice(), { env: fake.env() })
  expect(rec.replies.map((reply) => [reply.id, typeof reply.seq])).toEqual([
    ["a", "number"],
    ["b", "number"],
  ])
  expect(rec.outcome).toEqual({ type: "result", status: "not_resumed", run_id: "r1", error_type: "RangeError" })
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  const texts = userTexts(fake, 0)
  expect(texts.slice(-2)).toEqual(["a", "b"])
  expect(["a", "b"].map((text) => texts.filter((t) => t === text).length)).toEqual([1, 1])
})

test("a moved send keeps its key and author, so the same send to the fresh run appends nothing", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  const note = { ...send("m1", "make ended", "shell 1"), key: "terminal:01KAAAAAAAAAAAAAAAAAAAAAAA:1" }
  const unread = advanceJob(r1, { advance: false, deliver: [note] })
  expect(waitingAt(await run(unread, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  // The office sends the note again, as a restart does, beside the moved one.
  const r2 = nextRun(r1, { seed: seedOf(r1), deliver: [{ ...note, id: "n1" }] })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  const sent = fs
    .readFileSync(r2.log, "utf8")
    .split("\n")
    .filter((line) => line.includes('"kind":"pool_commit"') && line.includes('"send_key":'))
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain(`"send_key":"${note.key}"`)
  // The model reads it once, signed by its shell.
  expect(userTexts(fake, 0)).toEqual(['<authored_message author="shell 1">\nmake ended\n</authored_message>'])
})

test("a moved message keeps who sent it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  const by = { kind: "user", name: "minh" } as const
  const sent = { id: "m1", op: "send", inbox: "messages", event: message("hello", "minh"), by } as const
  const unread = advanceJob(r1, { advance: false, deliver: [sent] })
  expect(waitingAt(await run(unread, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  const moved = fs
    .readFileSync(r2.log, "utf8")
    .split("\n")
    .filter((line) => line.includes('"key":"__start__.messages"'))
    .map((line) => (JSON.parse(line) as { payload: { by?: unknown } }).payload.by)
  expect(moved).toEqual([by])
})

test("a send a withdraw took back is not moved", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  const withdraw = { id: "w1", op: "withdraw", inbox: "messages" } as const
  const taken = advanceJob(r1, { advance: false, deliver: [send("a", "taken back"), withdraw, send("b", "kept")] })
  const rec = await run(taken, new TemplateOffice(), { env: fake.env() })
  expect(rec.replies.find((reply) => reply.id === "w1")?.withdrawn).toHaveLength(1)
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  expect(userTexts(fake, 0)).toEqual(["kept"])
})

/** A send to the messages inbox of shell 1's quiet note `text`, an action, as yian sends one of a background call. */
function quiet(id: string, text: string): Delivery {
  const part = { type: "action", tool: "background", summary: text, arguments: { handle: id, tool: "terminal_run" } }
  const event = { role: "user", author: "shell 1 cmd 1", parts: [part] }
  const by = { kind: "tool", name: "terminal_run" } as const
  return { id, op: "send", inbox: "messages", event, key: `background:${id}:cancelled`, by }
}

/** The sends run `job`'s log holds, in order: each one's key, or its text. */
function sentTo(job: Job): string[] {
  return fs
    .readFileSync(job.log, "utf8")
    .split("\n")
    .filter((line) => line.includes('"key":"__start__.'))
    .map((line) => JSON.parse(line) as { payload: { send_key?: string; value: { parts: { text?: string }[] } } })
    .map(({ payload }) => payload.send_key ?? payload.value.parts[0]!.text!)
}

test("a note a turn took without answering is moved with the unread sends, in the order they came, until an answered turn reads it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" }, { content: "ok" })
  const r1 = await waitingChat(fake)
  // Each in a turn of its own that answers nothing, and the last with a person's message still unread.
  for (const id of ["one", "two"]) {
    await run(advanceJob(r1, { deliver: [quiet(id, `${id} was cancelled`)] }), new TemplateOffice(), { env: fake.env() })
  }
  const last = advanceJob(r1, { advance: false, deliver: [send("m1", "go on"), quiet("three", "three was cancelled")] })
  expect(waitingAt(await run(last, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#2/heard"])
  expect(fake.requests()).toHaveLength(0)
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  const moved = new TemplateOffice()
  await run(r2, moved, { env: fake.env() })
  expect(sentTo(r2)).toEqual(["background:one:cancelled", "background:two:cancelled", "go on", "background:three:cancelled"])
  // Those a turn took stay shown where it took them.
  expect(moved.frames.filter((frame) => frame.name === MESSAGE_MOVED)).toHaveLength(2)
  const asked = JSON.stringify(fake.requests()[0]!.messages)
  for (const id of ["one", "two", "three"]) expect(asked.split(`${id} was cancelled`)).toHaveLength(2)
  // Answered, they are the history's: the next fresh run is sent nothing, and its history holds each once.
  const r3 = nextRun(r2, {
    run_id: "r3",
    log: path.join(path.dirname(path.dirname(r2.log)), "r3", "log.jsonl"),
    seed: seedOf(r2),
    deliver: [send("m2", "and now?")],
  })
  await run(r3, new TemplateOffice(), { env: fake.env() })
  expect(sentTo(r3)).toEqual(["and now?"])
  const again = JSON.stringify(fake.requests()[1]!.messages)
  for (const id of ["one", "two", "three"]) expect(again.split(`${id} was cancelled`)).toHaveLength(2)
})

test("what a failed reply's turn took is kept for the next reply, and starts none: a note moves, a message is the history's last", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500 }, { content: "ok" })
  const r1 = await waitingChat(fake)
  await run(advanceJob(r1, { deliver: [quiet("one", "one was cancelled")] }), new TemplateOffice(), { env: fake.env() })
  const said = { ...send("m1", "go there", "minh"), by: { kind: "user", name: "minh" } } as const
  const failed = await run(advanceJob(r1, { deliver: [said] }), new TemplateOffice(), { env: fake.env() })
  expect(failed.outcome?.status).toBe("failed")
  // A reply that failed isn't tried again, whatever the seed asks.
  const r2 = nextRun(r1, { seed: seedOf(r1, true, false, "answer") })
  const rec = await run(r2, new TemplateOffice(), { env: fake.env() })
  expect(rec.outcome?.status).toBe("waiting")
  expect(fake.requests()).toHaveLength(1)
  expect(sentTo(r2)).toEqual(["background:one:cancelled"])
  // The message shows where r1 read it.
  expect(rec.frames.filter((frame) => frame.name === MESSAGE_MOVED)).toEqual([])
  expect((await startInputs(r2)).history).toEqual([
    [expect.objectContaining(message("go there", "minh")), expect.objectContaining(message(FAILED))],
  ])
  await run(advanceJob(r2, { seed: null, deliver: [send("m2", "go on")] }), new TemplateOffice(), { env: fake.env() })
  const asked = JSON.stringify(fake.requests()[1]!.messages)
  for (const text of ["one was cancelled", "go there", "go on"]) expect(asked.split(text)).toHaveLength(2)
  // Answered, it stays where it is.
  const r3 = nextRun(r2, { run_id: "r3", log: path.join(path.dirname(path.dirname(r2.log)), "r3", "log.jsonl"), seed: seedOf(r2) })
  await run(r3, new TemplateOffice(), { env: fake.env() })
  const { history } = (await startInputs(r3)) as { history: { role: string }[][] }
  expect(history.map((turn) => turn.map((m) => m.role))).toEqual([["user", "user"], ["user", "user", "assistant"]])
})

/** A send to the messages inbox of shell 1's end note `text`, signed and keyed as yian sends one. */
function ended(id: string, text: string): Delivery {
  const event = { role: "user", author: "shell 1 cmd 1", parts: [{ type: "text", text }] }
  const by = { kind: "tool", name: "terminal_run" } as const
  return { id, op: "send", inbox: "messages", event, key: `background:${id}:end`, by }
}

test("a loud note moves loud, and quiet while the chat's notes are held or once a failed reply read it", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 400 }, { content: "ok" }, { content: "ok" })
  const r1 = await waitingChat(fake)
  await run(advanceJob(r1, { advance: false, deliver: [ended("one", "one ended")] }), new TemplateOffice(), { env: fake.env() })
  const fresh = (id: string, from: Job, options: Partial<Job> = {}) =>
    nextRun(from, { run_id: id, log: path.join(path.dirname(path.dirname(from.log)), id, "log.jsonl"), seed: seedOf(from, false), ...options })
  // Unread, it starts a turn of the fresh run, which fails; the run after that starts none.
  const r2 = fresh("r2", r1)
  expect((await run(r2, new TemplateOffice(), { env: fake.env() })).outcome?.status).toBe("failed")
  expect(fake.requests()).toHaveLength(1)
  const r3 = fresh("r3", r2)
  expect((await run(r3, new TemplateOffice(), { env: fake.env() })).outcome?.status).toBe("waiting")
  expect(fake.requests()).toHaveLength(1)
  // Its line stays where r2's agent read it.
  expect(sentTo(r3)).toEqual(["background:one:shown"])
  // Held, it starts none either, and the next message's reply reads it once.
  const held = fresh("r4", r1, { hold_notes: true })
  expect((await run(held, new TemplateOffice(), { env: fake.env() })).outcome?.status).toBe("waiting")
  expect(sentTo(held)).toEqual(["background:one:ended"])
  expect(fake.requests()).toHaveLength(1)
  for (const [n, job] of [[1, r3], [2, held]] as const) {
    await run(advanceJob(job, { seed: null, hold_notes: false, deliver: [send("m1", "go on")] }), new TemplateOffice(), { env: fake.env() })
    expect(JSON.stringify(fake.requests()[n]!.messages).split("one ended")).toHaveLength(2)
  }
})

test.each([
  ["a message, whose turn keeps both", true],
  ["nothing else, which no turn keeps", false],
])("an action the last take of an ended chat read with %s: the reopened chat reads it once", async (_, loud) => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  const closed = {
    ...ended("two", ""),
    key: "background:two:closed",
    event: { role: "user", author: "shell 2 cmd 1", parts: [{ type: "action", tool: "background", summary: "two stopped", arguments: {} }] },
  } as Delivery
  const closes = ["messages", "queued"].map((inbox) => ({ id: `close-${inbox}`, op: "close", inbox }) as const)
  const last = advanceJob(r1, { deliver: [...(loud ? [ended("one", "one ended")] : []), closed, ...closes] })
  expect((await run(last, new TemplateOffice(), { env: fake.env() })).outcome?.status).toBe("succeeded")
  const r2 = nextRun(r1, { seed: seedOf(r1, false) })
  expect((await run(r2, new TemplateOffice(), { env: fake.env() })).outcome?.status).toBe("waiting")
  expect(sentTo(r2)).toEqual(loud ? [] : ["background:two:closed"])
  await run(advanceJob(r2, { seed: null, deliver: [send("m1", "go on")] }), new TemplateOffice(), { env: fake.env() })
  expect(fake.requests()).toHaveLength(1)
  const asked = JSON.stringify(fake.requests()[0]!.messages)
  expect([asked.split("one ended").length - 1, asked.split("two stopped").length - 1]).toEqual([loud ? 1 : 0, 1])
})

test("the records tell what a fresh run was to get, in order, and which of it it has, a note loud or quiet", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "cut" }, { content: "first reply" })
  const sent = (id: string, inbox = "messages"): Delivery =>
    ({ id, op: "send", inbox, event: message(id), key: `sent:${id}`, by: { kind: "user", name: "minh" } })
  const r1 = await waitingChat(fake)
  await run(advanceJob(r1, { deliver: [sent("uno")] }), new TemplateOffice(), { env: fake.env() })
  cutInReply(r1, 0)
  const unread = [sent("dos"), ended("one", "one ended"), ended("two", "two ended"), sent("tres", "queued")]
  const sends = advanceJob(r1, { advance: false, deliver: unread })
  const { replies } = await run(sends, new TemplateOffice(), { env: fake.env() })
  const [dos, one, two, tres] = replies.map((reply) => reply.seq as number)
  // The fresh run answered the first and had one note, which moved quiet, as its worker died.
  const r2 = nextRun(r1, { seed: null, deliver: [{ ...sent("uno"), key: "kept:sent:uno" } as Delivery] })
  await run(r2, new TemplateOffice(), { env: fake.env() })
  const quiet = { ...ended("one", "one ended"), key: "background:one:ended" } as Delivery
  const got = await run(advanceJob(r2, { advance: false, deliver: [quiet] }), new TemplateOffice(), { env: fake.env() })
  const due = (cut: "answer" | "keep", without?: number[]) =>
    dueSends(r1.log, { cut, ...(without && { without }) }, r2.log, { maxLineBytes: 1 << 20 })
  const first = due("answer").find(({ key }) => key === "kept:sent:uno")!
  expect([first.from, first.took]).toEqual([null, expect.any(Number)])
  // One that waits in the fresh run's history isn't sent to it.
  expect(due("keep")).toEqual(due("answer").filter((send) => send.key !== first.key))
  expect(due("keep").map(({ key, inbox, from, took }) => [key, inbox, from, took])).toEqual([
    ["sent:dos", "messages", dos!, null],
    ["background:one:end", "messages", one!, got.replies[0]!.seq as number],
    ["background:two:end", "messages", two!, null],
    ["sent:tres", "queued", tres!, null],
  ])
  const times = due("answer").map(({ sent }) => Date.parse(sent))
  expect(times).toEqual([...times].sort((a, b) => a - b))
  // Nor is one its sender took back, whichever inbox it waits in.
  expect(due("keep", [dos!, tres!])).toEqual(due("keep").filter(({ key }) => key!.startsWith("background:")))
  const none = path.join(tempDir(), "log.jsonl")
  expect(() => dueSends(r1.log, { cut: "keep" }, none, { maxLineBytes: 1 << 20 })).toThrow()
})

test("an unread queued send is moved into the fresh run's queue, keeping who sent it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  const by = { kind: "user", name: "minh" } as const
  const later = { id: "q1", op: "send", inbox: "queued", event: message("later"), by } as const
  const unread = advanceJob(r1, { advance: false, deliver: [send("m1", "now"), later] })
  expect(waitingAt(await run(unread, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  const moved = fs
    .readFileSync(r2.log, "utf8")
    .split("\n")
    .filter((line) => line.includes('"key":"__start__.'))
    .map((line) => JSON.parse(line) as { payload: { key: string; by?: unknown } })
    .map(({ payload }) => [payload.key, payload.by ?? null])
  expect(moved).toEqual([["__start__.messages", null], ["__start__.queued", by]])
  expect(userTexts(fake, 0)).toEqual(["now", "later"])
})

test("a person's /model action no turn read is not moved: the fresh run starts on its own model", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const r1 = await waitingChat(fake)
  const action = { type: "action", tool: "/model", arguments: { connection: "office", provider: "vllm", model: "stub-2" } }
  const chose = { id: "m1", op: "send", inbox: "queued", event: { role: "user", author: "minh", parts: [action] } } as const
  const unread = advanceJob(r1, { advance: false, deliver: [chose, send("s1", "now")] })
  expect(waitingAt(await run(unread, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  const moved = fs
    .readFileSync(r2.log, "utf8")
    .split("\n")
    .filter((line) => line.includes('"key":"__start__.'))
    .map((line) => (JSON.parse(line) as { payload: { key: string } }).payload.key)
  expect(moved).toEqual(["__start__.messages"])
  expect(fake.requests().map((request) => request.model)).toEqual(["stub"])
})

test("a send a named withdraw took back is not moved, and one its turn read can't be taken back", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" }, { content: "ok" })
  const r1 = await waitingChat(fake)
  const by = { kind: "user", name: "minh" } as const
  const mine = (id: string, inbox: string, text: string) =>
    ({ id, op: "send", inbox, event: message(text), by }) as const
  const sends = advanceJob(r1, { advance: false, deliver: [mine("a", "messages", "taken"), mine("b", "queued", "kept")] })
  const sent = await run(sends, new TemplateOffice(), { env: fake.env() })
  const [a, b] = sent.replies.map((reply) => reply.seq as number)
  const named = (id: string, inbox: string, seq: number) => ({ id, op: "withdraw", inbox, events: [seq], by }) as const
  // The send is the queue's, so the chat's inbox has no such send.
  const taken = advanceJob(r1, { advance: false, deliver: [named("w1", "messages", a!), named("w2", "messages", b!)] })
  const rec = await run(taken, new TemplateOffice(), { env: fake.env() })
  expect(rec.replies.map((reply) => reply.withdrawn ?? reply.refused)).toEqual([[{ seq: a, value: expect.anything() }],
    "unknown_send"])
  const read = await run(advanceJob(r1, { deliver: [named("w3", "queued", b!)] }), new TemplateOffice(), {
    env: fake.env(),
  })
  // Delivered before the advance, so the take never read it: taken back.
  expect(read.replies[0]!.withdrawn).toEqual([{ seq: b, value: expect.anything() }])
  const again = await run(
    advanceJob(r1, { advance: false, deliver: [mine("c", "queued", "read")] }),
    new TemplateOffice(),
    { env: fake.env() },
  )
  const c = again.replies[0]!.seq as number
  expect(waitingAt(await run(advanceJob(r1), new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  const late = await run(advanceJob(r1, { advance: false, deliver: [named("w4", "queued", c)] }), new TemplateOffice(), {
    env: fake.env(),
  })
  expect(late.replies).toEqual([
    { type: "deliver_reply", id: "w4", seq: null, withdrawn: [], already_read: [c], already_withdrawn: [] },
  ])
  expect(userTexts(fake, 0)).toEqual(["read"])
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  expect(fake.requests().length).toBe(1)
})

test("what a reply did before it failed is kept in the history where it did it, with a send it read as a steer", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Looking.", tool_calls: [{ name: "toolbox_stub" }] }, { error: 500 })
  const r1 = await waitingChat(fake)
  // The tool returns only once the worker has applied the send, so the reply's next model call reads it as a steer.
  class SendDuringTool extends TemplateOffice {
    override async toolCall(worker: TestWorker, group: string, name: string, args: Record<string, unknown>) {
      await worker.deliver(send("q1", "q1"))
      await waitFor(() => this.replies.some((reply) => reply.id === "q1"), { timeout: 10_000, what: "the reply" })
      return await super.toolCall(worker, group, name, args)
    }
  }
  const failed = await run(advanceJob(r1, { deliver: [send("s1", "go")] }), new SendDuringTool(), {
    env: fake.env(),
  })
  expect(failed.outcome?.status).toBe("failed")
  const q1 = failed.replies.find((reply) => reply.id === "q1")!.seq
  expect(steerSteps(r1)).toEqual([{ kind: "steer", inbox: "messages", from: [q1] }])
  expect(fake.requests().length).toBe(2)
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  expect(fake.requests().length).toBe(2)
  expect(sentTo(r2)).toEqual([])
  expect(await startLines(r2)).toEqual([["go", "Looking.", "toolbox_stub()", "= ok", "q1", FAILED]])
  fake.script({ content: "ok" })
  await run(advanceJob(r2, { seed: null, deliver: [send("s2", "go on")] }), new TemplateOffice(), { env: fake.env() })
  const asked = JSON.stringify(fake.requests()[2]!.messages)
  const order = ["Looking.", "q1", FAILED, "go on"].map((text) => asked.indexOf(text))
  expect([order.includes(-1), order]).toEqual([false, order.toSorted((a, b) => a - b)])
  // Answered, the turn stays as it is.
  const r3 = runAfter(r2, "r3", fake)
  await run(r3, new TemplateOffice(), { env: fake.env() })
  expect((await startLines(r3)).map((turn) => turn.at(-1))).toEqual([FAILED, "ok"])
})

/** What a call cut off as it ran reads. */
const UNKNOWN = "= The tool call was interrupted; its outcome is unknown. Check its effect before retrying."
const USE = { tool_calls: [{ name: "toolbox_stub" }] }

/** Each turn of the history the run `job` started with, a line for each text, tool call and result (`= ok`). */
async function startLines(job: Job): Promise<string[][]> {
  type Part = { type: string; text?: string; name?: string; content?: unknown }
  const line = ({ type, text, name, content }: Part) =>
    type === "tool_call" ? `${name}()` : type === "tool_result" ? `= ${content}` : text!
  const { history } = (await startInputs(job)) as { history: { parts: Part[] }[][] }
  return history.map((turn) => turn.flatMap((m) => m.parts.map(line)))
}

/** `job`'s run after each of `texts` is sent to it, one turn each; gives the last run call's recorder. */
async function say(job: Job, fake: FakeLLM, ...texts: string[]): Promise<Recorder> {
  let rec: Recorder | null = null
  for (const text of texts) {
    rec = await run(advanceJob(job, { seed: null, deliver: [send(text, text)] }), new TemplateOffice(), { env: fake.env() })
  }
  return rec!
}

/** Starts the run after `from`, under the id `id`; gives it, and the turns of its history. */
async function follow(from: Job, id: string, fake: FakeLLM, cut: Seed["cut"] = "keep"): Promise<[Job, string[][]]> {
  const job = runAfter(from, id, fake, cut)
  await run(job, new TemplateOffice(), { env: fake.env() })
  return [job, await startLines(job)]
}

/** Cuts the log of `job`'s run as the `n`th round of its tool calls starts. */
function cutInCall(job: Job, n: number): void {
  let seen = 0
  cutAfter(job.log, (line) => line.includes('"calls_started"') && (seen += 1) === n)
}

test("what a reply did before its run was cut off goes to the fresh run, which answers its message again after that, once", async () => {
  const fake = await fakeLlm()
  fake.script(USE, USE, { content: "cut" }, USE, { content: "cut too" })
  const r1 = await waitingChat(fake)
  await say(r1, fake, "go")
  cutInCall(r1, 2)
  const [r2, before] = await follow(r1, "r2", fake, "answer")
  // Only now is the old run cancelled: what it did was read first.
  expect(inspectRun(r1.log).status).toBe("cancelled")
  const did = ["go", "toolbox_stub()", "= ok", "toolbox_stub()", UNKNOWN, CUT]
  expect([before, sentTo(r2)]).toEqual([[did], [expect.stringMatching(/^kept:/)]])
  // The note comes between what was done and the message, so it reads as no second request.
  expect(userTexts(fake, 3)).toEqual(["go", CUT, "go"])
  // Cut off again, it waits for a person, with all that was done.
  cutInCall(r2, 1)
  const [r3, after] = await follow(r2, "r3", fake, "answer")
  expect([after, sentTo(r3)]).toEqual([[did, ["go", "toolbox_stub()", UNKNOWN, CUT]], []])
  expect(fake.requests()).toHaveLength(5)
})

test("what a reply did before an Esc stopped it stays when its run is cut off then, and its message goes to no reply again", async () => {
  const fake = await fakeLlm()
  fake.script(USE, USE, { content: "cut" })
  const r1 = await waitingChat(fake)
  await say(r1, fake, "go")
  cutInCall(r1, 2)
  await interrupt(r1.log, "messages")
  const [r2, turns] = await follow(r1, "r2", fake, "answer")
  const stopped = ["toolbox_stub()", UNKNOWN, STOPPED]
  expect([turns, sentTo(r2)]).toEqual([[["go", "toolbox_stub()", "= ok", ...stopped]], []])
})

test("a reply that did something and failed still counts as failed: what may be why is left out with what it did", async () => {
  const fake = await fakeLlm()
  const fails = (error: number) => [USE, { error }]
  fake.script({ content: "one's" }, ...[503, 429, 503, 503, 400].flatMap(fails))
  const r1 = await waitingChat(fake)
  expect((await say(r1, fake, "one", "two")).outcome?.left_out).toBeNull()
  const [r2, second] = await follow(r1, "r2", fake)
  const [one, two] = [["one", "one's"], ["two", "toolbox_stub()", "= ok", FAILED]]
  expect(second).toEqual([one, two])
  // The office reads it so too, before that run has a turn of its own.
  expect(conversationOf(r2.log)!.turns.map(({ replied }) => replied)).toEqual([true, false])
  expect((await say(r2, fake, "three")).outcome?.left_out).toBeNull()
  const [r3, third] = await follow(r2, "r3", fake)
  expect(third).toEqual([one, two, ["three", "toolbox_stub()", "= ok", FAILED]])
  expect((await say(r3, fake, "four")).outcome?.left_out).toBe("tries")
  const [r4, fourth] = await follow(r3, "r4", fake)
  expect(fourth).toEqual([one])
  expect((await say(r4, fake, "five")).outcome?.left_out).toBeNull()
  const [r5, fifth] = await follow(r4, "r5", fake)
  expect(fifth).toEqual([one, ["five", "toolbox_stub()", "= ok", FAILED]])
  expect((await say(r5, fake, "six")).outcome?.left_out).toBe("fault")
  expect((await follow(r5, "r6", fake))[1]).toEqual([one])
})

test.each([
  ["in a call of its reply", (job: Job) => cutInCall(job, 1), ["toolbox_stub()", UNKNOWN, CUT]],
  ["before its reply started", (job: Job) => cutAfter(job.log, (line) => line.includes('"node_succeeded"') && line.includes('"chat#0/heard"')), []],
])("a turn cut off with its run %s is no failed try, however often: only those that failed count", async (_, cut, did) => {
  const fake = await fakeLlm()
  const fails = [USE, { error: 503 }]
  fake.script(USE, { content: "cut" }, USE, { content: "cut too" }, ...fails, ...fails, ...fails)
  let job = await waitingChat(fake)
  for (const [n, text] of ["a", "b"].entries()) {
    await say(job, fake, text)
    cut(job)
    ;[job] = await follow(job, `cut-${n}`, fake)
  }
  const turns = [["a", ...did], ["b", ...did]]
  expect(await startLines(job)).toEqual(turns)
  for (const text of ["one", "two"]) {
    expect((await say(job, fake, text)).outcome?.left_out).toBeNull()
    ;[job] = await follow(job, text, fake)
  }
  const failed = ["one", "two"].map((text) => [text, "toolbox_stub()", "= ok", FAILED])
  expect(await startLines(job)).toEqual([...turns, ...failed])
  expect((await say(job, fake, "three")).outcome?.left_out).toBe("tries")
})

test.each([
  ["an SOP thread's question", true],
  ["a person's message", false],
] as const)("an SOP thread's result left out with %s kept before says whether a person's message is left out too", async (what, alone) => {
  const fake = await fakeLlm()
  fake.script(USE, { error: 503 }, { error: 400 })
  const r1 = await waitingChat(fake)
  const thread = { id: "t1", name: "report" } as SessionRecord
  const asks = askMessage(thread, { id: "q1", question: "Which one?", options: [] as string[] } as QuestionRecord)
  const by = (name: string) => ({ kind: "run", name }) as const
  const first = alone ? { ...send("q", asks, "report"), key: "ask:q1", by: by("report") } : send("m", "Which one?", "lan")
  await run(advanceJob(r1, { deliver: [first as Delivery] }), new TemplateOffice(), { env: fake.env() })
  const [r2, turns] = await follow(r1, "r2", fake)
  expect(turns).toEqual([[alone ? asks : "Which one?", "toolbox_stub()", "= ok", FAILED]])
  const result = endText({ name: "report", id: "t1", started: "started from here", how: "ended", result: "Done." })
  const end = { ...send("e", result, "report"), key: "sop-end:t1", by: by("report") } as Delivery
  const { outcome } = await run(advanceJob(r2, { seed: null, deliver: [end] }), new TemplateOffice(), { env: fake.env() })
  expect([outcome?.left_out, outcome?.left_out_results]).toEqual(["fault", { threads: ["report"], alone }])
})

test("what a reply to a background call's note did is kept with the note, and starts nothing", async () => {
  const fake = await fakeLlm()
  fake.script(USE, { error: 503 })
  const r1 = await waitingChat(fake)
  await run(advanceJob(r1, { deliver: [ended("one", "one ended")] }), new TemplateOffice(), { env: fake.env() })
  const [r2, turns] = await follow(r1, "r2", fake)
  expect([turns, sentTo(r2)]).toEqual([[["one ended", "toolbox_stub()", "= ok", FAILED]], ["background:one:shown"]])
  expect(fake.requests()).toHaveLength(2)
})

test("a call a failed reply left in the background reads as running where it started, and a note says that it won't report back", async () => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "toolbox_slow" }] }, { error: 503 })
  const slow: OfficeTool = {
    description: "Takes a while.",
    parameters: EMPTY,
    resumable: true,
    background: { wait: 0, max_wait: 60, time_limit: null },
    onYield: () => ({ label: "slow", text: "under way" }),
    call: (_args, { signal } = {}) =>
      new Promise((resolve) => signal?.addEventListener("abort", () => resolve("stopped"), { once: true })),
  }
  const office = () => new TemplateOffice("chat", { toolbox: { slow } })
  const first = office()
  const r1 = templateJob("chat", first)
  await run(r1, first, { env: fake.env() })
  await run(advanceJob(r1, { deliver: [send("s1", "go")] }), office(), { env: fake.env() })
  const r2 = runAfter(r1, "r2", fake)
  await run(r2, office(), { env: fake.env() })
  expect(await startLines(r2)).toEqual([["go", "toolbox_slow()", expect.stringContaining("under way"), FAILED]])
  expect(sentTo(r2)).toEqual([expect.stringMatching(/^background:.+:stopped$/)])
})

/** A chat on its own copy of the template's flow, changed by `edit`, waiting for its first message. */
async function ownChat(fake: FakeLLM, edit: (chat: string) => string): Promise<Job> {
  const root = tempDir()
  const pin = writeFiles(path.join(root, "pin"), {
    ...CHAT_FILES,
    "shared/flows/chat.yaml": edit(CHAT_FILES["shared/flows/chat.yaml"]),
  })
  const job = templateJob("chat", new TemplateOffice(), {}, { base: { pin, runs: path.join(root, "runs") } })
  expect(waitingAt(await run(job, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  return job
}

/** What follows the last node of the template's turn. */
const TURN_ENDS = "    # A LOOP body maps its carried record"

/** A CODE node `name` that runs `code` once `after` has its value, as a turn's flow writes it. */
function codeNode(name: string, after: string, code: string): string {
  return `      ${name}:
        kind: code
        input: {after: "\${${after}}"}
        output: !Optional(str)
        code: ${code}
`
}

test.each([
  ["was cut off", "answer"],
  ["was cut off", "drop"],
  ["failed", "keep"],
] as const)("a reply that finished before its run %s is in the history whole, and its message goes to no reply again [%s]", async (how, cut) => {
  const fake = await fakeLlm()
  fake.script(USE, { content: "Done." })
  const r1 = how === "was cut off"
    ? await waitingChat(fake)
    : await ownChat(fake, (chat) =>
      chat.replace(TURN_ENDS, () => codeNode("check", "reply.output", 'throw new Error("boom")') + TURN_ENDS)
        // The turn ends only after it.
        .replace("closed: ${heard.output.closed}", () => "closed: ${heard.output.closed or check.output == 'x'}"))
  const { outcome } = await say(r1, fake, "go")
  expect(outcome?.status).toBe(how === "was cut off" ? "waiting" : "failed")
  if (how === "was cut off") cutAfter(r1.log, (line) => line.includes('"node_succeeded"') && line.includes('"chat#0/reply"'))
  const [r2, turns] = await follow(r1, "r2", fake, cut)
  expect([turns, sentTo(r2)]).toEqual([[["go", "toolbox_stub()", "= ok", "Done."]], []])
  expect(dueSends(r1.log, { cut }, r2.log, { maxLineBytes: 1 << 20 })).toEqual([])
  expect(fake.requests()).toHaveLength(2)
})

test("a turn whose summary of the older ones fails keeps its message, and nothing the summarizer did, and is a failed try", async () => {
  const fake = await fakeLlm()
  const fails = { match: "You keep a running summary", error: 503 }
  fake.script(USE, { content: "Done." }, fails, fails, fails)
  const said = ["a", "b", "c", "d"].map((name) => [message(name.repeat(7000)), { role: "assistant", parts: [{ type: "text", text: name }] }])
  const r1 = await waitingChat(fake, "chat", { history: said })
  const go = "go".repeat(4000)
  const lines = captureStderr()
  const { outcome } = await say(r1, fake, go, "and now?")
  expect((outcome?.failure as { node_id: string }).node_id).toContain("/context/compacted/")
  const [r2, turns] = await follow(r1, "r2", fake)
  expect(turns.slice(4)).toEqual([[go, "toolbox_stub()", "= ok", "Done."], ["and now?", FAILED]])
  expect([sentTo(r2), lines.filter((line) => line.startsWith("opencorp"))]).toEqual([[], []])
  expect((await say(r2, fake, "go on")).outcome?.left_out).toBeNull()
  const [r3] = await follow(r2, "r3", fake)
  expect((await say(r3, fake, "go on")).outcome?.left_out).toBe("tries")
})

test.each([
  ["as it started", "keep", "RangeError"],
  ["as it started", "answer", "RangeError"],
  ["once it finished", "keep", "TypeError"],
] as const)("a reply cut off %s whose steps can't be read keeps its message all the same [%s]", async (when, cut, why) => {
  const fake = await fakeLlm()
  // A person's own flow whose reply is no agent.
  const r1 = await ownChat(fake, (chat) => {
    const reply = chat.slice(chat.indexOf("      reply:\n        kind: agent"), chat.indexOf(TURN_ENDS))
    return chat.replace(reply, () => codeNode("reply", "context.output.summary", 'return "Done."'))
      // The turn still ends only after its reply.
      .replace("(reply.new_messages :- [])", "([] if reply.output == '' else [])")
  })
  await say(r1, fake, "go")
  if (when === "as it started") cutInReply(r1, 0)
  else cutAfter(r1.log, (line) => line.includes('"node_succeeded"') && line.includes('"chat#0/reply"'))
  const lines = captureStderr()
  const [r2, turns] = await follow(r1, "r2", fake, cut)
  expect([turns, sentTo(r2)]).toEqual(cut === "keep" ? [[["go"]], []] : [[], [expect.stringMatching(/^kept:/)]])
  expect(lines.filter((line) => line.startsWith("opencorp"))).toEqual([
    `opencorp __worker: what a cut-off reply did was not seeded (${why})`,
  ])
})

test("the messages of a reply cut off with a run that can't go on are answered by the fresh run, at most once", async () => {
  const fake = await fakeLlm()
  fake.script(...["one's", "cut", "cut again", "four's"].map((content) => ({ content })))
  const fresh = (id: string, from: Job, deliver: Delivery[]) =>
    nextRun(from, {
      run_id: id,
      log: path.join(path.dirname(path.dirname(from.log)), id, "log.jsonl"),
      seed: seedOf(from, true, false, "answer"),
      deliver,
    })
  const history = async (job: Job) =>
    ((await startInputs(job)).history as { parts: { text: string }[] }[][]).map((turn) => turn.map((m) => m.parts[0]!.text))
  const r1 = await waitingChat(fake)
  await run(advanceJob(r1, { deliver: [send("s1", "one")] }), new TemplateOffice(), { env: fake.env() })
  const by = { kind: "user", name: "minh" } as const
  const two = { id: "s2", op: "send", inbox: "messages", event: message("two", "minh"), key: "sent:s2", by } as const
  const three = { id: "s3", op: "send", inbox: "queued", event: message("three"), by } as const
  await run(advanceJob(r1, { deliver: [two, three] }), new TemplateOffice(), { env: fake.env() })
  cutInReply(r1, 1)
  const r2 = fresh("r2", r1, [send("s4", "four")])
  const rec = await run(r2, new TemplateOffice(), { env: fake.env() })
  expect(waitingAt(rec)).toEqual(["chat#1/heard"])
  expect(await history(r2)).toEqual([["one", "one's"]])
  const asked = JSON.stringify(fake.requests()[2]!.messages)
  expect(["two", "three", "four"].map((text) => asked.split(text).length)).toEqual([2, 2, 2])
  expect(asked.indexOf("two") < asked.indexOf("three") && asked.indexOf("three") < asked.indexOf("four")).toBe(true)
  // Each goes to the inbox it was sent to, by its sender, under a key that says the chat shows it already.
  const sends = fs.readFileSync(r2.log, "utf8").split("\n").filter((line) => line.includes('"key":"__start__.'))
  const records = sends.map((line) => (JSON.parse(line) as { payload: Record<string, unknown> }).payload)
  expect(records.map(({ key, send_key, by }) => [key, send_key, by]).slice(0, 2)).toEqual([
    ["__start__.messages", "kept:sent:s2", by],
    ["__start__.queued", expect.stringMatching(/^kept:\d+$/), by],
  ])
  expect(rec.frames.filter((frame) => frame.name === MESSAGE_MOVED)).toEqual([])
  // Cut off again, only the new one is tried again: the others stay in the history.
  cutInReply(r2, 0)
  const r3 = fresh("r3", r2, [])
  expect(waitingAt(await run(r3, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  expect(await history(r3)).toEqual([["one", "one's"], ["two", "three", CUT]])
  expect(sentTo(r3)).toEqual([expect.stringMatching(/^kept:\d+$/)])
  expect(fake.requests()).toHaveLength(4)
})

test("a message cut off again before its reply started is answered by the next fresh run when asked to, once", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "never read" }, { content: "nor this" }, { content: "two's" })
  const r1 = await waitingChat(fake)
  await run(advanceJob(r1, { deliver: [send("s1", "two")] }), new TemplateOffice(), { env: fake.env() })
  cutInReply(r1, 0)
  const r2 = runAfter(r1, "r2", fake, "again")
  await run(r2, new TemplateOffice(), { env: fake.env() })
  cutInReply(r2, 0)
  const r3 = runAfter(r2, "r3", fake, "again")
  const rec = await run(r3, new TemplateOffice(), { env: fake.env() })
  expect(waitingAt(rec)).toEqual(["chat#1/heard"])
  expect([await startHistory(r3, fake), sentTo(r2), sentTo(r3)]).toEqual([[], ...[sentTo(r2), sentTo(r2)]])
  expect(sentTo(r3)).toEqual([expect.stringMatching(/^kept:(?!kept:)/)])
  expect(userTexts(fake, 2)).toEqual(["two"])
  expect(rec.frames.filter((frame) => frame.name === MESSAGE_MOVED)).toEqual([])
})

test.each(["answer", "again"] as const)("a turn that Esc stopped is kept in the history when its run is cut off, whatever `%s` asks, and one after it is answered", async (cut) => {
  const fake = await fakeLlm()
  fake.script({ content: "never read" }, { content: "nor this" }, { content: "nor that" }, { content: "tres's" })
  const r1 = await waitingChat(fake)
  await run(advanceJob(r1, { deliver: [send("s1", "uno")] }), new TemplateOffice(), { env: fake.env() })
  cutInReply(r1, 0)
  await interrupt(r1.log, "messages")
  const r2 = runAfter(r1, "r2", fake, cut)
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  expect([await startHistory(r2, fake), sentTo(r2)]).toEqual([[["uno", STOPPED]], []])
  // Cut off in the turn after the one that Esc stopped.
  const say = (id: string, text: string) =>
    run(advanceJob(r2, { seed: null, deliver: [send(id, text)] }), new TemplateOffice(), { env: fake.env() })
  await say("s2", "dos")
  cutInReply(r2, 0)
  await interrupt(r2.log, "messages")
  await say("s3", "tres")
  cutInReply(r2, 1)
  const r3 = runAfter(r2, "r3", fake, cut)
  expect(waitingAt(await run(r3, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  expect(sentTo(r3)).toEqual([expect.stringMatching(/^kept:/)])
  const asked = JSON.stringify(fake.requests()[3]!.messages)
  expect(["uno", "dos", "tres"].map((text) => asked.split(text).length)).toEqual([2, 2, 2])
})

test.each([
  ["just after a waiting turn got its message", "waiting", true],
  ["just after a turn took its message at once", "taken", true],
  ["just before a turn takes its message", "before", false],
] as const)("an Esc that lands %s stops that turn or not, as yian does, though the run is cut off before its reply starts", async (_, when, stops) => {
  const fake = await fakeLlm()
  fake.script(...["uno's", "dos's", "dos's", "dos's"].map((content) => ({ content })))
  const r1 = await waitingChat(fake)
  const go = (over: Partial<Job> = {}) => run(advanceJob(r1, over), new TemplateOffice(), { env: fake.env() })
  const options = { env: (name: string) => fake.env()[name], codeRoot: r1.pin }
  const says = (text: string) => ({ role: "user", author: "lan", parts: [{ type: "text", text }] })
  const n = when === "waiting" ? 0 : 1
  if (when === "waiting") await go({ advance: false, deliver: [send("s1", "dos")] })
  else {
    await go({ deliver: [send("s1", "uno")] })
    cutAfter(r1.log, (line) => line.includes('"node_succeeded"') && line.includes('"chat#0/reply"'))
    await sendTo(r1.log, "messages", says("dos"), { ...options, key: "s2" })
  }
  if (when === "taken") {
    await go()
    cutAfter(r1.log, (line) => line.includes('"pool_commit"') && line.includes('"chat#1/heard"'))
  }
  const { seq } = await interrupt(r1.log, "messages", options)
  expect(seq).not.toBeNull()
  let asked = fake.requests().length
  const asks = () => fake.requests().length - asked
  await go()
  expect(asks()).toBe(stops ? 0 : 1)
  cutAfter(r1.log, (line) => line.includes('"node_succeeded"') && line.includes(`"chat#${n}/heard"`))
  asked = fake.requests().length
  const r2 = runAfter(r1, "r2", fake, "answer")
  await run(r2, new TemplateOffice(), { env: fake.env() })
  expect([(await startHistory(r2, fake)).flat().includes("dos"), sentTo(r2).length]).toEqual([stops, stops ? 0 : 1])
  expect(asks()).toBe(stops ? 0 : 1)
})

/** The run after `from`, under the id `id`, seeded from it. */
function runAfter(from: Job, id: string, fake: FakeLLM, cut: Seed["cut"] = "keep"): Job {
  const log = path.join(path.dirname(path.dirname(from.log)), id, "log.jsonl")
  return nextRun(from, { run_id: id, log, seed: seedOf(from, true, false, cut) })
}

/** The texts of each turn of the history the run `job` started with. */
async function startHistory(job: Job, fake: FakeLLM): Promise<string[][]> {
  const { history } = (await startInputs(job)) as { history: { parts: { text: string }[] }[][] }
  return history.map((turn) => turn.map((m) => m.parts[0]!.text))
}

test.each([
  ["provider.auth", { error: 401 }, true],
  ["provider.rate_limit", { error: 429 }, true],
  ["provider.quota", { error: 402 }, true],
  ["provider.unavailable", { error: 503 }, true],
  ["node.execute", { error: 400 }, false],
  ["provider.context_length", { error: 400, error_message: "This model's maximum context length is 8 tokens" }, false],
] as const)("a reply that fails with %s: its message is kept only when it can't be why", async (code, reply, kept) => {
  const fake = await fakeLlm()
  fake.script({ content: "one's" }, reply)
  const r1 = await waitingChat(fake)
  for (const text of ["one", "two"]) {
    await run(advanceJob(r1, { deliver: [send(text, text)] }), new TemplateOffice(), { env: fake.env() })
  }
  expect(inspectRun(r1.log).failure?.code).toBe(code)
  // Whatever the seed asks, the log decides.
  const r2 = runAfter(r1, "r2", fake, "answer")
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  expect(await startHistory(r2, fake)).toEqual([["one", "one's"], ...(kept ? [["two", FAILED]] : [])])
  expect([sentTo(r2), fake.requests().length]).toEqual([[], 2])
})

test("a failure its messages may have caused leaves out all that no reply has answered, also what was kept before", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one's" }, { error: 503 }, { error: 429 }, { error: 400 }, { content: "five's" }, { error: 400 })
  const say = (job: Job, text: string) =>
    run(advanceJob(job, { seed: null, deliver: [send(text, text)] }), new TemplateOffice(), { env: fake.env() })
  const after = async (job: Job, id: string) => {
    const next = runAfter(job, id, fake)
    await run(next, new TemplateOffice(), { env: fake.env() })
    return next
  }
  const r1 = await waitingChat(fake)
  await say(r1, "one")
  await say(r1, "two")
  const r2 = await after(r1, "r2")
  await say(r2, "three")
  const r3 = await after(r2, "r3")
  expect(await startHistory(r3, fake)).toEqual([["one", "one's"], ["two", FAILED], ["three", FAILED]])
  await say(r3, "four")
  const r4 = await after(r3, "r4")
  expect(await startHistory(r4, fake)).toEqual([["one", "one's"]])
  await say(r4, "five")
  await say(r4, "six")
  const r5 = await after(r4, "r5")
  expect(await startHistory(r5, fake)).toEqual([["one", "one's"], ["five", "five's"]])
})

test("the messages of a reply whose worker kept stopping are left out, as the seed says", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "one's" }, { content: "cut" })
  const r1 = await waitingChat(fake)
  for (const text of ["one", "two"]) {
    await run(advanceJob(r1, { deliver: [send(text, text)] }), new TemplateOffice(), { env: fake.env() })
  }
  cutInReply(r1, 1)
  const r2 = runAfter(r1, "r2", fake, "drop")
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
  expect([await startHistory(r2, fake), sentTo(r2)]).toEqual([[["one", "one's"]], []])
})

test("an orphan take leaves its messages unread", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" }, { content: "ok" })
  const r1 = await waitingChat(fake)
  const answered = await run(advanceJob(r1, { deliver: [send("s1", "x")] }), new TemplateOffice(), { env: fake.env() })
  expect(waitingAt(answered)).toEqual(["chat#1/heard"])
  // A crash right after the first take's commit leaves it with no success naming it. The log writes a take commit's
  // inbox, events and closed flag beside its key.
  cutAfter(r1.log, (line) => {
    if (line === "") return false
    const record = JSON.parse(line) as { kind: string; payload: Record<string, unknown> }
    const { key, events } = record.payload
    return record.kind === "pool_commit" && key === "chat#0/heard" && Array.isArray(events)
  })
  const r2 = nextRun(r1, { seed: seedOf(r1, false) })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  const texts = userTexts(fake, 1)
  expect(texts.at(-1)).toBe("x")
  expect(texts.filter((text) => text === "x")).toHaveLength(1)
  expect((await startInputs(r2)).history).toEqual([])
})

test("the replaced run is cancelled", async () => {
  const fake = await fakeLlm()
  for (const cancel of [true, false]) {
    const r1 = await waitingChat(fake)
    const r2 = nextRun(r1, { seed: seedOf(r1, cancel) })
    expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#0/heard"])
    expect(inspectRun(r1.log).status).toBe(cancel ? "cancelled" : "waiting")
  }
})

test("a refused cancel leaves the fresh run unharmed", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const where = codedPin()
  // r1 runs in a worker process, as the office runs it, so this process has no live run of r1's to reuse.
  const r1 = makeJob(where, "flows/coded.yaml", { inputs: {} })
  const sessionDir = path.join(tempDir(), "sessions", "s1")
  const first = await runWorker(makeRegistry(), r1, new Recorder(), sessionDir, { env: fake.env() })
  expect(first.outcome?.status).toBe("waiting")
  const lines = captureStderr()
  const office = new TemplateOffice()
  // r2 runs on another pin: yian refuses a cancel under a code root that isn't the one r1 recorded.
  const r2 = templateJob("chat", office, {}, {
    base: { pin: codedPin().pin, runs: where.runs },
    run_id: "r2",
    seed: seedOf(r1),
    deliver: [send("n1", "hello")],
  })
  expect(waitingAt(await run(r2, office, { env: fake.env() }))).toEqual(["chat#1/heard"])
  expect(userTexts(fake, 0)).toEqual(["hello"])
  expect(inspectRun(r1.log).status).toBe("waiting")
  expect(lines.filter((line) => line.includes("the replaced run was not cancelled"))).toEqual([
    "opencorp __worker: the replaced run was not cancelled (RangeError)",
  ])
  expect(lines.filter((line) => line.includes(where.pin) || line.includes(r1.log))).toEqual([])
})

test("moved messages that cannot be delivered are dropped quietly", async () => {
  const fake = await fakeLlm()
  const r1 = await waitingChat(fake)
  const unread = advanceJob(r1, { advance: false, deliver: [send("m1", "m1-words")] })
  const delivered = await run(unread, new TemplateOffice(), { env: fake.env() })
  expect(waitingAt(delivered)).toEqual(["chat#0/heard"])
  const lines = captureStderr()
  const rec = new TemplateOffice()
  // An input the flow doesn't declare makes runFlow throw before RunStarted.
  const r2 = nextRun(r1, { inputs: { ...r1.inputs, nope: 1 }, seed: seedOf(r1, false) })
  await run(r2, rec, { env: fake.env() })
  expect(rec.outcome?.type).toBe("error")
  expect(rec.replies.filter((reply) => reply.id === "moved-0")).toEqual([])
  const from = delivered.replies.find((reply) => reply.id === "m1")!.seq
  const events = rec.frames.filter((frame) => frame.name === MESSAGE_MOVED).map((frame) => frame.data)
  expect(events).toEqual([{ run_id: r1.run_id, from, seq: null }])
  const moved = lines.filter((line) => line.includes("moved message"))
  expect(moved).toEqual(["opencorp __worker: a moved message was not delivered (not_started)"])
  expect(lines.filter((line) => line.includes("m1-words"))).toEqual([])
  expect(fake.requests()).toEqual([])
})

test("a carried history over the frame limit goes as a stubbed NodeExpanded and the next turn runs", async () => {
  const stderr = captureStderr()
  const fake = await fakeLlm()
  const big = `${"w".repeat(1023)} `.repeat(100)
  fake.script({ content: big }, { content: "ok" })
  const first = new TemplateOffice()
  const r1 = templateJob("chat", first, {}, { deliver: [send("s1", "hi")], keep: false })
  const w1 = await inProcessWorker(r1, first, { env: fake.env(), maxFrame: 96 * 1024 })
  await w1.wait()
  expect(first.outcome?.status).toBe("waiting")
  const expanded = first.frames
    .filter((frame) => frame.name === "NodeExpanded")
    .map((frame) => frame.data as { node_id: string; grow: { seed: unknown } })
    .filter((data) => /^chat~\d+$/.test(data.node_id))
  expect(expanded.length).toBeGreaterThan(0)
  expect(expanded.at(-1)!.grow.seed).toBeNull()
  // The reply still names its node, so the office counts the turn.
  const reply = first.frames.find(
    (frame) => frame.name === "NodeSucceeded" && (frame.data as Frame).node_id === "chat#0/reply",
  )
  expect(reply?.data).toMatchObject({ output: null })
  const second = new TemplateOffice()
  const w2 = await inProcessWorker(advanceJob(r1, { deliver: [send("s2", "again")] }), second, {
    env: fake.env(),
    maxFrame: 96 * 1024,
  })
  await w2.wait()
  expect(second.outcome?.status).toBe("waiting")
  expect(stderr).toContain("opencorp __worker: a NodeExpanded event frame went without its values")
  expect(stderr.join("\n")).not.toContain("wwww")
  // Yian kept the history though its event went as a stub.
  const texts = (fake.requests().at(-1)!.messages as Record<string, unknown>[]).map((m) => JSON.stringify(m.content))
  expect(texts.some((text) => text.includes("wwww"))).toBe(true)
})

/** A checked 1x1 PNG and a 1x1 GIF, as base64. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

/** A send of `text` with the image `data` (of `mime`), inline, to the messages inbox. */
const withImage = (id: string, text: string, mime: string, data: string) =>
  ({
    id,
    op: "send",
    inbox: "messages",
    event: { role: "user", parts: [{ type: "text", text }, { type: "media", mime, data, name: null }] },
  }) as const

/** The data URL of each image the `index`th model request holds, in order. */
function imageUrls(fake: FakeLLM, index: number): string[] {
  return (fake.requests()[index]!.messages as { content: unknown }[]).flatMap((m) =>
    Array.isArray(m.content)
      ? (m.content as { type: string; image_url?: { url: string } }[])
          .filter((part) => part.type === "image_url")
          .map((part) => part.image_url!.url)
      : [],
  )
}

test("a fresh run reads the replaced run's images: those of its history and of its unread messages", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" }, { content: "ok" })
  const sees = { provider: "vllm", model: "gpt-4o" }
  const first = new TemplateOffice()
  const r1 = templateJob("chat", first, {}, { llm_config: sees, deliver: [withImage("s1", "one", "image/png", PNG)] })
  expect((await run(r1, first, { env: fake.env() })).outcome?.status).toBe("waiting")
  const unread = advanceJob(r1, { advance: false, deliver: [withImage("s2", "two", "image/gif", GIF)] })
  expect(waitingAt(await run(unread, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  const r2 = nextRun(r1, { seed: seedOf(r1) })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  expect(imageUrls(fake, 1)).toEqual([`data:image/png;base64,${PNG}`, `data:image/gif;base64,${GIF}`])
})

test("a fresh run whose history holds an image whose file is gone starts, and its model reads a note in its place", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" }, { content: "ok" })
  const sees = { provider: "vllm", model: "gpt-4o" }
  const first = new TemplateOffice()
  const r1 = templateJob("chat", first, {}, { llm_config: sees, deliver: [withImage("s1", "one", "image/png", PNG)] })
  expect((await run(r1, first, { env: fake.env() })).outcome?.status).toBe("waiting")
  const media = path.join(path.dirname(r1.log), "media")
  for (const name of fs.readdirSync(media)) fs.rmSync(path.join(media, name))
  const lines = captureStderr()
  const r2 = nextRun(r1, { seed: seedOf(r1), deliver: [send("s2", "two")] })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  expect(imageUrls(fake, 1)).toEqual([])
  expect(JSON.stringify(fake.requests()[1]!.messages)).toContain("[image unavailable: its file is gone]")
  expect(lines.filter((line) => line.includes("history image"))).toHaveLength(1)
})

test("a job's send of another run's image is copied in before the run starts, and its turn reads it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" }, { content: "ok" })
  const sees = { provider: "vllm", model: "gpt-4o" }
  const first = new TemplateOffice()
  const r1 = templateJob("chat", first, {}, { llm_config: sees, deliver: [withImage("s1", "one", "image/png", PNG)] })
  expect((await run(r1, first, { env: fake.env() })).outcome?.status).toBe("waiting")
  const file = first.replies[0]!.files as { uri: string }[]
  const held = { type: "media", mime: "image/png", file: { uri: file[0]!.uri, mime: "image/png", name: null } }
  const again = { id: "a1", op: "send", inbox: "messages", event: { role: "user", parts: [held] }, from: r1.log } as const
  const r2 = nextRun(r1, { deliver: [again] })
  expect(waitingAt(await run(r2, new TemplateOffice(), { env: fake.env() }))).toEqual(["chat#1/heard"])
  expect(imageUrls(fake, 1)).toEqual([`data:image/png;base64,${PNG}`])
})
