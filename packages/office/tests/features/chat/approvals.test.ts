/** A chat's approvals: the employee's commands run in the terminal's pipes shell, hold on an approval card or are
 *  refused as the session's mode, its rules and Auto's check decide, and the office runs a held call once the approver
 *  says Yes. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { parse, stringify } from "yaml"
import { inspectRun } from "@ngocbh/yian/run"
import type { GatedCall, GatedSource } from "@ngocbh/yian/tools"
import { type Message, OFFICE, type ToolPart } from "@opencorp/protocol"
import type { ScriptedReply } from "../../../src/testing/fake_llm.ts"
import { type ApprovalHost, ChatApprovals } from "../../../src/features/chat/approvals.ts"
import { alwaysOption, sessionOption, YES } from "../../../src/runtime/questions/approval.ts"
import { Answers } from "../../../src/runtime/questions/ask.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { CommandPlan } from "../../../src/tools/terminal/terminal.ts"
import { INTERRUPTED } from "../../../src/runtime/questions/format.ts"
import type { QuestionRecord } from "../../../src/runtime/store/store.ts"
import { CEO } from "../../server/helpers.ts"
import { git, person, recordingGit } from "../../company/helpers.ts"
import { CompanyGit } from "../../../src/company/git.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { ended, ownSleepers, sandboxAvailable } from "../../runtime/sandbox/helpers.ts"
import {
  chatOffice,
  fakeLlm,
  type HarnessOffice,
  interrupts,
  makeHarness,
  newSession,
  noWorkersLeft,
  running,
  runLog,
  session,
  status,
  texts,
  toolResults,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** Words only the chat's requests hold, from its system prompt: the employee's replies match on them, so a check's
 *  request never takes one. */
const CHAT = "You work in the office alongside"

/** Commands run only where a sandbox can start. */
const sandboxed = test.if(sandboxAvailable())

type Mode = "auto" | "default" | "ask" | "dontAsk"

/** What the employee gives as each command's reason, which its card shows. */
const WHY = "as asked"

/** The employee's reply that runs each of `commands` in a new shell of its terminal. */
function shell(...commands: string[]): ScriptedReply {
  return { match: CHAT, tool_calls: commands.map((command) => ({ name: "terminal_run", arguments: { command, why: WHY } })) }
}

/** `fragment` of a terminal reply (its JSON text), as a model's request holds it: escaped inside the tool's result. */
function inReply(fragment: string): string {
  return JSON.stringify(fragment).slice(1, -1)
}

/** What a request holds once a command's reply reached it: its exit, 0 by default. */
function exited(exit = 0): string {
  return inReply(`"exit":${exit}`)
}

/** The employee's reply saying `content`, to a request holding `after`: by default any of the chat's, else what
 *  only the chat's last tool result holds. */
function says(content: string, after = CHAT): ScriptedReply {
  return { match: after, content }
}

/** Auto's check's typed answer on `command`, whose request's `<command>` block holds it. */
function verdict(command: string, answer: "run" | "ask", reason: string, extra: Partial<ScriptedReply> = {}): ScriptedReply {
  return { match: check(command), tool_calls: [{ name: "Record", arguments: { verdict: answer, reason } }], ...extra }
}

/** What a check's request on `command` holds, as the fake reads it (the messages as JSON). */
function check(command: string): string {
  return `<command>\\n${command}\\n</command>`
}

/** The requests the fake model got from Auto's check. */
function checks(fake: Awaited<ReturnType<typeof fakeLlm>>): string[] {
  return fake.requests().map((r) => JSON.stringify(r.messages)).filter((text) => text.includes("<command>"))
}

/** The requests the fake model got from the chat, as text. */
function chats(fake: Awaited<ReturnType<typeof fakeLlm>>): string[] {
  return fake.requests().map((r) => JSON.stringify(r.messages)).filter((text) => text.includes(CHAT))
}

/** Starts `who`'s chat (minh's by default) in `h.folder`, opened by `by` (the CEO by default), waits for its first
 *  turn and puts it in `mode`; returns its id. */
async function chat(h: HarnessOffice, mode?: Mode, who = "minh", by = CEO): Promise<string> {
  const { id } = await h.harness.startSession(who, h.folder, { openedBy: by })
  await waitFor(() => status(h, id) === "idle", { what: "the first turn" })
  if (mode !== undefined) h.store.updateSession(id, { mode })
  return id
}

/** Sends `text` to session `id`, then waits for its `n` open approval cards and for its run to rest on them with no
 *  worker running it; returns the cards. */
async function held(h: HarnessOffice, id: string, text: string, n = 1): Promise<QuestionRecord[]> {
  await h.harness.prompt(id, text)
  const open = () => h.store.listQuestions({ sessionId: id, status: "open", source: "approval" })
  await waitFor(() => open().length === n && status(h, id) === "waiting" && !running(h.registry, id), {
    what: `${n} approval cards`,
  })
  return open()
}

/** What became of each of session `id`'s shell calls, as its run's log says: `ran` with the gate's note, `refused`
 *  with what the model read, `waiting` behind a held call, `held` on its card, `released` with what let it run,
 *  `completed` with what its card's answer or the gate gave it in place of running, or how yian closed it
 *  (`interrupted`). */
async function calls(h: HarnessOffice, id: string): Promise<[string, string | null][]> {
  const shell = (await toolResults(h, id)).filter((r) => r.name.startsWith("terminal_"))
  return shell.map((r): [string, string | null] =>
    r.closed !== null
      ? [r.closed, r.closed === "refused" ? r.output : null]
      : !r.held
        ? r.output === null ? ["waiting", null] : ["ran", r.note]
        : r.releaseNote !== null
          ? ["released", r.releaseNote]
          : r.output === null
            ? ["held", null]
            : ["completed", r.output],
  )
}

/** The run ids of session `id`'s checks, by their logs in its `checks/` folder. */
function checkRuns(h: HarnessOffice, id: string): string[] {
  const dir = path.join(h.office.paths.sessionDir(id), "checks")
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl")).map((name) => name.slice(0, -".jsonl".length))
}

/** Waits until session `id` is idle with `text` among its replies. */
async function replied(h: HarnessOffice, id: string, text: string): Promise<void> {
  await waitFor(() => texts(h, id).includes(text) && status(h, id) === "idle", { what: `the reply ${text}` })
}

/** A rules file's YAML: each `[effect, pattern]` a rule on commands. */
function rulesFile(...rules: [string, string][]): string {
  return stringify({ rules: rules.map(([effect, pattern]) => ({ effect, kind: "command", pattern })) })
}

/** Ava, an agent like minh, with her profile. */
const AVA = {
  "people/ava/person.yaml": person("minh", { handle: "ava", name: "Ava" }),
  "people/ava/memory/profile.md": "# Ava, Engineer\n",
}

/** Lan, a person under the CEO who manages minh, and ann beside her, off minh's chain. */
const CHAIN = {
  "people/lan/person.yaml": { handle: "lan", name: "Lan", kind: "human", title: "Lead", manager: CEO },
  "people/ann/person.yaml": { handle: "ann", name: "Ann", kind: "human", title: "Designer", manager: CEO },
  "people/minh/person.yaml": person("minh", { manager: "lan" }),
}

/** Why an "always" by someone who isn't the CEO or up minh's chain stays in the session. */
const OFF_CHAIN = "only the CEO or someone @minh reports to, directly or up the chain, may change @minh's rules"

/** The label "always" had on a card stored before it named the agent. */
const OLD_ALWAYS = (rules: string[]) => `Yes, and always allow: ${rules.join(", ")}`

/** The office's notices in session `id`'s chat. */
function notices(h: HarnessOffice, id: string): string[] {
  return h.lives
    .flatMap((e) => (e.type === "message.updated" && e.session_id === id ? (e.data as Message).parts : []))
    .flatMap((part) => (part.type === "error" ? [part.message] : []))
}

/** What the agent's rules file holds at HEAD, by pattern and who added each. */
function savedRules(h: HarnessOffice): [string, string][] {
  const company = h.office.paths.company
  if (git(company, "ls-tree", "HEAD", "people/minh/rules.yaml") === "") return []
  const file = parse(git(company, "show", "HEAD:people/minh/rules.yaml")) as { rules: { pattern: string; by: string }[] }
  return file.rules.map((rule) => [rule.pattern, rule.by])
}

/** The run the cards of `played` hold calls of. */
const RUN = "run-played"
const TERMINAL: GatedSource = { kind: "host", group: "terminal", tool: "run" }

/**
 * `ChatApprovals` of a new chat of minh's in ask mode, opened by `approver`, in a company with `files`, over a host
 * these tests play, on the clone `clone` makes of the office's (the office's own by default). Its notices and log lines
 * are kept; `ask` holds a call that runs `command` in a new shell as the gate does once yian holds it, and returns its
 * card.
 */
async function played(approver: string, files: Record<string, unknown>, clone?: (git: CompanyGit) => CompanyGit) {
  const o = await chatOffice(await fakeLlm(), { files })
  const { store } = o.office
  const sid = await newSession(o, { openedBy: approver })
  store.updateSession(sid, { mode: "ask" })
  const answers = new Answers(store, { log: () => {} })
  const posted: (() => unknown)[] = []
  const notices: string[] = []
  const logs: string[] = []
  const plan = (command: string): CommandPlan => ({
    decide: true, tool: "terminal_run", action: { kind: "command", text: command },
    where: { profile: "workspace", cwd: "/w", writable: ["/w"] }, why: WHY, args: { command, why: WHY, cwd: "/w" },
    basis: { cwd: "/w" }, shell: null,
  })
  const host: ApprovalHost = {
    liveRun: () => RUN,
    completeWithAnswer: async () => {},
    post: (_label, job) => void posted.push(job),
    notice: (text) => void notices.push(text),
    settle: () => {},
    planCommand: (_tool, args) => (typeof args?.command === "string" ? plan(args.command) : { decide: false }),
    release: async () => {},
    completeCall: async () => {},
    onQuestion: (question, options) => answers.ask(question, options),
    approver: () => approver,
    released: () => false,
    secretValues: async () => [],
  }
  const chat = new ChatApprovals({
    store,
    workers: o.registry,
    connections: o.office.connections,
    paths: o.office.paths,
    session: () => store.getSession(sid)!,
    where: () => ({ profile: "workspace", cwd: "/w", writable: ["/w"] }),
    charge: () => {},
    host,
    git: clone?.(o.office.git) ?? o.office.git,
    handle: "minh",
    log: (line) => void logs.push(line),
  })
  await chat.permissions(RUN, host.onQuestion)
  let n = 0
  const ask = async (command: string): Promise<QuestionRecord> => {
    const call: GatedCall = {
      callId: `${RUN}/chat#0/reply/1/${n++}`, node: "chat#0/reply", tool: "terminal_run", source: TERMINAL,
      arguments: { command, why: WHY }, target: null, scopes: [], attempt: 1,
    }
    chat.gate(RUN, call)
    chat.held(RUN, call.callId)
    while (posted.length > 0) await posted.shift()!()
    return store.getQuestionByCall(call.callId)!
  }
  return { o, chat, notices, logs, ask }
}

/** The tool parts of session `id`'s messages. */
async function tools(h: HarnessOffice, id: string): Promise<ToolPart[]> {
  return (await h.harness.messages(id)).flatMap((m) => m.parts.filter((p): p is ToolPart => p.type === "tool"))
}

sandboxed("a new chat starts in auto: a read-only command and a file operation in the workspace run with no card and no check", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), shell("mkdir -p build && touch build/x"), says("Made it."))
  const h = await makeHarness(fake)
  const id = await chat(h)
  expect(session(h, id).mode).toBe("auto")
  await h.harness.prompt(id, "set it up")
  await replied(h, id, "Made it.")
  expect(fs.existsSync(path.join(h.folder, "build", "x"))).toBe(true)
  expect(checks(fake)).toEqual([])
  expect(h.store.listQuestions({ sessionId: id })).toEqual([])
  expect(await calls(h, id)).toEqual([["ran", "read-only"], ["ran", "a file operation in the workspace"]])
})

sandboxed("in auto a command the check says run runs, released with the check's reason and its run", async () => {
  const fake = await fakeLlm()
  fake.script(shell("make"), verdict("make", "run", "builds the project"), says("Built."))
  const h = await makeHarness(fake)
  fs.writeFileSync(path.join(h.folder, "Makefile"), "all:\n\ttouch built.txt\n")
  const id = await chat(h)
  await h.harness.prompt(id, "build it")
  await replied(h, id, "Built.")
  expect(fs.existsSync(path.join(h.folder, "built.txt"))).toBe(true)
  const [run] = checkRuns(h, id)
  expect(await calls(h, id)).toEqual([["released", `Auto's check: builds the project (run ${run})`]])
  // The check is told the shell runs on the workspace profile, in the session's folder.
  const [asked] = checks(fake)
  expect(asked).toContain("<profile>workspace</profile>")
  expect(asked).toContain(`<folder>${h.folder}</folder>`)
})

test("in auto a command the check says ask holds on a card that shows the check's reason", async () => {
  const fake = await fakeLlm()
  fake.script(shell("scancel 42"), verdict("scancel 42", "ask", "cancels a cluster job"))
  const h = await makeHarness(fake)
  const id = await chat(h)
  const [q] = await held(h, id, "cancel it")
  expect(q!.approval).toMatchObject({
    tool: "terminal_run", action: "scancel 42", reason: `Auto's check: cancels a cluster job (run ${checkRuns(h, id)[0]})`,
  })
  expect(q!.options).toEqual([YES, sessionOption(["scancel 42"]), alwaysOption(["scancel 42"], "minh")])
  expect(await calls(h, id)).toEqual([["held", null]])
})

test("the check runs on the office's connection, and its cost is the session's", async () => {
  const fake = await fakeLlm()
  fake.script(
    shell("scancel 42"),
    verdict("scancel 42", "ask", "cancels a cluster job", { usage: { prompt_tokens: 7, completion_tokens: 3 } }),
  )
  const h = await makeHarness(fake, { prices: { stub: { input: 1000, output: 2000 } } })
  const id = await chat(h)
  await held(h, id, "cancel it")
  const [run] = checkRuns(h, id)
  const usage = h.store.listUsage(id)
  const spent = usage.filter((u) => u.runId === run)
  expect(spent.map((u) => [u.model, u.usd])).toEqual([["stub", (7 * 1000 + 3 * 2000) / 1_000_000]])
  expect(usage.some((u) => u.runId === session(h, id).run_ids.at(-1))).toBe(true)
  // The chat's calls and the check's each name the connection they ran on.
  const office = h.office.connections.store.get(OFFICE)!.id
  expect(usage.map((u) => u.connectionId)).toEqual(usage.map(() => office))
  expect(session(h, id).cost).toBeCloseTo(usage.reduce((sum, u) => sum + u.usd, 0), 10)
  // Its run log is the session's.
  expect(fs.existsSync(path.join(h.office.paths.sessionDir(id), "checks", `${run}.jsonl`))).toBe(true)
})

test("a check on a model no price list prices is charged $0 as unpriced", async () => {
  const fake = await fakeLlm()
  fake.script(
    shell("scancel 42"),
    verdict("scancel 42", "ask", "cancels a cluster job", { usage: { prompt_tokens: 7, completion_tokens: 3 } }),
  )
  const h = await makeHarness(fake)
  const id = await chat(h)
  await held(h, id, "cancel it")
  const [run] = checkRuns(h, id)
  const spent = h.store.listUsage(id).filter((u) => u.runId === run)
  expect(spent.map((u) => [u.model, u.usd, u.unpriced])).toEqual([["stub", 0, true]])
})

test("a check's cache reads are charged at the cache read rate", async () => {
  const fake = await fakeLlm()
  const usage = { prompt_tokens: 7, completion_tokens: 3, cached_tokens: 5 }
  fake.script(shell("scancel 42"), verdict("scancel 42", "ask", "cancels a cluster job", { usage }))
  const h = await makeHarness(fake, { prices: { stub: { input: 1000, output: 2000, cache_read: 100 } } })
  const id = await chat(h)
  await held(h, id, "cancel it")
  const [run] = checkRuns(h, id)
  const spent = h.store.listUsage(id).filter((u) => u.runId === run)
  expect(spent.map((u) => u.usd)).toEqual([(2 * 1000 + 5 * 100 + 3 * 2000) / 1_000_000])
})

sandboxed("the same command twice in one session is judged once", async () => {
  const fake = await fakeLlm()
  fake.script(shell("make"), verdict("make", "run", "builds the project"), shell("make"), says("Built twice."))
  const h = await makeHarness(fake)
  fs.writeFileSync(path.join(h.folder, "Makefile"), "all:\n\ttrue\n")
  const id = await chat(h)
  await h.harness.prompt(id, "build it twice")
  await replied(h, id, "Built twice.")
  expect(checks(fake)).toHaveLength(1)
  // One check run: the second command's release cites the verdict it made.
  const runs = checkRuns(h, id)
  expect(runs).toHaveLength(1)
  const note = `Auto's check: builds the project (run ${runs[0]})`
  expect(await calls(h, id)).toEqual([["released", note], ["released", note]])
})

test("a check that fails or doesn't finish asks, and the card says the check couldn't judge it", async () => {
  const fake = await fakeLlm()
  fake.script(shell("make"), { match: check("make"), error: 500 })
  const failing = await makeHarness(fake)
  const id = await chat(failing)
  const [q] = await held(failing, id, "build it")
  expect(q!.approval!.reason).toMatch(/^Auto asks: its check couldn't judge this: it couldn't run \(run [0-9a-f-]{36}\)$/)

  const slow = await fakeLlm()
  slow.script(shell("make"), verdict("make", "run", "builds the project", { hold: true }))
  const h = await makeHarness(slow, { checkTimeoutMs: 1500 })
  const late = await chat(h)
  const [timed] = await held(h, late, "build it")
  expect(timed!.approval!.reason).toMatch(
    /^Auto asks: its check couldn't judge this: it didn't finish in 1\.5 s \(run [0-9a-f-]{36}\)$/,
  )
})

sandboxed("in default a build command asks with no check, and a read-only one runs", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), shell("make"))
  const h = await makeHarness(fake)
  const id = await chat(h, "default")
  const [q] = await held(h, id, "build it")
  expect(q!.approval!.reason).toBe("Default mode asks before what it doesn't know: make")
  expect(checks(fake)).toEqual([])
  expect(await calls(h, id)).toEqual([["ran", "read-only"], ["held", null]])
})

test("a switch to dontAsk while Auto's check runs refuses the call, with no card", async () => {
  const fake = await fakeLlm()
  // The refusal cites the check's run: what comes before it is fixed.
  const why = "Not run: this session doesn't ask (dontAsk mode): Auto's check: cancels a cluster job (run "
  fake.script(
    shell("scancel 42"),
    verdict("scancel 42", "ask", "cancels a cluster job", { hold: true }),
    says("I won't.", why),
  )
  const h = await makeHarness(fake)
  const id = await chat(h)
  await h.harness.prompt(id, "cancel it")
  await waitFor(() => checks(fake).length === 1, { what: "the check's request" })
  await h.harness.setMode(id, "dontAsk", { by: CEO })
  fake.release()
  await replied(h, id, "I won't.")
  expect(h.store.listQuestions({ sessionId: id })).toEqual([])
  expect(await calls(h, id)).toEqual([["completed", `${why}${checkRuns(h, id)[0]}).`]])
})

test("the chat's permissions hold nothing: its terminal acts only on what the gate decided for each call", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const id = await chat(h, "dontAsk")
  const never = (): never => {
    throw new Error("the actor is never asked")
  }
  const approvals = new ChatApprovals({
    store: h.store,
    workers: h.registry,
    connections: h.office.connections,
    paths: h.office.paths,
    session: () => session(h, id),
    where: () => ({ profile: "workspace", cwd: h.folder, writable: [h.folder] }),
    charge: never,
    git: h.office.git,
    handle: "minh",
    log: never,
    host: {
      liveRun: never,
      completeWithAnswer: never,
      post: never,
      notice: never,
      settle: never,
      planCommand: never,
      release: never,
      completeCall: never,
      onQuestion: never,
      approver: never,
      released: never,
      secretValues: never,
    },
  })
  const asked: unknown[] = []
  const runId = session(h, id).run_ids.at(-1)!
  const perms = await approvals.permissions(runId, (q) => (asked.push(q), q))
  expect(perms.decided(`${runId}/chat#0/reply/1/0`)).toBeNull()
  expect(asked).toEqual([])
})

test("in dontAsk a command the check says ask is refused with no card, and the agent reads why", async () => {
  const fake = await fakeLlm()
  // The refusal cites the check's run: what comes before it is fixed.
  const why = "Not run: this session doesn't ask (dontAsk mode): Auto's check: cancels a cluster job (run "
  fake.script(shell("scancel 42"), verdict("scancel 42", "ask", "cancels a cluster job"), says("I won't.", why))
  const h = await makeHarness(fake)
  const id = await chat(h, "dontAsk")
  await h.harness.prompt(id, "cancel it")
  await replied(h, id, "I won't.")
  expect(h.store.listQuestions({ sessionId: id })).toEqual([])
  expect(await calls(h, id)).toEqual([["completed", `${why}${checkRuns(h, id)[0]}).`]])
})

test("in ask mode the employee's command holds on an approval card, and the run waits", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  const runId = session(h, id).run_ids.at(-1)!
  expect(q).toMatchObject({ status: "open", source: "approval", run_id: runId, asker: "minh", question: "ls" })
  expect(q!.call_id!.startsWith(`${runId}/`)).toBe(true)
  expect(q!.approval).toMatchObject({ kind: "command", tool: "terminal_run", action: "ls", why: WHY, reason: "Ask mode" })
  expect(q!.options).toEqual([YES, sessionOption(["ls *"]), alwaysOption(["ls *"], "minh")])
  const inspection = inspectRun(path.join(h.office.paths.runs, runId, "log.jsonl"))
  expect(inspection.status).toBe("waiting")
  expect(inspection.waits.map((w) => [w.callId, w.settled])).toEqual([[q!.call_id!, false]])
  expect(running(h.registry, id)).toBe(false)
  expect(session(h, id).waiting_on).toEqual([CEO])
})

test("a held call's transcript row names the yian call id its card holds, beside the model's own", async () => {
  const fake = await fakeLlm()
  fake.script({ ...shell("ls"), tool_calls: [{ id: "call_ls", name: "terminal_run", arguments: { command: "ls", why: WHY } }] })
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  expect(await tools(h, id)).toMatchObject([
    { tool: "terminal_run", call_id: "call_ls", yian_call_id: q!.call_id, state: "running" },
  ])
})

sandboxed("Yes runs the command once, and the agent reads its output", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), says("Listed.", inReply('"output":"$ ls\\na.txt\\n"')))
  const h = await makeHarness(fake)
  fs.writeFileSync(path.join(h.folder, "a.txt"), "")
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  await h.harness.answer(q!.id, YES, "option", { by: CEO })
  await replied(h, id, "Listed.")
  expect(await calls(h, id)).toEqual([["released", `approved by @${CEO}`]])
  expect(h.store.getQuestion(q!.id)).toMatchObject({ status: "consumed", answered_by: CEO })
})

sandboxed("a Yes completes the held call exactly once, after the command runs", async () => {
  const fake = await fakeLlm()
  fake.script(shell("echo once"), says("Done.", inReply('"output":"$ echo once\\nonce\\n"')))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "say it")
  await h.harness.answer(q!.id, YES, "option", { by: CEO })
  await replied(h, id, "Done.")
  const runId = session(h, id).run_ids.at(-1)!
  const records = fs.readFileSync(path.join(h.office.paths.runs, runId, "log.jsonl"), "utf8").split("\n").filter(Boolean)
  const steps = records
    .map((line) => JSON.parse(line) as { kind: string; payload: { step?: Record<string, unknown> } })
    .flatMap((record) => (record.kind === "node_step" && record.payload.step ? [record.payload.step] : []))
  const pendingStep = steps.find((step) => step.kind === "pending" && step.call_id === q!.call_id)!
  const results = steps.filter((step) => step.kind === "tool_result" && step.call_id === pendingStep.tool_call_id)
  // Its one result is the command's own reply: the answer's generic completion never ran before it.
  expect(results.map((step) => JSON.parse(step.output as string))).toMatchObject([
    { shell: "shell 1", status: "idle", exit: 0, output: "$ echo once\nonce\n" },
  ])
  expect(h.logs.filter((line) => line.includes("refused"))).toEqual([])
})

test("No reaches the agent as the approver's words, and nothing runs", async () => {
  const fake = await fakeLlm()
  fake.script(shell("make"), says("I'll clean first.", "said no"))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "build it")
  await h.harness.answer(q!.id, "use make clean", "text", { by: CEO })
  await replied(h, id, "I'll clean first.")
  expect(await calls(h, id)).toEqual([["completed", 'Not run: @ngocbh said no: "use make clean"']])
  expect(h.store.getQuestion(q!.id)).toMatchObject({ status: "consumed", answer: "use make clean" })
})

sandboxed("don't ask again lets the next matching command run without a card", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls -l"), shell("ls -a"), says("Listed both."))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  await h.harness.answer(q!.id, sessionOption(["ls *"]), "option", { by: CEO })
  await replied(h, id, "Listed both.")
  expect(h.store.listQuestions({ sessionId: id }).map((c) => c.id)).toEqual([q!.id])
  expect(await calls(h, id)).toEqual([["released", `approved by @${CEO}`], ["ran", "an allow rule"]])
})

test("Esc while Auto's check runs for a terminal command types nothing and holds nothing", async () => {
  const fake = await fakeLlm()
  fake.script(shell("make"), verdict("make", "run", "builds the project", { hold: true }))
  const h = await makeHarness(fake)
  fs.writeFileSync(path.join(h.folder, "Makefile"), "all:\n\ttouch built.txt\n")
  const id = await chat(h)
  await h.harness.prompt(id, "build it")
  await waitFor(() => checks(fake).length === 1, { what: "the check's request" })
  await h.harness.interrupt(id)
  const [run] = await waitFor(() => (checkRuns(h, id).length === 1 ? checkRuns(h, id) : null), { what: "the check's run" })
  await waitFor(() => h.registry.get(`classify-${run}`) === undefined, { what: "the check's worker to go" })
  // Its verdict comes after the stop: the command still never starts.
  fake.release()
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(fs.existsSync(path.join(h.folder, "built.txt"))).toBe(false)
  expect(await calls(h, id)).toEqual([["interrupted", null]])
  expect(h.store.listQuestions({ sessionId: id })).toEqual([])
})

test("End while Auto's check runs for a terminal command types nothing", async () => {
  const fake = await fakeLlm()
  fake.script(shell("make"), verdict("make", "run", "builds the project", { hold: true }))
  const h = await makeHarness(fake)
  fs.writeFileSync(path.join(h.folder, "Makefile"), "all:\n\ttouch built.txt\n")
  const id = await chat(h)
  await h.harness.prompt(id, "build it")
  await waitFor(() => checks(fake).length === 1, { what: "the check's request" })
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  const [run] = await waitFor(() => (checkRuns(h, id).length === 1 ? checkRuns(h, id) : null), { what: "the check's run" })
  await waitFor(() => h.registry.get(`classify-${run}`) === undefined, { what: "the check's worker to go" })
  fake.release()
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(fs.existsSync(path.join(h.folder, "built.txt"))).toBe(false)
  expect(await calls(h, id)).toEqual([["interrupted", null]])
})

test("No answers the reply's other calls that would ask with the same words", async () => {
  const fake = await fakeLlm()
  const no = 'Not run: @ngocbh said no: "use make clean"'
  fake.script(shell("make", "make test"), says("Cleaning first.", "said no"))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  // The reply's later call waits behind the open card, as yian holds it.
  const [first] = await held(h, id, "build and test")
  await h.harness.answer(first!.id, "use make clean", "text", { by: CEO })
  await replied(h, id, "Cleaning first.")
  const answered = { status: "consumed", answer: "use make clean", answered_by: CEO }
  expect(h.store.getQuestion(first!.id)).toMatchObject(answered)
  expect(h.store.listQuestions({ sessionId: id, source: "approval" })).toHaveLength(1)
  expect(chats(fake).at(-1)!.split(JSON.stringify(no).slice(1, -1))).toHaveLength(3)
  expect(await calls(h, id)).toEqual([["completed", no], ["refused", no]])
})

sandboxed("a new rule lets the reply's later calls it allows run, and the rest still ask", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls -l", "ls -a", "rm x"), says("Kept x.", "said no"))
  const h = await makeHarness(fake)
  fs.writeFileSync(path.join(h.folder, "x"), "")
  const id = await chat(h, "ask")
  // The reply's later calls wait behind the open card, as yian holds it.
  const [ls] = await held(h, id, "list and clean")
  expect(ls!.approval!.action).toBe("ls -l")
  await h.harness.answer(ls!.id, sessionOption(["ls *"]), "option", { by: CEO })
  const ran = async () => (await calls(h, id)).filter(([state]) => state === "released" || state === "ran")
  await waitFor(async () => (await ran()).length === 2, { what: "both listings" })
  // The approver let `ls -l` run; the rule they added let `ls -a` run with no card, and its note says so.
  expect(await ran()).toEqual([["released", `approved by @${CEO}`], ["ran", "an allow rule"]])
  const open = () => h.store.listQuestions({ sessionId: id, status: "open", source: "approval" })
  await waitFor(() => open().length === 1, { what: "rm x's card" })
  const rm = open()[0]!
  expect(rm.approval!.action).toBe("rm x")
  expect(fs.existsSync(path.join(h.folder, "x"))).toBe(true)
  await h.harness.answer(rm.id, "keep x", "text", { by: CEO })
  await replied(h, id, "Kept x.")
})

test("a switch to dontAsk answers the open approval cards with its refusal", async () => {
  const fake = await fakeLlm()
  const refusal = "Not run: this session is now in dontAsk mode, which doesn't ask: Ask mode."
  fake.script(shell("ls"), says("Understood.", "which doesn't ask: Ask mode"))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  await h.harness.setMode(id, "dontAsk", { by: CEO })
  await replied(h, id, "Understood.")
  expect(h.store.getQuestion(q!.id)).toMatchObject({ status: "consumed", answered_by: null, answer_kind: "text" })
  expect(await calls(h, id)).toEqual([["completed", refusal]])
})

test("Esc closes an open approval card as interrupted, and nothing runs", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), says("Not listed, then."))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  await h.harness.interrupt(id)
  expect(h.store.getQuestion(q!.id)).toMatchObject({ status: "consumed", answer: INTERRUPTED, answer_kind: "interrupted" })
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  expect(await calls(h, id)).toEqual([["interrupted", null]])
  // The turn waiting on the card was cut, which used its interrupt up: the next message's turn answers in full.
  expect(interrupts(runLog(h, id))).toEqual([
    { inbox: "messages", nodes: [expect.stringMatching(/\/reply$/)], by: { kind: "user", name: "ngocbh" } },
  ])
  await h.harness.prompt(id, "fine, skip it")
  await replied(h, id, "Not listed, then.")
})

test("the card's stop does what Esc does", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  await h.harness.interrupt(id, { question: q!.id })
  expect(h.store.getQuestion(q!.id)).toMatchObject({ status: "consumed", answer: INTERRUPTED, answer_kind: "interrupted" })
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  expect(await calls(h, id)).toEqual([["interrupted", null]])
})

test("End while an approval card is open ends the session, closes the card, and runs nothing", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  expect(h.store.getQuestion(q!.id)).toMatchObject({ status: "consumed", answer_kind: "interrupted" })
  expect(await calls(h, id)).toEqual([["interrupted", null]])
})

sandboxed("Esc while an approved command runs moves it to the background: it runs on, and its end waits for the next message", async () => {
  const fake = await fakeLlm()
  fake.script(shell("sleep 3.9"), says("It slept.", "what happened?"))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "wait")
  await h.harness.answer(q!.id, YES, "option", { by: CEO })
  await waitFor(() => h.store.listWorkers().some((w) => w.key.startsWith("call:")), { what: "the command to run" })
  expect(status(h, id)).toBe("busy")
  const sleeping = await ownSleepers("3.9")
  expect(sleeping).toHaveLength(1)
  await h.harness.interrupt(id)
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  // Esc ends the turn, never the approved command: its call, in its window, moved to the background and runs on.
  expect(await h.harness.backgroundCalls(id)).toMatchObject([{ label: "shell 1 cmd 1" }])
  expect(await ownSleepers("3.9", { waitMs: 0 })).toHaveLength(1)
  expect(await ended(sleeping, 10_000)).toBe(true)
  await waitFor(async () => (await h.harness.backgroundCalls(id)).length === 0, { what: "the call's end" })
  // Its end note is held since Esc: no model call until the person speaks, and then one reads both.
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(1)
  await h.harness.prompt(id, "what happened?")
  await replied(h, id, "It slept.")
  expect(fake.requests()).toHaveLength(2)
  expect(chats(fake)[1]).toContain(inReply("shell 1: `sleep 3.9` ended, exit 0"))
  expect(await calls(h, id)).toEqual([["released", `approved by @${CEO}`]])
})

sandboxed("a message sent while an approval card is open leaves the card open; the agent reads it as soon as the approved command runs", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), says("Listed, and noted.", "check the README too"), says("It ended."))
  const h = await makeHarness(fake)
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  expect(await h.harness.prompt(id, "check the README too")).toBe("queued")
  await waitFor(() => !running(h.registry, id), { what: "the message to reach the run" })
  expect(h.store.getQuestion(q!.id)!.status).toBe("open")
  expect(fake.requests()).toHaveLength(1)
  await h.harness.answer(q!.id, YES, "option", { by: CEO })
  const ended = inReply("shell 1: `ls` ended, exit 0")
  await waitFor(() => chats(fake).some((text) => text.includes(ended)) && status(h, id) === "idle", {
    what: "the note of the command's end",
  })
  // The message waits unread as the released call starts, so the call moves to the background at once (yian's move
  // on a waiting message): the agent reads the message, and the command's end comes as its call's note.
  const read = chats(fake).find((text) => text.includes("check the README too"))!
  expect(read).toContain("A new message came, so it moved early.")
  expect(read).not.toContain(ended)
  expect(chats(fake).find((text) => text.includes(ended))).toContain("shell 1 cmd 1")
  expect(texts(h, id)).toContain("Listed, and noted.")
  expect(await calls(h, id)).toEqual([["released", `approved by @${CEO}`]])
})

sandboxed("always adds the rules to the agent's file, and a new session of the agent runs the command without a card", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls -l"), says("Listed."), shell("ls -a"), says("Listed again."))
  const h = await makeHarness(fake)
  const company = h.office.paths.company
  const first = await chat(h, "ask")
  const [q] = await held(h, first, "list it")
  await h.harness.answer(q!.id, alwaysOption(["ls *"], "minh"), "option", { by: CEO })
  await replied(h, first, "Listed.")
  expect(git(company, "log", "-1", "--format=%s")).toBe('Rules: allow "ls *" for @minh (from @ngocbh\'s approval)')
  expect(parse(git(company, "show", "HEAD:people/minh/rules.yaml"))).toMatchObject({
    rules: [{ effect: "allow", kind: "command", pattern: "ls *", by: CEO }],
  })
  expect(git(company, "status", "--porcelain")).toBe("")
  await h.harness.end(first)
  await waitFor(() => status(h, first) === "ended", { what: "the end" })
  const second = await chat(h, "ask")
  await h.harness.prompt(second, "list it again")
  await replied(h, second, "Listed again.")
  expect(h.store.listQuestions({ sessionId: second })).toEqual([])
  expect(await calls(h, second)).toEqual([["ran", "an allow rule"]])
})

test("a deny rule in the agent's file refuses the command in every mode", async () => {
  const fake = await fakeLlm()
  const modes: Mode[] = ["auto", "default", "ask", "dontAsk"]
  for (const mode of modes) fake.script(shell("rm x"), says(`Kept x in ${mode}.`, "Not run: a deny rule: rm *"))
  const h = await makeHarness(fake, { files: { "people/minh/rules.yaml": rulesFile(["deny", "rm *"]) } })
  fs.writeFileSync(path.join(h.folder, "x"), "")
  const id = await chat(h)
  for (const mode of modes) {
    h.store.updateSession(id, { mode })
    await h.harness.prompt(id, "clean up")
    await replied(h, id, `Kept x in ${mode}.`)
  }
  expect(fs.existsSync(path.join(h.folder, "x"))).toBe(true)
  expect(h.store.listQuestions({ sessionId: id })).toEqual([])
  expect(await calls(h, id)).toEqual(modes.map(() => ["refused", "Not run: a deny rule: rm *."]))
  expect(checks(fake)).toEqual([])
})

test("a company deny refuses for every agent", async () => {
  const fake = await fakeLlm()
  const denied = "Not run: a deny rule: rm *"
  fake.script(shell("rm x"), says("Kept it, minh.", denied), shell("rm x"), says("Kept it, ava.", denied))
  const h = await makeHarness(fake, { files: { ...AVA, "rules.yaml": rulesFile(["deny", "rm *"]) } })
  fs.writeFileSync(path.join(h.folder, "x"), "")
  for (const who of ["minh", "ava"]) {
    // In auto, where a file operation in the workspace would otherwise run.
    const id = await chat(h, "auto", who)
    await h.harness.prompt(id, "clean up")
    await replied(h, id, `Kept it, ${who}.`)
    expect(await calls(h, id)).toEqual([["refused", `${denied}.`]])
  }
  expect(fs.existsSync(path.join(h.folder, "x"))).toBe(true)
})

test("an agent's allow doesn't beat a company deny", async () => {
  const fake = await fakeLlm()
  fake.script(shell("rm x"), says("Kept it.", "Not run: a deny rule: rm *"))
  const h = await makeHarness(fake, {
    files: { "people/minh/rules.yaml": rulesFile(["allow", "rm x"]), "rules.yaml": rulesFile(["deny", "rm *"]) },
  })
  fs.writeFileSync(path.join(h.folder, "x"), "")
  const id = await chat(h, "ask")
  await h.harness.prompt(id, "clean up")
  await replied(h, id, "Kept it.")
  expect(await calls(h, id)).toEqual([["refused", "Not run: a deny rule: rm *."]])
  expect(h.store.listQuestions({ sessionId: id })).toEqual([])
  expect(fs.existsSync(path.join(h.folder, "x"))).toBe(true)
})

sandboxed("a company allow applies to every agent", async () => {
  const fake = await fakeLlm()
  fake.script(shell("make"), says("Built, minh."), shell("make"), says("Built, ava."))
  const h = await makeHarness(fake, { files: { ...AVA, "rules.yaml": rulesFile(["allow", "make"]) } })
  fs.writeFileSync(path.join(h.folder, "Makefile"), "all:\n\ttrue\n")
  for (const who of ["minh", "ava"]) {
    const id = await chat(h, "ask", who)
    await h.harness.prompt(id, "build it")
    await replied(h, id, `Built, ${who}.`)
    expect(await calls(h, id)).toEqual([["ran", "an allow rule"]])
    expect(h.store.listQuestions({ sessionId: id })).toEqual([])
  }
})

test("the CEO's card offers always for the agent, and always saves to the agent's file, never the company's", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), says("Done."))
  const h = await makeHarness(fake, { files: { "rules.yaml": rulesFile(["deny", "rm *"]) } })
  const company = h.office.paths.company
  const before = git(company, "show", "HEAD:rules.yaml")
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  expect(q!.options).toEqual([YES, sessionOption(["ls *"]), alwaysOption(["ls *"], "minh")])
  expect(alwaysOption(["ls *"], "minh")).toBe("Yes, and always allow for @minh: ls *")
  await h.harness.answer(q!.id, alwaysOption(["ls *"], "minh"), "option", { by: CEO })
  await replied(h, id, "Done.")
  expect(git(company, "show", "HEAD:rules.yaml")).toBe(before)
  expect(git(company, "log", "--format=%s", "--", "rules.yaml")).toBe("init")
  expect(git(company, "log", "--format=%s", "--", "people/minh/rules.yaml")).toBe(
    'Rules: allow "ls *" for @minh (from @ngocbh\'s approval)',
  )
})

sandboxed("a malformed rules file asks for everything and says why", async () => {
  const fake = await fakeLlm()
  const why = "rules.yaml doesn't load: isn't valid YAML (line 2)"
  const refused = `Not run: this session doesn't ask (dontAsk mode): ${why}.`
  fake.script(
    shell("ls", "make", "rm x"),
    says("Waiting.", "Not run: @ngocbh said no"),
    shell("ls"),
    says("Refused.", refused),
    shell("ls"),
    says("Listed.", exited()),
  )
  const h = await makeHarness(fake, {
    files: { "rules.yaml": "rules: [\n", "people/minh/rules.yaml": rulesFile(["deny", "rm *"]) },
  })
  fs.writeFileSync(path.join(h.folder, "x"), "")
  const id = await chat(h)
  // The reply's later calls wait behind the open card, as yian holds it.
  const cards = await held(h, id, "build it")
  expect(cards.map((c) => [c.approval!.action, c.approval!.reason, c.options])).toEqual([["ls", why, [YES]]])
  expect(checks(fake)).toEqual([])
  expect(await calls(h, id)).toEqual([["held", null], ["waiting", null], ["waiting", null]])
  await h.harness.answer(cards[0]!.id, "no", "text", { by: CEO })
  await replied(h, id, "Waiting.")
  // The No settles `make`, which would ask too; minh's own deny still refuses `rm x` first.
  expect(await calls(h, id)).toEqual([
    ["completed", 'Not run: @ngocbh said no: "no"'],
    ["refused", 'Not run: @ngocbh said no: "no"'],
    ["refused", "Not run: a deny rule: rm *."],
  ])
  h.store.updateSession(id, { mode: "dontAsk" })
  await h.harness.prompt(id, "list it")
  await replied(h, id, "Refused.")
  expect((await calls(h, id)).at(-1)).toEqual(["refused", refused])
  // The fix applies from the session's next run.
  const company = h.office.paths.company
  fs.writeFileSync(path.join(company, "rules.yaml"), rulesFile(["deny", "git push --force *"]))
  git(company, "commit", "-qam", "fix the rules")
  h.store.updateSession(id, { mode: "auto" })
  await h.harness.prompt(id, "list it again")
  await replied(h, id, "Listed.")
  expect((await calls(h, id)).at(-1)).toEqual(["ran", "read-only"])
  expect(fs.existsSync(path.join(h.folder, "x"))).toBe(true)
})

sandboxed("a malformed agent rules file blocks only that agent's sessions", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), shell("ls"), says("Listed, ava.", exited()))
  const h = await makeHarness(fake, { files: { ...AVA, "people/minh/rules.yaml": "rules: [\n" } })
  const minh = await chat(h)
  const [q] = await held(h, minh, "list it")
  expect([q!.approval!.reason, q!.options]).toEqual(["people/minh/rules.yaml doesn't load: isn't valid YAML (line 2)", [YES]])
  const ava = await chat(h, "auto", "ava")
  await h.harness.prompt(ava, "list it")
  await replied(h, ava, "Listed, ava.")
  expect(await calls(h, ava)).toEqual([["ran", "read-only"]])
})

test("an always the agent's file can't take stays in the session, and the approver is told why", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), says("Done."))
  const h = await makeHarness(fake, { files: { "people/minh/rules.yaml": rulesFile(["allow", "make"]) } })
  const company = h.office.paths.company
  const head = git(company, "rev-parse", "HEAD")
  // A hand edit nobody committed, which a write would lose.
  fs.writeFileSync(path.join(company, "people/minh/rules.yaml"), rulesFile(["allow", "make"], ["allow", "*"]))
  const id = await chat(h, "ask")
  const [q] = await held(h, id, "list it")
  await h.harness.answer(q!.id, alwaysOption(["ls *"], "minh"), "option", { by: CEO })
  await replied(h, id, "Done.")
  expect(git(company, "rev-parse", "HEAD")).toBe(head)
  const why = "people/minh/rules.yaml has changes nobody committed; commit or discard them first"
  expect((await h.harness.rules(id)).rules[0]).toEqual({
    effect: "allow", kind: "command", pattern: "ls *", source: "session", by: null, at: null, note: why,
  })
  expect(notices(h, id)).toEqual([`"ls *" applies to this session only; it isn't saved for @minh's later sessions: ${why}`])
})

test("a person up the agent's chain is offered always, which saves to its file; one off it only don't ask again, which saves nothing", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), says("Done, ann."), shell("ls"), says("Done, lan."))
  const h = await makeHarness(fake, { files: CHAIN })
  const company = h.office.paths.company
  const head = git(company, "rev-parse", "HEAD")
  const hers = await chat(h, "ask", "minh", "ann")
  const [offChain] = await held(h, hers, "list it")
  expect([offChain!.addressee, offChain!.options]).toEqual(["ann", [YES, sessionOption(["ls *"])]])
  await h.harness.answer(offChain!.id, sessionOption(["ls *"]), "option", { by: "ann" })
  await replied(h, hers, "Done, ann.")
  expect(git(company, "rev-parse", "HEAD")).toBe(head)
  expect((await h.harness.rules(hers)).rules.map((r) => [r.pattern, r.source])).toEqual([["ls *", "session"]])
  const lans = await chat(h, "ask", "minh", "lan")
  const [onChain] = await held(h, lans, "list it")
  expect([onChain!.addressee, onChain!.options]).toEqual([
    "lan", [YES, sessionOption(["ls *"]), alwaysOption(["ls *"], "minh")],
  ])
  await h.harness.answer(onChain!.id, alwaysOption(["ls *"], "minh"), "option", { by: "lan" })
  await replied(h, lans, "Done, lan.")
  expect(git(company, "log", "-1", "--format=%s")).toBe('Rules: allow "ls *" for @minh (from @lan\'s approval)')
  expect(savedRules(h)).toEqual([["ls *", "lan"]])
  expect(notices(h, lans)).toEqual([])
})

test("a card stored with always naming no agent saves to the file for a person up the chain, and only to the session for anyone else", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), says("Done, ann."), shell("ls"), says("Done, lan."))
  const h = await makeHarness(fake, { files: CHAIN })
  const company = h.office.paths.company
  const head = git(company, "rev-parse", "HEAD")
  // Each card as it was stored before "always" named the agent, then restored.
  const restored = async (id: string) => {
    const [q] = await held(h, id, "list it")
    return h.store.updateQuestion(q!.id, { options: [YES, sessionOption(["ls *"]), OLD_ALWAYS(["ls *"])] })
  }
  const hers = await chat(h, "ask", "minh", "ann")
  await h.harness.answer((await restored(hers)).id, OLD_ALWAYS(["ls *"]), "option", { by: "ann" })
  await replied(h, hers, "Done, ann.")
  expect(git(company, "rev-parse", "HEAD")).toBe(head)
  expect((await h.harness.rules(hers)).rules).toEqual([
    { effect: "allow", kind: "command", pattern: "ls *", source: "session", by: null, at: null, note: OFF_CHAIN },
  ])
  expect(notices(h, hers)).toEqual([`"ls *" applies to this session only; it isn't saved for @minh's later sessions: ${OFF_CHAIN}`])
  const lans = await chat(h, "ask", "minh", "lan")
  await h.harness.answer((await restored(lans)).id, OLD_ALWAYS(["ls *"]), "option", { by: "lan" })
  await replied(h, lans, "Done, lan.")
  expect(savedRules(h)).toEqual([["ls *", "lan"]])
  expect(notices(h, lans)).toEqual([])
})

test("an always from a person who left the agent's chain after the card was made stays in the session, and says why", async () => {
  const fake = await fakeLlm()
  fake.script(shell("ls"), says("Done."))
  const h = await makeHarness(fake, { files: CHAIN })
  const company = h.office.paths.company
  const id = await chat(h, "ask", "minh", "lan")
  const [q] = await held(h, id, "list it")
  expect(q!.options).toEqual([YES, sessionOption(["ls *"]), alwaysOption(["ls *"], "minh")])
  // Minh now reports to the CEO: lan is off his chain when she presses always.
  fs.writeFileSync(path.join(company, "people/minh/person.yaml"), stringify(person("minh")))
  git(company, "commit", "-qam", "minh reports to the CEO")
  const head = git(company, "rev-parse", "HEAD")
  await h.harness.answer(q!.id, alwaysOption(["ls *"], "minh"), "option", { by: "lan" })
  await replied(h, id, "Done.")
  expect(git(company, "rev-parse", "HEAD")).toBe(head)
  expect(savedRules(h)).toEqual([])
  expect((await h.harness.rules(id)).rules.map((r) => [r.pattern, r.source, r.note])).toEqual([["ls *", "session", OFF_CHAIN]])
  expect(notices(h, id)).toEqual([`"ls *" applies to this session only; it isn't saved for @minh's later sessions: ${OFF_CHAIN}`])
})

test("only the CEO or a person up the agent's chain removes a rule from its file; anyone else is refused, from a live chat or an ended one", async () => {
  const h = await makeHarness(await fakeLlm(), {
    files: { ...CHAIN, "people/minh/rules.yaml": rulesFile(["deny", "rm *"], ["deny", "make *"]) },
  })
  const company = h.office.paths.company
  const head = git(company, "rev-parse", "HEAD")
  const rule = (pattern: string) => ({ effect: "deny", kind: "command", pattern, source: "agent" }) as const
  const refusal = (id: string, by: string) =>
    h.harness.removeRule(id, rule("rm *"), { by }).then(
      () => null,
      (error: unknown) => (error instanceof HarnessError ? [error.status, error.code, error.message] : error),
    )
  const hers = await chat(h, undefined, "minh", "ann")
  expect(await refusal(hers, "ann")).toEqual([403, "forbidden", OFF_CHAIN])
  await h.harness.end(hers)
  await waitFor(() => status(h, hers) === "ended", { what: "the end" })
  expect(await refusal(hers, "ann")).toEqual([403, "forbidden", OFF_CHAIN])
  expect(git(company, "rev-parse", "HEAD")).toBe(head)
  expect(savedRules(h).map(([pattern]) => pattern)).toEqual(["rm *", "make *"])
  // The manager, from her chat; the CEO, from his.
  await h.harness.removeRule(await chat(h, undefined, "minh", "lan"), rule("rm *"), { by: "lan" })
  await h.harness.removeRule(await chat(h), rule("make *"), { by: CEO })
  expect(git(company, "log", "--format=%s", "-2").split("\n")).toEqual([
    `Rules: remove deny "make *" for @minh (by @${CEO})`,
    'Rules: remove deny "rm *" for @minh (by @lan)',
  ])
  expect(savedRules(h)).toEqual([])
})

test("a card made while HEAD can't be read offers no always, and says so in the log", async () => {
  /** The office's clone, whose pins can't be read. */
  class Unpinned extends CompanyGit {
    override pin(): Promise<string> {
      return Promise.reject(new Error("no pin"))
    }
  }
  const p = await played(CEO, {}, (git) => new Unpinned(git.root, path.join(tempDir(), "worktrees")))
  const card = await p.ask("ls")
  expect([card.addressee, card.options]).toEqual([CEO, [YES, sessionOption(["ls *"])]])
  expect(p.logs.filter((line) => line.includes("always"))).toEqual([
    `session ${card.session_id}: a card offers no "always": HEAD can't be read (Error)`,
  ])
})

test("an AI approver, even one up the agent's chain, is offered no always, and its always on a stored card stays in the session", async () => {
  // Kai, an agent under the CEO, manages minh.
  const p = await played("kai", {
    "people/kai/person.yaml": person("minh", { handle: "kai", name: "Kai" }),
    "people/minh/person.yaml": person("minh", { manager: "kai" }),
  })
  const company = p.o.office.git.root
  const head = git(company, "rev-parse", "HEAD")
  const card = await p.ask("ls")
  expect([card.addressee, card.options]).toEqual(["kai", [YES, sessionOption(["ls *"])]])
  // As a card stored before "always" named the agent, answered by kai.
  p.o.office.store.updateQuestion(card.id, { options: [YES, sessionOption(["ls *"]), OLD_ALWAYS(["ls *"])] })
  const answered = p.o.office.store.answerQuestion(card.id, OLD_ALWAYS(["ls *"]), "option", { person: "kai" })
  expect(await p.chat.remember(answered)).toBe(true)
  expect(git(company, "rev-parse", "HEAD")).toBe(head)
  expect((await p.chat.list()).rules.map((r) => [r.pattern, r.source, r.note])).toEqual([["ls *", "session", OFF_CHAIN]])
  expect(p.notices).toEqual([`"ls *" applies to this session only; it isn't saved for @minh's later sessions: ${OFF_CHAIN}`])
})

test("a session's rules files are read again only once HEAD moves", async () => {
  const h = await makeHarness(await fakeLlm(), { files: { "rules.yaml": rulesFile(["deny", "rm *"]) } })
  const id = await chat(h)
  const recorder = recordingGit(tempDir())
  const company = h.office.paths.company
  const never = (): never => {
    throw new Error("the actor is never asked")
  }
  const approvals = new ChatApprovals({
    store: h.store,
    workers: h.registry,
    connections: h.office.connections,
    paths: h.office.paths,
    session: () => session(h, id),
    where: () => ({ profile: "workspace", cwd: h.folder, writable: [h.folder] }),
    charge: never,
    git: new CompanyGit(company, path.join(tempDir(), "worktrees"), { git: recorder.git }),
    handle: "minh",
    log: never,
    host: {
      liveRun: never, completeWithAnswer: never, post: never, notice: never, settle: never, planCommand: never,
      release: never, completeCall: never, onQuestion: never, approver: never,
      released: never, secretValues: never,
    },
  })
  await approvals.reload()
  const first = recorder.calls().length
  expect(first).toBeGreaterThan(0)
  await approvals.reload()
  await approvals.list()
  expect(recorder.calls()).toHaveLength(first)
  fs.writeFileSync(path.join(company, "rules.yaml"), rulesFile(["deny", "rm -rf *"]))
  git(company, "commit", "-qam", "a narrower deny")
  await approvals.reload()
  expect(recorder.calls().length).toBeGreaterThan(first)
  expect((await approvals.list()).rules.map((r) => r.pattern)).toEqual(["rm -rf *"])
})
