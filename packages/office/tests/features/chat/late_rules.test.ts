/** A deny rule committed while something waits: a Yes on an approval card doesn't outrank it, whatever the card holds,
 *  after an office restart too, and a queued SOP is judged again by it when its slot comes. Anything short of a deny
 *  rule leaves the Yes, or the start, as it was approved. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import type { Message } from "@opencorp/protocol"
import { stringify } from "yaml"
import { sessionOption, YES } from "../../../src/runtime/questions/approval.ts"
import type { OfficeTool } from "../../../src/runtime/worker/rpc.ts"
import type { ScriptedReply } from "../../../src/testing/fake_llm.ts"
import { git, person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import {
  CHAT_FLOW, card, fakeLlm, fromThread, type HarnessOffice, makeHarness, noWorkersLeft, running, session, shellWith, status,
  texts, toolResults,
} from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

type ToolRule = [effect: string, pattern: string, kind?: string]
const rulesFile = (rules: ToolRule[]) =>
  stringify({ rules: rules.map(([effect, pattern, kind = "tool"]) => ({ effect, kind, pattern })) })

/** Commits `rules`, or a file of that text, as the company's rules.yaml. */
function commitRules(h: HarnessOffice, rules: ToolRule[] | string): void {
  const root = h.office.paths.company
  fs.writeFileSync(path.join(root, "rules.yaml"), typeof rules === "string" ? rules : rulesFile(rules))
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
const TOOLS = "tools: [toolbox, workspace, terminal, codex, claude, company, sop"
const FLOW = CHAT_FLOW.replace("\ndefs:\n", `\ndefs:\n${PRICED}`).replace(`${TOOLS}]`, `${TOOLS}, priced]`)

/** The toolbox's `quote`, which records each amount it quotes in `quoted`. */
function quoteTool(quoted: number[]): OfficeTool {
  return {
    description: "Quote an amount.",
    parameters: { type: "object", required: ["amount"], properties: { amount: { type: "integer" } } },
    call: ({ amount }) => {
      quoted.push(Number(amount))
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

/** minh's chat, idle, in an office whose company has the rule `ask`; its next reply makes `calls`, then says Done. */
async function chat(calls: ScriptedReply["tool_calls"], ask: ToolRule) {
  const fake = await fakeLlm()
  fake.script({ tool_calls: calls }, { content: "Done." })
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
  expect(c.notices()).toEqual([`A Yes doesn't outrank a deny rule. ${held.refused}`])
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

test("a Yes stands while a rules file doesn't load, as the card it answers may ask for that", async () => {
  const { call, ask } = CALLS["a granted flow's call"]
  const c = await chat([call], ask)
  await c.h.harness.prompt(c.id, "go")
  const open = await c.held()
  commitRules(c.h, "rules: [oops")
  await c.h.harness.answer(open.id, YES, "option", { by: CEO })
  await c.done()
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
