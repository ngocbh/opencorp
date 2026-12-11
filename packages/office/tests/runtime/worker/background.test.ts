/** A run's background calls as the worker hosts them: whom their labels may not read as, on a start and an advance;
 *  a call's end told to the office tool with why; the hold on a parked worker's notes; and `detach`, which lets a
 *  worker go without stopping its run. */
import fs from "node:fs"
import path from "node:path"
import { backgroundCalls, disposeBackground, inspectRun } from "@ngocbh/yian/run"
import { afterEach, expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { type AbortWhy, abortWhy } from "../../../src/util/aborts.ts"
import type { Frame } from "../../../src/runtime/worker/channel.ts"
import type { BackgroundLabels, Delivery, Job } from "../../../src/runtime/worker/job.ts"
import { EXIT_FAILED, EXIT_OK, EXIT_ORPHANED } from "../../../src/runtime/worker/main.ts"
import type { OfficeTool } from "../../../src/runtime/worker/rpc.ts"
import type { FakeLLM } from "../../../src/testing/fake_llm.ts"
import { fakeLlm } from "../../features/chat/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { openStore } from "../store/helpers.ts"
import {
  advanceJob,
  base,
  inProcessWorker,
  makeJob,
  makeRegistry,
  Recorder,
  recordFrames,
  run,
  writeFiles,
} from "./helpers.ts"

setDefaultTimeout(60_000)

// No test leaves a call this process runs to the next.
afterEach(() => disposeBackground())

/** A chat loop: each turn takes all of `m`, then `reply` answers, reading `m` as its steer inbox, its `slow` calls
 *  free to move to the background. */
const BG = `id: bg
name: bg
input:
  m: !Inbox(Message)
nodes:
  turns:
    kind: loop
    input:
      m: \${input.m}
      said: !Optional(str) null
    times: 5
    nodes:
      heard: {kind: call, call: take, input: {from: "\${input.m}", take: all}}
      reply:
        kind: agent
        input: {got: "\${heard.output.events}"}
        prompt: "heard \${got}"
        tools: [slow]
        steer_inbox: \${input.m}
        background_tools: true
        output: !Optional(str)
    output:
      said: \${reply.output}
output: \${turns.output.said}
`

/** Whom the tests' background calls may not sign as. */
const LABELS: BackgroundLabels = { people: ["minh", "Minh Tran"], reserved: {}, signers: [] }

/** A fresh temp root holding the worker tests' pin, the chat loop among its flows, and an empty runs folder. */
function bgBase(): ReturnType<typeof base> {
  const where = base()
  writeFiles(where.pin, { "flows/bg.yaml": BG })
  return where
}

/** A person's message `text` to `m`, as delivery `id`. */
function said(id: string, text: string): Delivery {
  return { id, op: "send", inbox: "m", event: { role: "user", parts: [{ type: "text", text }] } }
}

/**
 * The office's `slow` tool, resumable, whose calls move to the background at once, signed `slow`: the n-th call (from
 * 1) runs until `end(n, value)`, or until its signal aborts, which `aborted` records by why. `calls` holds each call's
 * id, attempt and whether it was in background mode.
 */
function slowTool() {
  const calls: { callId: string; attempt?: number; background?: boolean }[] = []
  const ends: ((value: unknown) => void)[] = []
  const aborted: (AbortWhy | null)[] = []
  const tool: OfficeTool = {
    description: "Take a while.",
    parameters: { type: "object", properties: {} },
    resumable: true,
    background: { wait: 0, max_wait: 60, time_limit: null },
    onYield: () => ({ label: "slow", text: "under way" }),
    call: (_args, options = {}) => {
      calls.push({ callId: options.callId!, attempt: options.attempt, background: options.background })
      return new Promise((resolve) => {
        ends.push(resolve)
        const signal = options.signal
        signal?.addEventListener(
          "abort",
          () => {
            aborted.push(abortWhy(signal))
            resolve("aborted")
          },
          { once: true },
        )
      })
    },
  }
  return { tool, calls, aborted, end: (n: number, value: unknown) => ends[n - 1]!(value) }
}

/** A recorder serving the `slow` group, that also keeps each background note frame in `notes`. */
class Noted extends Recorder {
  constructor(
    slow: OfficeTool,
    readonly notes: Frame[] = [],
  ) {
    super({ tools: { slow: { slow } } })
  }

  override background(_worker: unknown, frame: Frame): void {
    this.notes.push(frame)
  }
}

/** The kinds of the run log `log`'s records, in order. */
function kinds(log: string): string[] {
  return fs
    .readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { kind: string }).kind)
}

/** Starts the chat loop in process; it waits at its first take, having called no model. Returns its job. */
async function waitingLoop(where: { pin: string; runs: string }, handlers: Recorder): Promise<Job> {
  const job = makeJob(where, "flows/bg.yaml", { inputs: {}, background: LABELS }, handlers)
  await run(job, handlers)
  expect(handlers.outcome?.status).toBe("waiting")
  return job
}

test("a job's background labels reach the run's start: a label that reads as one refuses the run", async () => {
  const fake = await fakeLlm()
  const cases: [BackgroundLabels, string][] = [
    [
      { people: ["minh", "Slow"], reserved: {}, signers: [] },
      "RangeError: tool `slow`'s label `slow` reads as `Slow`, one of the people",
    ],
    [
      { people: ["minh"], reserved: { slow: ["terminal_run"] }, signers: [] },
      "RangeError: tool `slow`'s label stem `slow` is reserved for terminal_run",
    ],
  ]
  for (const [background, message] of cases) {
    const slow = slowTool()
    const rec = new Noted(slow.tool)
    const job = makeJob(bgBase(), "flows/bg.yaml", { inputs: {}, background }, rec)
    await run(job, rec, { env: fake.env() })
    expect(rec.outcome?.type).toBe("error")
    expect(String(rec.outcome?.message)).toStartWith(message)
    expect(rec.returncode).toBe(EXIT_FAILED)
    expect(fs.existsSync(job.log)).toBe(false)
  }
  expect(fake.requests()).toEqual([])
})

test("a job's background labels reach the run's advance: a label that reads as one is not resumed", async () => {
  const fake = await fakeLlm()
  const job = await waitingLoop(bgBase(), new Noted(slowTool().tool))
  const delivering = advanceJob(job, { advance: false, deliver: [said("go", "go")] })
  const delivered = await run(delivering, new Noted(slowTool().tool))
  expect(delivered.replies).toEqual([{ type: "deliver_reply", id: "go", seq: expect.any(Number) }])
  const before = fs.readFileSync(job.log, "utf8")
  const refusing: BackgroundLabels[] = [
    { people: ["Slow"], reserved: {}, signers: [] },
    { people: ["minh"], reserved: { slow: ["terminal_run"] }, signers: [] },
  ]
  for (const background of refusing) {
    const again = new Noted(slowTool().tool)
    await run(advanceJob(job, { background }), again, { env: fake.env() })
    expect(again.outcome).toEqual({ type: "result", status: "not_resumed", run_id: "r1", error_type: "RangeError" })
  }
  expect(fs.readFileSync(job.log, "utf8")).toBe(before)
  expect(fake.requests()).toEqual([])
})

/** The `why` of each `tool_abort` frame in `frames` (as `recordFrames` keeps them, both ends in this process), once
 *  each. */
function abortWhys(frames: string[]): unknown[] {
  const whys = frames.map((text) => JSON.parse(text) as Frame).filter((frame) => frame.type === "tool_abort")
  return [...new Set(whys.map((frame) => frame.why))]
}

/** Starts the chat loop in process with a message: the reply calls `slow`, whose call moves at once, then its next
 *  model call is held. Returns the job, the worker and its recorder once the call has moved. */
async function movedCall(fake: FakeLLM, slow: ReturnType<typeof slowTool>) {
  onTestFinished(() => fake.release())
  const job = await waitingLoop(bgBase(), new Noted(slow.tool))
  fake.script({ content: "", tool_calls: [{ name: "slow", arguments: {} }] }, { content: "Done.", hold: true })
  const rec = new Noted(slow.tool)
  const worker = await inProcessWorker(advanceJob(job, { deliver: [said("go", "go")] }), rec, { env: fake.env() })
  // The reply's next model call comes once its call has moved.
  await fake.waitForRequests(2, 30_000)
  expect(slow.calls).toEqual([{ callId: expect.any(String), attempt: 1, background: true }])
  return { job, worker, rec }
}

test("a job's signers keep its calls' labels off theirs, and a signers frame replaces them for a call that moves after", async () => {
  const fake = await fakeLlm()
  onTestFinished(() => fake.release())
  const where = bgBase()
  const registry = makeRegistry(openStore())
  const slow = slowTool()
  const job = await waitingLoop(where, new Noted(slow.tool))
  fake.script(
    { content: "", tool_calls: [{ name: "slow", arguments: {}, id: "c1" }] },
    { content: "", tool_calls: [{ name: "slow", arguments: {}, id: "c2" }], hold: true },
    { content: "Both moved." },
  )
  const rec = new Noted(slow.tool)
  const go = advanceJob(job, { deliver: [said("go", "go")], background: { ...LABELS, signers: ["Slow 1"] } })
  const worker = await registry.spawn(go, path.join(where.root, "sessions", "s1"), rec, { env: fake.env() })
  // The first call moved before the second model call: its label skipped the one that reads as a signer's.
  await fake.waitForRequests(2, 30_000)
  expect(backgroundCalls(job.log).map((call) => call.label)).toEqual(["slow 2"])
  // A sender who signs `slow 3` now: the call that moves next skips it too.
  expect(await worker.signers(["slow 3"])).toBe(true)
  // The frame is read before the held model call's answer, which went out after it.
  await Bun.sleep(200)
  fake.release()
  await waitFor(() => rec.outcome !== null, { what: "the run call's end" })
  expect(backgroundCalls(job.log).map((call) => call.label)).toEqual(["slow 2", "slow 4"])
  expect(fake.requests()).toHaveLength(3)
})

test("a cancel of a background call reaches the office tool as cancelled, and the run goes on", async () => {
  const fake = await fakeLlm()
  const frames = recordFrames()
  const slow = slowTool()
  const { job, worker, rec } = await movedCall(fake, slow)
  const by = { kind: "user", name: "minh" } as const
  expect(await worker.deliver({ id: "k", op: "cancel_background", inbox: "m", by })).toBe(true)
  const reply = await waitFor(() => rec.replies.find((each) => each.id === "k"), { what: "the cancel's reply" })
  expect(reply).toEqual({ type: "deliver_reply", id: "k", seq: expect.any(Number), handles: [slow.calls[0]!.callId] })
  await waitFor(() => slow.aborted.length > 0, { what: "the call's abort" })
  expect(slow.aborted).toEqual(["cancelled"])
  expect(abortWhys(frames)).toEqual(["cancelled"])
  fake.release()
  expect(await worker.wait()).toBe(EXIT_OK)
  expect(rec.outcome?.status).toBe("waiting")
  // A cancelled call sends no note.
  expect(rec.notes).toEqual([])
  expect(kinds(job.log)).toContain("background_cancelled")
  expect(kinds(job.log)).not.toContain("run_stopped")
  expect(backgroundCalls(job.log)).toEqual([])
})

test("a stop reaches the office tool of a background call as its run stopped, and cancels the call", async () => {
  const fake = await fakeLlm()
  const frames = recordFrames()
  const slow = slowTool()
  const { job, worker, rec } = await movedCall(fake, slow)
  expect(await worker.stop()).toBe(true)
  expect(await worker.wait()).toBe(EXIT_FAILED)
  expect(rec.outcome?.type).toBe("error")
  await waitFor(() => slow.aborted.length > 0, { what: "the call's abort" })
  expect(slow.aborted).toEqual(["stopped"])
  expect(abortWhys(frames)).toEqual(["stopped"])
  expect(rec.notes).toEqual([])
  expect(inspectRun(job.log).status).toBe("stopped")
  expect(kinds(job.log)).toEqual(expect.arrayContaining(["background_cancelled", "run_stopped"]))
  expect(backgroundCalls(job.log)).toEqual([])
})

// In worker processes, as the office runs them: `detach` and the hold on a parked worker's notes.

test("a detach lets the worker go with no stop: its background call stays open for the next advance", async () => {
  const fake = await fakeLlm()
  onTestFinished(() => fake.release())
  const where = bgBase()
  const registry = makeRegistry(openStore())
  const sessionDir = path.join(where.root, "sessions", "s1")
  const slow = slowTool()
  const notes: Frame[] = []
  const job = await waitingLoop(where, new Noted(slow.tool))
  fake.script({ content: "", tool_calls: [{ name: "slow", arguments: {} }] }, { content: "lost", hold: true })
  const first = new Noted(slow.tool, notes)
  const go = advanceJob(job, { deliver: [said("go", "go")] })
  const worker = await registry.spawn(go, sessionDir, first, { env: fake.env() })
  // The reply's next model call is in flight, its call moved.
  await fake.waitForRequests(2, 30_000)
  const handle = slow.calls[0]!.callId
  expect(await worker.detach()).toBe(true)
  expect(await worker.wait(10_000)).toBe(EXIT_ORPHANED)
  expect(first.outcome).toBeNull()
  expect(slow.aborted).toEqual(["detached"])
  // No stop: the run is cut as by a crash, and its call is still open, run by no process.
  expect(kinds(job.log)).not.toContain("run_stopped")
  expect(kinds(job.log)).not.toContain("background_cancelled")
  expect(inspectRun(job.log).status).toBe("crashed")
  expect(backgroundCalls(job.log)).toEqual([
    expect.objectContaining({ handle, label: "slow 1", state: "open", live: false }),
  ])
  fake.release()
  // The next advance, in a new worker, re-attaches the call under its id and runs the cut model call again.
  fake.script({ content: "Resumed." })
  const second = new Noted(slow.tool, notes)
  await registry.spawn(advanceJob(job, { keep: true }), sessionDir, second, { env: fake.env() })
  await waitFor(() => second.parks === 1, { what: "the worker to park" })
  expect(second.outcome).toMatchObject({ type: "result", status: "waiting" })
  expect(fake.requests()).toHaveLength(3)
  expect(slow.calls).toEqual([
    { callId: handle, attempt: 1, background: true },
    { callId: handle, attempt: 2, background: true },
  ])
  expect(kinds(job.log)).toContain("background_attached")
  expect(backgroundCalls(job.log)).toEqual([expect.objectContaining({ handle, state: "open", live: true })])
  // Its end comes back once, as the run's note.
  slow.end(2, "done at last")
  await waitFor(() => notes.some((note) => note.handle === handle && note.kind === "end"), { what: "the end note" })
  expect(notes).toEqual([expect.objectContaining({ handle, kind: "end", quiet: false, outcome: "done" })])
  expect(backgroundCalls(job.log)).toEqual([])
})

test("a parked worker holds its run's notes at hold_notes, and each held note goes once at release", async () => {
  const fake = await fakeLlm()
  const where = bgBase()
  const registry = makeRegistry(openStore())
  const sessionDir = path.join(where.root, "sessions", "s1")
  const slow = slowTool()
  const notes: Frame[] = []
  const first = new Noted(slow.tool, notes)
  const job = makeJob(where, "flows/bg.yaml", { inputs: {}, background: LABELS, keep: true }, first)
  const worker = await registry.spawn(job, sessionDir, first, { env: fake.env() })
  await waitFor(() => first.parks === 1, { what: "the worker to park" })
  const calls = [{ name: "slow", arguments: {}, id: "c1" }, { name: "slow", arguments: {}, id: "c2" }]
  fake.script({ content: "", tool_calls: calls }, { content: "Started both." })
  const second = new Noted(slow.tool, notes)
  expect(await worker.next(advanceJob(job, { deliver: [said("go", "go")] }), second)).toBe(true)
  await waitFor(() => second.parks === 1, { what: "the worker to park again" })
  const [one, two] = slow.calls.map((call) => call.callId)
  // Unheld, the first call's end note lands in `m`, which the run doesn't take until an advance.
  slow.end(1, "one done")
  await waitFor(() => notes.some((note) => note.handle === one && note.kind === "end"), { what: "the first note" })
  // The hold takes that unread note back, owed; the second call, ending while held, sends none.
  expect(await worker.holdNotes(true)).toBe(true)
  await waitFor(() => kinds(job.log).includes("inbox_withdrawn"), { what: "the hold to take the note back" })
  slow.end(2, "two done")
  await waitFor(() => notes.some((note) => note.handle === two && note.kind === "held"), { what: "the held end" })
  expect(notes.map((note) => [note.handle, note.kind])).toEqual([[one, "end"], [two, "held"]])
  // An advance while held, as the office sends one, finds nothing to take: no turn starts.
  const third = new Noted(slow.tool, notes)
  expect(await worker.next(advanceJob(job, { hold_notes: true }), third)).toBe(true)
  await waitFor(() => third.parks === 1, { what: "the worker to park a third time" })
  expect(third.outcome).toMatchObject({ type: "result", status: "waiting" })
  expect(fake.requests()).toHaveLength(2)
  // The release sends each held note once, and the next turn takes both.
  const held = notes.length
  expect(await worker.holdNotes(false)).toBe(true)
  await waitFor(() => notes.length === held + 2, { what: "the notes the release sent" })
  expect(notes.slice(held)).toEqual([
    expect.objectContaining({ handle: one, kind: "end" }),
    expect.objectContaining({ handle: two, kind: "end" }),
  ])
  fake.script({ content: "Saw both." })
  const last = new Noted(slow.tool, notes)
  expect(await worker.next(advanceJob(job, { keep: false }), last)).toBe(true)
  expect(await worker.wait(30_000)).toBe(EXIT_OK)
  expect(last.outcome).toMatchObject({ type: "result", status: "waiting" })
  const requests = fake.requests()
  expect(requests).toHaveLength(3)
  const read = JSON.stringify(requests[2])
  expect([read.split("one done").length - 1, read.split("two done").length - 1]).toEqual([1, 1])
  expect(notes).toHaveLength(held + 2)
})
