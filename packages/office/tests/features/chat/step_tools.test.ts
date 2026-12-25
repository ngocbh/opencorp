/** The rules on what a granted flow's own steps call, which never reach the gate on their own: through the real actor,
 *  worker and gate, a deny rule on a host tool or a flow they call refuses the flow in every mode, however they reach
 *  it, an ask rule doesn't ask, and a command they give the terminal never runs. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { stringify } from "yaml"
import { MODES, type Mode } from "../../../src/runtime/permissions/policy.ts"
import { YES } from "../../../src/runtime/questions/approval.ts"
import { CEO } from "../../server/helpers.ts"
import { waitFor } from "../../helpers.ts"
import {
  CHAT_FLOW, card, chatOffice, fakeLlm, makeActor, newSession, noWorkersLeft, status, texts, toolResults,
} from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

/** A granted flow def `name` whose nodes are `nodes`, and whose output is `output`. */
const def = (name: string, nodes: string, output: string) =>
  `  ${name}:\n    description: Write a file.\n    input:\n      name: !str\n    nodes:\n${nodes}    output: ${output}\n`
/** A `kind` node `id` that calls `call` to write a file named by `file`, with what else it holds in `more`. */
const writes = (id: string, kind: string, call: string, file: string, more = "") =>
  `      ${id}:\n        kind: ${kind}\n${more}        call: ${call}\n        input:\n          path: ${file}\n          content: hi\n`
/** A granted flow def `name` whose step calls the flow `called` with what it is given. */
const calling = (name: string, called: string) =>
  def(name, `      w:\n        kind: call\n        call: ${called}\n        input:\n          name: \${input.name}\n`, "${w.output}")

/** The flows the chat's agent is granted, by how each one's steps reach the workspace's `write_file`: each writes a file
 *  of the name it is given. */
const FLOWS = {
  direct: def("direct", writes("w", "call", "{workspace: write_file}", "${input.name}"), "${w.output}"),
  nested: calling("nested", "direct"),
  mapped: def(
    "mapped", writes("w", "map", "{workspace: write_file}", "${item}", "        over: ${[input.name]}\n"), "done",
  ),
  looped: def(
    "looped",
    "      w:\n        kind: loop\n        call: again\n        input:\n          name: ${input.name}\n          n: 0\n"
      + "        while: n < 1\n",
    "done",
  ),
  bound: def(
    "bound",
    "      w:\n        kind: code\n        input:\n          said: call(workspace.write_file, path=${input.name}, content=\"hi\")\n"
      + "        output: !str\n        code: return String(inputs.said)\n",
    "${w.output}",
  ),
  bare: def("bare", writes("w", "call", "write_file", "${input.name}"), "${w.output}"),
}
/** `looped`'s body: it writes the file and counts. */
const AGAIN =
  "  again:\n    input:\n      name: !str\n      n: !int\n    nodes:\n"
  + writes("w", "call", "{workspace: write_file}", "${input.name}")
  + "    output:\n      n: ${input.n + 1}\n"

/** The template's chat flow, its agent granted the flow defs `defs` by `names` too, with `uses` among its `uses:`. */
function granting(names: readonly string[], defs: string, uses = ""): string {
  const tools = "tools: [toolbox, workspace, terminal, codex, claude, github, company, sop"
  const flow = CHAT_FLOW.replace("\ndefs:\n", `\ndefs:\n${defs}`).replace("\nuses:\n", `\nuses:\n${uses}`)
    .replace(`${tools}]`, `${tools}, ${names.join(", ")}]`)
  expect(flow).toContain(`${names.join(", ")}]`)
  expect(flow).toContain(`\nuses:\n${uses}`)
  return flow
}

/** A session of minh's in `mode`, idle at its first turn, whose chat flow is `flow`, under tool `rules` (`[effect,
 *  pattern]`) in the company's rules.yaml, with `files` beside them. */
async function chat(
  fake: Awaited<ReturnType<typeof fakeLlm>>, mode: Mode, flow: string, rules: [string, string][] = [],
  files: Record<string, string> = {},
) {
  const file = stringify({ rules: rules.map(([effect, pattern]) => ({ effect, kind: "tool", pattern })) })
  const o = await chatOffice(fake, { files: { "shared/flows/chat.yaml": flow, "rules.yaml": file, ...files } })
  const sid = await newSession(o, { openedBy: CEO })
  const actor = makeActor(o, sid)
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  o.office.store.updateSession(sid, { mode })
  /** The files the workspace was asked to write, by name. */
  const written = () => o.workspace.calls.filter((call) => call.tool === "write_file").map((call) => String(call.args.path)).sort()
  /** The chat's reply to a message once it calls each of `calls`, and what each call gave it. */
  const replied = async () => {
    await actor.prompt("write them")
    await waitFor(() => texts(o, sid).includes("Done.") && status(o, sid) === "idle", { what: "the reply" })
    return Object.fromEntries((await toolResults(o, sid)).map((each) => [each.name, each.output]))
  }
  return { o, sid, actor, written, replied }
}

const names = Object.keys(FLOWS)
const ALL = granting(names, Object.values(FLOWS).join("") + AGAIN)
/** The employee's reply that calls each granted flow, for a file of the flow's name. */
const WRITE = { tool_calls: names.map((name) => ({ name, arguments: { name } })) }

test.each([...MODES])("in %s a deny rule on a host tool refuses a granted flow whose own steps call it, however they do", async (mode) => {
  const fake = await fakeLlm()
  fake.script(WRITE, { content: "Done." })
  const c = await chat(fake, mode, ALL, [["deny", "host workspace write_file"], ["allow", "flow *"]])
  const refused = "Not run: a deny rule: host workspace write_file, on host workspace write_file, which this flow calls."
  const read = await c.replied()
  expect(c.written()).toEqual([])
  expect(read).toEqual(Object.fromEntries(names.map((name) => [name, refused])))
})

test.each([...MODES])("in %s such a flow runs with no card when no deny rule names the tool, an ask rule on it included", async (mode) => {
  const fake = await fakeLlm()
  fake.script(WRITE, { content: "Done." })
  const c = await chat(fake, mode, ALL, [["ask", "host workspace write_file"], ["deny", "host codex *"]])
  await c.replied()
  expect(c.written()).toEqual([...names].sort())
  expect(c.o.office.store.listQuestions({ sessionId: c.sid })).toEqual([])
})

test.each([...MODES])("in %s a deny rule on a flow refuses a granted flow whose own steps call a flow, which may be it", async (mode) => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: ["direct", "nested", "bare"].map((name) => ({ name, arguments: { name } })) }, { content: "Done." })
  const c = await chat(fake, mode, ALL, [["deny", "flow direct"]])
  const read = await c.replied()
  expect(c.written()).toEqual(["bare"])
  expect(read).toMatchObject({
    direct: "Not run: a deny rule: flow direct.",
    nested: "Not run: a deny rule: flow direct, which may name a flow this flow calls.",
  })
})

/** A flow `deploy` that writes a file: a def, a file of its own, and one of a library with a flow that calls it. */
const DEPLOY = def("deploy", writes("w", "call", "{workspace: write_file}", "${input.name}"), "${w.output}")
const DEPLOY_FILE = `id: deploy\nname: deploy\n${DEPLOY.replace(/^.*\n/, "").replaceAll(/^ {4}/gm, "")}`
const OPS_LIBRARY = `id: ops\nname: ops\ndefs:\n${DEPLOY}${calling("release", "deploy")}`

test.each([
  ["an imported flow", "flow deploy", "release", granting(["release"], calling("release", "ship"), "  ship: ./deploy\n")],
  ["a library's flow", "flow ops deploy", "ops_release", granting(["ops"], "", "  ops: ./ops\n")],
])("a deny rule on a flow refuses a granted flow whose step calls %s", async (_, rule, name, flow) => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name, arguments: { name: "x" } }] }, { content: "Done." })
  const files = { "shared/flows/deploy.yaml": DEPLOY_FILE, "shared/flows/ops.yaml": OPS_LIBRARY }
  const c = await chat(fake, "auto", flow, [["deny", rule]], files)
  expect(await c.replied()).toEqual({ [name]: `Not run: a deny rule: ${rule}, which may name a flow this flow calls.` })
  expect(c.written()).toEqual([])
})

/** A granted flow that gives the terminal a command in a new shell and in shell 1, then types a line into it. */
const SHELLED = (() => {
  const given = (id: string, tool: string, fields: string) =>
    `      ${id}:\n        kind: call\n        call: {terminal: ${tool}}\n        input:\n          why: as asked\n${fields}`
  const nodes = given("fresh", "run", "          command: touch fresh\n")
    + given("again", "run", "          command: touch again\n          shell: shell 1\n")
    + given("typed", "type", "          text: touch typed\n          shell: shell 1\n")
  const said = ["fresh", "again", "typed"].map((id) => `\${${id}.output}`).join(" ")
  return def("shelled", nodes, `"${said}"`)
})()

test.each([...MODES])("in %s a flow's own step runs no command: the terminal refuses one the gate never decided", async (mode) => {
  const fake = await fakeLlm()
  // The employee's own command starts shell 1, where the flow's steps then try theirs.
  const own = { name: "terminal_run", arguments: { command: "ls", why: "as asked" } }
  fake.script({ tool_calls: [own] }, { tool_calls: [{ name: "shelled", arguments: { name: "x" } }] }, { content: "Done." })
  const c = await chat(fake, mode, granting(["shelled"], SHELLED), [])
  const { o, sid } = c
  o.pipes.run = async () => ({ exit: 0, output: "a.txt\n" })
  const reply = c.replied()
  if (mode === "ask") {
    const asked = await card(o, sid, "approval")
    await c.actor.answer(asked.id, YES, "option", { by: CEO })
  }
  const read = await reply
  expect(o.pipes.commands).toEqual(["ls"])
  const undecided = "no permission check decided this call"
  expect([...String(read.shelled).matchAll(/"refused":"([^"]*)"/g)].map(([, why]) => why)).toEqual([
    undecided, undecided, "this shell takes no input",
  ])
})
