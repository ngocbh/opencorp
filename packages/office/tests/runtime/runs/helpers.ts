/** Synthetic yian run logs for the run tests: one record per line as yian writes them, each record's seq its line
 *  number. Every int in a payload is a `bigint`, which yian's writer writes as an int. And real logs of flows that run
 *  without a model, and of agents that run against the fake model. */
import { onTestFinished } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { loadFlow, tool } from "@ngocbh/yian"
import { advance, type BeforeToolCall, interrupt, logJson, release, runFlow, runLogPath } from "@ngocbh/yian/run"
import { ApiKeyCredentials, ConnectionStore } from "@ngocbh/yian/llm_clients"
import { pending } from "@ngocbh/yian/tools"
import { OFFICE } from "@opencorp/protocol"
import { SCHEMA } from "../../../src/runtime/runs/reader.ts"
import { type FakeLLM, LLM_CONFIG } from "../../../src/testing/fake_llm.ts"

export const RUN = "01JA1H000000000000000000R1"
export const FP = "f".repeat(64)
export const AT = "2026-10-20T10:00:00.000Z"

/** One record as yian writes it (sorted keys, no spaces, UTF-8), with any extra envelope fields. */
export function line(
  seq: number,
  kind: string,
  payload: Record<string, unknown>,
  { schema = BigInt(SCHEMA), at = AT, ...extra }: { schema?: unknown; at?: string; [field: string]: unknown } = {},
): Buffer {
  return Buffer.from(logJson({ at, kind, payload, run_id: RUN, schema, seq: BigInt(seq), ...extra }) + "\n")
}

/** A `run_started` with every field yian requires, its one static path `chat/reply` on `model`. */
export function runStarted(
  seq = 0,
  { yianVersion = "0.0.0", model = "stub" }: { yianVersion?: string; model?: string } = {},
): Buffer {
  return line(seq, "run_started", {
    flow_fingerprint: FP,
    start_wiring_override: {},
    effective_llm_by_static_path: { "chat/reply": { provider: "vllm", model } },
    num_workers: 0n,
    defaults: {},
    call_time_llm: null,
    flow: null,
    skills: {},
    tools: {},
    tool_groups: {},
    yian_version: yianVersion,
    // An office run is given its own connections, never the user's saved ones.
    own_connections: true,
  })
}

/** The commit of the run's START inputs: until it, the run hasn't started, and yian reads its log `unstarted`. */
export function startCommitted(seq: number): Buffer {
  return committed(seq, "__start__", {})
}

export function started(seq: number, nodeId: string): Buffer {
  return line(seq, "node_started", { node_id: nodeId })
}

/** The `llm_config` step agent `nodeId` records as its start binds, its step `n`: its calls on `model`. */
export function configured(seq: number, nodeId: string, model: string, n = 1): Buffer {
  const config = { connection: "office", model, provider: "vllm" }
  return line(seq, "node_step", {
    node_id: nodeId,
    n: BigInt(n),
    step: { kind: "llm_config", effective_llm_config: config, layered_llm_config: null },
  })
}

/** A value commit by `nodeId` under its own id as the key. */
export function committed(seq: number, nodeId: string, value: unknown, kind = "object"): Buffer {
  return line(seq, "pool_commit", { node_id: nodeId, key: nodeId, kind, value })
}

/** A success naming the commit at seq `commit`. */
export function succeeded(seq: number, nodeId: string, commit: number): Buffer {
  return line(seq, "node_succeeded", { node_id: nodeId, commit: BigInt(commit), messages: null })
}

export function routed(seq: number, nodeId: string, handle: string): Buffer {
  return line(seq, "node_routed", { node_id: nodeId, handle, terminal_failure: null })
}

export function expanded(seq: number, nodeId: string): Buffer {
  return line(seq, "node_expanded", {
    call_id: null,
    spawner_id: nodeId,
    prune_ids: [],
    topology_digest: "0".repeat(64),
  })
}

/** A failure of `nodeId`; with `call`, inside that agent flow call's `scope`, which takes it instead of the run. */
export function failed(
  seq: number,
  nodeId: string,
  message: string,
  call: { callId: string; scope: string } | null = null,
): Buffer {
  return line(seq, "node_failed", {
    call_id: call?.callId ?? null,
    scope: call?.scope ?? null,
    failure: {
      code: "node.execute",
      message,
      node_id: nodeId,
      trace: [],
      cause_type: "AuthError",
      traceback: "Traceback",
    },
  })
}

export function resumed(seq: number, retried: string[]): Buffer {
  return line(seq, "run_resumed", { retry_node_ids: retried, num_workers: 0n, closed_calls: [] })
}

export function waiting(seq: number, nodeId: string): Buffer {
  return line(seq, "node_waiting", { node_id: nodeId, call_ids: ["c1"], waits: [], steer_inbox: null })
}

export function woken(seq: number, nodeId: string): Buffer {
  return line(seq, "node_woken", { node_id: nodeId, timed_out: [] })
}

/**
 * A chat's log at `file`: run_started, the loop's start and expansion, `turns` turns of ask, route and reply (each
 * success naming its commit), and the next turn's ask left open. Its last seq is `3 + 8 * turns`. Returns `file`.
 */
export function chatLog(file: string, turns = 2): string {
  const out = [runStarted(0)]
  let seq = 1
  const add = (make: (seq: number) => Buffer) => out.push(make(seq++))
  add((s) => started(s, "chat"))
  add((s) => expanded(s, "chat"))
  for (let n = 0; n < turns; n++) {
    add((s) => started(s, `chat#${n}/ask`))
    add((s) => committed(s, `chat#${n}/ask`, { output: "hi" }))
    add((s) => succeeded(s, `chat#${n}/ask`, s - 1))
    add((s) => started(s, `chat#${n}/route`))
    add((s) => routed(s, `chat#${n}/route`, "reply"))
    add((s) => started(s, `chat#${n}/reply`))
    add((s) => committed(s, `chat#${n}/reply`, { output: "hello" }))
    add((s) => succeeded(s, `chat#${n}/reply`, s - 1))
  }
  add((s) => started(s, `chat#${turns}/ask`))
  fs.writeFileSync(file, Buffer.concat(out))
  return file
}

// A LOOP of two turns whose def's output is an expression of its input: each iteration's `l#k/__end__` and the loop's
// end are commits that name their value by `from`.
export const LOOP_FLOW = `id: loop
name: loop
defs:
  step:
    input:
      n: !int
    nodes: {}
    output:
      n: \${input.n + 1}
nodes:
  l:
    kind: loop
    call: step
    times: 2
    input:
      n: 0
output: \${l.output.n}
`
// LOOP_FLOW with a CODE node in the def, its function in `helpers.ts` beside the flow (CODED_LOOP_HELPERS).
export const CODED_LOOP_FLOW = `id: coded_loop
name: coded_loop
defs:
  step:
    input:
      n: !int
    nodes:
      prep:
        kind: code
        code: ./helpers.ts:fn
        output: !str
    output:
      n: \${input.n + 1}
nodes:
  l:
    kind: loop
    call: step
    times: 2
    input:
      n: 0
output: \${l.output.n}
`
export const CODED_LOOP_HELPERS = 'export function fn(): string {\n  return "ready"\n}\n'
// A CALL of a child flow `shout` whose END gathers its START's input and a CODE node's output (its function
// CODED_LOOP_HELPERS); the run's END returns a record.
export const CALL_FLOW = `id: calls
name: calls
input:
  topic: !str
defs:
  shout:
    input:
      text: !str
    nodes:
      prep:
        kind: code
        code: ./helpers.ts:fn
        output: !str
    output:
      loud: \${input.text + "!"}
      ready: \${prep.output}
nodes:
  c:
    kind: call
    call: shout
    input:
      text: \${input.topic}
output:
  said: \${c.output.loud}
`
// An agent `reply` that answers `message`.
export const REPLY_FLOW = `id: reply
name: reply
input:
  message: !str
nodes:
  reply:
    kind: agent
    input:
      message: \${input.message}
    system_prompt: Help.
    prompt: \${message}
    output: !str
output: \${reply.output}
`
// An agent `reply` that answers `message` with the `notes` memory in its prompt; the run's `extra` is optional, with no
// default.
export const MEMORY_FLOW = `id: remember
name: remember
input:
  message: !str
  notes: !FileMemory
  extra: !Optional(str)
nodes:
  reply:
    kind: agent
    input:
      message: \${input.message}
      notes: \${input.notes}
    system_prompt: |-
      Help.
      \${notes}
    prompt: \${message}
    output: !str
output: \${reply.output}
`

/**
 * Runs `flow` to its end in this process, with no model unless `fake` serves it: writes it as `flow.yaml` and each of
 * `files` (name -> text) in `dir`, loads it with its CODE references kept inside `dir`, and runs it with `inputs` as
 * run `runId` (`r1` by default) to a log under `dir/runs`. Returns the log and the code root.
 */
export async function realRun(
  dir: string,
  flow: string,
  files: Record<string, string> = {},
  runId = "r1",
  { inputs = {}, fake }: { inputs?: Record<string, unknown>; fake?: FakeLLM } = {},
): Promise<{ log: string; codeRoot: string }> {
  for (const [name, text] of Object.entries({ "flow.yaml": flow, ...files })) {
    fs.writeFileSync(path.join(dir, name), text)
  }
  const loaded = await loadFlow(flow, { sourceLabel: "flow.yaml", baseDir: dir, codeRoot: dir })
  const log = runLogPath(path.join(dir, "runs"), runId)
  const env = (name: string) => fake?.env()[name]
  const model = fake ? { llmConfig: LLM_CONFIG } : {}
  const result = await runFlow(loaded, inputs, { log, runId, numWorkers: 0, env, ...model, connections: false })
  if (result.status !== "succeeded") throw new Error(`the run ended ${result.status}`)
  return { log, codeRoot: dir }
}

/** Opens `file` for writing without blocking, which frees a reader waiting in `open()` on it; does nothing when no
 *  reader is waiting or it is gone. */
function freeReaders(file: string): void {
  try {
    fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK))
  } catch {}
}

/**
 * Makes a FIFO at `file`, removed when the test finishes. A read that blocks in `open()` on it waits for a writer, so
 * a child process frees any such reader every 200 ms from 3 s to 8 s after this call, then exits: a regression then
 * fails the caller's time check instead of freezing the run. The cleanup frees any reader left and kills the child.
 * Without `unblock`, there is no child: for a test whose reader is in another process, which it kills itself.
 */
export function fifoAt(file: string, { unblock = true }: { unblock?: boolean } = {}): void {
  if (spawnSync("mkfifo", [file]).status !== 0) throw new Error("mkfifo failed")
  if (!unblock) {
    onTestFinished(() => {
      freeReaders(file)
      fs.rmSync(file, { force: true })
    })
    return
  }
  const code = [
    'import fs from "node:fs"',
    `const file = ${JSON.stringify(file)}`,
    "await Bun.sleep(3000)",
    "for (const end = Date.now() + 5000; Date.now() < end; await Bun.sleep(200)) {",
    "  try { fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)) } catch {}",
    "}",
  ].join("\n")
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", "-e", code], {
    stdio: ["ignore", "ignore", "ignore"],
  })
  onTestFinished(() => {
    freeReaders(file)
    child.kill("SIGKILL")
    fs.rmSync(file, { force: true })
  })
}

// An agent `writer` that may call `lookup`, `save` and `wipe`.
export const TOOLS_FLOW = `id: tools
name: tools
input:
  topic: !str
nodes:
  writer:
    kind: agent
    input:
      topic: \${input.topic}
    tools: [lookup, save, wipe]
    system_prompt: Be exact.
    prompt: Write about \${topic}.
    output: !str
output: \${writer.output}
`
// An agent `reply` that reads steers from `notes`, so an interrupt reaches its model call.
export const STEERED_FLOW = `id: steered
name: steered
input:
  message: !str
  notes: !Inbox(str)
nodes:
  reply:
    kind: agent
    input:
      message: \${input.message}
    steer_inbox: \${input.notes}
    system_prompt: Help.
    prompt: \${message}
    output: !Optional(str)
output: \${reply.output}
`

/** The model key the agent runs below send, and a header value sent with it: no view of them may show either. */
export const RUN_KEY = "sk-run-key-7d1e4c92b5a8"
export const RUN_HEADER = "hdr-secret-3f9a61c2e0b7"
/** The header RUN_HEADER is sent as. */
const HEADER = "x-team-token"
/** The organization the failed run names: a setting, which a view shows. */
export const RUN_ORG = "org-acme-research"

/** What `ConnectionStore.add` saves. */
type ConnectionInput = Parameters<ConnectionStore["add"]>[1]

/** Runs `run` with `connections`, the path of a fresh store holding only connection `name`, saved as `login`; the
 *  store is removed once `run` settles. */
async function onConnection<T>(
  name: string,
  login: ConnectionInput,
  run: (connections: string) => Promise<T>,
): Promise<T> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-run-store-"))
  const file = path.join(folder, "auth.json")
  try {
    await new ConnectionStore(file).add(name, login)
    return await run(file)
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
  }
}

/** A host tool `name` taking `{topic}` and answering `<name>:<topic>`. */
function topicTool(name: string) {
  return tool({
    name,
    description: `Tool ${name}.`,
    parameters: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
    execute: (args) => `${name}:${(args as { topic: string }).topic}`,
  })
}

/**
 * Records run `runId` of TOOLS_FLOW (topic "owls") at `<runsDir>/<runId>/log.jsonl` against `fake`, with RUN_KEY as
 * its host key and RUN_HEADER as a header sent with it, and returns the log. Call 1 asks for lookup, save and wipe: the gate runs lookup with the note
 * "read-only", holds save, which is then released with "approved by @ngocbh", and refuses wipe. Call 2's first attempt
 * is cut short and retried; the retry replies "Done.".
 */
export async function gatedRun(fake: FakeLLM, runsDir: string, runId: string): Promise<string> {
  fake.script(
    {
      tool_calls: ["lookup", "save", "wipe"].map((name, i) => ({ name, arguments: { topic: "owls" }, id: `c${i + 1}` })),
    },
    { content: "Do", cut: true },
    { content: "Done." },
  )
  const tools = { lookup: topicTool("lookup"), save: topicTool("save"), wipe: topicTool("wipe") }
  const held: string[] = []
  const beforeToolCall: BeforeToolCall = (call) => {
    if (call.tool === "lookup") return { run: true, note: "read-only" }
    if (call.tool === "wipe") return { refuse: "Not run: a deny rule: wipe *." }
    held.push(call.callId)
    return pending()
  }
  const env = () => undefined
  const log = runLogPath(runsDir, runId)
  const credentials = new ApiKeyCredentials(RUN_KEY, { [HEADER]: RUN_HEADER })
  const login = { ...fake.login(), credentials }
  return onConnection(OFFICE, login, async (connections) => {
    const llmConfig = { connection: OFFICE }
    const options = { log, runId, numWorkers: 0, env, tools, beforeToolCall, llmConfig, connections }
    const first = await runFlow(await loadFlow(TOOLS_FLOW), { topic: "owls" }, options)
    if (first.status !== "waiting" || held.length !== 1) throw new Error(`the gated run is ${first.status}, not held`)
    await release(log, held[0]!, { note: "approved by @ngocbh" })
    const done = await advance({ log, tools, beforeToolCall, env, connections })
    if (done.status !== "succeeded") throw new Error(`the gated run ended ${done.status}: ${done.failure?.message}`)
    return log
  })
}

/**
 * Records run `runId` of STEERED_FLOW at `<runsDir>/<runId>/log.jsonl` on OpenAI's provider with RUN_ORG as its
 * organization (only that provider takes one), RUN_KEY and RUN_HEADER, and returns the log. With a key the call goes to
 * the Responses API, which `fake` doesn't serve, so it fails and the run with it; the call is still recorded.
 */
export async function failedRun(fake: FakeLLM, runsDir: string, runId: string): Promise<string> {
  const log = runLogPath(runsDir, runId)
  const login = {
    provider: "openai",
    model: "gpt-5",
    endpoint: fake.endpoint,
    organization: RUN_ORG,
    credentials: new ApiKeyCredentials(RUN_KEY, { [HEADER]: RUN_HEADER }),
  }
  return onConnection("openai", login, async (connections) => {
    const result = await runFlow(await loadFlow(STEERED_FLOW), { message: "Hi." }, {
      log,
      runId,
      numWorkers: 0,
      env: () => undefined,
      llmConfig: { connection: "openai" },
      connections,
    })
    if (result.status !== "failed") throw new Error(`the run on OpenAI ended ${result.status}`)
    return log
  })
}

/** Records run `runId` of STEERED_FLOW at `<runsDir>/<runId>/log.jsonl` on `llmConfig`, which names an OpenAI
 *  connection on `fake`'s Responses API in store `connections`, and returns the log. */
export async function openaiRun(
  llmConfig: Record<string, unknown>,
  connections: string,
  runsDir: string,
  runId: string,
): Promise<string> {
  const log = runLogPath(runsDir, runId)
  const result = await runFlow(await loadFlow(STEERED_FLOW), { message: "Hi." }, {
    log,
    runId,
    numWorkers: 0,
    env: () => undefined,
    llmConfig,
    connections,
  })
  if (result.status !== "succeeded") throw new Error(`the run on OpenAI ended ${result.status}`)
  return log
}

/** Records run `runId` of STEERED_FLOW at `<runsDir>/<runId>/log.jsonl` against `fake`, its one model call cut by an
 *  interrupt while its reply streams, and returns the log. */
export async function interruptedRun(fake: FakeLLM, runsDir: string, runId: string): Promise<string> {
  fake.script({ content: "Let me think about that for a while.", hold: true, hold_after: 2 })
  const env = (name: string) => fake.env()[name]
  const log = runLogPath(runsDir, runId)
  const asked = fake.requests().length
  const running = runFlow(await loadFlow(STEERED_FLOW), { message: "Think." }, {
    log,
    runId,
    numWorkers: 0,
    env,
    llmConfig: LLM_CONFIG,
    connections: false,
  })
  await fake.waitForRequests(asked + 1)
  await interrupt(log, "notes")
  fake.release()
  const result = await running
  if (result.status !== "succeeded") throw new Error(`the steered run ended ${result.status}`)
  return log
}

/** Records run `runId` of STEERED_FLOW at `<runsDir>/<runId>/log.jsonl` on connection `work` against `fake`, and returns
 *  the log: its one model call's first attempt is cut short, the host stops during the next, `work` is removed, and an
 *  interrupt ends the agent as the run goes on, in a start that only replays, so binds nothing. */
export async function freedRun(fake: FakeLLM, runsDir: string, runId: string): Promise<string> {
  fake.script({ content: "Let me", cut: true }, { content: "Let me think.", hold: true })
  const log = runLogPath(runsDir, runId)
  const asked = fake.requests().length
  return onConnection("work", fake.login(), async (connections) => {
    const options = { log, env: () => undefined, connections }
    const host = new AbortController()
    const stopped = runFlow(await loadFlow(STEERED_FLOW), { message: "Think." }, {
      ...options, runId, numWorkers: 0, llmConfig: { connection: "work" }, signal: host.signal,
    }).then((result) => result.status, () => "stopped")
    await fake.waitForRequests(asked + 2)
    host.abort()
    const status = await stopped
    fake.release()
    if (status !== "stopped") throw new Error(`the stopped run ended ${status}`)
    await new ConnectionStore(connections).remove("work")
    await interrupt(log, "notes")
    const done = await advance(options)
    if (done.status !== "succeeded") throw new Error(`the freed run ended ${done.status}: ${done.failure?.message}`)
    return log
  })
}
