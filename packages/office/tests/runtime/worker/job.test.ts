/** The worker job: round trips, refusals with value-free errors, person flows and tool specs from declared tools. */
import { expect, test } from "bun:test"
import { inspect } from "node:util"
import { workspaceToolFunctions } from "../../../src/tools/workspace.ts"
import { decode, encode } from "../../../src/runtime/worker/codec.ts"
import { connectionFields, groupSpecs, JobError, parseJob, personFlow, toolSpec } from "../../../src/runtime/worker/job.ts"

const BASE = {
  kind: "chat",
  session_id: "s1",
  run_id: "r1",
  person: "minh",
  pin: "/pins/abc",
  flow: "people/minh/../../shared/flows/chat.yaml",
  log: "/runs/r1.jsonl",
  connections: "/office/connections/auth.json",
  allow_connections: ["office", "second"],
}

test("a job round trips through json", () => {
  const job = parseJob({
    ...BASE,
    inputs: { big: 2n ** 64n + 1n, text: "hi" },
    memory: ["profile"],
    groups: { workspace: [{ name: "shell" }] },
  })
  expect(job.memory).toEqual(["profile"])
  const shell = { name: "shell", description: "", parameters: { type: "object", properties: {} } }
  expect(job.groups.workspace).toEqual([shell])
  expect(job.inputs.big).toBe(2n ** 64n + 1n)
  expect(job.skills).toEqual([])
  expect(job.num_workers).toBe(8)
  expect(job.llm_config).toBeNull()
  expect(parseJob(decode(encode(job)))).toEqual(job)

  const plain = parseJob(BASE)
  expect(plain.inputs).toEqual({})
  // Defaults are fresh per parse, so one job's change can't reach another.
  plain.inputs.x = 1
  plain.skills.push("s")
  expect(parseJob(BASE).inputs).toEqual({})
  expect(parseJob(BASE).skills).toEqual([])
})

test("bad jobs are refused", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ pin: "pins/abc" }, "pin"],
    [{ log: "r1.jsonl" }, "log"],
    [{ flow: "/etc/flow.yaml" }, "flow"],
    [{ groups: { ask_user: [] } }, "groups"],
    [{ groups: { ask: [] } }, "groups"],
    [{ extra: 1 }, "an extra field"],
    [{ kind: "debrief" }, "kind"],
    [{ kind: "backward" }, "kind"],
    [{ memory: { session: { kind: "session", storage: "/s.db" } } }, "memory"],
    [{ env: { VLLM_BASE_URL: "http://x/v1" } }, "an extra field"],
    // A job names the store its run may use, or null for none, and which of its connections: never a secret, and
    // never left out, so a run can't fall back to the user's own logins.
    [{ connections: undefined }, "connections"],
    [{ connections: "office/connections/auth.json" }, "connections"],
    [{ allow_connections: undefined }, "allow_connections"],
    [{ api_key: "sk-1" }, "an extra field"],
    [{ feedback: 1 }, "an extra field"],
    [{ learnable: true }, "an extra field"],
    // How runs connect is the office's record, not the run's: a job names no parent.
    [{ parent: { run_id: "run-card", node: "ask" } }, "an extra field"],
    [{ num_workers: 1.5 }, "num_workers"],
    [{ kind: "resume" }, "kind"],
    [{ advance: false }, "advance"],
    [{ deliver: [{ id: "d1", op: "steer", inbox: "steers", event: "hi" }] }, "deliver"],
    [{ deliver: [{ id: "", op: "cancel" }] }, "deliver"],
    [{ deliver: [{ op: "cancel" }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "send", inbox: "steers" }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "send", event: "hi" }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "complete", call_id: "r1/ask", result: {} }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "complete", call_id: "r1/ask", result: { output: 1, error: "x" } }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "complete", call_id: "r1/ask", result: { error: 3 } }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "complete", result: { output: 1 } }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "cancel", inbox: "steers" }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "interrupt", inbox: "steers" }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "interrupt", inbox: "steers", until: "later" }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "interrupt", inbox: "steers", until: "turn", seen: -1 }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "interrupt", inbox: "steers", until: "turn", seen: 1.5 }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "interrupt", inbox: "steers", until: "turn", standing: false }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "release", call_id: "r1/n/1/0", note: "" }] }, "deliver"],
    [{ deliver: [{ id: "d1", op: "release", note: "approved" }] }, "deliver"],
  ]
  for (const [change, field] of cases) {
    const label = JSON.stringify(change)
    expect(() => parseJob({ ...BASE, ...change }), label).toThrow(JobError)
    expect(() => parseJob({ ...BASE, ...change }), label).toThrow(new RegExp(`^${field}: `))
  }
})

test("a job carries deliveries and the advance flag", () => {
  const deliver = [
    { id: "d1", op: "send", inbox: "steers", event: "hi" },
    { id: "d2", op: "complete", call_id: "r1/ask", result: { output: "Paris" } },
    { id: "d3", op: "close", inbox: "steers" },
    { id: "d4", op: "interrupt", inbox: "steers", until: "turn" },
    { id: "d4b", op: "interrupt", inbox: "steers", until: "now" },
    { id: "d4c", op: "interrupt", inbox: "steers", until: "turn", seen: 0, by: { kind: "user", name: "ngocbh" } },
    { id: "d5", op: "cancel" },
    { id: "d6", op: "release", call_id: "r1/n/1/0", note: "approved by @ngocbh" },
    { id: "d7", op: "release", call_id: "r1/n/1/1" },
  ]
  const job = parseJob({ ...BASE, kind: "advance", deliver, advance: false })
  expect(job.kind).toBe("advance")
  expect(job.deliver).toEqual(deliver as typeof job.deliver)
  expect(job.advance).toBe(false)
  expect(parseJob(JSON.parse(JSON.stringify(job)))).toEqual(job)

  const chat = parseJob(BASE)
  expect(chat.deliver).toEqual([])
  expect(chat.advance).toBe(true)
})

test("a bad delivery error holds no input value", () => {
  let caught: unknown
  try {
    parseJob({ ...BASE, deliver: [{ id: "d1", op: "send", inbox: 7, event: "sk-SECRET-123" }] })
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(JobError)
  const error = caught as JobError
  expect(error.message).not.toContain("sk-SECRET-123")
  expect(inspect(error)).not.toContain("sk-SECRET-123")
  expect(error.message).toContain("deliver")
})

test("person flow is relative to the person directory", () => {
  expect(personFlow("minh", "../../shared/flows/chat.yaml")).toBe("people/minh/../../shared/flows/chat.yaml")
})

test("tool spec takes the description and parameters the tool declares", () => {
  const parameters = {
    type: "object",
    properties: {
      path: { type: "string" },
      offset: { type: "integer", default: 0 },
      limit: { anyOf: [{ type: "integer" }, { type: "null" }], default: null },
    },
    required: ["path"],
  }
  const spec = toolSpec("read_file", { description: "Read a file.\n\n`offset` is 0-based.", parameters })
  expect(spec).toEqual({ name: "read_file", description: "Read a file.\n\n`offset` is 0-based.", parameters })

  const empty = { type: "object", properties: {} }
  expect(toolSpec("noop", {})).toEqual({ name: "noop", description: "", parameters: empty })
})

test("tool spec uses the given name", () => {
  const parameters = { type: "object", properties: { text: {} }, required: ["text"] }
  const shout = { description: "Shout it.", parameters }
  const spec = toolSpec("yell", shout)
  expect([spec.name, spec.description, spec.parameters.required]).toEqual(["yell", "Shout it.", ["text"]])
})

test("group specs names tools by their keys", () => {
  const groups = groupSpecs({ workspace: workspaceToolFunctions(async () => "") })
  const names = groups.workspace!.map((s) => s.name)
  // The file tools: commands are the terminal group's.
  expect(names).toEqual(["read_file", "write_file", "edit_file", "list", "search"])
})

test("a bad job error holds no input value", () => {
  const data = {
    ...BASE,
    llm_config: { api_key: "sk-secret-0123456789" },
    pin: "sk-relative-pin",
    "sk-extra-key": "sk-value",
    groups: { ask_user: [] },
  }
  const injected = ["sk-secret-0123456789", "sk-relative-pin", "sk-extra-key", "sk-value"]
  let caught: unknown
  try {
    parseJob(data)
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(JobError)
  const error = caught as JobError
  expect(error.message).not.toContain("sk-")
  // Value by value: the inspected stack names the checkout's path, which may hold "sk-" itself.
  for (const value of injected) expect(inspect(error)).not.toContain(value)
  expect(error.message).toContain("pin")
  expect(error.cause).toBeUndefined()
  expect("cause" in error).toBe(false)
})

test("group specs builds a spec for each tool under its key", () => {
  const groups = groupSpecs({
    workspace: {
      read_file: { description: "Read." },
      shell: { parameters: { type: "object", properties: { cmd: {} } } },
    },
    company: { list_people: {} },
  })
  expect(Object.keys(groups)).toEqual(["workspace", "company"])
  expect(groups.workspace?.map((s) => s.name)).toEqual(["read_file", "shell"])
  expect(groups.workspace?.[0]?.description).toBe("Read.")
  expect(groups.workspace?.[1]?.parameters).toEqual({ type: "object", properties: { cmd: {} } })
  const empty = { type: "object", properties: {} }
  expect(groups.company).toEqual([{ name: "list_people", description: "", parameters: empty }])
})

test.each(["chat", "advance"])("a job of kind %s carries a seed", (kind) => {
  const seed = { log: "/abs/runs/r0/log.jsonl", env: { PATH: "/bin" }, cancel: true, hold: true, cut: "answer" as const }
  const job = parseJob({ ...BASE, kind, seed })
  expect(job.seed).toEqual(seed)
  expect(parseJob(JSON.parse(JSON.stringify(job)))).toEqual(job)
  expect(parseJob(BASE).seed).toBeNull()
})

test("a seed needs a chat or advance job, and an absolute log", () => {
  const seed = { log: "/abs/runs/r0/log.jsonl", env: { PATH: "/bin" }, cancel: false, hold: false, cut: "keep" }
  const cases: Record<string, unknown>[] = [
    { kind: "classify", seed },
    { seed: { ...seed, log: "runs/r0/log.jsonl" } },
    { seed: { ...seed, env: { PATH: 1 } } },
    { seed: { ...seed, extra: 1 } },
  ]
  for (const change of cases) {
    const label = JSON.stringify(change)
    expect(() => parseJob({ ...BASE, ...change }), label).toThrow(JobError)
    expect(() => parseJob({ ...BASE, ...change }), label).toThrow(/^seed: /)
  }

  let caught: unknown
  try {
    const env = { TOKEN: 7, KEY: "sk-SECRET-123" }
    parseJob({ ...BASE, seed: { log: "sk-SECRET-log", env, cancel: true, hold: false, cut: "keep" } })
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(JobError)
  const error = caught as JobError
  expect(error.message).not.toContain("sk-SECRET")
  expect(inspect(error)).not.toContain("sk-SECRET")
  expect(error.message).toContain("seed")
})

test("a job keeps its worker only when asked and never for a check", () => {
  expect(parseJob(BASE).keep).toBe(false)
  expect(parseJob({ ...BASE, keep: true }).keep).toBe(true)
  expect(parseJob({ ...BASE, kind: "advance", keep: true }).keep).toBe(true)
  expect(() => parseJob({ ...BASE, kind: "check", keep: true })).toThrow(/^keep: /)
})

test("a classify job never keeps", () => {
  expect(parseJob({ ...BASE, kind: "classify" }).kind).toBe("classify")
  expect(() => parseJob({ ...BASE, kind: "classify", keep: true })).toThrow(JobError)
  expect(() => parseJob({ ...BASE, kind: "classify", keep: true })).toThrow(/^keep: /)
})

test("a job marks which of its memories the worker may change, none by default", () => {
  expect(parseJob({ ...BASE, memory: ["profile", "notes"] }).writable).toEqual([])
  expect(parseJob({ ...BASE, memory: ["profile", "notes"], writable: ["notes"] }).writable).toEqual(["notes"])
  expect(() => parseJob({ ...BASE, memory: ["profile"], writable: ["notes"] })).toThrow(/^writable: /)
})

test("a job carries whom its background calls may not sign as, and whether the worker holds their notes", () => {
  const plain = parseJob(BASE)
  expect([plain.background, plain.hold_notes]).toEqual([null, false])
  const labels = { people: ["minh", "Minh Tran"], reserved: { shell: ["terminal_run"] }, signers: ["review r1"] }
  const job = parseJob({ ...BASE, kind: "advance", background: labels, hold_notes: true })
  expect([job.background, job.hold_notes]).toEqual([labels, true])
  expect(() => parseJob({ ...BASE, background: { people: [""], reserved: {}, signers: [] } })).toThrow(JobError)
  expect(() => parseJob({ ...BASE, background: { people: [], reserved: {}, signers: [""] } })).toThrow(JobError)
})

test("a delivery cancels background calls of an inbox, all or those it names", () => {
  const deliver = [
    { id: "d1", op: "cancel_background", inbox: "messages", by: { kind: "user", name: "ngocbh" } },
    { id: "d2", op: "cancel_background", inbox: "messages", handles: ["r/n/1/0"] },
  ] as const
  expect(parseJob({ ...BASE, kind: "advance", deliver: [...deliver] }).deliver).toEqual([...deliver])
  const none = [{ id: "d3", op: "cancel_background", inbox: "messages", handles: [] }] as const
  expect(() => parseJob({ ...BASE, kind: "advance", deliver: [...none] as never })).toThrow(JobError)
})

test("tool spec takes a tool's background, and says nothing of one it lacks", () => {
  const background = { wait: 5, max_wait: 120, time_limit: null as number | null }
  expect(toolSpec("run", { resumable: true, background: { ...background } })).toEqual({
    name: "run", description: "", parameters: { type: "object", properties: {} }, resumable: true, background,
  })
  expect(toolSpec("read", {})).not.toHaveProperty("background")
})

test("a run is allowed only the connection its llm_config names, in its store; one on no store, or naming none, gets none", () => {
  const store = "/office/connections/auth.json"
  expect(connectionFields(store, { connection: "chatgpt", provider: "openai", model: "gpt-5" })).toEqual({
    connections: store,
    allow_connections: ["chatgpt"],
  })
  expect(connectionFields(store, { provider: "openai", model: "gpt-5" })).toEqual({ connections: store, allow_connections: [] })
  expect(connectionFields(store, null)).toEqual({ connections: store, allow_connections: [] })
  expect(connectionFields(null, { connection: "office" })).toEqual({ connections: null, allow_connections: [] })
})
