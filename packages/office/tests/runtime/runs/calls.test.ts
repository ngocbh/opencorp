/** A run's model calls through yian's reader, in the protocol's shape: listed per node, one rebuilt with its request,
 *  attempts, reply and tool results, ints as numbers, no provider data, long strings cut and named. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, expect, test } from "bun:test"
import type { AgentCallView } from "@ngocbh/yian/run"
import { OFFICE, RunCall, type RunCallToolCall } from "@opencorp/protocol"
import { CALL_TEXT_CHARS, callAt, callWire, entryWire, nodeCalls, readCall } from "../../../src/runtime/runs/calls.ts"
import { ApiKeyCredentials } from "@ngocbh/yian/llm_clients"
import { Connections } from "../../../src/models/connections.ts"
import { FakeLLM, LLM_CONFIG } from "../../../src/testing/fake_llm.ts"
import { failedRun, gatedRun, interruptedRun, openaiRun, RUN_HEADER, RUN_KEY, RUN_ORG } from "./helpers.ts"

const RECORDED = "01JA1H00000000000000000C01"
const CUT_OFF = "01JA1H00000000000000000C02"
const FAILED = "01JA1H00000000000000000C03"
const SUMMARIZED = "01JA1H00000000000000000C04"
const UNSUMMARIZED = "01JA1H00000000000000000C05"
const THOUGHT = "The user greets me, so I greet them back."
const FOLD = { env: () => undefined, codeRoot: null }

let dir: string
let gated: string
let interrupted: string
let failed: string
let summarized: string
let unsummarized: string
/** Where the fake model the runs called listens. */
let endpoint: string
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-calls-"))
  const fake = await FakeLLM.start()
  endpoint = fake.endpoint
  try {
    gated = await gatedRun(fake, dir, RECORDED)
    interrupted = await interruptedRun(fake, dir, CUT_OFF)
    failed = await failedRun(fake, dir, FAILED)
    // An office's OpenAI connection on the fake, which streams its reasoning summary only when a request asks for it.
    const office = fs.mkdtempSync(path.join(dir, "office-"))
    const connections = new Connections(office)
    connections.ensureDir()
    const credentials = new ApiKeyCredentials(RUN_KEY)
    await connections.store.add("openai", { provider: "openai", endpoint: fake.endpoint, credentials, model: "gpt-5.5" })
    const reply = { api: "responses" as const, content: "Hello.", reasoning: THOUGHT, usage: { reasoning_tokens: 12 } }
    fake.script(reply, reply)
    const store = connections.store.path
    summarized = await openaiRun((await connections.resolve("openai", null)).llm_config!, store, dir, SUMMARIZED)
    fs.writeFileSync(path.join(office, "models.json"), JSON.stringify({ reasoning_summaries: false }))
    unsummarized = await openaiRun((await connections.resolve("openai", null)).llm_config!, store, dir, UNSUMMARIZED)
  } finally {
    await fake.close()
  }
}, 30_000)
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

test("a node's calls are listed oldest first, a retried call once with its attempts", () => {
  // The connection each call's attempt bound, as the log recorded it: its headers' names, never their values.
  const connection = {
    name: OFFICE, id: expect.any(String), provider: LLM_CONFIG.provider, method: "api_key", endpoint,
    organization: null, project: null, header_names: ["x-team-token"],
  }
  const call = (n: number, attempts: number, finish: string, tool_calls: RunCallToolCall[] = []) => ({
    node_id: "writer",
    n,
    purpose: "chat",
    model: "stub",
    started_at: expect.any(String),
    attempts,
    finish,
    connection,
    tool_calls,
  })
  // Each tool call its reply asked for, in call order: how it stands, and the step and time of its result.
  const tool = (name: string, call_id: string, outcome: string, closed: string | null): RunCallToolCall =>
    ({ name, call_id, outcome, closed, result_n: expect.any(Number), result_at: expect.stringMatching(/Z$/) })
  // Each start of the agent records its model's settings (an `llm_config` step) before it calls the model, and each
  // group of tool calls that starts is named first (a `calls_started` step).
  expect(nodeCalls(gated, "writer")).toEqual([
    call(2, 1, "tool_calls", [
      tool("lookup", "c1", "ok", null),
      tool("save", "c2", "ok", null),
      tool("wipe", "c3", "error", "refused"),
    ]),
    call(12, 2, "stop"),
  ])
  expect(nodeCalls(gated, "reply")).toEqual([])
  // Either attempt names the retried call; a step between calls names none.
  const listed = nodeCalls(gated, "writer")
  expect([11, 12, 2, 3, 10, 13].map((n) => callAt(listed, n)?.n ?? null)).toEqual([12, 12, 2, null, null, null])
})

test("a listed tool call held, started or not started has no result step, and an outcome yian adds later passes as it is", () => {
  const listed = (name: string, callId: string, outcome: string) =>
    ({ name, callId, outcome: outcome as "ok", closed: null, startedAt: null, resultN: null, resultAt: null })
  const entry = {
    nodeId: "writer", n: 3, purpose: "chat", model: "stub", startedAt: "2026-10-20T10:00:00.000Z", attempts: 1,
    finish: "tool_calls", connection: null, toolCalls: [listed("save", "c1", "held"), listed("lookup", "c2", "pending"),
                                      listed("send", "c3", "not_started"), listed("wipe", "c4", "deferred")],
  }
  expect(entryWire(entry).tool_calls).toEqual([
    { name: "save", call_id: "c1", outcome: "held", closed: null, result_n: null, result_at: null },
    { name: "lookup", call_id: "c2", outcome: "pending", closed: null, result_n: null, result_at: null },
    { name: "send", call_id: "c3", outcome: "not_started", closed: null, result_n: null, result_at: null },
    { name: "wipe", call_id: "c4", outcome: "deferred", closed: null, result_n: null, result_at: null },
  ])
})

test("a rebuilt call holds the request, the reply and each tool call's result with the gate's notes", async () => {
  const call = RunCall.parse(await readCall(gated, "writer", 2, FOLD))
  expect(call.request).toMatchObject({
    model: "stub",
    params: { provider: "vllm", model: "stub" },
    system: "Be exact.",
    messages: [{ role: "user", author: null, parts: [{ type: "text", text: "Write about owls." }] }],
  })
  expect(call.request!.tools.map((tool) => tool.name)).toEqual(["lookup", "save", "wipe"])
  expect(call.reply!.parts.map((part) => part.type)).toEqual(["tool_call", "tool_call", "tool_call"])
  expect(call.tool_results.map(({ name, output, closed, note, held, release_note }) => ({
    name, output, closed, note, held, release_note,
  }))).toEqual([
    { name: "lookup", output: "lookup:owls", closed: null, note: "read-only", held: false, release_note: null },
    { name: "save", output: "save:owls", closed: null, note: null, held: true, release_note: "approved by @ngocbh" },
    { name: "wipe", output: "Not run: a deny rule: wipe *.", closed: "refused", note: null, held: false, release_note: null },
  ])
  expect(call).toMatchObject({ finish: "tool_calls", interrupted: false, digest_mismatch: false, cut: [] })
  // As JSON: no provider data, and never the run's key or the header value sent with it.
  const text = JSON.stringify(call)
  expect([text.includes("provider_payload"), text.includes(RUN_KEY), text.includes(RUN_HEADER)]).toEqual([false, false, false])
})

test("a retried call shows each attempt, the failed one's error and wait", async () => {
  const call = await readCall(gated, "writer", 11, FOLD)
  expect(call.n).toBe(12)
  expect(call.attempts.map(({ n, error, retry_in }) => ({ n, kind: error?.kind ?? null, waited: retry_in !== null })))
    .toEqual([{ n: 11, kind: "incomplete", waited: true }, { n: 12, kind: null, waited: false }])
  // Each attempt's connection, and the call's, its last attempt's.
  expect([...call.attempts.map((attempt) => attempt.connection?.name), call.connection?.name]).toEqual([OFFICE, OFFICE, OFFICE])
  expect(call.reply).toEqual({ role: "assistant", author: null, parts: [{ type: "text", text: "Done." }] })
  expect(call.usage).toMatchObject({ input_tokens: 10, output_tokens: 5 })
  // The request carries the three results the model read.
  expect(call.request!.messages.filter((m) => m.role === "tool")).toHaveLength(3)
})

test("an interrupted call says so, with what arrived before the cut", async () => {
  const call = await readCall(interrupted, "reply", 2, FOLD)
  expect(call).toMatchObject({ finish: "interrupted", interrupted: true })
  expect(call.request!.system).toBe("Help.")
})

test("the reasoning summary an OpenAI connection asks for is the reply's thought; with summaries off, only its tokens", async () => {
  const call = RunCall.parse(await readCall(summarized, "reply", 2, FOLD))
  expect(call.reply!.parts).toEqual([{ type: "reasoning", text: THOUGHT }, { type: "text", text: "Hello." }])
  const params = { provider: "openai", model: "gpt-5.5", openai: { reasoning: { summary: "auto" } } }
  expect(call.request!.params).toMatchObject(params)
  expect(call.usage).toMatchObject({ reasoning_tokens: 12 })
  const kept = RunCall.parse(await readCall(unsummarized, "reply", 2, FOLD))
  expect(kept.reply!.parts).toEqual([{ type: "reasoning", text: "" }, { type: "text", text: "Hello." }])
  expect(kept.request!.params).not.toHaveProperty("openai")
  expect(kept.usage).toMatchObject({ reasoning_tokens: 12 })
})

test("a failed call names its connection, never the key or the header sent with it", async () => {
  const call = await readCall(failed, "reply", 2, FOLD)
  expect(call).toMatchObject({ finish: null, reply: null })
  expect(call.attempts.map((attempt) => attempt.error !== null)).toEqual([true])
  // Its endpoint and organization are the connection's, which the request's settings leave out and the call names.
  expect(call.request!.params).toEqual({ provider: "openai", connection: "openai", model: "gpt-5" })
  const connection = {
    name: "openai", id: expect.any(String), provider: "openai", method: "api_key", endpoint, organization: RUN_ORG,
    project: null, header_names: ["x-team-token"],
  }
  expect(call.connection).toEqual(connection)
  expect(call.attempts.map((attempt) => attempt.connection)).toEqual([connection])
  // The header's name only, in the connection's `header_names`.
  const text = JSON.stringify(call)
  expect([text.includes(RUN_KEY), text.includes(RUN_HEADER)]).toEqual([false, false])
})

/** A view with `over`, as yian's `agentCall` returns one. */
function view(over: Partial<AgentCallView> = {}): AgentCallView {
  return {
    nodeId: "a",
    n: 1,
    purpose: "chat",
    request: null,
    unrebuilt: null,
    digestMismatch: false,
    attempts: [],
    reply: null,
    toolResults: [],
    usage: null,
    finish: "stop",
    connection: null,
    interrupted: false,
    ...over,
  }
}

test("a string over the limit is cut with an ellipsis and named, never through a surrogate pair", () => {
  const long = "x".repeat(CALL_TEXT_CHARS + 5)
  const pair = `${"y".repeat(CALL_TEXT_CHARS - 1)}😀z`
  const call = callWire(view({
    reply: { role: "assistant", parts: [{ type: "text", text: long }, { type: "text", text: pair }] },
    toolResults: [{
      callId: "c/1", name: "t", arguments: { "a/b~": long }, output: "short", isError: false, closed: null,
      startedAt: null, note: null, held: false, releaseNote: null,
    }],
  }))
  expect(call.cut).toEqual(["/reply/parts/0/text", "/reply/parts/1/text", "/tool_results/0/arguments/a~1b~0"])
  const [first, second] = call.reply!.parts as { text: string }[]
  expect([first!.text.length, first!.text.endsWith("…")]).toEqual([CALL_TEXT_CHARS + 1, true])
  expect(second!.text).toBe(`${"y".repeat(CALL_TEXT_CHARS - 1)}…`)
  expect(call.tool_results![0]!.output).toBe("short")
})

test("yian's ints are numbers, or their digits past the safe integers", () => {
  const call = callWire(view({
    toolResults: [{
      callId: "c", name: "t", arguments: { count: 5n as unknown as number, huge: (2n ** 60n) as unknown as number },
      output: null, isError: null, closed: null, startedAt: null, note: null, held: false, releaseNote: null,
    }],
  }))
  expect(call.tool_results![0]!.arguments).toEqual({ count: 5, huge: "1152921504606846976" })
})

test("a person's action the model read shows as the line it read, a large int in full", () => {
  const action = {
    type: "action" as const,
    tool: "terminal_type",
    summary: "Ada typed into shell 1",
    arguments: { shell: "shell 1", lines: (2n ** 60n) as unknown as number },
    result: null,
  }
  const call = callWire(view({
    request: {
      model: "stub", params: {}, system: null, tools: [], toolChoice: null, parallelToolCalls: null, outputFormat: null,
      reasoningLeftOut: [],
      messages: [{ role: "user", author: "Ada", parts: [action, { type: "text", text: "and this" }] }],
    },
  }))
  expect(call.request!.messages).toEqual([{
    role: "user",
    author: "Ada",
    parts: [
      { type: "text", text: 'action: {"tool":"terminal_type","summary":"Ada typed into shell 1","arguments":{"shell":"shell 1","lines":1152921504606846976}}' },
      { type: "text", text: "and this" },
    ],
  }])
  expect(RunCall.safeParse(call).success).toBe(true)
})
