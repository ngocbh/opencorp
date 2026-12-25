/** Moving a run on in a new worker: a killed run resumes, and an advance yian refuses before it appends is reported
 *  `not_resumed`. */
import fs from "node:fs"
import path from "node:path"
import { FileMemory, type MemorySession, RunBusyError } from "@ngocbh/yian"
import { ApiKeyCredentials, ConnectionStore } from "@ngocbh/yian/llm_clients"
import { inspectRun } from "@ngocbh/yian/run"
import { OFFICE } from "@opencorp/protocol"
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { loadRepo } from "../../../src/company/loader.ts"
import { killGroup } from "../../../src/util/proc.ts"
import { Answers } from "../../../src/runtime/questions/ask.ts"
import { companyTools } from "../../../src/tools/work.ts"
import type { FakeLLM } from "../../../src/testing/fake_llm.ts"
import { Job, type JobInput } from "../../../src/runtime/worker/job.ts"
import { advanceAppended, EXIT_FAILED, notResumed } from "../../../src/runtime/worker/main.ts"
import type { WorkerHandlers } from "../../../src/runtime/worker/rpc.ts"
import type { Worker } from "../../../src/runtime/worker/spawn.ts"
import { fakeLlm } from "../../features/chat/helpers.ts"
import { captureStderr } from "../../helpers.ts"
import { fifoAt } from "../runs/helpers.ts"
import { openStore, session, workItem } from "../store/helpers.ts"
import { company } from "../../company/helpers.ts"
import {
  advanceJob,
  agentFlow,
  base,
  inProcessWorker,
  makeJob,
  makeRegistry,
  onSaved,
  profileMemory,
  Recorder,
  run,
  runWorker,
  type TestWorker,
  writeFiles,
} from "./helpers.ts"

setDefaultTimeout(60_000)

/** The `toolbox` group with one `shout` spec described as `description`. */
function shout(description: string): JobInput["groups"] {
  return {
    toolbox: [
      {
        name: "shout",
        description,
        parameters: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
      },
    ],
  }
}

/** Starts `job` in an in-process worker with `handlers` and `env` (the fake's unless given), holds its model call and
 *  stops it; the run is then stopped. */
async function stoppedRun(
  fake: FakeLLM,
  job: Job,
  handlers: WorkerHandlers<TestWorker> = new Recorder(),
  env: Record<string, string> = fake.env(),
) {
  onTestFinished(() => fake.release())
  fake.script({ content: "lost", hold: true })
  const worker = await inProcessWorker(job, handlers, { env })
  await fake.waitForRequests(1, 30_000)
  expect(await worker.stop()).toBe(true)
  expect(await worker.wait()).toBe(EXIT_FAILED)
  expect(inspectRun(job.log).status).toBe("stopped")
  fake.release()
}

/** Advances `job` in process with `env`; expects a `not_resumed` result naming `errorType` and a log the advance
 *  left as it was. */
async function expectNotResumed(job: Job, errorType: string, env: Record<string, string> = {}): Promise<void> {
  const before = fs.readFileSync(job.log, "utf8")
  const rec = await run(job, new Recorder(), { env })
  expect(rec.order).toEqual(["result"])
  expect(rec.outcome).toEqual({ type: "result", status: "not_resumed", run_id: "r1", error_type: errorType })
  expect(fs.readFileSync(job.log, "utf8")).toBe(before)
}

test("a killed run resumes in a new worker", async () => {
  const fake = await fakeLlm()
  const where = base()
  const store = openStore()
  const registry = makeRegistry(store)
  const sessionDir = path.join(where.root, "sessions", "s1")
  const job = makeJob(where)
  fake.script({ content: "lost", hold: true })
  const worker = await registry.spawn(job, sessionDir, new Recorder(), { env: fake.env() })
  await fake.waitForRequests(1, 30_000)
  killGroup(worker.pgid)
  expect(await worker.wait(10_000)).toBe(-9)
  expect(registry.get("s1")).toBeUndefined()
  expect(store.listWorkers()).toEqual([])
  fake.release()
  fake.script({ content: "recovered" })
  const rec = await runWorker(registry, advanceJob(job), new Recorder(), sessionDir, { env: fake.env() })
  expect([rec.returncode, rec.outcome?.status, rec.outcome?.run_id, rec.outcome?.output]).toEqual([
    0,
    "succeeded",
    "r1",
    "recovered",
  ])
})

test("a killed run whose provider has a key resumes with that key", async () => {
  const fake = await fakeLlm()
  const where = base()
  const registry = makeRegistry(openStore())
  const sessionDir = path.join(where.root, "sessions", "s1")
  const key = "sk-test-resume-0123456789"
  const job = makeJob(where, undefined, await onSaved(fake, key))
  fake.script({ content: "lost", hold: true })
  const worker = await registry.spawn(job, sessionDir, new Recorder(), { env: {} })
  await fake.waitForRequests(1, 30_000)
  killGroup(worker.pgid)
  expect(await worker.wait(10_000)).toBe(-9)
  fake.release()
  fake.script({ content: "recovered" })
  const rec = await runWorker(registry, advanceJob(job), new Recorder(), sessionDir, { env: {} })
  expect([rec.outcome?.status, rec.outcome?.output]).toEqual(["succeeded", "recovered"])
  expect(fake.authorizations().at(-1)).toBe(`Bearer ${key}`)
})

test("a not resumed advance has applied its deliveries offline first", async () => {
  const fake = await fakeLlm()
  const chat = makeJob(base(), "flows/steerable.yaml", { groups: shout("Shouts the text.") })
  await stoppedRun(fake, chat)
  // Offline, the interrupt names the agent the stop left in flight, before the advance is refused.
  const job = advanceJob(chat, {
    groups: shout("Whispers the text."),
    deliver: [{ id: "i1", op: "interrupt", inbox: "steers", until: "turn" }],
  })
  const rec = await run(job, new Recorder(), { env: fake.env() })
  expect(rec.order).toEqual(["deliver_reply", "result"])
  expect(rec.replies).toEqual([{ type: "deliver_reply", id: "i1", seq: expect.any(Number), closed: [] }])
  expect(rec.outcome).toEqual({ type: "result", status: "not_resumed", run_id: "r1", error_type: "RangeError" })
})

test("an advance whose code file is gone is not resumed", async () => {
  const where = base()
  const chat = makeJob(where, "flows/coded.yaml", { inputs: {} })
  // The run starts in a worker process, as the office starts it, so this process has no compiled flow of the run's
  // to reuse: the advance recompiles the recorded flow.
  const sessionDir = path.join(where.root, "sessions", "s1")
  expect((await runWorker(makeRegistry(), chat, new Recorder(), sessionDir)).outcome?.status).toBe("waiting")
  fs.rmSync(path.join(where.pin, "flows", "helpers.ts"))
  await expectNotResumed(advanceJob(chat), "LoadError")
})

test("an advance refused for a changed tool spec is not resumed", async () => {
  const fake = await fakeLlm()
  const chat = makeJob(base(), "flows/tools.yaml", { groups: shout("Shouts the text.") })
  await stoppedRun(fake, chat)
  await expectNotResumed(advanceJob(chat, { groups: shout("Whispers the text.") }), "RangeError", fake.env())
})

/** minh's profile in `root` as `profileMemory` builds it, counting the sessions it opens. */
function counted(root: string): FileMemory & { opens: number } {
  const memory = Object.assign(profileMemory(root), { opens: 0 })
  const open = memory.open.bind(memory)
  memory.open = (o): Promise<MemorySession> => {
    memory.opens += 1
    return open(o)
  }
  return memory
}

/** The system prompt of the fake's `n`th request. */
function systemOf(fake: FakeLLM, n: number): string {
  const [system] = fake.requests()[n]!.messages as { role: string; content: string }[]
  return system!.content
}

test("an advance whose memory isn't bound is not resumed", async () => {
  const fake = await fakeLlm()
  const where = base()
  const handlers = new Recorder({ memories: { profile: profileMemory(path.join(where.root, "memory"), "# Minh\n") } })
  const chat = makeJob(where, "flows/profiled.yaml", {}, handlers)
  await stoppedRun(fake, chat, handlers)
  await expectNotResumed(advanceJob(chat, { memory: [] }), "RangeError", fake.env())
})

test("an advance of a waiting run binds its memory again and keeps the recall it started with", async () => {
  const fake = await fakeLlm()
  const where = base()
  const root = path.join(where.root, "memory")
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, "profile.md"), "# Minh\nTerse.\n")
  const first = counted(root)
  const handlers = new Recorder({ memories: { profile: first } })
  const chat = makeJob(where, "flows/profiled_inbox.yaml", { inputs: {} }, handlers)
  expect((await run(chat, handlers)).outcome?.status).toBe("waiting")
  expect(first.opens).toBe(1)
  fs.writeFileSync(path.join(root, "profile.md"), "# Minh\nChatty.\n")
  fake.script({ content: "ok" })
  const again = counted(root)
  const send = { id: "s1", op: "send" as const, inbox: "messages", event: "hi" }
  const rec = await run(advanceJob(chat, { deliver: [send] }), new Recorder({ memories: { profile: again } }), {
    env: fake.env(),
  })
  expect(rec.outcome?.status).toBe("succeeded")
  expect(again.opens).toBe(1)
  expect(systemOf(fake, 0)).toBe('<memory name="profile"># Minh\nTerse.\n</memory>')
})

test("a crash resume binds the memory again and logs that it changed", async () => {
  const fake = await fakeLlm()
  const where = base()
  const root = path.join(where.root, "memory")
  const handlers = new Recorder({ memories: { profile: profileMemory(root, "# Minh\nTerse.\n") } })
  const chat = makeJob(where, "flows/profiled.yaml", {}, handlers)
  await stoppedRun(fake, chat, handlers)
  fs.writeFileSync(path.join(root, "profile.md"), "# Minh\nChatty.\n")
  const lines = captureStderr()
  fake.script({ content: "recovered" })
  const again = counted(root)
  const rec = await run(advanceJob(chat), new Recorder({ memories: { profile: again } }), { env: fake.env() })
  expect([rec.outcome?.status, rec.outcome?.output]).toEqual(["succeeded", "recovered"])
  expect(again.opens).toBe(1)
  expect(systemOf(fake, 1)).toBe('<memory name="profile"># Minh\nTerse.\n</memory>')
  expect(lines).toContain("opencorp __worker: memory profile changed since the run started")
})

test("an advance whose yian settings differ is not resumed", async () => {
  const fake = await fakeLlm()
  const chat = makeJob(base())
  await stoppedRun(fake, chat)
  await expectNotResumed(advanceJob(chat), "DefaultsMismatchError", { ...fake.env(), YIAN_MAX_EVENT_BYTES: "12345" })
})

test("a run whose env sets a yian value that is part of its flow starts, and resumes, under that value", async () => {
  const fake = await fakeLlm()
  const where = base()
  // The agent, which takes in the retries, is in the child flow.
  const calls =
    "id: calls\nname: calls\nuses:\n  echo: echo\ninput:\n  message: !str\nnodes:\n  said:\n    kind: call\n" +
    "    call: echo\n    input:\n      message: ${input.message}\noutput: ${said.output}\n"
  writeFiles(where.pin, { "flows/calls.yaml": calls })
  const env = { ...fake.env(), YIAN_AGENT_RETRIES: "5" }
  const chat = makeJob(where, "flows/calls.yaml")
  await stoppedRun(fake, chat, undefined, env)
  expect(fs.readFileSync(chat.log, "utf8")).toContain('"defaults":{"AGENT_RETRIES":5}')
  fake.script({ content: "recovered" })
  const rec = await run(advanceJob(chat), new Recorder(), { env })
  expect([rec.outcome?.status, rec.outcome?.output]).toEqual(["succeeded", "recovered"])
})

/** A run of `flows/inbox.yaml` waiting for a message. */
async function waitingInbox(): Promise<Job> {
  const waiting = makeJob(base(), "flows/inbox.yaml", { inputs: {} })
  expect((await run(waiting, new Recorder())).outcome?.status).toBe("waiting")
  return waiting
}

const HI = { id: "s1", op: "send", inbox: "messages", event: "hi" } as const

test("an advance whose log has a bad line is not resumed and refuses its deliveries", async () => {
  const waiting = await waitingInbox()
  fs.appendFileSync(waiting.log, "garbage\n")
  const before = fs.readFileSync(waiting.log, "utf8")
  const rec = await run(advanceJob(waiting, { deliver: [HI] }), new Recorder())
  expect(rec.order).toEqual(["deliver_reply", "result"])
  expect(rec.replies).toEqual([{ type: "deliver_reply", id: "s1", refused: "not_started" }])
  expect(rec.outcome).toEqual({
    type: "result",
    status: "not_resumed",
    run_id: "r1",
    error_type: "RangeError",
    unreadable: true,
  })
  expect(fs.readFileSync(waiting.log, "utf8")).toBe(before)
})

test("an advance whose log is gone is not resumed", async () => {
  const waiting = await waitingInbox()
  fs.rmSync(path.dirname(waiting.log), { recursive: true })
  const rec = await run(advanceJob(waiting, { deliver: [HI] }), new Recorder())
  expect(rec.replies).toEqual([{ type: "deliver_reply", id: "s1", refused: "not_started" }])
  expect(rec.outcome).toEqual({
    type: "result",
    status: "not_resumed",
    run_id: "r1",
    error_type: "ENOENT",
    unreadable: true,
  })
  expect(fs.existsSync(path.dirname(waiting.log))).toBe(false)
})

test("an advance whose log is a fifo is not resumed", async () => {
  const waiting = await waitingInbox()
  fs.rmSync(waiting.log)
  fifoAt(waiting.log)
  const rec = await run(advanceJob(waiting, { deliver: [HI] }), new Recorder())
  expect(rec.replies).toEqual([{ type: "deliver_reply", id: "s1", refused: "not_started" }])
  expect(rec.outcome).toEqual({
    type: "result",
    status: "not_resumed",
    run_id: "r1",
    error_type: "EINVAL",
    unreadable: true,
  })
})

test("a delivery-only job on an unreadable log is not resumed", async () => {
  const waiting = await waitingInbox()
  fs.appendFileSync(waiting.log, "garbage\n")
  const rec = await run(advanceJob(waiting, { advance: false, deliver: [HI] }), new Recorder())
  expect(rec.replies).toEqual([{ type: "deliver_reply", id: "s1", refused: "not_started" }])
  expect(rec.outcome).toEqual({
    type: "result",
    status: "not_resumed",
    run_id: "r1",
    error_type: "RangeError",
    unreadable: true,
  })
})

/** Cuts `job`'s log to its first record, `run_started`: the log of a run cut inside its run start. */
function cutInsideRunStart(job: Job): string {
  const first = fs.readFileSync(job.log, "utf8").split("\n")[0]!
  fs.writeFileSync(job.log, `${first}\n`)
  expect(inspectRun(job.log).status).toBe("unstarted")
  return fs.readFileSync(job.log, "utf8")
}

const UNSTARTED = { type: "result", status: "not_resumed", run_id: "r1", error_type: "unstarted", unreadable: true }

test("an advance whose log ends inside its run start is not resumed, refuses its deliveries and leaves the log", async () => {
  const waiting = await waitingInbox()
  const before = cutInsideRunStart(waiting)
  const rec = await run(advanceJob(waiting, { deliver: [HI] }), new Recorder())
  expect(rec.order).toEqual(["deliver_reply", "result"])
  expect(rec.replies).toEqual([{ type: "deliver_reply", id: "s1", refused: "not_started" }])
  expect(rec.outcome).toEqual(UNSTARTED)
  expect(fs.readFileSync(waiting.log, "utf8")).toBe(before)
})

test("a delivery-only job on a log that ends inside its run start is not resumed", async () => {
  const waiting = await waitingInbox()
  const before = cutInsideRunStart(waiting)
  const rec = await run(advanceJob(waiting, { advance: false, deliver: [HI] }), new Recorder())
  expect(rec.replies).toEqual([{ type: "deliver_reply", id: "s1", refused: "not_started" }])
  expect(rec.outcome).toEqual(UNSTARTED)
  expect(fs.readFileSync(waiting.log, "utf8")).toBe(before)
})

test("a chat job whose runs folder is a file sends an error frame with its code and syscall", async () => {
  const where = base()
  fs.writeFileSync(where.runs, "")
  const rec = await run(makeJob(where, "flows/inbox.yaml", { inputs: {} }), new Recorder())
  expect(rec.outcome?.type).toBe("error")
  expect(["ENOTDIR", "EEXIST"]).toContain(rec.outcome?.code as string)
  expect(rec.outcome?.syscall).toBe("mkdir")
})

test("a refusal after the advance appended a record is an error", () => {
  expect(notResumed(new RangeError("x"), true)).toBe(false)
  expect(notResumed(new RangeError("x"), false)).toBe(true)
  expect(notResumed(new RunBusyError("/l"), false)).toBe(false)
})

/** A run on connection office, saved on `fake` in a store of its own, stopped while its model call was held. */
async function stoppedOnSaved(fake: FakeLLM): Promise<Job> {
  const job = makeJob(base(), undefined, await onSaved(fake, "sk-first-0123456789"))
  await stoppedRun(fake, job)
  return job
}

test("a run whose login was added again under its name stops on it, and a rebind to that name moves it there", async () => {
  const fake = await fakeLlm()
  const job = await stoppedOnSaved(fake)
  const store = new ConnectionStore(job.connections!)
  await store.remove(OFFICE)
  await fake.provider({ store: store.path, apiKey: "sk-again-0123456789" })
  const faulted = await run(advanceJob(job), new Recorder(), { env: {} })
  expect(faulted.outcome).toMatchObject({
    type: "error",
    connection_fault: { code: "provider.connection_changed", connection: OFFICE },
  })
  fake.script({ content: "moved" })
  const rec = await run(advanceJob(job, { rebind: { [OFFICE]: OFFICE } }), new Recorder(), { env: {} })
  expect([rec.outcome?.status, rec.outcome?.output]).toEqual(["succeeded", "moved"])
  expect(fake.authorizations().at(-1)).toBe("Bearer sk-again-0123456789")
})

test("a rebind to another kind of login is not resumed, saying why, after its deliveries apply offline", async () => {
  const fake = await fakeLlm()
  const job = await stoppedOnSaved(fake)
  const store = new ConnectionStore(job.connections!)
  await store.remove(OFFICE)
  await store.add(OFFICE, { provider: "openai", credentials: new ApiKeyCredentials("sk-other-0123456789"), model: "gpt-x" })
  const before = fs.readFileSync(job.log, "utf8")
  const deliver = [{ id: "i1", op: "interrupt", inbox: "steers", until: "turn" } as const]
  const rec = await run(advanceJob(job, { rebind: { [OFFICE]: OFFICE }, deliver }), new Recorder(), { env: {} })
  expect(rec.outcome).toEqual({
    type: "result",
    status: "not_resumed",
    run_id: "r1",
    error_type: "RebindRefused",
    rebind_refused: "rebind.provider",
    at_work: ["reply"],
  })
  // Applied offline first, as yian answers it: this flow has no such inbox.
  expect(rec.replies).toEqual([{ type: "deliver_reply", id: "i1", refused: "unknown_inbox" }])
  expect(fs.readFileSync(job.log, "utf8")).toBe(before)
})

test("only an advance takes a rebind", () => {
  const job = makeJob(base())
  expect(() => Job.parse({ ...job, rebind: { work: "work" } })).toThrow(/a rebind needs kind advance/)
  expect(advanceJob(job, { rebind: { work: "work" } }).rebind).toEqual({ work: "work" })
  expect(job.rebind).toEqual({})
})

test("only records an advance writes count as appended", async () => {
  const waiting = makeJob(base(), "flows/inbox.yaml", { inputs: {} })
  expect((await run(waiting, new Recorder())).outcome?.status).toBe("waiting")
  const quiet = inspectRun(waiting.log).lastSeq
  expect(quiet).not.toBeNull()
  const send = { id: "s1", op: "send", inbox: "messages", event: "hi" } as const
  const delivered = await run(advanceJob(waiting, { advance: false, deliver: [send] }), new Recorder())
  expect(delivered.outcome?.status).toBe("waiting")
  expect(inspectRun(waiting.log).lastSeq).toBeGreaterThan(quiet!)
  expect(advanceAppended(waiting.log, quiet)).toBe(false)

  const fake = await fakeLlm()
  const stopped = makeJob(base())
  await stoppedRun(fake, stopped)
  const before = inspectRun(stopped.log).lastSeq
  fake.script({ content: "Done." })
  expect((await run(advanceJob(stopped), new Recorder(), { env: fake.env() })).outcome?.status).toBe("succeeded")
  expect(advanceAppended(stopped.log, before)).toBe(true)

  expect(advanceAppended(waiting.log, null)).toBe(true)
})

test("an ask_question to the manager a crash cut off is sent again, and gets the question and work item it stored", async () => {
  const fake = await fakeLlm()
  const where = base()
  writeFiles(where.pin, { "flows/managed.yaml": agentFlow("managed", { node: "    tools: [company]\n" }) })
  const store = openStore()
  const registry = makeRegistry(store)
  const sessionDir = path.join(where.root, "sessions", "s1")
  const item = store.createWorkItem(workItem({ requester: "minh" }))
  const s = store.createSession(session({ person: "minh", work_item_id: item.id }))
  const answers = new Answers(store)
  const tools = { company: companyTools(store, loadRepo(company()), s, "r1", (q, o) => answers.ask(q, o)) }
  const calls: string[] = []
  /** Serves the company tools; the first call stores its question, then kills the worker before it replies. */
  class CrashAfterAsking extends Recorder {
    override async toolCall(worker: Worker, group: string, name: string, args: Record<string, unknown>, id?: string) {
      const result = await super.toolCall(worker, group, name, args, id)
      calls.push(id!)
      if (calls.length > 1) return result
      killGroup(worker.pgid)
      return await new Promise(() => {})
    }
  }
  const job = makeJob(where, "flows/managed.yaml", {}, new CrashAfterAsking({ tools }))
  fake.script({ tool_calls: [{ name: "company_ask_question", arguments: { question: "Deploy now?", to: "manager" } }] })
  const worker = await registry.spawn(job, sessionDir, new CrashAfterAsking({ tools }), { env: fake.env() })
  expect(await worker.wait(30_000)).toBe(-9)
  expect(inspectRun(job.log).status).toBe("crashed")
  const resumed = new CrashAfterAsking({ tools })
  const rec = await runWorker(registry, advanceJob(job), resumed, sessionDir, { env: fake.env() })
  expect(rec.outcome?.status, String(rec.outcome?.message)).toBe("waiting")
  expect(calls).toEqual(["r1/reply/2/0", "r1/reply/2/0"])
  const questions = store.listQuestions()
  expect(questions.map((q) => [q.call_id, q.status])).toEqual([["r1/reply/2/0", "open"]])
  // One work item for the question, beside the session's own.
  expect(store.listWorkItems().map((i) => i.id).sort()).toEqual([item.id, questions[0]!.work_item_id!].sort())
  // The model was never asked again: the call pends on the question it asked before the crash.
  expect(fake.requests()).toHaveLength(1)
})
