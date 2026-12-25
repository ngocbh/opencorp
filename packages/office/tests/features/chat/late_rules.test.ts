/** A deny rule committed while something waits: a Yes on an approval card doesn't outrank it, whatever the card holds,
 *  after an office restart too, nor does Auto's check or a Yes the office gives itself, and a queued SOP is judged again
 *  by it when its slot comes. A Yes doesn't outrank a rules file that stopped loading either, until the card says so.
 *  Anything else leaves the Yes, or the start, as it was approved. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import type { Message } from "@opencorp/protocol"
import { stringify } from "yaml"
import { sessionOption, YES } from "../../../src/runtime/questions/approval.ts"
import type { OfficeTool } from "../../../src/runtime/worker/rpc.ts"
import type { ScriptedReply } from "../../../src/testing/fake_llm.ts"
import type { CheckRunner } from "../../../src/runtime/permissions/classifier.ts"
import { type CommandPlan, Terminal } from "../../../src/tools/terminal/terminal.ts"
import { git, person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import {
  CHAT_FLOW, card, chatOffice, fakeLlm, fromThread, type HarnessOffice, makeActor, makeHarness, newSession, noWorkersLeft,
  running, session, shellWith, status, texts, toolResults,
} from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

type ToolRule = [effect: string, pattern: string, kind?: string]
const rulesFile = (rules: ToolRule[]) =>
  stringify({ rules: rules.map(([effect, pattern, kind = "tool"]) => ({ effect, kind, pattern })) })

/** Commits `rules`, or a file of that text, as the company's rules.yaml, or as `file`. */
function commitRules(h: Pick<HarnessOffice, "office">, rules: ToolRule[] | string, file = "rules.yaml"): void {
  const root = h.office.paths.company
  fs.writeFileSync(path.join(root, file), typeof rules === "string" ? rules : rulesFile(rules))
  git(root, "add", "-A")
  git(root, "commit", "-qm", "rules")
}

/** A granted flow whose one step calls the toolbox's `quote`. */
const PRICED = `  priced:
    description: Quote an amount.
    input:
      amount: !int
    nodes:
      q:
        kind: call
        call: {toolbox: quote}
        input:
          amount: \${input.amount}
    output: \${q.output}
`
const TOOLS = "tools: [toolbox, workspace, terminal, codex, claude, github, company, sop"
const FLOW = CHAT_FLOW.replace("\ndefs:\n", `\ndefs:\n${PRICED}`).replace(`${TOOLS}]`, `${TOOLS}, priced]`)

/** The toolbox's `quote`, which records each amount it quotes in `quoted`, then does `then`. */
function quoteTool(quoted: number[], then = (_amount: number) => {}): OfficeTool {
  return {
    description: "Quote an amount.",
    parameters: { type: "object", required: ["amount"], properties: { amount: { type: "integer" } } },
    call: ({ amount }) => {
      quoted.push(Number(amount))
      then(Number(amount))
      return `quoted ${amount}`
    },
  }
}

/** The calls a card may hold, by name: the call, the ask rule that holds it, and a deny rule that names it. */
const CALLS = {
  "a tool's call": {
    call: { name: "toolbox_quote", arguments: { amount: 5 } },
    ask: ["ask", "host toolbox quote"], deny: ["deny", "host toolbox *"],
    refused: "Not run: a deny rule: host toolbox *.",
  },
  "a granted flow's call": {
    call: { name: "priced", arguments: { amount: 5 } },
    ask: ["ask", "flow priced"], deny: ["deny", "flow priced"],
    refused: "Not run: a deny rule: flow priced.",
  },
  "a granted flow whose step calls the tool": {
    call: { name: "priced", arguments: { amount: 5 } },
    ask: ["ask", "flow priced"], deny: ["deny", "host toolbox quote"],
    refused: "Not run: a deny rule: host toolbox quote, on host toolbox quote, which this flow calls.",
  },
  "a command": {
    call: { name: "terminal_run", arguments: { command: "touch made", why: "as asked" } },
    ask: ["ask", "touch *", "command"], deny: ["deny", "touch made", "command"],
    refused: "Not run: a deny rule: touch made.",
  },
} satisfies Record<string, { call: { name: string; arguments: object }; ask: ToolRule; deny: ToolRule; refused: string }>
const HELD = Object.entries(CALLS)

/** minh's chat, idle, in an office whose company has the rule `ask`; its next `tries` replies make `calls`, then it says
 *  Done. */
async function chat(calls: ScriptedReply["tool_calls"], ask: ToolRule, tries = 1) {
  const fake = await fakeLlm()
  fake.script(...Array.from({ length: tries }, () => ({ tool_calls: calls })), { content: "Done." })
  const quoted: number[] = []
  const h = await makeHarness(fake, {
    files: { "shared/flows/chat.yaml": FLOW, "rules.yaml": rulesFile([ask]) }, groups: { toolbox: { quote: quoteTool(quoted) } },
  })
  shellWith(tempDir())
  const { id } = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => status(h, id) === "idle", { what: "the first turn" })
  h.store.updateSession(id, { mode: "default" })
  /** The card of the reply's held call, once its run rests on it. */
  const held = async () => {
    const open = await card(h, id, "approval")
    await waitFor(() => !running(h.registry, id), { what: "the run at rest" })
    return open
  }
  /** What each call of the reply gave the employee, once it said Done. */
  const done = async () => {
    await waitFor(() => texts(h, id).includes("Done.") && status(h, id) === "idle", { what: "the reply" })
    return (await toolResults(h, id)).map((each) => each.output)
  }
  /** Whether the held call ran. */
  const ran = () => quoted.length > 0 || fs.existsSync(path.join(h.folder, "made"))
  /** What the office told the chat. */
  const notices = () =>
    h.lives
      .flatMap((e) => (e.type === "message.updated" && e.session_id === id ? (e.data as Message).parts : []))
      .flatMap((part) => (part.type === "error" ? [part.message] : []))
  return { h, id, held, done, ran, notices }
}

test.each(HELD)("a Yes on the card of %s doesn't outrank a deny rule committed while it was open", async (_what, held) => {
  const c = await chat([held.call], held.ask)
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  commitRules(c.h, [held.ask, held.deny])
  const answered = await c.h.harness.answer(open.id, YES, "option", { by: CEO })
  expect(await c.done()).toEqual([held.refused])
  expect(c.ran()).toBe(false)
  expect(c.notices()).toEqual([`A Yes doesn't outrank the rules. ${held.refused}`])
  // The office answers the card, so it doesn't read as the person's Yes.
  const office = { answer: held.refused, answer_kind: "text", answered_by: null }
  expect(answered).toMatchObject(office)
  expect(c.h.store.getQuestion(open.id)).toMatchObject({ ...office, status: "consumed" })
})

test.each(HELD)("a Yes on the card of %s that outlived an office restart doesn't outrank a deny rule either", async (_what, held) => {
  const c = await chat([held.call], held.ask)
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  await c.h.reopen()
  commitRules(c.h, [held.ask, held.deny])
  await c.h.harness.restore()
  await c.h.harness.answer(open.id, YES, "option", { by: CEO })
  expect(await c.done()).toEqual([held.refused])
  expect(c.ran()).toBe(false)
})

/** Rules that deny none of the held calls. */
const OTHERS: ToolRule[] = [
  ["ask", "*"], ["deny", "host codex *"], ["deny", "mcp *"], ["deny", "flow other"], ["deny", "rm *", "command"],
]
const STANDS = HELD.flatMap(([what, held]) => [[what, "", held, false], [what, ", after a restart", held, true]] as const)
test.each(STANDS)("a Yes on the card of %s stands when nothing denies it%s", async (_what, _when, held, restart) => {
  const c = await chat([held.call], held.ask)
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  if (restart) await c.h.reopen()
  commitRules(c.h, [held.ask, ...OTHERS])
  if (restart) await c.h.harness.restore()
  await c.h.harness.answer(open.id, YES, "option", { by: CEO })
  await c.done()
  expect(c.ran()).toBe(true)
  expect(c.h.store.getQuestion(open.id)).toMatchObject({ answer: YES, answered_by: CEO, status: "consumed" })
})

/** A chat in `mode` whose reply quotes 1, as which `during` happens, then makes the call `next`: in the same reply of
 *  its model, or in a `later` one. */
async function working(
  next: { name: string; arguments: object },
  { during, later = false, mode = "auto" }: { during: (h: HarnessOffice) => void; later?: boolean; mode?: "auto" | "ask" },
) {
  const first = { name: "toolbox_quote", arguments: { amount: 1 } }
  const fake = await fakeLlm()
  fake.script(...(later ? [{ tool_calls: [first] }, { tool_calls: [next] }] : [{ tool_calls: [first, next] }]), { content: "Done." })
  const quoted: number[] = []
  const h: HarnessOffice = await makeHarness(fake, {
    files: { "shared/flows/chat.yaml": FLOW },
    groups: { toolbox: { quote: quoteTool(quoted, (amount) => amount === 1 && during(h)) } },
  })
  shellWith(tempDir())
  const { id } = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => status(h, id) === "idle", { what: "the first turn" })
  h.store.updateSession(id, { mode })
  await h.harness.prompt(id, "go")
  const done = () => waitFor(() => texts(h, id).includes("Done.") && status(h, id) === "idle", { what: "the reply" })
  const results = async () => (await toolResults(h, id)).map((each) => each.output)
  const ran = () => quoted.includes(5) || fs.existsSync(path.join(h.folder, "made"))
  return { h, id, done, results, ran }
}

const NEXT = HELD.flatMap(([what, held]) => [[what, "the same reply", held, false], [what, "a later reply", held, true]] as const)
test.each(NEXT)("a deny rule committed while a call runs refuses %s made after it in %s of the turn", async (_what, _where, held, later) => {
  const w = await working(held.call, { during: (h) => commitRules(h, [held.deny]), later })
  await w.done()
  expect(await w.results()).toEqual(["quoted 1", held.refused])
  expect(w.ran()).toBe(false)
})

const STOPS = [["Esc", "run", "auto"], ["Esc", "ask", "ask"], ["End", "run", "auto"], ["End", "ask", "ask"]] as const
test.each([...STOPS])("%s while the rules are read for a call that would %s runs nothing and makes no card", async (stop, _would, mode) => {
  let finish: (() => void) | null = null
  const w = await working(CALLS["a command"].call, {
    mode,
    later: true,
    // The next read of HEAD is the gate's, for the second call.
    during: ({ office: { git: clone } }) => {
      const real = clone.readHead.bind(clone)
      const held = () => new Promise<string>((resolve) => (finish = () => resolve(real())))
      spyOn(clone, "readHead").mockImplementationOnce(held).mockImplementation(real)
    },
  })
  await waitFor(() => finish !== null, { what: "the read" })
  if (stop === "Esc") await w.h.harness.interrupt(w.id)
  else await w.h.harness.end(w.id)
  await waitFor(() => status(w.h, w.id) === (stop === "Esc" ? "idle" : "ended"), { what: "the stop" })
  finish!()
  await Bun.sleep(200)
  expect(w.ran()).toBe(false)
  expect(w.h.store.listQuestions({ sessionId: w.id })).toEqual([])
  if (stop === "End") return
  await w.h.harness.prompt(w.id, "go on")
  await w.done()
  expect(w.ran()).toBe(false)
  expect((await w.results())[0]).toBe("quoted 1")
})

const UNREAD = "rules.yaml doesn't load: isn't valid YAML (line 2)"
const unknown = (why: string) => `Not run: ${why}, so its deny rules can't be known. Another try asks again, saying so.`

test.each(HELD)("a Yes on the card of %s runs nothing once a rules file stopped loading; the next try's card says so, and its Yes runs", async (_what, held) => {
  const c = await chat([held.call], held.ask, 2)
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  commitRules(c.h, "rules: [\n")
  expect(await c.h.harness.answer(open.id, YES, "option", { by: CEO })).toMatchObject({ answer: unknown(UNREAD), answered_by: null })
  const next = await c.held()
  expect(next.approval!.reason).toBe(UNREAD)
  expect(c.ran()).toBe(false)
  expect(c.notices()).toEqual([`A Yes doesn't outrank the rules. ${unknown(UNREAD)}`])
  await c.h.harness.answer(next.id, YES, "option", { by: CEO })
  expect((await c.done())[0]).toBe(unknown(UNREAD))
  expect(c.ran()).toBe(true)
})

test("a failed read of the rules at a Yes hides no deny rule: the next try is refused by it, at the same commit", async () => {
  const { call, ask, deny, refused } = CALLS["a tool's call"]
  const c = await chat([call], ask, 2)
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  commitRules(c.h, [ask, deny])
  const { git: clone } = c.h.office
  const entry = clone.entry.bind(clone)
  const fails = async () => Promise.reject(new Error("EIO"))
  // Once for each file.
  spyOn(clone, "entry").mockImplementationOnce(fails).mockImplementationOnce(fails).mockImplementation(entry)
  await c.h.harness.answer(open.id, YES, "option", { by: CEO })
  const unread = "people/minh/rules.yaml doesn't load: can't be read; rules.yaml doesn't load: can't be read"
  expect(await c.done()).toEqual([unknown(unread), refused])
  expect(c.ran()).toBe(false)
})

test("a card that names one rules file that doesn't load doesn't say so of the next one to break", async () => {
  const { call, ask } = CALLS["a command"]
  const c = await chat([call], ask, 2)
  commitRules(c.h, "rules: [\n")
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  expect(open.approval!.reason).toBe(UNREAD)
  commitRules(c.h, "rules: [\n", "people/minh/rules.yaml")
  await c.h.harness.answer(open.id, YES, "option", { by: CEO })
  const next = await c.held()
  expect(next.approval!.reason).toBe(`people/minh/${UNREAD}; ${UNREAD}`)
  // One of the two repaired since: the card said so of the other.
  commitRules(c.h, [], "people/minh/rules.yaml")
  await c.h.harness.answer(next.id, YES, "option", { by: CEO })
  expect((await c.done())[0]).toBe(unknown(`people/minh/${UNREAD}; ${UNREAD}`))
  expect(c.ran()).toBe(true)
})

test("a \"don't ask again\" a deny rule outranks adds no rule", async () => {
  const { call, ask, deny, refused } = CALLS["a command"]
  const c = await chat([call], ask)
  c.h.store.updateSession(c.id, { mode: "ask" })
  commitRules(c.h, [])
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  const again = sessionOption(open.approval!.rules)
  expect(open.options).toContain(again)
  commitRules(c.h, [deny])
  await c.h.harness.answer(open.id, again, "option", { by: CEO })
  expect(await c.done()).toEqual([refused])
  expect((await c.h.harness.rules(c.id)).rules.map((rule) => [rule.effect, rule.source])).toEqual([["deny", "company"]])
})

test("a No to a call a deny rule names by then keeps the person's words", async () => {
  const { call, ask, deny } = CALLS["a command"]
  const c = await chat([call], ask)
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  commitRules(c.h, [deny])
  await c.h.harness.answer(open.id, "not yet", "text", { by: CEO })
  expect(await c.done()).toEqual([`Not run: @${CEO} said no: "not yet"`])
})

test("the office's refusal of one card settles that call alone: the reply's next call still gets its own card", async () => {
  const c = await chat([CALLS["a command"].call, CALLS["a tool's call"].call], ["ask", "host toolbox quote"])
  commitRules(c.h, [["ask", "host toolbox quote"], ["ask", "touch *", "command"]])
  await c.h.harness.prompt(c.id, "go")
  const first = await c.held()
  expect(first.approval!.kind).toBe("command")
  commitRules(c.h, [["ask", "host toolbox quote"], ["deny", "touch *", "command"]])
  await c.h.harness.answer(first.id, YES, "option", { by: CEO })
  const next = await c.held()
  expect(next.approval).toMatchObject({ kind: "tool", tool: "toolbox_quote" })
  await c.h.harness.answer(next.id, YES, "option", { by: CEO })
  expect(await c.done()).toEqual(["Not run: a deny rule: touch *.", "quoted 5"])
})

test("a deny rule committed while Auto's check runs refuses the command the check then lets run", async () => {
  const fake = await fakeLlm()
  const command = { name: "terminal_run", arguments: { command: "make deploy", why: "as asked" } }
  fake.script({ tool_calls: [command] }, { content: "Done." })
  const o = await chatOffice(fake)
  const id = await newSession(o, { openedBy: CEO })
  let finish!: () => void
  let entered = false
  const go = new Promise<void>((resolve) => (finish = resolve))
  const runCheck: CheckRunner = async () => {
    entered = true
    await go
    return { output: { verdict: "run", reason: "builds the project" } }
  }
  const actor = makeActor(o, id, { runCheck })
  await actor.start()
  await waitFor(() => status(o, id) === "idle", { what: "the first turn" })
  o.office.store.updateSession(id, { mode: "auto" })
  await actor.prompt("go")
  await waitFor(() => entered, { what: "the check" })
  commitRules(o, [["deny", "make *", "command"]])
  finish()
  await waitFor(() => texts(o, id).includes("Done.") && status(o, id) === "idle", { what: "the reply" })
  expect((await toolResults(o, id)).map((each) => each.output)).toEqual(["Not run: a deny rule: make *."])
  expect(o.pipes.commands).toEqual([])
})

test("an open card the office would answer Yes itself stays open by a deny rule committed since, and a Yes on it runs nothing", async () => {
  const { call, refused } = CALLS["a command"]
  const first = { name: "terminal_run", arguments: { command: "printf hi", why: "as asked" } }
  const c = await chat([first, call], ["ask", "nothing *", "command"])
  c.h.store.updateSession(c.id, { mode: "ask" })
  await c.h.harness.prompt(c.id, "go")
  const printf = await c.held()
  await c.h.harness.answer(printf.id, sessionOption(printf.approval!.rules), "option", { by: CEO })
  await waitFor(() => c.h.store.listQuestions({ sessionId: c.id, status: "open" }).length > 0, { what: "the next card" })
  const open = await c.held()
  commitRules(c.h, [["deny", "touch made", "command"]])
  // In auto the touch is a file operation, which runs: a session rule's removal decides the open card again.
  c.h.store.updateSession(c.id, { mode: "auto" })
  const { rules } = await c.h.harness.rules(c.id)
  const { effect, kind, pattern } = rules.find((rule) => rule.source === "session")!
  await c.h.harness.removeRule(c.id, { source: "session", effect, kind, pattern }, { by: CEO })
  expect(c.h.store.getQuestion(open.id)!.status).toBe("open")
  await c.h.harness.answer(open.id, YES, "option", { by: CEO })
  expect(await c.done()).toEqual([expect.anything(), refused])
  expect(c.ran()).toBe(false)
})

test("a Yes the run never got before the office stopped doesn't outrank a deny rule committed since", async () => {
  const { call, ask, deny, refused } = CALLS["a tool's call"]
  const c = await chat([call], ask)
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  c.h.store.answerQuestion(open.id, YES, "option", { person: CEO })
  await c.h.reopen()
  commitRules(c.h, [deny])
  await c.h.harness.restore()
  expect(await c.done()).toEqual([refused])
  expect(c.ran()).toBe(false)
  expect(c.notices()).toEqual([`A Yes doesn't outrank the rules. ${refused}`])
  expect(c.h.store.getQuestion(open.id)!.status).toBe("consumed")
})

const LINE = "scancel 42"
test.each([["input"], ["command"], [null]])("a typed line held on a card, with a deny rule of kind %s on it by the Yes", async (kind) => {
  const held = { name: "terminal_type", arguments: { shell: "shell 1", text: "42", why: "as asked" } }
  // The chat's shells take no input, so the terminal's reading of one that does is played: "scancel " waits in it.
  const plan: CommandPlan = {
    decide: true, tool: "terminal_type", action: { kind: "input", text: LINE, partial: false, into: "bash" }, why: "as asked",
    where: { profile: "ssh", cwd: null, writable: [] }, args: { ...held.arguments, line: LINE, into: "bash" },
    basis: { line: LINE, into: "bash" }, shell: "shell 1",
  }
  const spy = spyOn(Terminal.prototype, "plan").mockReturnValue(plan)
  onTestFinished(() => spy.mockRestore())
  const c = await chat([held], ["ask", "nothing *", "command"])
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  expect(open.approval).toMatchObject({ kind: "input", action: LINE, partial: false, calls: null })
  commitRules(c.h, [["deny", "srun *", "input"], ...(kind === null ? [] : [["deny", "scancel *", kind] as ToolRule])])
  await c.h.harness.answer(open.id, YES, "option", { by: CEO })
  const [said] = await c.done()
  const refusal = "Not run: a deny rule: scancel *."
  if (kind === null) expect(said).not.toBe(refusal)
  else expect(said).toBe(refusal)
  expect(c.h.store.getQuestion(open.id)).toMatchObject(kind === null ? { answer: YES, answered_by: CEO } : { answer: refusal, answered_by: null })
})

/** Two agents at work at once, each in the terminal. */
const agent = (task: string) => `
    kind: agent
    tools: [terminal]
    input: {}
    output: !str
    prompt: "${task}"`
const PAIR = `id: pair
name: pair
input: {}
nodes:
  a:${agent("make one")}
  b:${agent("make two")}
output: \${[a.output, b.output]}
`
test("of several cards open at once, a deny rule refuses the Yes to the one it names, and no other card's answer runs it", async () => {
  const fake = await fakeLlm()
  const touch = (file: string) => [{ name: "terminal_run", arguments: { command: `touch ${file}`, why: "as asked" } }]
  fake.script(
    { match: "make one", tool_calls: touch("one") }, { match: "make two", tool_calls: touch("two") },
    { match: "touch one", content: "One." }, { match: "touch two", content: "Two." },
  )
  const h = await makeHarness(fake, {
    files: { "people/minh/pair.yaml": PAIR, "people/minh/person.yaml": person("minh", { sops: [{ flow: "pair.yaml" }] }) },
  })
  shellWith(tempDir())
  const { id } = await h.harness.startSop("pair", {}, { by: CEO, handle: "minh", cwd: h.folder, mode: "ask" })
  const open = () => h.store.listQuestions({ sessionId: id, status: "open", source: "approval" })
  await waitFor(() => open().length === 2 && !running(h.registry, id), { what: "both cards" })
  const of = (action: string) => open().find((each) => each.approval!.action === action)!
  const [one, two] = [of("touch one"), of("touch two")]
  expect(one.approval!.rules).toEqual(["touch *"])
  commitRules(h, [["deny", "touch two", "command"]])
  // Its rule would let the other card's command run too, were it not denied.
  await h.harness.answer(one.id, sessionOption(["touch *"]), "option", { by: CEO })
  await waitFor(() => fs.existsSync(path.join(h.folder, "one")), { what: "the first command" })
  expect(h.store.getQuestion(two.id)!.status).toBe("open")
  await h.harness.answer(two.id, YES, "option", { by: CEO })
  await waitFor(() => ["ended", "failed"].includes(status(h, id)), { what: "the thread's end" })
  expect([status(h, id), session(h, id).result]).toEqual(["ended", expect.stringContaining("One.")])
  expect(h.store.getQuestion(two.id)).toMatchObject({ answer: "Not run: a deny rule: touch two.", answered_by: null })
  expect(fs.existsSync(path.join(h.folder, "two"))).toBe(false)
})

const SLOW = `id: slow
name: slow
input:
  task: !str
nodes:
  w:
    kind: agent
    input: {task: "\${input.task}"}
    prompt: "\${task}"
    output: !str
output: \${w.output}
`
const QUOTED = `id: quoted
name: quoted
input:
  n: !int
nodes:
  q:
    kind: call
    call: {toolbox: quote}
    input: {amount: "\${input.n}"}
output: \${q.output}
`

/** minh's SOP `quoted`, whose start waits behind another thread for the one slot: started by a person, or by the
 *  employee from a chat. `go` frees the slot and waits for the thread's end, which it returns. */
async function queued(starter: "a person" | "the employee") {
  const fake = await fakeLlm()
  fake.script({ match: "one", content: "One." })
  const quoted: number[] = []
  const h = await makeHarness(fake, {
    files: {
      "people/minh/slow.yaml": SLOW, "people/minh/quoted.yaml": QUOTED,
      "people/minh/person.yaml": person("minh", { sops: [{ flow: "slow.yaml" }, { flow: "quoted.yaml" }] }),
    },
    defaults: { max_sop_threads: 1 },
    groups: { toolbox: { quote: quoteTool(quoted) } },
  })
  const home = { by: CEO, handle: "minh", cwd: h.folder }
  let from: Parameters<typeof h.harness.startSop>[2] = home
  if (starter === "the employee") {
    const { id } = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
    await waitFor(() => status(h, id) === "idle", { what: "the starter chat" })
    from = fromThread(h, id)
  }
  const hold = h.hold()
  const first = h.harness.startSop("slow", { task: "one" }, home)
  await hold.entered
  const thread = await h.harness.startSop("quoted", { n: 5 }, from)
  expect(status(h, thread.id)).toBe("queued")
  const go = async () => {
    hold.release()
    await first
    return await ended()
  }
  const ended = async () => {
    await waitFor(() => ["ended", "failed"].includes(status(h, thread.id)), { what: "the queued SOP's end" })
    return { status: status(h, thread.id), result: session(h, thread.id).result, quoted }
  }
  return { h, thread, go, ended, hold, first }
}

const STEP = "host toolbox quote, on host toolbox quote, which this flow calls"
const STARTERS = ["a person", "the employee"] as const
test.each([...STARTERS])("a queued SOP %s started fails by a deny rule committed while it waited, as a fresh start is refused", async (starter) => {
  const cases: [ToolRule, string][] = [[["deny", "host toolbox quote"], STEP]]
  if (starter === "the employee") cases.push([["deny", "host sop start quoted"], "host sop start quoted"])
  for (const [rule, why] of cases) {
    const q = await queued(starter)
    commitRules(q.h, [rule])
    expect(await q.go()).toEqual({
      status: "failed", result: `Failed: it couldn't start (Not run: a deny rule: ${why}.).`, quoted: [],
    })
  }
})

test.each([...STARTERS])("a queued SOP %s started runs when no deny rule names what it calls: an ask rule doesn't ask again", async (starter) => {
  const q = await queued(starter)
  commitRules(q.h, [["ask", "*"], ["ask", "host sop start quoted"], ["deny", "host codex *"], ["deny", "module *"]])
  expect(await q.go()).toMatchObject({ status: "ended", quoted: [5] })
  expect(q.h.store.listQuestions({ sessionId: q.thread.id })).toEqual([])
})

test.each([...STARTERS])("a queued SOP %s started fails while a rules file doesn't load: its deny rules can't be known", async (starter) => {
  const q = await queued(starter)
  commitRules(q.h, "rules: [oops")
  const { status: end, result, quoted } = await q.go()
  expect([end, quoted]).toEqual(["failed", []])
  expect(result).toContain("Not started: rules.yaml doesn't load: ")
})

test("a start still queued when the office stopped is judged by the rules at the restart", async () => {
  const q = await queued("a person")
  const stopped = q.h.reopen()
  q.hold.release()
  await Promise.all([stopped, q.first.catch(() => {})])
  commitRules(q.h, [["deny", "host toolbox quote"]])
  await q.h.harness.restore()
  expect(await q.ended()).toEqual({
    status: "failed", result: `Failed: it couldn't start (Not run: a deny rule: ${STEP}.).`, quoted: [],
  })
})
