/** What the office reads of a flow it runs as a session's: its inputs, its inboxes, its message inbox and the inboxes
 *  its agents steer from. */
import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { type FlowShape, readShape } from "../../src/company/flow_shape.ts"
import { loadConfined } from "../../src/company/flows.ts"
import { tempDir } from "../helpers.ts"
import { REVIEW_SOP, STEADY_SOP, TASK_SOP } from "./helpers.ts"

setDefaultTimeout(30_000)

/** The company template's root, whose shared flows the chats run. */
const TEMPLATE = fileURLToPath(new URL("../../src/company/template/", import.meta.url))

/** `shape` as plain data: its inputs, its inboxes by name with whether each takes messages, its message inbox and its
 *  steer inboxes. */
function plain(shape: FlowShape) {
  const inboxes = Object.fromEntries([...shape.inboxes].map(([name, inbox]) => [name, inbox.message]))
  return { inputs: shape.inputs, memories: shape.memories, inboxes, message: shape.message, steer: shape.steer }
}

/** The shape of `text`, written as `flow.yaml` in a fresh folder that stands for a pinned commit. */
async function shapeOf(text: string): Promise<FlowShape> {
  const pin = tempDir()
  fs.writeFileSync(path.join(pin, "flow.yaml"), text)
  return readShape(pin, "flow.yaml")
}

test("the chat's shape: its inboxes take messages, its reply steers from messages, and its fold, inside compact_history, from fold_stop", async () => {
  expect(plain(await readShape(TEMPLATE, "shared/flows/chat.yaml"))).toEqual({
    inputs: [
      "messages", "queued", "fold_stop", "person", "talking_to", "summary", "history", "turns", "max_turns", "profile",
      "model",
    ],
    memories: ["profile"],
    inboxes: { messages: true, queued: true, fold_stop: true },
    message: "messages",
    // In node order: the turn's context, which folds, comes before its reply.
    steer: ["fold_stop", "messages"],
  })
})

/** The office's source root, whose features hold the flows the office runs as its own. */
const SRC = fileURLToPath(new URL("../../src/", import.meta.url))

/** Every flow the office ships, as its root and path there: the template's, and the office's own. */
const SHIPPED: [root: string, flow: string][] = [
  [TEMPLATE, "shared/flows/chat.yaml"],
  [TEMPLATE, "shared/flows/compact_history.yaml"],
  [TEMPLATE, "shared/flows/drive_harness.yaml"],
  [TEMPLATE, "shared/flows/issue_to_pr.yaml"],
  [SRC, "features/chat/flows/ask.yaml"],
  [SRC, "features/chat/flows/compact_history.yaml"],
  [SRC, "features/chat/flows/side_chat.yaml"],
  [SRC, "features/chat/flows/profile_manager.yaml"],
  [SRC, "features/reach/flows/learn_hq.yaml"],
  [SRC, "features/reach/flows/reach_hq.yaml"],
  [SRC, "features/setup/flows/init.yaml"],
  [SRC, "models/flows/check_model.yaml"],
  [SRC, "runtime/permissions/flows/classify_command.yaml"],
  [SRC, "runtime/permissions/flows/owner_asked.yaml"],
]

test("the audits below read every flow file the office ships", () => {
  const found = fs.readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((file) => /(^|\/)flows\/[^/]+\.yaml$/.test(file))
  expect(SHIPPED.map(([root, flow]) => path.relative(SRC, path.join(root, flow))).sort()).toEqual(found.sort())
})

test.each(SHIPPED)("every inbox of a flow the office ships holds Messages, which carry their sender, never text [%s%s]", async (root, flow) => {
  // A person's, an employee's or a call's words reach an agent only as a signed Message: Yian sends no one's message
  // to an inbox that can't hold its author, and an agent reads an unsigned one as its own user's.
  const shape = await readShape(root, flow)
  for (const [name, inbox] of shape.inboxes) expect([name, inbox.message]).toEqual([name, true])
})

/** A compiled flow as the audit of flow tools walks it: each node's child flows, an agent's flow tools among them. */
interface Graph {
  nodes: ReadonlyMap<string, { flowTools?: readonly { name: string }[]; originChildren(): readonly unknown[] }>
}

/** The flows the agents of the flow at `flow` in `root`, and of every flow it runs, are granted as tools, by name. */
async function flowTools(root: string, flow: string): Promise<string[]> {
  const found: string[] = []
  const walk = (graph: Graph) => {
    for (const node of graph.nodes.values()) {
      found.push(...(node.flowTools ?? []).map((tool) => tool.name))
      for (const child of node.originChildren()) walk(child as Graph)
    }
  }
  walk((await loadConfined(root, path.join(root, flow))).compiled as unknown as Graph)
  return found
}

test.each(SHIPPED)("yian#1968: no agent of a flow the office ships is granted a flow as a tool [%s%s]", async (root, flow) => {
  // A `{role: user, text}` a model puts in a flow tool's arguments reaches that flow's agents unsigned, as their own
  // user's words: Yian signs a run's inputs (`signInputs`), not a flow tool's. A flow tool here waits for yian#1968.
  expect(await flowTools(root, flow)).toEqual([])
})

/** A flow that calls a def whose agent is granted another def, `shout`, as a tool. */
const SHOUTER = `id: shouter
name: shouter
defs:
  shout:
    description: Shout.
    input:
      text: !str
    nodes:
      loud:
        kind: code
        input:
          text: \${input.text}
        output: !str
        code: return inputs.text
    output: \${loud.output}
  greet:
    nodes:
      reply:
        kind: agent
        tools: [shout]
        prompt: hi
        output: !str
    output: \${reply.output}
nodes:
  greeted:
    kind: call
    call: greet
output: \${greeted.output}
`

test("the audit of flow tools finds one granted to an agent inside a child flow", async () => {
  const pin = tempDir()
  fs.writeFileSync(path.join(pin, "flow.yaml"), SHOUTER)
  expect(await flowTools(pin, "flow.yaml")).toEqual(["shout"])
})

test("the SOP that drives a harness steers both its drivers from its message inbox, which counts once", async () => {
  const shape = await readShape(TEMPLATE, "shared/flows/drive_harness.yaml")
  expect([shape.message, shape.steer, [...shape.inboxes.keys()]]).toEqual(["messages", ["messages"], ["messages"]])
})

test("a typed inbox takes values, and its type is Yian's", async () => {
  const shape = await shapeOf(REVIEW_SOP)
  expect(plain(shape)).toEqual({
    inputs: ["change", "messages", "verdicts"],
    memories: [],
    inboxes: { messages: true, verdicts: false },
    message: "messages",
    steer: ["messages"],
  })
  expect(shape.inboxes.get("verdicts")!.item).toMatchObject({ kind: "object", required: new Set(["approve", "note"]) })
})

test("an SOP with no inbox has no message inbox and steers from none", async () => {
  expect(plain(await shapeOf(TASK_SOP))).toEqual({
    inputs: ["task", "person", "talking_to"],
    memories: [],
    inboxes: {},
    message: null,
    steer: [],
  })
})

test("only messages that is an inbox of messages is the message inbox", async () => {
  const typed = [
    "id: counted", "name: counted", "input:", "  messages: !Inbox(int)", "nodes:", "  heard:", "    kind: call",
    "    call: take", "    input:", "      from: ${input.messages}", "      take: all", "output: ${heard.output.events}", "",
  ].join("\n")
  const shape = await shapeOf(typed)
  expect([shape.inboxes.get("messages")?.message, shape.message, shape.steer]).toEqual([false, null, []])
})

test("a flow that takes per-turn models keeps its queue as an inbox of messages, and steers from none", async () => {
  const shape = await shapeOf(STEADY_SOP)
  expect([shape.inputs.includes("model"), shape.inboxes.get("queued")?.message, shape.steer]).toEqual([true, true, []])
})

test("the choice a flow's model input takes: a connection's, a provider's, or none", async () => {
  expect((await readShape(TEMPLATE, "shared/flows/chat.yaml")).choice).toBe("connection")
  for (const flow of ["features/chat/flows/side_chat.yaml", "features/chat/flows/profile_manager.yaml"]) {
    expect((await readShape(SRC, flow)).choice).toBe("connection")
  }
  expect((await shapeOf(STEADY_SOP)).choice).toBe("provider")
  expect((await shapeOf(TASK_SOP)).choice).toBeNull()
  const typed = (type: string) => STEADY_SOP.replace("  model: !Optional(Model) null", `  model: ${type}`)
  const unread = STEADY_SOP.replace(/ {4}llm_config:\n.*\n.*\n/u, "").replace("  model: !Optional(Model) null", "  model: !Optional(str) null")
  expect(unread).not.toContain("llm_config")
  expect((await shapeOf(unread)).choice).toBeNull()
  // Required, it still takes the office's choice.
  expect((await shapeOf(typed("!Model"))).choice).toBe("provider")
})

test("whether a connection's choice names its provider: the shipped chats' does, an older company's and a provider's own doesn't", async () => {
  const names = async (text: string) => (await shapeOf(text)).namesProvider
  for (const [root, flow] of SHIPPED.filter(([, flow]) => /(^|\/)(chat|side_chat|profile_manager)\.yaml$/.test(flow))) {
    expect([flow, (await readShape(root, flow)).namesProvider]).toEqual([flow, true])
  }
  const choosing = (fields: string) => STEADY_SOP.replace(/ {4}llm_config:\n.*\n.*\n/u, "").replace(/ {2}Model: .*\n/u, `  Model: {${fields}}\n`)
  expect(await names(choosing("connection: str, provider: Optional(str), model: str"))).toBe(true)
  expect(await names(choosing("connection: str, model: str"))).toBe(false)
  expect([await names(STEADY_SOP), await names(TASK_SOP)]).toEqual([false, false])
})

test("a flow that doesn't load can't give its shape", async () => {
  const pin = tempDir()
  fs.writeFileSync(path.join(pin, "flow.yaml"), "id: x\nname: x\ninput:\n  a: !Nope\nnodes: {}\n")
  await expect(readShape(pin, "flow.yaml")).rejects.toThrow()
  await expect(readShape(pin, "missing.yaml")).rejects.toThrow(/does not exist/)
})
