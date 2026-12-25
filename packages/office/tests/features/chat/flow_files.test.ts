/** Deny rules that name a flow by its file (`flow shared/flows/deploy.yaml`), through the real worker and gate: each
 *  refuses every call that runs the file, by any alias, through any flow, as a library's def or a template, and no other
 *  flow. A run's own commit says which file a rule names; HEAD says which rules there are, and that each names a file. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { stringify } from "yaml"
import { MODES, type Mode } from "../../../src/runtime/permissions/policy.ts"
import { YES } from "../../../src/runtime/questions/approval.ts"
import type { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { OfficeTool } from "../../../src/runtime/worker/rpc.ts"
import { git, person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import {
  CHAT_FLOW, card, fakeLlm, type HarnessOffice, makeHarness, noWorkersLeft, running, session, status, texts, toolResults,
} from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

/** A flow's body that gives the toolbox's `note` the name it is given. */
const NOTES = `description: Note a name.
input:
  name: !str
nodes:
  n:
    kind: call
    call: {toolbox: note}
    input: {name: "\${input.name}"}
output: \${n.output}
`
/** A flow's body whose one step calls the flow `called` with the name it is given. */
const calling = (called: string) => NOTES.replace("{toolbox: note}", called)
/** A flow file `id` of `body`, importing `uses`. */
const file = (id: string, body = NOTES, uses: Record<string, string> = {}) =>
  `id: ${id}\nname: ${id}\n${Object.keys(uses).length === 0 ? "" : stringify({ uses })}${body}`
/** A `defs:` entry `name` of `body`. */
const def = (name: string, body: string) => `  ${name}:\n${body.replaceAll(/^(?=.)/gm, "    ")}`

const DEPLOY = "shared/flows/deploy.yaml"
/** What the chat's flow imports, by alias. */
const USES = { ship: "./deploy", send: "./send", ops: "./ops" }
/** The flows of the chat's own file: `release` calls deploy.yaml through `nested`, `other` calls send.yaml, `inline`
 *  has a step with nodes of its own, and `deploy` only has deploy.yaml's name. */
const DEFS = [
  def("nested", calling("ship")), def("release", calling("nested")), def("other", calling("send")), def("deploy", NOTES),
  def("inline", `${NOTES.slice(0, NOTES.indexOf("  n:"))}  n:
    kind: call
    input: {name: "\${input.name}"}
    nodes:
      m:
        kind: call
        call: {toolbox: note}
        input: {name: "\${input.name}"}
    output: \${m.output}
output: \${n.output}
`),
].join("")
const TOOLS = "tools: [toolbox, workspace, terminal, codex, claude, github, company, sop"
const GRANTED = ["ship", "send", "release", "other", "deploy", "inline", "ops"]
/** The chat's flow, importing `uses`. */
function chatFlow(uses: Record<string, string> = USES): string {
  const imports = Object.entries(uses).map(([alias, ref]) => `  ${alias}: ${ref}\n`).join("")
  const flow = CHAT_FLOW.replace("\ndefs:\n", () => `\ndefs:\n${DEFS}`).replace("\nuses:\n", () => `\nuses:\n${imports}`)
    .replace(`${TOOLS}]`, `${TOOLS}, ${GRANTED.join(", ")}]`)
  expect(flow).toContain(`, ${GRANTED.join(", ")}]`)
  return flow
}
const FLOWS = {
  "shared/flows/chat.yaml": chatFlow(),
  [DEPLOY]: file("deploy"),
  "shared/flows/send.yaml": file("send"),
  "shared/flows/ops.yaml": `id: ops\nname: ops\ndefs:\n${def("deploy", NOTES)}${def("release", calling("deploy"))}`,
}
/** Every flow the chat's agent may call, as it sees them. */
const ALL = ["ship", "send", "release", "other", "deploy", "inline", "ops_deploy", "ops_release"]
/** Those of them that run deploy.yaml. */
const SHIPS = ["ship", "release"]

type Rule = [effect: string, pattern: string]
const rulesFile = (rules: readonly Rule[]) =>
  stringify({ rules: rules.map(([effect, pattern]) => ({ effect, kind: "tool", pattern })) })
const denied = (repoPath: string): Rule => ["deny", `flow ${repoPath}`]

/** An office of `files`, and the names its toolbox's `note` was given. */
async function office(files: Record<string, unknown>, options: Parameters<typeof makeHarness>[1] = {}) {
  const fake = await fakeLlm()
  const noted: string[] = []
  const note: OfficeTool = {
    description: "Note a name.",
    parameters: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
    call: ({ name }) => {
      noted.push(String(name))
      return `noted ${name}`
    },
  }
  const h = await makeHarness(fake, { files, groups: { toolbox: { note } }, ...options })
  return { h, fake, noted }
}
type Office = Awaited<ReturnType<typeof office>>

/** Commits a change of `h`'s company: `change` moves its files, then rules.yaml holds `rules`. */
function commit(h: HarnessOffice, rules: readonly Rule[], change: (root: string) => void = () => {}): void {
  const root = h.office.paths.company
  change(root)
  fs.writeFileSync(path.join(root, "rules.yaml"), rulesFile(rules))
  git(root, "add", "-A")
  git(root, "commit", "-qm", "the company moves on")
}

/** A chat of minh's in `mode`, idle at its first turn. */
async function chatIn({ h }: Office, mode: Mode = "auto"): Promise<string> {
  const { id } = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => status(h, id) === "idle", { what: "the first turn" })
  h.store.updateSession(id, { mode })
  return id
}

/** What each flow gives the employee of chat `id` once it calls all of them, by name. Each noted its own name unless it
 *  was refused. */
async function called({ h, fake, noted }: Office, id: string): Promise<Record<string, string>> {
  noted.length = 0
  fake.script({ tool_calls: ALL.map((name) => ({ name, arguments: { name } })) }, { content: "Done." })
  await h.harness.prompt(id, "go")
  await waitFor(() => texts(h, id).includes("Done.") && status(h, id) === "idle", { what: "the reply" })
  const results = Object.fromEntries((await toolResults(h, id)).map((each) => [each.name, String(each.output)]))
  expect(Object.keys(results).sort()).toEqual([...ALL].sort())
  expect([...noted].sort()).toEqual(ALL.filter((name) => !results[name]!.startsWith("Not run: ")).sort())
  return results
}
/** The flows of `results` that a deny rule on `pattern` refused; the others ran. */
function refused(results: Record<string, string>, pattern: string): string[] {
  const names = ALL.filter((name) => results[name]!.startsWith("Not run: "))
  for (const name of names) expect(results[name]).toStartWith(`Not run: a deny rule: ${pattern}`)
  return names
}

test.each([...MODES])("in %s a deny rule on a flow's file refuses each call that runs it, by any name, and no other flow", async (mode) => {
  const o = await office({ ...FLOWS, "rules.yaml": rulesFile([denied(DEPLOY), ["allow", "flow *"]]) })
  expect(refused(await called(o, await chatIn(o, mode)), `flow ${DEPLOY}`)).toEqual(SHIPS)
})

test.each([
  ["a library, so each of its defs", "shared/flows/ops.yaml", ["ops_deploy", "ops_release"]],
  ["the chat's own file, so each def it grants", "shared/flows/chat.yaml", ["release", "other", "deploy", "inline"]],
  ["a file by another spelling of its path", "./shared//flows/deploy.yaml", SHIPS],
])("a deny rule on %s", async (_what, rule, names) => {
  const o = await office({ ...FLOWS, "rules.yaml": rulesFile([denied(rule)]) })
  expect(refused(await called(o, await chatIn(o)), `flow ${rule}`)).toEqual(names)
})

test("a deny rule on a flow's alias also refuses each flow with a step that calls a flow, which may go by it there", async () => {
  const o = await office({ ...FLOWS, "rules.yaml": rulesFile([["deny", "flow ship"]]) })
  // `inline`'s step calls no flow: its nodes are its own.
  expect(refused(await called(o, await chatIn(o)), "flow ship")).toEqual(["ship", "release", "other", "ops_release"])
})

test("a deny rule on a file refuses the calls that a granted flow's own agent makes of it, and not the flow", async () => {
  const agent = def("other", NOTES.replace("call: {toolbox: note}", "tools: [ship, send]").replace("kind: call", "kind: agent")
    .replace(/(input: \{name: .*)/u, '$1\n    output: !str\n    prompt: "Note ${name}"'))
  const o = await office({
    ...FLOWS,
    "shared/flows/chat.yaml": chatFlow().replace(def("other", calling("send")), () => agent),
    "rules.yaml": rulesFile([denied(DEPLOY)]),
  })
  const id = await chatIn(o)
  const calls = (...names: string[]) => ({ tool_calls: names.map((name) => ({ name, arguments: { name } })) })
  o.fake.script(calls("other"), calls("ship", "send"), { content: "Both tried." }, { content: "Done." })
  await o.h.harness.prompt(id, "go")
  await waitFor(() => texts(o.h, id).includes("Done.") && status(o.h, id) === "idle", { what: "the reply" })
  expect(o.noted).toEqual(["send"])
})

const at = (root: string, rel: string) => path.join(root, rel)
const move = (root: string, from: string, to: string) => {
  fs.mkdirSync(path.dirname(at(root, to)), { recursive: true })
  fs.renameSync(at(root, from), at(root, to))
}
const linked = (root: string) => {
  move(root, DEPLOY, "shared/kept/deploy.yaml")
  fs.symlinkSync("../kept/deploy.yaml", at(root, DEPLOY))
}
const LAUNCH = "shared/flows/launch.yaml"
const SEND = "shared/flows/send.yaml"
/** A link, to send.yaml until it changes. */
const CURRENT = "shared/flows/current.yaml"
/** Moves send.yaml to launch.yaml, and has the chat's flow import `ship` as `ship`. */
const sendMoves = (root: string, ship: string) => {
  move(root, SEND, LAUNCH)
  fs.writeFileSync(at(root, "shared/flows/chat.yaml"), chatFlow({ ...USES, ship, send: "./launch" }))
}
/** The flows that run a file of the older chat's other than the library: each, changed, may be the file as it was. */
const CHANGED = ["ship", "send", "release", "other", "deploy", "inline"]
/** Changes of the company while a chat that started before them goes on, the rule's path after each, and the flows that
 *  chat (`old`) and a new one (`fresh`) are then refused; by default those that run deploy.yaml. Once the rule's file
 *  moved or changed, a file of the older chat's that HEAD no longer has at its path, or has changed, may be it. */
const CHANGES: Record<string, { change: (root: string) => void; rule?: string; old?: string[]; fresh?: string[] }> = {
  "an edit of the file alone": { change: (root) => fs.appendFileSync(at(root, DEPLOY), "# edited\n") },
  "an edit of the file and of others": {
    change: (root) => {
      for (const rel of [DEPLOY, SEND, "shared/flows/chat.yaml"]) fs.appendFileSync(at(root, rel), "# edited\n")
    },
    old: CHANGED,
  },
  "a rename of the file, and of the rule's path with it": {
    change: (root) => {
      move(root, DEPLOY, LAUNCH)
      fs.writeFileSync(at(root, "shared/flows/chat.yaml"), chatFlow({ ...USES, ship: "./launch" }))
    },
    rule: LAUNCH,
    old: CHANGED.filter((name) => name !== "send"),
  },
  "a move of the file, a new one left at its path, and of the rule's path": {
    change: (root) => {
      move(root, DEPLOY, LAUNCH)
      fs.writeFileSync(at(root, DEPLOY), file("deploy", NOTES.replace("Note a name.", "Note a new name.")))
    },
    rule: LAUNCH,
    fresh: [],
  },
  // A copy is another file, which a rule of its own names.
  "a copy of the file, which the chat's flow imports instead": {
    change: (root) => {
      fs.copyFileSync(at(root, DEPLOY), at(root, LAUNCH))
      fs.writeFileSync(at(root, "shared/flows/chat.yaml"), chatFlow({ ...USES, ship: "./launch" }))
    },
    fresh: [],
  },
  "a move of the file, with a link left in its place": { change: linked },
  "a move of the file, with a link left in its place, and of the rule's path": { change: linked, rule: "shared/kept/deploy.yaml" },
  // The older chat has another flow at the rule's path: that one is refused there too, as the rule names its path.
  "a rename of the file to where another flow was, and of the rule's path": {
    change: (root) => {
      sendMoves(root, "./send")
      move(root, DEPLOY, SEND)
    },
    rule: SEND,
    old: CHANGED,
  },
  "a link to the file where another flow was, which the rule names": {
    change: (root) => {
      sendMoves(root, "./deploy")
      fs.symlinkSync("deploy.yaml", at(root, SEND))
    },
    rule: SEND,
    old: CHANGED,
  },
  "a link the rule names that led to another flow and now leads to the file": {
    change: (root) => {
      fs.rmSync(at(root, CURRENT))
      fs.symlinkSync("deploy.yaml", at(root, CURRENT))
    },
    rule: CURRENT,
    old: ["ship", "send", "release", "other"],
  },
  "an edit of the file as another flow is renamed": {
    change: (root) => {
      sendMoves(root, "./deploy")
      fs.appendFileSync(at(root, DEPLOY), "# edited\n")
    },
    old: CHANGED,
  },
}
test.each(Object.entries(CHANGES))("after %s the rule refuses the file in a chat that started before and in a new one", async (_what, { change, rule = DEPLOY, old = SHIPS, fresh = SHIPS }) => {
  const o = await office({ ...FLOWS, "rules.yaml": rulesFile([denied(DEPLOY)]) })
  commit(o.h, [denied(DEPLOY)], (root) => fs.symlinkSync("send.yaml", at(root, CURRENT)))
  const before = await chatIn(o)
  commit(o.h, [denied(rule)], change)
  expect(refused(await called(o, before), `flow ${rule}`)).toEqual(old)
  expect(refused(await called(o, await chatIn(o)), `flow ${rule}`)).toEqual(fresh)
})

test("after an office restart a chat's calls are still judged by the files of the commit it started on", async () => {
  const o = await office(FLOWS)
  const id = await chatIn(o)
  expect(refused(await called(o, id), "")).toEqual([])
  await o.h.reopen()
  commit(o.h, [denied(LAUNCH)], CHANGES["a rename of the file, and of the rule's path with it"]!.change)
  await o.h.harness.restore()
  o.fake.script({ tool_calls: SHIPS.map((name) => ({ name, arguments: { name } })) }, { content: "Again." })
  await o.h.harness.prompt(id, "again")
  await waitFor(() => texts(o.h, id).includes("Again."), { what: "the reply after the restart" })
  const why = (file: string) =>
    `Not run: a deny rule: flow ${LAUNCH}, which may name ${file}: that file was moved, removed or changed since this session's commit.`
  // `release` is in the chat's own file, which changed too.
  const files = [DEPLOY, "shared/flows/chat.yaml"]
  expect((await toolResults(o.h, id)).slice(-SHIPS.length).map((each) => each.output)).toEqual(files.map(why))
})

/** Commits after which the rule's path names no file of the company. */
const GONE: Record<string, (root: string) => void> = {
  "a rename of the file alone": (root) => move(root, DEPLOY, LAUNCH),
  "a link to nowhere in its place": (root) => {
    fs.rmSync(at(root, DEPLOY))
    fs.symlinkSync("nowhere.yaml", at(root, DEPLOY))
  },
  "a link out of the repo in its place": (root) => {
    const outside = path.join(tempDir(), "deploy.yaml")
    move(root, DEPLOY, LAUNCH)
    fs.copyFileSync(at(root, LAUNCH), outside)
    fs.symlinkSync(outside, at(root, DEPLOY))
  },
}
test.each(Object.entries(GONE))("%s refuses every flow until the rule names a file again", async (_what, change) => {
  const o = await office({ ...FLOWS, "rules.yaml": rulesFile([denied(DEPLOY)]) })
  const id = await chatIn(o)
  commit(o.h, [denied(DEPLOY)], change)
  const results = await called(o, id)
  expect(refused(results, `flow ${DEPLOY}`)).toEqual(ALL)
  // The refusal says where to fix the rule.
  expect(results.send).toContain("rules.yaml")
  expect(results.send).not.toContain(o.h.office.paths.company)
})

test("a rule whose path names no file refuses no tool but flows, and an allow rule refuses nothing", async () => {
  const gone = "flow shared/flows/gone.yaml"
  const o = await office({ ...FLOWS, "rules.yaml": rulesFile([["allow", gone]]) })
  const id = await chatIn(o)
  expect(refused(await called(o, id), gone)).toEqual([])
  commit(o.h, [["deny", gone]])
  o.fake.script({ tool_calls: [{ name: "toolbox_note", arguments: { name: "itself" } }] }, { content: "Noted." })
  await o.h.harness.prompt(id, "again")
  await waitFor(() => texts(o.h, id).includes("Noted."), { what: "the reply" })
  expect(o.noted).toContain("itself")
})

/** Calls held on a card, by the flow called, and whether a deny rule on deploy.yaml refuses each. */
const HELD = [["ship", true], ["release", true], ["other", false], ["deploy", false], ["ops_release", false]] as const
const YESES = HELD.flatMap(([name, stops]) => [false, true].map((restart) => [name, restart ? ", after a restart" : "", stops, restart] as const))
test.each(YESES)("a deny rule on a file, committed while the card of %s is open, is weighed at its Yes%s", async (name, _when, stops, restart) => {
  const ask: Rule = ["ask", "flow *"]
  const o = await office({ ...FLOWS, "rules.yaml": rulesFile([ask]) })
  const { h, fake, noted } = o
  const id = await chatIn(o, "default")
  fake.script({ tool_calls: [{ name, arguments: { name } }] }, { content: "Done." })
  await h.harness.prompt(id, "go")
  const open = await card(h, id, "approval")
  await waitFor(() => !running(h.registry, id), { what: "the run at rest" })
  if (restart) await h.reopen()
  commit(h, [ask, denied(DEPLOY)])
  if (restart) await h.harness.restore()
  await h.harness.answer(open.id, YES, "option", { by: CEO })
  await waitFor(() => texts(h, id).includes("Done.") && status(h, id) === "idle", { what: "the reply" })
  const [result] = await toolResults(h, id)
  expect(noted).toEqual(stops ? [] : [name])
  if (stops) expect(result!.output).toStartWith(`Not run: a deny rule: flow ${DEPLOY}`)
})

const TEMPLATE = NOTES.replace('"${input.name}"', '"{{team}} ${input.name}"')
/** minh's SOPs: `noted` notes by itself, `shipped` calls deploy.yaml, and `acme` fills a template. */
const SOPS = {
  ...FLOWS,
  "people/minh/person.yaml": person("minh", { sops: ["noted", "shipped", "acme"].map((id) => ({ flow: `${id}.yaml` })) }),
  "people/minh/noted.yaml": file("noted"),
  "people/minh/shipped.yaml": file("shipped", calling("ship"), { ship: "../../shared/flows/deploy" }),
  "people/minh/acme.yaml": "id: acme\ntemplate: ../../shared/flows/team\nfill:\n  team: Acme\n",
  "shared/flows/team.yaml": file("team", TEMPLATE),
}
/** Files, and the SOPs that run each. */
const STARTS: [string, string[]][] = [
  ["people/minh/noted.yaml", ["noted"]], [DEPLOY, ["shipped"]], ["people/minh/acme.yaml", ["acme"]],
  ["shared/flows/team.yaml", ["acme"]], ["shared/flows/send.yaml", []],
]
test.each(STARTS)("a deny rule on %s refuses the start of each SOP that runs it, and no other", async (rule, sops) => {
  const { h, noted } = await office({ ...SOPS, "rules.yaml": rulesFile([denied(rule)]) })
  const home = { by: CEO, handle: "minh", cwd: h.folder }
  const stopped: string[] = []
  for (const sop of ["noted", "shipped", "acme"]) {
    const error = await h.harness.startSop(sop, { name: sop }, home).then(() => null, (error: HarnessError) => error)
    if (error === null) continue
    expect(error.message).toStartWith(`Not run: a deny rule: flow ${rule}`)
    stopped.push(sop)
  }
  expect(stopped).toEqual(sops)
  await waitFor(() => noted.length === 3 - sops.length, { what: "the other SOPs' notes" })
})

test.each([
  ["its own file", "people/minh/noted.yaml", true],
  ["another file", DEPLOY, false],
])("a queued SOP is judged by a deny rule on %s, committed while it waited", async (_what, rule, stops) => {
  const { h, noted } = await office(SOPS, { defaults: { max_sop_threads: 1 } })
  const home = { by: CEO, handle: "minh", cwd: h.folder }
  const hold = h.hold()
  const first = h.harness.startSop("acme", { name: "first" }, home)
  await hold.entered
  const { id } = await h.harness.startSop("noted", { name: "second" }, home)
  expect(status(h, id)).toBe("queued")
  commit(h, [denied(rule)])
  hold.release()
  await first
  await waitFor(() => ["ended", "failed"].includes(status(h, id)), { what: "the queued SOP's end" })
  expect([status(h, id), noted]).toEqual(stops ? ["failed", ["Acme first"]] : ["ended", ["Acme first", "second"]])
  if (stops) expect(session(h, id).result).toContain(`Not run: a deny rule: flow ${rule}`)
})
