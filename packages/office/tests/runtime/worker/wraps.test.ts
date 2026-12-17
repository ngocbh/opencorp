/** What a flow's own steps call, read from its static graph: a granted flow's, which the gate weighs before an agent's
 *  call of it, and a whole SOP's, which the office weighs before it starts. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"
import { loadConfined, writtenFiles } from "../../../src/company/flows.ts"
import { flowFiles, flowStepCalls, ownStepCalls, ownToolCalls } from "../../../src/runtime/worker/wraps.ts"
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

/** A run's groups: the codex group and the workspace's, and a lone tool named as its group. */
const GROUPS = {
  codex: [{ name: "start" }, { name: "send" }], workspace: [{ name: "write_file" }], propose: [{ name: "propose" }],
}
/** The same groups before the run starts, when only their names are known. */
const UNBUILT = { codex: null, workspace: null, propose: null }
/** A flow a step calls, whose name there no rule knows, and a memory's tool. */
const A_FLOW = [["flow", null], ["flow", null, null]]
const A_MEMORY_TOOL = ["memory", null, null]

/** `files` written in a new folder, and the flow `main` there loaded confined to it. */
async function loaded(files: Record<string, string>, main: string) {
  const dir = tempDir()
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
  return loadConfined(dir, path.join(dir, main))
}

/** What the steps `nodes` of an SOP that takes `n` call, in a run with `groups`; `head` goes before its nodes. */
async function called(nodes: string, groups: Parameters<typeof ownStepCalls>[1] = GROUPS, head = "") {
  const sop = `id: sop\nname: sop\ninput:\n  n: !int\n  notes: !FileMemory\nuses:\n  ops: ./ops.ts\n${head}nodes:\n${nodes}`
  return ownStepCalls(await loaded({ "sop.yaml": sop, "ops.ts": OPS }, "sop.yaml"), groups)
}
/** A `kind` node `id` that calls `call` with `n`, `more` among its fields. */
const step = (id: string, call: string, kind = "call", more = "", n = "${input.n}") =>
  `  ${id}:\n    kind: ${kind}\n${more}    call: ${call}\n    input:\n      n: ${n}\n`

test("a whole flow's own steps' calls are listed, in its child flows too, but not a flow its agent grants", async () => {
  const flow = await loaded({ "sop.yaml": SOP, "ops.ts": OPS }, "sop.yaml")
  expect(ownStepCalls(flow, GROUPS)).toEqual([["module", "ops", "step"], ...A_FLOW, ["module", "ops", "rate"]])
  // The agent's flow tool is weighed when the agent calls it.
  expect(flowStepCalls(flow, "work", "priced", GROUPS)).toEqual([["module", "ops", "price"]])
  // A flow tool the agent doesn't have can't be read.
  expect(flowStepCalls(flow, "work", "other", GROUPS)).toBeNull()
})

test("the tools a whole flow calls itself are listed with the first step that calls each, without the flows it calls", async () => {
  const flow = await loaded({ "sop.yaml": SOP, "ops.ts": OPS }, "sop.yaml")
  expect(ownToolCalls(flow, GROUPS)).toEqual([
    { step: "counted", words: ["module", "ops", "step"] }, { step: "rate/each", words: ["module", "ops", "rate"] },
  ])
  const twice = `id: sop\nname: sop\ninput:\n  n: !int\nuses:\n  ops: ./ops.ts\nnodes:\n${step("a", "{ops: rate}")}${step("b", "{ops: rate}")}`
  expect(ownToolCalls(await loaded({ "sop.yaml": twice, "ops.ts": OPS }, "sop.yaml"), GROUPS)).toEqual([
    { step: "a", words: ["module", "ops", "rate"] },
  ])
})

test("a flow whose steps call nothing lists nothing", async () => {
  const plain = "id: plain\nname: plain\ninput:\n  n: !int\nnodes:\n  work:\n    kind: agent\n    input:\n" +
    '      n: ${input.n}\n    output: !str\n    prompt: "${n}"\noutput: ${work.output}\n'
  expect(ownStepCalls(await loaded({ "plain.yaml": plain }, "plain.yaml"), GROUPS)).toEqual([])
})

// Drift guards: each way a step reaches each kind of tool is pinned as listed (see `flowStepCalls`).
test("a host tool, an MCP server's and a module's are listed by their words, whether called, mapped, looped or in a binding", async () => {
  for (const [written, inline, words] of [
    ["{codex: start}", "codex.start", ["host", "codex", "start"]],
    ["{github: merge}", "github.merge", ["mcp", "github", "merge"]],
    ["{ops: rate}", "ops.rate", ["module", "ops", "rate"]],
  ] as const) {
    const over = "    over: ${[input.n]}\n"
    const said = `  said:\n    kind: code\n    input:\n      x: call(${inline}, n=\${input.n})\n    output: !str\n    code: return "x"\n`
    const looped = `  a:\n    kind: loop\n    call: ${written}\n    input:\n      n: \${input.n}\n    while: n < 2\n`
    for (const nodes of [step("a", written), step("a", written, "map", over, "${item}"), looped, said]) {
      for (const groups of [GROUPS, UNBUILT]) expect([nodes, await called(nodes, groups)]).toEqual([nodes, [[...words]]])
    }
  }
  // Each once, in the order they are written.
  expect(await called(step("a", "{codex: start}") + step("b", "{ops: rate}") + step("c", "{codex: start}"))).toEqual([
    ["host", "codex", "start"], ["module", "ops", "rate"],
  ])
})

test("a tool named without its group is the tool of the group that has it; where none is known to, it may be any group's or server's", async () => {
  expect(await called(step("a", "start"))).toEqual([["host", "codex", "start"]])
  expect(await called(step("a", "propose"))).toEqual([["host", "propose"]])
  const any = [["host", null, "start"], ["mcp", null, "start"], ["host", "start"]]
  expect(await called(step("a", "start"), UNBUILT)).toEqual(any)
  expect(await called(step("a", "start"), { workspace: [{ name: "write_file" }] })).toEqual(any)
  expect(await called(step("a", "start", "map", "    over: ${[input.n]}\n", "${item}"), UNBUILT)).toEqual(any)
  expect(await called('  said:\n    kind: code\n    input:\n      x: call(start, n=${input.n})\n    output: !str\n    code: return "x"\n', UNBUILT))
    .toEqual(any)
})

test("a flow or a memory's tool a step calls is listed unnamed, with what that flow's steps call, and yian's own names aren't", async () => {
  const defs = "defs:\n  inner:\n    input:\n      n: !int\n    nodes:\n      b:\n        kind: call\n"
    + "        call: {codex: send}\n        input:\n          n: ${input.n}\n    output:\n      n: ${input.n}\n"
  const looped = "  a:\n    kind: loop\n    call: inner\n    input:\n      n: ${input.n}\n    while: n < 2\n"
  const said = '  said:\n    kind: code\n    input:\n      x: call(inner, n=${input.n})\n    output: !str\n    code: return "x"\n'
  const mapped = step("a", "inner", "map", "    over: ${[input.n]}\n", "${item}")
  for (const nodes of [step("a", "inner"), mapped, looped, said]) {
    const got = await called(nodes, GROUPS, defs)
    expect([nodes, got]).toEqual([nodes, expect.arrayContaining([...A_FLOW, ["host", "codex", "send"]])])
    expect(got).toHaveLength(3)
  }
  // A map of the flow over what a tool returns.
  const each = step("a", "inner", "map", "    over: call(ops.rate, n=${input.n})\n", "${item}")
  expect(await called(each, GROUPS, defs)).toEqual([...A_FLOW, ["host", "codex", "send"], ["module", "ops", "rate"]])
  const read = "  a:\n    kind: call\n    call: {notes: read}\n    input:\n      path: a.md\n"
  expect(await called(read)).toEqual([A_MEMORY_TOOL])
  // Mapped too. And a body written in the step is its own: it counts as what it calls.
  const reads = "  a:\n    kind: map\n    over: ${['a.md']}\n    call: {notes: read}\n    input:\n      path: ${item}\n"
  expect(await called(reads)).toEqual([A_MEMORY_TOOL])
  const written = "  a:\n    kind: call\n    input:\n      n: ${input.n}\n    nodes:\n      b:\n        kind: call\n"
    + "        call: {codex: send}\n        input:\n          n: ${input.n}\n    output:\n      n: ${input.n}\n"
  expect(await called(written)).toEqual([["host", "codex", "send"]])
  const waits = "  a:\n    kind: call\n    call: sleep\n    input:\n      for: 1s\n  b:\n    kind: call\n    call: ask\n"
    + "    input:\n      prompt: hi\n"
  expect(await called(waits)).toEqual([])
})

const NOTED = "input:\n  n: !int\nnodes:\n  a:\n    kind: call\n    call: {codex: send}\n    input:\n      n: ${input.n}\noutput:\n  n: ${input.n}\n"
const calls = (called: string) => NOTED.replace("{codex: send}", called)
const uses = (aliases: string) => `uses:\n${aliases}`
const file = (id: string, body: string, head = "") => `id: ${id}\nname: ${id}\n${head}${body}`

test("the files a flow runs are its own and each that a flow its steps call is written in, by real repo path", async () => {
  const inner = `defs:\n  priced:\n${NOTED.replaceAll(/^(?=.)/gm, "    ")}`
  const files = {
    // An alias that differs from the file's name, a flow in a flow, a library's def, a link, and a filled template.
    "main.yaml": file("main", "nodes:\n" + ["one", "{lib: priced}", "linked", "acme"].map((call, i) => step(`n${i}`, call)).join(""),
      "input:\n  n: !int\n" + uses("  one: ./outer\n  lib: ./library\n  linked: ./link\n  acme: ./acme\n")),
    "outer.yaml": file("outer", calls("again"), uses("  again: ./inner\n")),
    "inner.yaml": file("inner", NOTED),
    "library.yaml": file("library", inner),
    "real.yaml": file("real", NOTED),
    "acme.yaml": "id: acme\ntemplate: ./team\nfill:\n  who: Acme\n",
    "team.yaml": file("team", NOTED.replace("{codex: send}", '{codex: "{{who}}"}')),
  }
  const dir = tempDir()
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
  fs.symlinkSync("real.yaml", path.join(dir, "link.yaml"))
  const main = await loadConfined(dir, path.join(dir, "main.yaml"))
  const steps = ["outer.yaml", "inner.yaml", "library.yaml", "real.yaml", "team.yaml", "acme.yaml"]
  expect(flowFiles(main, dir, writtenFiles(main, dir))).toEqual({ own: ["main.yaml"], steps })
  // A filling is written in the template too.
  const acme = await loadConfined(dir, path.join(dir, "acme.yaml"))
  expect(flowFiles(acme, dir, writtenFiles(acme, dir))).toEqual({ own: ["acme.yaml", "team.yaml"], steps: [] })
  // A path that isn't a file in the pin is one that isn't known, and so is none.
  const missing = [null, "gone.yaml", os.tmpdir(), "../x.yaml"]
  expect(flowFiles(acme, dir, missing)).toEqual({ own: [null, null, null, null], steps: [] })
  // An agent's call of a flow it doesn't grant can't be read.
  expect(flowFiles(main, dir, ["main.yaml"], { node: "n0", tool: "one" })).toBeNull()
})

test("of the flows a company starts with, which an agent may grant or an SOP be, none calls a tool with its own steps", async () => {
  const root = fileURLToPath(new URL("../../../src/company/template/", import.meta.url))
  const flows = fs.readdirSync(path.join(root, "shared/flows")).filter((file) => file.endsWith(".yaml")).sort()
  const calls = flows.map(async (file) => {
    const flow = await loadConfined(root, path.join(root, "shared/flows", file))
    return [file, ownStepCalls(flow, UNBUILT)]
  })
  expect(Object.fromEntries(await Promise.all(calls))).toEqual({
    "chat.yaml": A_FLOW, "compact_history.yaml": A_FLOW, "drive_harness.yaml": [], "issue_to_pr.yaml": A_FLOW,
  })
})
