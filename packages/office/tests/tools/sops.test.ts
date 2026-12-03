/** The `sop` tool group: an employee's SOP tools over the office's `SopHost`, bound to the calling thread, and the
 *  start's schema, built from the forms of the SOPs at the thread's commit. */
import { ToolSet } from "@ngocbh/yian/tools"
import { expect, test } from "bun:test"
import type { SopForm } from "@opencorp/protocol"
import { groupSpecs, toolSpec } from "../../src/runtime/worker/job.ts"
import { BaseHandlers, remoteTool } from "../../src/runtime/worker/rpc.ts"
import { build } from "../../src/tools/index.ts"
import { type SopCaller, type SopHost, sopTools, startParameters, type ThreadView } from "../../src/tools/sops.ts"
import { officeEnd } from "../runtime/worker/helpers.ts"
import { session } from "./helpers.ts"

/** A review takes a change, which names who made it; a triage takes a change of its own shape and an Optional note. */
const FORMS: SopForm[] = [
  {
    name: "review",
    description: "Review a change.",
    inputs: {
      $defs: {
        change: { additionalProperties: false, properties: { by: { $ref: "#/$defs/person" } }, type: "object" },
        person: { properties: { name: { type: "string" } }, type: "object" },
      },
      additionalProperties: false,
      properties: { change: { $ref: "#/$defs/change" } },
      required: ["change"],
      type: "object",
    },
  },
  {
    name: "triage",
    description: null,
    inputs: {
      $defs: { change: { properties: { title: { type: "string" } }, type: "object" } },
      additionalProperties: false,
      properties: { change: { $ref: "#/$defs/change" }, note: { anyOf: [{ type: "string" }, { type: "null" }] } },
      required: ["change"],
      type: "object",
    },
  },
]

const VIEW: ThreadView = {
  thread: "01JA1H0000000000000000000T",
  name: "review r1",
  sop: "review",
  status: "queued",
  waiting_on: [],
  note: null,
  run: null,
}

/** A host that records each call it gets. */
function host(): SopHost & { calls: unknown[][] } {
  const calls: unknown[][] = []
  return {
    calls,
    list: async (caller) => (calls.push(["list", caller]), { sops: [{ sop: "review", description: "Review a change." }] }),
    start: async (caller, callId, sop, inputs) => (calls.push(["start", caller, callId, sop, inputs]), VIEW),
    status: async (caller, thread) => (calls.push(["status", caller, thread]), thread == null ? [VIEW] : VIEW),
    message: async (caller, callId, thread, text) => (
      calls.push(["message", caller, callId, thread, text]), { thread, sent: true, as: "turn" }
    ),
    stop: async (caller, thread) => (calls.push(["stop", caller, thread]), { thread, stopped: true, why: null }),
  }
}

const CALLER: SopCaller = { session: "01JA1H0000000000000000000S", runId: "run-1" }
const CALL = { callId: "run-1/reply/1/0" }

test("the group's tools: list, start, status, message and stop; the three that act are resumable by their call id", () => {
  const tools = sopTools(host(), CALLER, FORMS)
  expect(Object.keys(tools)).toEqual(["list", "start", "status", "message", "stop"])
  const specs = groupSpecs({ sop: tools }).sop!
  expect(specs.map((spec) => [spec.name, spec.resumable === true])).toEqual([
    ["list", false],
    ["start", true],
    ["status", false],
    ["message", true],
    ["stop", true],
  ])
  expect(specs.map((spec) => spec.parameters.type)).toEqual(["object", "object", "object", "object", "object"])
})

test("start's schema names each SOP in an enum, and takes inputs of any one SOP's schema, titled by its name", () => {
  const parameters = startParameters(FORMS)
  expect(parameters).toMatchObject({
    type: "object",
    additionalProperties: false,
    required: ["sop", "inputs"],
    properties: { sop: { type: "string", enum: ["review", "triage"] } },
  })
  const inputs = (parameters.properties as Record<string, { anyOf: Record<string, unknown>[] }>).inputs!
  expect(inputs.anyOf.map((branch) => branch.title)).toEqual(["review", "triage"])
  // Each SOP's $defs move to the root, under keys of its own, and its refs follow them.
  expect(parameters.$defs).toEqual({
    "review.change": { additionalProperties: false, properties: { by: { $ref: "#/$defs/review.person" } }, type: "object" },
    "review.person": { properties: { name: { type: "string" } }, type: "object" },
    "triage.change": { properties: { title: { type: "string" } }, type: "object" },
  })
  expect(inputs.anyOf[0]).toEqual({
    additionalProperties: false,
    properties: { change: { $ref: "#/$defs/review.change" } },
    required: ["change"],
    title: "review",
    type: "object",
  })
  expect(inputs.anyOf[1]!.properties).toEqual({
    change: { $ref: "#/$defs/triage.change" },
    note: { anyOf: [{ type: "string" }, { type: "null" }] },
  })
  // With no $defs anywhere, none at the root.
  expect(startParameters([{ name: "sum", description: null, inputs: { properties: {}, type: "object" } }])).not.toHaveProperty(
    "$defs",
  )
})

test("each tool calls the host as the calling thread, the acting ones with their call id", async () => {
  const h = host()
  const tools = sopTools(h, CALLER, FORMS)
  expect(await tools.list!.call({}, CALL)).toEqual({ sops: [{ sop: "review", description: "Review a change." }] })
  expect(await tools.start!.call({ sop: "review", inputs: { change: { by: { name: "Lan" } } } }, CALL)).toEqual(VIEW)
  expect(await tools.status!.call({}, CALL)).toEqual([VIEW])
  expect(await tools.status!.call({ thread: VIEW.thread }, CALL)).toEqual(VIEW)
  await tools.message!.call({ thread: VIEW.thread, text: "Look at the tests." }, CALL)
  await tools.stop!.call({ thread: VIEW.thread }, CALL)
  expect(h.calls).toEqual([
    ["list", CALLER],
    ["start", CALLER, CALL.callId, "review", { change: { by: { name: "Lan" } } }],
    ["status", CALLER, null],
    ["status", CALLER, VIEW.thread],
    ["message", CALLER, CALL.callId, VIEW.thread, "Look at the tests."],
    ["stop", CALLER, VIEW.thread],
  ])
})

test("arguments the model got wrong are refused before the host hears of them", async () => {
  const h = host()
  const tools = sopTools(h, CALLER, FORMS)
  const refused = async (call: () => unknown) => {
    try {
      await call()
    } catch (error) {
      return (error as Error).message
    }
    return null
  }
  expect(await refused(() => tools.start!.call({ sop: 3, inputs: {} }, CALL))).toBe("`sop` must be the name of one of your SOPs")
  for (const inputs of [[], "x", 5]) {
    expect(await refused(() => tools.start!.call({ sop: "review", inputs }, CALL))).toBe(
      "`inputs` must be an object of the SOP's inputs",
    )
  }
  expect(await refused(() => tools.start!.call({ sop: "review", inputs: {} }, {}))).toBe("sop_start needs its call id")
  expect(await refused(() => tools.message!.call({ thread: VIEW.thread, text: " " }, CALL))).toBe("`text` is blank: write the message")
  for (const thread of [5, "", null]) {
    expect(await refused(() => tools.stop!.call({ thread }, CALL))).toBe("`thread` must be a thread's id")
    expect(await refused(() => tools.message!.call({ thread, text: "hi" }, CALL))).toBe("`thread` must be a thread's id")
  }
  expect(await refused(() => tools.status!.call({ thread: 5 }, CALL))).toBe("`thread` must be a thread's id")
  expect(h.calls).toEqual([])
})

test("yian takes the group as a model's tools: each schema is one it accepts", async () => {
  const tools = sopTools(host(), CALLER, FORMS)
  const rpc = await officeEnd(new BaseHandlers({ tools: { sop: tools } }))
  const set = new ToolSet({ sop: Object.entries(tools).map(([name, tool]) => remoteTool(rpc, "sop", toolSpec(name, tool))) })
  expect(set.groups).toEqual(["sop"])
})

test("the group is built for a thread with a host and the forms of its SOPs, and is empty without them", () => {
  const s = session({ person: "minh" })
  const ctx = { session: s, runId: "run-1", sops: host() }
  expect(Object.keys(build(["sop"], { ...ctx, sopForms: FORMS }).sop!)).toEqual(["list", "start", "status", "message", "stop"])
  expect(build(["sop"], { ...ctx, sopForms: [] })).toEqual({ sop: {} })
  expect(build(["sop"], { session: s, runId: "run-1", sopForms: FORMS })).toEqual({ sop: {} })
  expect(build(["sop"], { sops: host(), sopForms: FORMS })).toEqual({ sop: {} })
})
