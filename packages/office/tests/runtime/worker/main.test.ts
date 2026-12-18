/** The worker's frame loop: the start frame, closing frames, deliveries after the last frame, the linger, and how a run
 *  ends: waiting, stopped, orphaned or refused. */
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import {
  inspectRun,
  iterRunRecords,
  type LiveFrame,
  type LiveSnapshot,
  LiveView,
  type RunLogEntry,
} from "@ngocbh/yian/run"
import { expect, setDefaultTimeout, test } from "bun:test"
import { OFFICE } from "@opencorp/protocol"
import {
  ApiKeyCredentials,
  ConnectionFault,
  ConnectionUnavailable,
  type ConnectionUnavailableReason,
} from "@ngocbh/yian/llm_clients"
import { LLM_CONFIG, savedProvider } from "../../../src/testing/fake_llm.ts"
import { type Channel, ChannelClosed, type Frame } from "../../../src/runtime/worker/channel.ts"
import { connectionFields, groupSpecs, type Job, type JobInput, STOP_REASON } from "../../../src/runtime/worker/job.ts"
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_ORPHANED,
  eventStubs,
  isOfficeChannel,
  faultFields,
  jobMemory,
  memoryLoginGone,
  otherConnection,
  shownMessage,
  READ_KEYS,
  report,
  serve,
} from "../../../src/runtime/worker/main.ts"
import { type AskRequest, type OfficeTool, SIGN_IN_UNUSABLE } from "../../../src/runtime/worker/rpc.ts"
import { fakeLlm, logPrefix, send, TemplateOffice, waitingChat } from "../../features/chat/helpers.ts"
import { captureStderr, shortDir, tempDir, waitFor } from "../../helpers.ts"
import {
  advanceJob,
  agentFlow,
  base,
  channelPair,
  inProcessWorker,
  lastFrame,
  makeJob,
  NO_CHECKS,
  officeEnd,
  Recorder,
  run,
  spawnWorker,
  startWorker,
  type TestWorker,
  type WorkerOut,
  writeFiles,
} from "./helpers.ts"

setDefaultTimeout(30_000)

const STOPPED = `Error: ${STOP_REASON}`

const shout: OfficeTool = {
  description: "Return text in capitals.",
  parameters: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
  call: ({ text }) => String(text).toUpperCase(),
}

/** A recorder whose questions are never answered. */
class Unanswered extends Recorder {
  override askUser(_worker: TestWorker, request: AskRequest): unknown {
    this.asked.push(request)
    return new Promise(() => {})
  }
}

/** Each line of the run log `log` without its newline, by seq. */
function logLines(log: string): string[] {
  const bytes = fs.readFileSync(log)
  const lines: string[] = []
  for (const entry of iterRunRecords(log, { payloads: false })) {
    lines[entry.seq] = bytes.subarray(entry.offset, entry.end - 1).toString("utf8")
  }
  return lines
}

/** Whether the run-log entry `entry` is a model call's step. */
function isModelCall(entry: RunLogEntry): boolean {
  return (
    entry.kind === "node_step" &&
    (entry.envelope.record as unknown as { step: { kind: string } }).step.kind === "model_call"
  )
}

/** The snapshot of the follow frame `frame`; fails unless it is one. */
function snapshotOf(frame: Frame | undefined): LiveSnapshot {
  expect(frame?.type).toBe("snapshot")
  return frame!.snapshot as LiveSnapshot
}

/** Checks the live frames `streams` a worker sent against its run's log `log` and returns their first snapshot: a
 *  snapshot comes first; the record frames run from its `last_seq + 1` to the log's last seq, each with the log's
 *  line at its seq, but those of `bare` seqs, which have no line; a view from the log and the snapshot applies every
 *  later frame and ends with no calls. */
function checkLive(streams: Frame[], log: string, { bare = [] }: { bare?: number[] } = {}): LiveSnapshot {
  const snapshot = snapshotOf(streams[0])
  const lines = logLines(log)
  const records = streams.filter((frame) => frame.type === "record")
  expect(records[0]?.seq).toBe(snapshot.last_seq + 1)
  expect(records.map((frame) => frame.seq)).toEqual(
    Array.from({ length: lines.length - snapshot.last_seq - 1 }, (_, i) => snapshot.last_seq + 1 + i),
  )
  for (const frame of records) {
    const seq = frame.seq as number
    if (bare.includes(seq)) expect(frame).toEqual({ type: "record", seq })
    else expect(frame.line).toBe(lines[seq]!)
  }
  replay(log, snapshot, streams.slice(1), lines)
  return snapshot
}

/** Builds a view from the log `log` and `snapshot`, and checks it applies each of `frames` (a record without its line
 *  given the log's, from `lines`) and ends with no calls. */
function replay(log: string, snapshot: LiveSnapshot, frames: Frame[], lines = logLines(log)): void {
  const view = LiveView.from(iterRunRecords(log, { payloads: false }), snapshot)
  for (const frame of frames) {
    const bare = frame.type === "record" && frame.line === undefined
    const whole = bare ? { ...frame, line: lines[frame.seq as number] } : frame
    expect(view.apply(whole as LiveFrame)).toBe(true)
  }
  expect(view.calls()).toEqual([])
}

/** A start frame whose job lacks `run_id`, as with an office and worker of different versions. */
function badStart(): Frame {
  const job: Record<string, unknown> = { ...makeJob(base()) }
  delete job.run_id
  return { type: "start", job }
}

test("a bad start frame is an error that never shows the env", async () => {
  const job: Record<string, unknown> = {
    ...makeJob(base(), "flows/echo.yaml", { llm_config: { ...LLM_CONFIG, api_key: "sk-SECRET" } }),
    env: { OPENAI_API_KEY: "sk-SECRET" },
  }
  delete job.run_id
  const { office } = await startWorker()
  await office.send({ type: "start", job })
  const frame = await office.recv()
  expect(frame.type).toBe("error")
  const message = String(frame.message)
  const traceback = String(frame.traceback)
  expect(message).toContain("run_id")
  expect(message).not.toContain("sk-SECRET")
  expect(traceback).not.toContain("sk-SECRET")
  for (const line of traceback.split("\n")) expect(line).toMatch(/^\s+at /)
})

test("after its last frame a worker answers deliveries until the office closes", async () => {
  const { office, out } = await startWorker()
  await office.send(badStart())
  expect((await office.recv()).type).toBe("error")
  await office.send({ type: "deliver", id: "d1", op: "send", inbox: "steers", event: "too late" })
  expect(await office.recv()).toEqual({ type: "deliver_reply", id: "d1", refused: "not_started" })
  expect(out.code).toBeUndefined()
  office.closeSend()
  await waitFor(() => out.code !== undefined, { timeout: 5000, what: "the worker to return" })
  expect(out.code).toBe(EXIT_FAILED)
})

test("a worker returns only once its last reply is written", async () => {
  const { office, worker } = await channelPair()
  // The reply's write is held, as a slow socket would hold it: the worker exits once `serve` returns, and a write
  // still in flight then is lost.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const send = worker.send.bind(worker)
  worker.send = async (frame) => {
    if (frame.type === "deliver_reply") await held
    return send(frame)
  }
  const out: { code?: number } = {}
  const done = serve(worker, { env: {}, exit: () => {}, handlers: NO_CHECKS }).then((code) => {
    out.code = code
  })
  await office.send(badStart())
  expect((await office.recv()).type).toBe("error")
  await office.send({ type: "deliver", id: "d1", op: "send", inbox: "steers", event: "too late" })
  office.closeSend()
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(out.code).toBeUndefined()
  release()
  expect(await office.recv()).toEqual({ type: "deliver_reply", id: "d1", refused: "not_started" })
  await done
  expect(out.code).toBe(EXIT_FAILED)
})

test("a worker stops waiting for the office after a while", async () => {
  const { office, out } = await startWorker({ linger: 200 })
  await office.send(badStart())
  expect((await office.recv()).type).toBe("error")
  await waitFor(() => out.code !== undefined, { timeout: 2000, what: "the worker to return" })
  expect(out.code).toBe(EXIT_FAILED)
})

test("a result too large to send becomes an error", async () => {
  const { office, worker } = await channelPair({ maxFrame: 2000 })
  const reply = { type: "deliver_reply", id: "d1", seq: 4 }
  const code = await report(worker, [reply, { type: "result", output: "x".repeat(5000) }], EXIT_OK)
  expect(code).toBe(EXIT_FAILED)
  expect(await office.recv()).toEqual(reply)
  const error = await office.recv()
  expect(error.type).toBe("error")
  expect(String(error.message).startsWith("FrameTooLarge")).toBe(true)
})

test("a worker exits 3 when the office closes before the start frame", async () => {
  const { office, out } = await startWorker()
  office.close()
  await waitFor(() => out.code !== undefined, { timeout: 5000, what: "the worker to return" })
  expect(out.code).toBe(EXIT_ORPHANED)
  expect(out.exit).toBeUndefined()
})

test("a frame other than start is an error", async () => {
  const { office } = await startWorker()
  await office.send({ type: "deliver", id: "d1", op: "send", inbox: "steers", event: "y" })
  const frame = await office.recv()
  expect(frame.type).toBe("error")
  expect(frame.message).toBe("TypeError: expected a start frame")
})

test("a check job runs the check the worker was given", async () => {
  const job = makeJob(base(), "flows/echo.yaml", { kind: "check" })
  const rec = new Recorder()
  const worker = await inProcessWorker(job, rec, {
    jobHandlers: { ...NO_CHECKS, check: async (j) => "checked " + j.kind },
  })
  await worker.wait()
  expect(rec.outcome).toEqual({ type: "result", problem: "checked check" })
})

test("a classify job runs its handler and sends only its result frame", async () => {
  const job = makeJob(base(), "classify_command.yaml", { kind: "classify", inputs: { command: "make" } })
  const rec = new Recorder()
  const seen: [string, unknown, boolean][] = []
  const worker = await inProcessWorker(job, rec, {
    jobHandlers: {
      ...NO_CHECKS,
      classify: async (j, _env, signal) => {
        seen.push([j.kind, j.inputs.command, signal.aborted])
        const usage = { input_tokens: 3, output_tokens: 4 }
        return { output: { verdict: "run", reason: "builds" }, model: "m", usage }
      },
    },
  })
  expect(await worker.wait()).toBe(EXIT_OK)
  expect(seen).toEqual([["classify", "make", false]])
  expect(rec.order).toEqual(["result"])
  expect(rec.frames).toEqual([])
  expect(rec.streams).toEqual([])
  expect(rec.outcome).toEqual({
    type: "result",
    output: { verdict: "run", reason: "builds" },
    model: "m",
    usage: { input_tokens: 3, output_tokens: 4 },
  })
})

test("a classify job that fails sends what it spent in its error frame, and only a classify job does", async () => {
  const spent = (message: string) =>
    Object.assign(new Error(message), { model: "m", usage: { input_tokens: 5, output_tokens: 6, extra: 1 } })
  const jobHandlers = {
    ...NO_CHECKS,
    check: () => Promise.reject(spent("no check")),
    classify: () => Promise.reject(spent("no verdict")),
  }
  const classify = new Recorder()
  await (await inProcessWorker(makeJob(base(), "c.yaml", { kind: "classify" }), classify, { jobHandlers })).wait()
  expect(classify.outcome).toMatchObject({
    type: "error",
    message: "Error: no verdict",
    model: "m",
    usage: { input_tokens: 5, output_tokens: 6 },
  })
  expect(Object.keys(classify.outcome!.usage as object).sort()).toEqual(["input_tokens", "output_tokens"])
  const check = new Recorder()
  await (await inProcessWorker(makeJob(base(), "c.yaml", { kind: "check" }), check, { jobHandlers })).wait()
  expect(check.outcome).toMatchObject({ type: "error", message: "Error: no check" })
  expect(Object.hasOwn(check.outcome!, "usage")).toBe(false)
  expect(Object.hasOwn(check.outcome!, "model")).toBe(false)
})

test("a waiting run ends normally with its status", async () => {
  const fake = await fakeLlm()
  const where = base()
  const rec = await run(makeJob(where, "flows/nap.yaml", { inputs: {} }), new Recorder(), { env: fake.env() })
  expect(rec.order).toEqual(["result"])
  expect(rec.outcome?.status).toBe("waiting")
  expect(rec.outcome?.waits).toEqual([
    {
      node: "nap",
      call_id: expect.any(String),
      tool: "sleep",
      inbox: null,
      deadline: expect.any(String),
      settled: false,
      held: false,
    },
  ])
  expect(rec.returncode).toBe(EXIT_OK)
  expect(fake.requests()).toEqual([])
})

test("a stop frame stops the run", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "hi", hold: true })
  const job = makeJob(base())
  const rec = new Recorder()
  const worker = await inProcessWorker(job, rec, { env: fake.env() })
  await fake.waitForRequests(1)
  expect(await worker.stop()).toBe(true)
  expect(await worker.wait()).toBe(EXIT_FAILED)
  expect(rec.outcome?.type).toBe("error")
  expect(String(rec.outcome?.message)).toContain(STOPPED)
  expect(inspectRun(job.log).status).toBe("stopped")
  fake.release()
})

test("a stop frame stops a run waiting on a question", async () => {
  const fake = await fakeLlm()
  const job = makeJob(base(), "flows/chat.yaml", { inputs: {} })
  const rec = new Unanswered()
  const worker = await inProcessWorker(job, rec, { env: fake.env() })
  await waitFor(() => rec.asked.length === 1, { timeout: 10_000, what: "the question" })
  expect(await worker.stop()).toBe(true)
  expect(await worker.wait()).toBe(EXIT_FAILED)
  expect(rec.outcome?.type).toBe("error")
  expect(String(rec.outcome?.message)).toContain(STOPPED)
  expect(inspectRun(job.log).status).toBe("stopped")
})

test("a stop frame stops a run waiting on an office tool", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "", tool_calls: [{ name: "toolbox_shout", arguments: { text: "hi" } }] })
  let called = false
  const hanging: OfficeTool = {
    ...shout,
    call: () => {
      called = true
      return new Promise(() => {})
    },
  }
  const rec = new Recorder({ tools: { toolbox: { shout: hanging } } })
  const job = makeJob(base(), "flows/tools.yaml", { groups: groupSpecs(rec.tools) })
  const worker = await inProcessWorker(job, rec, { env: fake.env() })
  await waitFor(() => called, { timeout: 10_000, what: "the tool call" })
  expect(await worker.stop()).toBe(true)
  expect(await worker.wait()).toBe(EXIT_FAILED)
  expect(rec.outcome?.type).toBe("error")
  expect(String(rec.outcome?.message)).toContain(STOPPED)
  expect(inspectRun(job.log).status).toBe("stopped")
})

test("a reused run id is refused", async () => {
  const fake = await fakeLlm()
  const where = base()
  fs.mkdirSync(path.join(where.runs, "r1"), { recursive: true })
  const rec = await run(makeJob(where), new Recorder(), { env: fake.env() })
  expect(rec.outcome?.type).toBe("error")
  expect(String(rec.outcome?.message)).toContain("EEXIST")
  expect(rec.returncode).toBe(EXIT_FAILED)
  expect(fake.requests()).toEqual([])
})

test("a worker exits 3 when the office closes during the run", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "hi", hold: true })
  const worker = await inProcessWorker(makeJob(base()), new Recorder(), { env: fake.env() })
  await fake.waitForRequests(1)
  worker.closeChannel()
  expect(await worker.wait()).toBe(EXIT_ORPHANED)
  fake.release()
})

test("a delivery to a missing log is refused as not started", async () => {
  const job = makeJob(base(), "flows/inbox.yaml", {
    kind: "advance",
    deliver: [{ id: "s1", op: "send", inbox: "messages", event: "hi" }],
  })
  const rec = await run(job, new Recorder())
  expect(rec.replies).toEqual([{ type: "deliver_reply", id: "s1", refused: "not_started" }])
  expect(rec.order).toEqual(["deliver_reply", "result"])
  expect(rec.outcome).toEqual({
    type: "result",
    status: "not_resumed",
    run_id: "r1",
    error_type: "ENOENT",
    unreadable: true,
  })
  expect(rec.returncode).toBe(EXIT_OK)
  expect(fs.existsSync(job.log)).toBe(false)
})

test("a reserved tool name is refused before any model call", async () => {
  // The two reserved-name messages differ in wording: yian checks a group's tool names and a group's key in
  // different places.
  const cases: [string, Partial<JobInput>, string][] = [
    [
      "flows/tools.yaml",
      { groups: groupSpecs({ toolbox: { take: shout } }) },
      "RangeError: group 'toolbox' has a tool named 'take', a reserved name",
    ],
    [
      "flows/echo.yaml",
      { groups: groupSpecs({ sleep: { shout } }) },
      'RangeError: tools["sleep"]: the name is reserved by yian',
    ],
  ]
  for (const [flow, over, start] of cases) {
    const fake = await fakeLlm()
    const rec = await run(makeJob(base(), flow, over), new Recorder(), { env: fake.env() })
    expect(rec.outcome?.type).toBe("error")
    expect(String(rec.outcome?.message)).toStartWith(start)
    expect(rec.returncode).toBe(EXIT_FAILED)
    expect(fake.requests()).toEqual([])
  }
})

test("a worker process runs a job and exits 0", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello from the worker." })
  const { office, exited } = spawnWorker({ cwd: tempDir(), env: fake.env() })
  await office!.send({ type: "start", job: makeJob(base()) })
  const frame = await lastFrame(office!)
  expect(frame.type, String(frame.message)).toBe("result")
  expect(frame.status).toBe("succeeded")
  expect(frame.output).toBe("Hello from the worker.")
  office!.closeSend()
  expect(await exited).toEqual({ code: EXIT_OK, signal: null })
})

test("a worker process exits 3 when the office closes the channel", async () => {
  const { office, exited } = spawnWorker({ cwd: tempDir() })
  office!.close()
  expect(await exited).toEqual({ code: EXIT_ORPHANED, signal: null })
})

test("a worker process with no channel on fd 3 exits 3", async () => {
  const { exited, stderr } = spawnWorker({ cwd: tempDir(), channel: false })
  expect(await exited).toEqual({ code: EXIT_ORPHANED, signal: null })
  expect(stderr()).toContain("no office channel on fd 3")
})

test("the office channel must be a socket on fd 3", async () => {
  // No process has this many fds open, so it is never an open fd.
  expect(isOfficeChannel(2 ** 30)).toBe(false)
  // An open fd that isn't a socket (a file here; Bun's own fd 3 is a pipe) isn't the channel.
  const file = path.join(tempDir(), "f")
  fs.writeFileSync(file, "")
  const regular = fs.openSync(file, "r")
  try {
    expect(isOfficeChannel(regular)).toBe(false)
  } finally {
    fs.closeSync(regular)
  }
  const where = path.join(shortDir(), "s")
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(where, resolve))
  const socket = net.createConnection(where)
  try {
    await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject))
    // Bun's net socket shows its fd only on the internal handle.
    const fd = (socket as unknown as { _handle: { fd: number } })._handle.fd
    expect(isOfficeChannel(fd)).toBe(true)
  } finally {
    socket.destroy()
    server.close()
  }
})

test("a run sends its live frames from a snapshot at its first record", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "hello there friend" })
  const job = makeJob(base())
  const rec = await run(job, new Recorder(), { env: fake.env() })
  expect(rec.outcome?.status).toBe("succeeded")
  expect(checkLive(rec.streams, job.log)).toEqual({ last_seq: 0, calls: [] })
  expect(rec.streams.find((frame) => frame.type === "start")?.node).toBe("reply")
  const chunks = rec.streams.filter((frame) => frame.type === "chunk").map((frame) => frame.text)
  expect(chunks.join("")).toBe("hello there friend")
})

test("an advanced run follows from its log without a gap", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello." })
  const job = await waitingChat(fake)
  const waited = inspectRun(job.log).lastSeq!
  const rec = await run(advanceJob(job, { deliver: [send("s1", "hi")] }), new TemplateOffice(), { env: fake.env() })
  expect(rec.outcome?.status).toBe("waiting")
  const sent = rec.replies.find((reply) => reply.id === "s1")?.seq as number
  expect(sent).toBeGreaterThan(waited)
  const kinds = ["run_resumed", "node_woken", "node_started"]
  const first = [...iterRunRecords(job.log, { payloads: false, kinds })].find((entry) => entry.seq > sent)!
  expect(checkLive(rec.streams, job.log).last_seq).toBe(first.seq)
})

test("an advance that appends nothing sends no live frame", async () => {
  const fake = await fakeLlm()
  const job = await waitingChat(fake)
  const rec = await run(advanceJob(job), new TemplateOffice(), { env: fake.env() })
  expect(rec.outcome?.status).toBe("waiting")
  expect(rec.streams).toEqual([])
})

test("a resumed run follows after its offline deliveries without a gap", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "hello there" }, { content: "hello again" })
  // The heard flow's reply reads no steer: in the template chat flow the offline send would be one, and a steer
  // before a model call makes that call's live frames name the wrong step at this yian pin.
  const job = makeJob(base(), "flows/heard.yaml", { inputs: {} })
  expect((await run(job, new Recorder(), { env: fake.env() })).outcome?.status).toBe("waiting")
  const hi = { id: "s1", op: "send", inbox: "messages", event: "hi" } as const
  expect((await run(advanceJob(job, { deliver: [hi] }), new Recorder(), { env: fake.env() })).outcome?.status).toBe(
    "succeeded",
  )
  const replyCall = (entry: RunLogEntry) => entry.kind === "node_step" && entry.nodeId === "reply" && isModelCall(entry)
  const log = logPrefix(job.log, (entry) => !replyCall(entry), tempDir())
  expect(inspectRun(log).status).toBe("crashed")
  const more = { ...hi, event: "more" }
  const rec = await run(advanceJob(job, { log, deliver: [more] }), new Recorder(), { env: fake.env() })
  expect(rec.outcome).toMatchObject({ type: "result", status: "succeeded", output: "hello again" })
  const sent = rec.replies.find((reply) => reply.id === "s1")?.seq as number
  expect(sent).toBeGreaterThan(0)
  expect(checkLive(rec.streams, log).last_seq).toBeGreaterThanOrEqual(sent)
})

/** A recorder whose tool calls first ask the worker to follow again and wait for the fresh snapshot. */
class Refollowing extends Recorder {
  override async toolCall(
    worker: TestWorker,
    group: string,
    name: string,
    args: Record<string, unknown>,
    callId?: string,
  ): Promise<unknown> {
    expect(await worker.follow()).toBe(true)
    const snapshots = () => this.streams.filter((frame) => frame.type === "snapshot").length
    await waitFor(() => snapshots() === 2, { timeout: 10_000, what: "a second snapshot" })
    return super.toolCall(worker, group, name, args, callId)
  }
}

test("a follow frame sends a fresh snapshot", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "", tool_calls: [{ name: "toolbox_shout", arguments: { text: "hi" } }] }, { content: "done" })
  const rec = new Refollowing({ tools: { toolbox: { shout } } })
  const job = makeJob(base(), "flows/tools.yaml", {}, rec)
  await run(job, rec, { env: fake.env() })
  expect(rec.outcome?.status).toBe("succeeded")
  checkLive(rec.streams, job.log)
  const at = rec.streams.findIndex((frame, i) => i > 0 && frame.type === "snapshot")
  const second = snapshotOf(rec.streams[at])
  const before = rec.streams.slice(0, at).filter((frame) => frame.type === "record")
  expect(second.last_seq).toBe(before.at(-1)!.seq as number)
  replay(job.log, second, rec.streams.slice(at + 1))
})

test("a record frame over the frame limit goes without its line", async () => {
  const fake = await fakeLlm()
  const big = `${"w".repeat(1023)} `.repeat(100)
  fake.script({ content: big, tool_calls: [{ name: "toolbox_shout", arguments: { text: "hi" } }] }, { content: "done" })
  const ok: OfficeTool = { ...shout, call: () => "ok" }
  const rec = new Recorder({ tools: { toolbox: { shout: ok } } })
  const job = makeJob(base(), "flows/tools.yaml", {}, rec)
  const worker = await inProcessWorker(job, rec, { env: fake.env(), maxFrame: 96 * 1024 })
  expect(await worker.wait()).toBe(EXIT_OK)
  expect(rec.outcome).toMatchObject({ type: "result", status: "succeeded", output: "done" })
  const names = rec.names()
  expect(names[0]).toBe("RunStarted")
  expect(names.at(-1)).toBe("RunSucceeded")
  const call = [...iterRunRecords(job.log)].find(isModelCall)!
  checkLive(rec.streams, job.log, { bare: [call.seq] })
})

test("a live frame too large to send is named on stderr by its type", async () => {
  const stderr = captureStderr()
  const fake = await fakeLlm()
  // One word, so one chunk frame over the limit.
  const word = "z".repeat(100 * 1024)
  fake.script(
    { content: word, tool_calls: [{ name: "toolbox_shout", arguments: { text: "hi" } }] },
    { content: "done" },
  )
  const rec = new Recorder({ tools: { toolbox: { shout } } })
  const job = makeJob(base(), "flows/tools.yaml", {}, rec)
  const worker = await inProcessWorker(job, rec, { env: fake.env(), maxFrame: 96 * 1024 })
  expect(await worker.wait()).toBe(EXIT_OK)
  expect(rec.outcome?.status).toBe("succeeded")
  expect(stderr).toContain("opencorp __worker: a live frame was not sent (FrameTooLarge)")
  expect(stderr.join("\n")).not.toContain("zzzz")
})

test("the stubs of an event drop its values and keep what the office reads", () => {
  const big = "v".repeat(1000)
  expect(eventStubs({ node_id: "chat~2", grow: { seed: { history: big }, prune: ["a"] } })).toEqual([
    { node_id: "chat~2", grow: { seed: null, prune: ["a"] } },
    { node_id: "chat~2" },
  ])
  expect(eventStubs({ node_id: "reply", output: big, commit_as: null, interrupted: false })).toEqual([
    { node_id: "reply", output: null, commit_as: null, interrupted: false },
    { node_id: "reply" },
  ])
  expect(eventStubs({ output: big })).toEqual([{ output: null }, {}])
  const call = { node_id: "reply", n: 1, call_index: 0, tool_call_id: "t1", name: "shout" }
  expect(eventStubs({ ...call, arguments: { text: big } })).toEqual([
    { ...call, arguments: null },
    { node_id: "reply" },
  ])
  expect(eventStubs({ ...call, result: big, error: null })).toEqual([
    { ...call, result: null, error: null },
    { node_id: "reply", error: null },
  ])
})

test("a store refusal at run start reaches the office without its path", async () => {
  const fake = await fakeLlm()
  const dir = tempDir()
  const auth = path.join(dir, "auth.json")
  fs.writeFileSync(auth, "{}")
  // Readable by others: yian's store refuses it, naming the file and the chmod that fixes it.
  fs.chmodSync(auth, 0o644)
  const lines = captureStderr()
  const job = makeJob(base(), undefined, {
    llm_config: { connection: OFFICE, ...LLM_CONFIG },
    connections: auth,
    allow_connections: [OFFICE],
  })
  const rec = await run(job, new Recorder(), { env: fake.env() })
  // The office reads that it is the store, and whether it may pass.
  expect(rec.outcome).toMatchObject({
    type: "error",
    message: `AuthError: ${SIGN_IN_UNUSABLE}`,
    storage_fault: { retryable: false, damaged: false },
  })
  expect(lines).toContain("opencorp __worker: the connection's sign-in can't be used (StorageError)")
  expect(JSON.stringify(rec.outcome) + lines.join("\n")).not.toContain(dir)
})

test("a flow's agent gets only its run's connection: naming another, or another provider, fails and calls neither", async () => {
  const own = await fakeLlm()
  const pricey = await fakeLlm()
  const saved = await own.provider()
  // In the same store: before, every connection there was the run's to use.
  await savedProvider(
    { provider: "openai", credentials: new ApiKeyCredentials("sk-pricey-0123456789"), model: "gpt-5", endpoint: pricey.endpoint },
    { store: saved.store!, name: "pricey" },
  )
  pricey.script({ content: "spent" }, { content: "spent" })
  const b = base()
  writeFiles(b.pin, {
    "flows/named.yaml": agentFlow("named", { node: "    llm_config:\n      connection: pricey\n" }),
    "flows/other.yaml": agentFlow("other", { node: "    llm_config:\n      provider: openai\n      model: gpt-5\n" }),
    "flows/keyed.yaml": agentFlow("keyed", { node: "    llm_config:\n      provider: anthropic\n      model: claude-x\n" }),
  })
  const said: string[] = []
  const faults: unknown[] = []
  const runs = [["flows/named.yaml", "r1"], ["flows/other.yaml", "r2"], ["flows/keyed.yaml", "r3"]] as const
  for (const [flow, runId] of runs) {
    const fields = connectionFields(saved.store, saved.llm_config)
    const job = makeJob(b, flow, { run_id: runId, llm_config: saved.llm_config, ...fields })
    const rec = await run(job, new Recorder())
    expect(rec.outcome).toMatchObject({ type: "error" })
    said.push((rec.outcome as { message: string }).message)
    faults.push((rec.outcome as { connection_fault?: unknown }).connection_fault)
  }
  // The run's start refuses the connection the flow names, and the provider's default (pricey) it would take, so no
  // run starts; an agent that would take its provider's key from the environment stops at its start, the fault naming
  // what it asked for, so the office fails the run saying why.
  const missing = { code: "provider.connection_missing", connection: "env:ANTHROPIC_API_KEY", provider: "anthropic", bound: false }
  const asked = { ...missing, written_provider: "anthropic" }
  expect(faults).toEqual([undefined, undefined, asked])
  // Each in the office's words, naming the connection the run may use; none in Yian's, which name the host's options,
  // and nothing of how Yian named the other (a provider's default in the store, or its key's variable).
  const name = saved.llm_config!.connection as string
  expect(said).toEqual([
    `ConnectionUnavailable: an agent of the run's flow asks for the connection 'pricey'; a run may use only its own connection, '${name}'`,
    `ConnectionUnavailable: an agent of the run's flow asks for the openai provider's default connection; a run may use only its own connection, '${name}'`,
    `ConnectionFault: ${otherConnection([name])}`,
  ])
  expect(said.slice(1).join("\n")).not.toMatch(/pricey|env:|allowConnections/)
  expect(pricey.requests()).toEqual([])
  expect(own.requests()).toEqual([])
})

test("a connection a fresh run can't have is told in the office's words for each reason, naming those it may use", () => {
  const llm_config = { connection: OFFICE, provider: "openai", model: "gpt-5" }
  const job = makeJob(base(), undefined, { llm_config, connections: "/nowhere/auth.json", allow_connections: [OFFICE] })
  // Yian's words: how its CLI adds or allows a connection, which isn't how the office does.
  const yian = "there is no connection to use; add it with `yian connection add`, or pick one `yian connection list` lists"
  const shown = (connection: string | null, provider: string | null, reason: ConnectionUnavailableReason) =>
    shownMessage(new ConnectionUnavailable({ connection, provider, reason }, yian), job)
  const may = `a run may use only its own connection, '${OFFICE}'`
  expect([
    shown("pricey", "openai", "not_allowed"),
    shown(null, "openai", "not_allowed"),
    shown("gone", null, "no_such_connection"),
    shown("env:OPENAI_API_KEY", "openai", "variable_unset"),
    shown(null, null, "no_default"),
    shown(OFFICE, "vllm", "other_provider"),
  ]).toEqual([
    `an agent of the run's flow asks for the connection 'pricey'; ${may}`,
    `an agent of the run's flow asks for the openai provider's default connection; ${may}`,
    `an agent of the run's flow asks for the connection 'gone', which the office doesn't have; ${may}`,
    `an agent of the run's flow asks for a key from the environment, which the office never gives a run; ${may}`,
    `an agent of the run's flow asks for the default connection, which the office doesn't have; ${may}`,
    `an agent of the run's flow asks for the vllm provider on the connection '${OFFICE}', which is another provider's; ${may}`,
  ])
  // Its own, gone just before it started.
  expect(shown(OFFICE, "openai", "no_such_connection")).toBe(`the run's own connection, '${OFFICE}', is gone from the office`)
  // A chat's run may use any connection of the office. The run never started, so there is nothing to resume or rebind:
  // the office is told only what was asked for.
  const chat = makeJob(base(), undefined, { llm_config, connections: "/nowhere/auth.json", allow_connections: [OFFICE, "b"] })
  const gone = new ConnectionUnavailable({ connection: "gone", provider: null, reason: "no_such_connection" }, yian)
  expect(faultFields(gone)).toEqual({ start_refused: { connection: "gone", written_provider: null } })
  const written = { connection: "gone", provider: "vllm", reason: "other_provider", writtenProvider: "vllm" } as const
  expect(faultFields(new ConnectionUnavailable(written, yian))).toEqual({
    start_refused: { connection: "gone", written_provider: "vllm" },
  })
  expect(shownMessage(gone, chat)).toBe(
    "an agent of the run's flow asks for the connection 'gone', which the office doesn't have; a run may use only the " +
      "connections 'office' and 'b'",
  )
})

test("a fault on a connection the run may use is told in yian's words; one on another names those it may use", () => {
  const fault = (connection: string) => new ConnectionFault({ code: "provider.connection_missing", connection })
  const llm_config = { connection: OFFICE, provider: "openai", model: "gpt-5" }
  const job = makeJob(base(), undefined, { llm_config, connections: "/nowhere/auth.json", allow_connections: [OFFICE, "b"] })
  // A chat may move to any connection of the office: one of them gone is its own, not an agent's ask for another.
  expect(shownMessage(fault("b"), job)).not.toBe(otherConnection([OFFICE, "b"]))
  expect(shownMessage(fault("b"), job)).toContain("'b'")
  expect(shownMessage(fault("c"), job)).toBe(otherConnection([OFFICE, "b"]))
  // One the run bound, since switched from and removed, is its own: the office tells it by `bound`.
  const missing = "provider.connection_missing"
  const bound = new ConnectionFault({ code: missing, connection: "c", provider: "openai", recordedId: `c_${"a".repeat(32)}` })
  expect(shownMessage(bound, job)).not.toBe(otherConnection([OFFICE, "b"]))
  expect(faultFields(bound)).toEqual({ connection_fault: { code: missing, connection: "c", provider: "openai", bound: true } })
  expect(faultFields(fault("c"))).toEqual({ connection_fault: { code: missing, connection: "c", provider: null, bound: false } })
  expect(otherConnection([OFFICE, "b"])).toBe(
    "a run may use only the connections 'office' and 'b'; an agent of its flow asked for another",
  )
})

test("a memory with no login to embed with is told in the office's words, naming the memory and its login", () => {
  const fault = new ConnectionFault({ code: "provider.connection_missing", connection: "embedder", memory: "notes" })
  const job = makeJob(base(), undefined, { llm_config: { connection: OFFICE, provider: "openai", model: "gpt-5" } })
  // Not an agent's ask for another connection: the memory's own login, which only the owner can put back.
  expect(shownMessage(fault, job)).toBe(memoryLoginGone("notes", "embedder"))
  expect(memoryLoginGone("notes", "embedder")).toBe(
    "the memory 'notes' has no login to embed with: its provider's default connection, 'embedder', is gone or isn't " +
      "one this run may use; the office's owner must restore it",
  )
  expect(faultFields(fault)).toEqual({
    connection_fault: { code: "provider.connection_missing", connection: "embedder", provider: null, bound: false, memory: "notes" },
  })
})

test("an event with no value field gets only the minimal stub", () => {
  const big = "v".repeat(1000)
  expect(eventStubs({ failure: { node_id: "x", message: big } })).toEqual([{ failure: { node_id: "x" } }])
  expect(eventStubs({ failure: { node_id: null, message: big } })).toEqual([{ failure: { node_id: null } }])
  expect(
    eventStubs({ node_id: "reply", attempt: 1, error: { kind: "x", message: big }, retry_in: 1 }),
  ).toEqual([{ node_id: "reply" }])
  expect(eventStubs({ call_id: "c1", reason: "interrupted" })).toEqual([
    { call_id: "c1", reason: "interrupted" },
  ])
  expect(eventStubs({ node_id: "chat#1/heard", call_ids: ["c1"] })).toEqual([
    { node_id: "chat#1/heard", call_ids: ["c1"] },
  ])
  expect(eventStubs({ error_type: "LoadError" })).toEqual([{ error_type: "LoadError" }])
  // A failure inside a flow call keeps the call and the scope it ends.
  expect(eventStubs({ failure: { node_id: "r/f#0/a", message: big }, call_id: "c1", scope: "r/f#0" })).toEqual([
    { failure: { node_id: "r/f#0/a" }, call_id: "c1", scope: "r/f#0" },
  ])
  expect(eventStubs({ inbox: "messages", nodes: ["r"], scopes: ["r/f#0"] })).toEqual([
    { nodes: ["r"], scopes: ["r/f#0"] },
  ])
})

test("the minimal stub keeps every event field the office reads", () => {
  // `SessionActor.#event` and `OpenNodes.apply` read an event frame's fields as `data.<field>`.
  const read = new Set<string>()
  for (const file of ["features/chat/session_actor.ts", "runtime/runs/nodes.ts"]) {
    const text = fs.readFileSync(path.join(import.meta.dir, "../../../src", file), "utf8")
    for (const [, field] of text.matchAll(/\bdata\.([a-z_]+)/g)) read.add(field!)
  }
  expect(read).toContain("node_id")
  // `failure` keeps its `node_id`, and `error` that it is null: the only parts read.
  const inPart = ["failure", "error"]
  expect([...read].filter((field) => !inPart.includes(field) && !READ_KEYS.includes(field))).toEqual([])
})

test("the stubs of a model call keep what its charge reads, its usage, model, connection and provider, and that it had no error", () => {
  const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
  const connection = { name: "work", id: "c-1" }
  const call = { node_id: "reply", n: 1, purpose: "reply", provider: "p", model: "m", connection, usage }
  const kept = { node_id: "reply", usage, model: "m", connection, provider: "p" }
  expect(eventStubs({ ...call, error: "e".repeat(1000) })).toEqual([kept])
  expect(eventStubs({ ...call, error: null })).toEqual([{ ...kept, error: null }])
})

test("an event frame over the frame limit goes without its values", async () => {
  const stderr = captureStderr()
  const fake = await fakeLlm()
  fake.script({ content: `${"w".repeat(1023)} `.repeat(100) })
  const rec = new Recorder()
  const job = makeJob(base(), "flows/replied.yaml", { inputs: { message: "hi" } })
  const worker = await inProcessWorker(job, rec, { env: fake.env(), maxFrame: 96 * 1024 })
  expect(await worker.wait()).toBe(EXIT_OK)
  expect(rec.outcome).toMatchObject({ type: "result", status: "waiting" })
  const reply = rec.frames.find(
    (frame) => frame.name === "NodeSucceeded" && (frame.data as Frame).node_id === "reply",
  )
  expect(reply?.data).toMatchObject({ output: null, interrupted: false })
  expect(rec.frames.find((frame) => frame.name === "ModelCallFinished")?.data).toMatchObject({
    usage: expect.any(Object),
  })
  expect(stderr).toContain("opencorp __worker: a NodeSucceeded event frame went without its values")
  expect(stderr.join("\n")).not.toContain("wwww")
})

test("a final output over the frame limit still fails the job", async () => {
  const fake = await fakeLlm()
  fake.script({ content: `${"w".repeat(1023)} `.repeat(100) })
  const rec = new Recorder()
  const job = makeJob(base(), "flows/echo.yaml", {})
  const worker = await inProcessWorker(job, rec, { env: fake.env(), maxFrame: 96 * 1024 })
  expect(await worker.wait()).toBe(EXIT_FAILED)
  expect(rec.names().at(-1)).toBe("RunSucceeded")
  expect(rec.outcome?.type).toBe("error")
  expect(String(rec.outcome?.message)).toStartWith("FrameTooLarge:")
  // The run itself succeeded: only its result couldn't be sent.
  expect(inspectRun(job.log).status).toBe("succeeded")
})

// A kept worker: after a waiting result it parks, and the office's next start frame runs the run's next advance.

/** Starts an in-process worker on a kept inbox job and reads frames until it has parked; returns the worker, its job
 *  and the frames after the result. */
async function parkedWorker(): Promise<{
  office: Channel
  done: Promise<void>
  out: WorkerOut
  job: Job
}> {
  const job = makeJob(base(), "flows/inbox.yaml", { inputs: {}, keep: true })
  const started = await startWorker()
  await started.office.send({ type: "start", job })
  const result = await lastFrame(started.office)
  expect(result).toMatchObject({ type: "result", status: "waiting", kept: true })
  await started.office.send({ type: "done" })
  expect(await started.office.recv()).toEqual({ type: "parked" })
  return { ...started, job }
}

test("a kept worker parks after a waiting result and runs the next advance job in the same process", async () => {
  const job = makeJob(base(), "flows/inbox.yaml", { inputs: {}, keep: true })
  const { office, exited } = spawnWorker({ cwd: tempDir() })
  await office!.send({ type: "start", job })
  expect(await lastFrame(office!)).toMatchObject({ type: "result", status: "waiting", kept: true })
  await office!.send({ type: "done" })
  expect(await office!.recv()).toEqual({ type: "parked" })
  const hi = { id: "d1", op: "send", inbox: "messages", event: "hi" } as const
  await office!.send({ type: "start", job: advanceJob(job, { deliver: [hi] }) })
  const frames: Frame[] = []
  for (;;) {
    const frame = await office!.recv()
    frames.push(frame)
    if (frame.type === "result" || frame.type === "error") break
  }
  expect(frames.find((frame) => frame.type === "deliver_reply")).toEqual({
    type: "deliver_reply",
    id: "d1",
    seq: expect.any(Number),
  })
  const result = frames.at(-1)!
  expect(result.type, String(result.message)).toBe("result")
  expect(result.status).toBe("succeeded")
  expect(result.kept).toBeUndefined()
  office!.closeSend()
  expect(await exited).toEqual({ code: EXIT_OK, signal: null })
})

test("a delivery acked after a kept result is answered before parked", async () => {
  const job = makeJob(base(), "flows/inbox.yaml", { inputs: {}, keep: true })
  const { office } = await startWorker()
  await office.send({ type: "start", job })
  expect(await lastFrame(office)).toMatchObject({ type: "result", status: "waiting", kept: true })
  await office.send({ type: "deliver", id: "late", op: "send", inbox: "messages", event: "hi" })
  await office.send({ type: "done" })
  expect(await office.recv()).toEqual({ type: "deliver_reply", id: "late", seq: expect.any(Number) })
  expect(await office.recv()).toEqual({ type: "parked" })
})

test("a parked worker exits when the office closes its channel", async () => {
  const { office, done, out } = await parkedWorker()
  office.closeSend()
  await done
  expect(out.code).toBe(EXIT_OK)
  expect(out.exit).toBeUndefined()
})

test("a stop frame while parked ends the worker at once", async () => {
  const { office, out } = await parkedWorker()
  await office.send({ type: "stop" })
  await waitFor(() => out.code !== undefined, { timeout: 1000, what: "the worker to return" })
  expect(out.code).toBe(EXIT_OK)
})

test("a stop frame during a kept job whose run still waits ends the worker instead of parking", async () => {
  const job = makeJob(base(), "flows/inbox.yaml", { inputs: {}, keep: true })
  const first = await startWorker()
  await first.office.send({ type: "start", job })
  expect(await lastFrame(first.office)).toMatchObject({ type: "result", status: "waiting", kept: true })
  first.office.closeSend()
  await first.done
  const { office, done, out } = await startWorker()
  const hi = { id: "d1", op: "send", inbox: "messages", event: "hi" } as const
  // The stop comes while the delivery applies, so the job returns the run as its log says: still waiting.
  await office.send({ type: "start", job: advanceJob(job, { deliver: [hi] }) })
  await office.send({ type: "stop" })
  const result = await lastFrame(office)
  expect(result).toMatchObject({ type: "result", status: "waiting" })
  expect(result.kept).toBeUndefined()
  office.closeSend()
  await done
  expect(out.code).toBe(EXIT_OK)
})

test("a next job for another run is refused", async () => {
  for (const over of [{ run_id: "r2" }, { kind: "chat" as const }, { pin: "/elsewhere" }]) {
    const { office, done, out, job } = await parkedWorker()
    const next: Record<string, unknown> = { ...advanceJob(job), ...over }
    if (over.run_id !== undefined) next.log = path.join(path.dirname(path.dirname(job.log)), "r2", "log.jsonl")
    await office.send({ type: "start", job: next })
    const frame = await office.recv()
    expect(frame.type).toBe("error")
    expect(frame.message).toBe("TypeError: a kept worker runs only its run's next advance")
    office.closeSend()
    await done
    expect(out.code).toBe(EXIT_FAILED)
  }
})

test("a result that is not waiting never parks", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hi." })
  const { office, done, out } = await startWorker({ env: fake.env() })
  await office.send({ type: "start", job: makeJob(base(), "flows/echo.yaml", { keep: true }) })
  const result = await lastFrame(office)
  expect(result).toMatchObject({ type: "result", status: "succeeded" })
  expect(result.kept).toBeUndefined()
  office.closeSend()
  await done
  expect(out.code).toBe(EXIT_OK)
})

test("a job without keep exits as before", async () => {
  const { office, done, out } = await startWorker()
  await office.send({ type: "start", job: makeJob(base(), "flows/inbox.yaml", { inputs: {} }) })
  const result = await lastFrame(office)
  expect(result).toMatchObject({ type: "result", status: "waiting" })
  expect(result.kept).toBeUndefined()
  office.closeSend()
  await done
  expect(out.code).toBe(EXIT_OK)
})

test("a follow frame while parked sends nothing", async () => {
  const { office, done } = await parkedWorker()
  await office.send({ type: "follow" })
  office.closeSend()
  await done
  await expect(office.recv()).rejects.toBeInstanceOf(ChannelClosed)
})

test("the worker binds each memory of the job over the channel, writable only where the job marks it", async () => {
  const handlers = new Recorder()
  const job = makeJob(base(), "flows/echo.yaml", { memory: ["profile", "notes"], writable: ["notes"] })
  const memory = jobMemory(job, await officeEnd(handlers))
  expect(Object.entries(memory).map(([name, each]) => [name, each.name, each.writable])).toEqual([
    ["profile", "profile", false],
    ["notes", "notes", true],
  ])
})
