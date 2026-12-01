/** The tool modules' tools a flow's own steps call, read from its static graph: a granted flow's, which the gate
 *  weighs before an agent's call of it, and a whole SOP's, which the office weighs before it starts. */
import fs from "node:fs"
import path from "node:path"
import { expect, test } from "bun:test"
import { loadConfined } from "../../../src/company/flows.ts"
import { flowModuleTools, ownModuleTools } from "../../../src/runtime/worker/wraps.ts"
import { tempDir } from "../../helpers.ts"

/** A module of three tools. */
const OPS = `const tool = (name) => ({
  name, description: name, parameters: { type: "object", properties: { n: { type: "integer" } } }, execute: async () => name,
})
export const step = tool("step")
export const rate = tool("rate")
export const price = tool("price")
`

/** An SOP that calls `ops.step` in a loop, `ops.rate` in a child def's map, and grants its agent `priced`, a flow that
 *  calls `ops.price`, which only the agent's call of it runs. */
const SOP =
  "id: sop\nname: sop\ninput:\n  n: !int\nuses:\n  ops: ./ops.ts\ndefs:\n" +
  "  rated:\n    input:\n      n: !int\n    nodes:\n      each:\n        kind: map\n        over: ${[input.n]}\n" +
  "        call: {ops: rate}\n        input:\n          n: ${item}\n    output: ${each.output}\n" +
  "  priced:\n    description: Price it.\n    input:\n      n: !int\n    nodes:\n      priced:\n        kind: call\n" +
  "        call: {ops: price}\n        input:\n          n: ${input.n}\n    output: ${priced.output}\n" +
  "nodes:\n  counted:\n    kind: loop\n    call: {ops: step}\n    input:\n      n: ${input.n}\n    while: n < 2\n" +
  "  rate:\n    kind: call\n    call: rated\n    input:\n      n: ${input.n}\n" +
  "  work:\n    kind: agent\n    tools: [priced]\n    input:\n      n: ${input.n}\n    output: !str\n" +
  '    prompt: "${n}"\noutput: ${work.output}\n'

/** `files` written in a new folder, and the flow `main` there loaded confined to it. */
async function loaded(files: Record<string, string>, main: string) {
  const dir = tempDir()
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
  return loadConfined(dir, path.join(dir, main))
}

test("a whole flow's own steps' module tools are listed, in its child flows too, but not a flow its agent grants", async () => {
  const flow = await loaded({ "sop.yaml": SOP, "ops.ts": OPS }, "sop.yaml")
  expect(ownModuleTools(flow)).toEqual([{ alias: "ops", export: "step" }, { alias: "ops", export: "rate" }])
  // The agent's flow tool is weighed when the agent calls it.
  expect(flowModuleTools(flow, "work", "priced")).toEqual([{ alias: "ops", export: "price" }])
})

test("a flow whose steps call no module tool lists none", async () => {
  const plain = "id: plain\nname: plain\ninput:\n  n: !int\nnodes:\n  work:\n    kind: agent\n    input:\n" +
    '      n: ${input.n}\n    output: !str\n    prompt: "${n}"\noutput: ${work.output}\n'
  expect(ownModuleTools(await loaded({ "plain.yaml": plain }, "plain.yaml"))).toEqual([])
})
