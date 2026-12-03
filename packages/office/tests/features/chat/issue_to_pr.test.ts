/** The SOP "issue to PR", a fixture (`tests/fixtures/issue_to_pr.yaml`) the test company keeps beside the template's
 *  `drive_harness.yaml` and its employee lists, end to end: an employee's chat starts it with an issue, and its thread
 *  reads the issue with gh, hands the change to Codex through drive_harness, runs the tests, asks its person, opens the
 *  pull request on a yes and keeps a note; its result, the pull request's URL, reaches the chat. An office stop at its
 *  question, while gh opens the pull request or after, never repeats what it did; a no, an Esc or a checkout with
 *  changes opens nothing. On the fake model, real workers, the fake Codex app-server, and the thread's commands run by
 *  a shell whose PATH starts with a fake gh that records each call. */
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import { stringify } from "yaml"
import { readFlow } from "../../../src/company/flow_yaml.ts"
import { lint, lintSop } from "../../../src/company/lint.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { readShape } from "../../../src/company/flow_shape.ts"
import type { Result, RunOptions } from "../../../src/runtime/sandbox/run.ts"
import type { QuestionRecord, SessionRecord } from "../../../src/runtime/store/store.ts"
import * as fc from "../../../src/testing/fake_codex.ts"
import type { FakeLLM, ScriptedReply } from "../../../src/testing/fake_llm.ts"
import { WorkspaceTools } from "../../../src/tools/workspace.ts"
import { git, makeCompany, person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { pipesResult } from "../../tools/terminal/helpers.ts"
import { allGone as codexesGone, reopened } from "../codex/helpers.ts"
import {
  CHAT_FILES, card, fakeLlm, type HarnessOffice, makeHarness, noWorkersLeft, ROOT, status, texts,
} from "./helpers.ts"

setDefaultTimeout(120_000)
afterAll(async () => {
  await noWorkersLeft()
  await codexesGone()
})

const SOP = "shared/flows/issue_to_pr.yaml"
const ISSUE = "https://github.com/acme/app/issues/7"
const PR = "https://github.com/acme/app/pull/8"
const TASK = "In README.md, change \"teh\" to \"the\". Done when the README has no \"teh\"."
const REPORT = "Fixed the typo in README.md; 3 tests pass; committed on the branch issue-7."
const NOTE = "acme/app: name the branch issue-<n>."
const COMMIT = "Fix the typo (#7)"
/** What an earlier run of the SOP left in its notes. */
const EARLIER = "acme/app: the tests run with sh test.sh."

/** The template's file at `rel`. */
const template = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8")

/** The SOP's flow, as the test company keeps it at `SOP`. */
const FLOW = fs.readFileSync(path.join(import.meta.dir, "../../fixtures/issue_to_pr.yaml"), "utf8")

/** A fake gh in a folder of its own, which records each call's arguments as a line of its log (`calls`): `issue view`
 *  prints the issue; `pr create` opens the pull request, which is its line in the log, then prints its URL, but first
 *  waits for a write to the fifo `hold` while one is there; `pr list` prints the URL once a `pr create` has run. */
function fakeGh(): { bin: string; hold: string; calls: () => string[] } {
  const root = tempDir()
  const bin = path.join(root, "bin")
  const log = path.join(root, "gh.log")
  const hold = path.join(root, "hold")
  fs.mkdirSync(bin)
  const script = [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${log}'`,
    'case "$1 $2" in',
    `  "issue view") printf 'title:\\tA typo in the README\\nstate:\\tOPEN\\n--\\nThe README says "teh".\\n' ;;`,
    `  "pr create") if [ -p '${hold}' ]; then cat '${hold}' > /dev/null; fi; echo '${PR}' ;;`,
    `  "pr list") if grep -q '^pr create' '${log}'; then echo '${PR}'; fi ;;`,
    '  *) echo "gh: no such command" >&2; exit 1 ;;',
    "esac",
    "",
  ].join("\n")
  fs.writeFileSync(path.join(bin, "gh"), script, { mode: 0o755 })
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [])
  return { bin, hold, calls }
}

/** The longest a command of `shellWith`'s may run: one that hangs fails the test fast instead. */
const COMMAND_S = 30

/** Runs each command of the employee's terminal with `/bin/sh` in the workspace, with `bin` first on its PATH, a temp
 *  HOME and no system git config, in its own process group, killed whole when its call is stopped or after its
 *  timeout (at most `COMMAND_S`). This bypasses the sandbox, whose PATH is fixed: the sandbox has its own tests. Every
 *  chunk of output goes to `onOutput`, as the sandbox's `run` passes them, and the result keeps none, so `maxOutput`
 *  has nothing to cap. Restored when the test finishes. */
function shellWith(bin: string): void {
  const home = tempDir()
  const pipes = WorkspaceTools.prototype.pipes
  const spy = spyOn(WorkspaceTools.prototype, "pipes").mockImplementation(function (this: WorkspaceTools) {
    const real = pipes.call(this)
    const cwd = (real.sandbox as { workspace: string }).workspace
    const run = (argv: readonly string[], options: RunOptions): Promise<Result> =>
      new Promise((resolve) => {
        const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1" }
        const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true })
        child.stdout.on("data", (chunk: Buffer) => options.onOutput?.("stdout", chunk))
        child.stderr.on("data", (chunk: Buffer) => options.onOutput?.("stderr", chunk))
        let timedOut = false
        const kill = () => {
          try {
            process.kill(-child.pid!, "SIGKILL")
          } catch {
            // The group has gone.
          }
        }
        const timer = setTimeout(() => {
          timedOut = true
          kill()
        }, Math.min(options.timeout ?? 120, COMMAND_S) * 1000)
        options.signal?.addEventListener("abort", kill, { once: true })
        child.on("close", (code) => {
          clearTimeout(timer)
          options.signal?.removeEventListener("abort", kill)
          const cut = options.signal?.aborted ?? false
          resolve({ ...pipesResult(cut || timedOut ? null : code, cut), timedOut })
        })
      })
    return { ...real, run }
  })
  onTestFinished(() => spy.mockRestore())
}

/** The company files: minh, who uses Codex, lists the SOP, and may run gh, git and the project's tests; the SOP's
 *  notes hold what an earlier run learned. */
function files(): Record<string, unknown> {
  const rules = ["gh *", "git *", "sh test.sh"].map((pattern) => ({ effect: "allow", kind: "command", pattern }))
  return {
    "shared/flows/drive_harness.yaml": template("shared/flows/drive_harness.yaml"),
    [SOP]: FLOW,
    "people/minh/person.yaml": person("minh", { tools: ["yian", "codex"], sops: [{ flow: `../../${SOP}` }] }),
    "people/minh/rules.yaml": stringify({ rules }),
    "sops/issue_to_pr/memory/MEMORY.md": `${EARLIER}\n`,
  }
}

/** An office over `files()`, whose chat's folder is a checkout on `main` with a typo in its README and a test script,
 *  with the identity its commits take in its own config, as the sandbox reads no other; Codex's one turn says it
 *  fixed the typo. */
async function office(fake: FakeLLM): Promise<HarnessOffice & { gh: ReturnType<typeof fakeGh> }> {
  const h = await makeHarness(fake, { codex: true, files: files() })
  git(h.folder, "init", "-qb", "main")
  git(h.folder, "config", "user.name", "Minh")
  git(h.folder, "config", "user.email", "minh@example.com")
  fs.writeFileSync(path.join(h.folder, "README.md"), "The README says teh.\n")
  fs.writeFileSync(path.join(h.folder, "test.sh"), "echo '3 tests pass'\n")
  git(h.folder, "add", "README.md", "test.sh")
  git(h.folder, "commit", "-qm", "Start")
  h.codex!.fake.script([fc.agentMessage("a1", "Fixed the typo in README.md.")])
  const gh = fakeGh()
  shellWith(gh.bin)
  // The same object, which `reopen` changes in place.
  return Object.assign(h, { gh })
}

/** A model turn that calls `tool` with `args` as call `id`, in reply to a request holding `after`. */
function calls(after: string, id: string, tool: string, args: Record<string, unknown>): ScriptedReply {
  return { match: after, tool_calls: [{ id, name: tool, arguments: args }] }
}

/** A model turn that runs `command` in a new shell as call `id`, in reply to a request holding `after`. */
function runs(after: string, id: string, command: string): ScriptedReply {
  return calls(after, id, "terminal_run", { command, why: "the SOP's step", wait: 30 })
}

/** The reader's answer, a `Read`: its last reply says `text`, and the structured call yian makes after it gives
 *  `value`, wrapped as yian asks for an optional output. `ScalarWrapper` is Yian's own name for that wrapper (yian's
 *  `src/nodes/agent/structured.ts`): a rename there breaks the script here. */
function reads(after: string, text: string, value: { task: string | null; why: string | null }): ScriptedReply[] {
  return [{ match: after, content: text }, calls(text, "read", "ScalarWrapper", { value })]
}

/** A model turn saying `content` once call `id`'s result reached it. */
function said(id: string, content: string): ScriptedReply {
  return { match: `"tool_call_id":"${id}"`, content }
}

/** The chat's turns: it starts the SOP when asked, then hears the thread's end. */
const CHAT: ScriptedReply[] = [
  calls("Take issue 7 to a pull request.", "s1", "sop_start", { sop: "issue_to_pr", inputs: { issue: ISSUE } }),
  said("s1", "Started issue_to_pr r1."),
  { match: "has ended. Its result", content: "The thread is done." },
]

/** The words of the check's request, which the tests hold until Codex's change is in the checkout. */
const CHECK = "List what the coding agent changed"

/** The thread's turns up to its question: check the checkout and read the issue, drive Codex through one session, then
 *  list the change, run the tests and commit the changed file on a branch; the check's first turn is held. */
const TO_QUESTION: ScriptedReply[] = [
  runs("First check this checkout", "t0", "git status --porcelain && git branch --show-current"),
  runs(`"tool_call_id":"t0"`, "t1", `gh issue view ${ISSUE}`),
  ...reads(`"tool_call_id":"t1"`, "The checkout is clean; I have the task.", { task: TASK, why: null }),
  calls("You hand a task to Codex", "t2", "codex_start", { message: TASK, wait: 120 }),
  calls(`"tool_call_id":"t2"`, "t3", "codex_stop", { codex: "codex 1" }),
  said("t3", "Codex fixed the typo in README.md."),
  { ...runs(CHECK, "t4", "git status --porcelain"), hold: true },
  runs(`"tool_call_id":"t4"`, "t4t", "sh test.sh"),
  runs(`"tool_call_id":"t4t"`, "t4c", `git switch -qc issue-7 && git add README.md && git commit -qm '${COMMIT}'`),
  said("t4c", REPORT),
]

/** The thread's turns after a yes: open the pull request. */
const PUBLISH: ScriptedReply[] = [
  runs("The person said yes", "t5", "gh pr create --head issue-7 --fill"),
  said("t5", PR),
]

/** The thread's turns at its end: keep a note. */
const LEARN: ScriptedReply[] = [
  calls("Add what a later run should know", "t6", "notes_append", { path: "MEMORY.md", text: NOTE }),
  said("t6", "Added how to name the branch."),
]

/** minh's chat, opened by the CEO, asks for the issue to be taken to a pull request; resolves with the chat and the
 *  thread it started. */
async function started(h: HarnessOffice): Promise<{ chat: SessionRecord; thread: SessionRecord }> {
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => status(h, chat.id) === "idle", { what: "the chat at its turn" })
  await h.harness.prompt(chat.id, "Take issue 7 to a pull request.", { by: CEO })
  await waitFor(() => h.store.listSessions({ kind: "sop" }).length === 1, { what: "the thread" })
  const [thread] = h.store.listSessions({ kind: "sop" })
  return { chat, thread: thread! }
}

/** Whether the model has had a request holding `text`. */
function asked(fake: FakeLLM, text: string): boolean {
  return fake.requests().some((r) => JSON.stringify(r.messages).includes(text))
}

/** `started`; then Codex's change, the fix of the README, made once the check's first turn is held, which it lets
 *  go; then the thread's question once it asks it. */
async function toQuestion(
  h: HarnessOffice,
  fake: FakeLLM,
): Promise<{ chat: SessionRecord; thread: SessionRecord; asked: QuestionRecord }> {
  const { chat, thread } = await started(h)
  await waitFor(() => asked(fake, CHECK), { what: "the check's first turn" })
  fs.writeFileSync(path.join(h.folder, "README.md"), "The README says the.\n")
  fake.release()
  return { chat, thread, asked: await card(h, thread.id, "ask") }
}

/** What the model read last for its tool call `id`. */
function lastResult(fake: FakeLLM, id: string): string | undefined {
  type Sent = { role: string; tool_call_id?: string; content?: string }
  const messages = fake.requests().flatMap((r) => r.messages as Sent[])
  return messages.filter((m) => m.role === "tool" && m.tool_call_id === id).at(-1)?.content
}

/** The commits of the SOP's notes in the company repo, newest first. */
function noteCommits(h: HarnessOffice): string[] {
  const subjects = git(h.office.paths.company, "log", "--format=%s").split("\n")
  return subjects.filter((subject) => subject.startsWith("notes(sops/issue_to_pr)"))
}

/** Waits until thread `sid` has ended and its chat has heard: returns the thread's result. */
async function ended(h: HarnessOffice, sid: string, chat: string): Promise<string | null> {
  await waitFor(() => status(h, sid) === "ended", { what: "the thread's end" })
  await waitFor(() => texts(h, chat).includes("The thread is done.") && status(h, chat) === "idle", {
    what: "the chat to hear the end",
  })
  return h.store.getSession(sid)!.result
}

test("the SOP reads the issue, hands the change to Codex, checks it, asks its person, then opens the PR and notes", async () => {
  const flow = readFlow(FLOW) as Record<string, any>
  expect(flow.uses).toEqual({ drive_harness: "drive_harness" })
  expect(Object.keys(flow.input)).toEqual(["issue", "messages", "notes"])
  const nodes = Object.entries(flow.nodes as Record<string, { kind: string }>)
  const kinds = Object.fromEntries(nodes.map(([id, node]) => [id, node.kind]))
  expect(kinds).toEqual({
    read: "agent", read_done: "case", change: "call", change_done: "case", check: "agent", check_done: "case",
    confirm: "call", decide: "case", publish: "agent", result: "code", learn: "agent",
  })
  expect(flow.nodes.change).toMatchObject({ call: "drive_harness", input: { harness: "codex" } })
  expect(flow.nodes.confirm.call).toBe("ask")
  expect(flow.nodes.decide.cases.map((branch: { then: string }) => branch.then)).toEqual(["publish"])
  const shape = await readShape(makeCompany({ ...CHAT_FILES, ...files() }), SOP)
  expect([shape.memories, shape.message, shape.steer]).toEqual([["notes"], "messages", ["messages"]])
})

test("the SOP passes the company's lint, and a start's, for an employee who lists it", async () => {
  const repo = loadRepo(makeCompany({ ...CHAT_FILES, ...files() }))
  expect(await lint(repo)).toEqual([])
  expect(await lintSop(repo, "minh", "issue_to_pr")).toEqual([])
})

test("the employee's chat starts the SOP; it takes the issue to a pull request once its person says yes", async () => {
  const fake = await fakeLlm()
  fake.script(...CHAT, ...TO_QUESTION, ...PUBLISH, ...LEARN)
  const h = await office(fake)
  const { chat, thread, asked } = await toQuestion(h, fake)
  expect(thread).toMatchObject({ name: "issue_to_pr r1", sop: { name: "issue_to_pr", inputs: { issue: ISSUE } } })
  // It read the issue, Codex made the change in one session, the tests ran, the changed file was committed on a new
  // branch, and nothing has left the machine.
  expect(h.gh.calls()).toEqual([`issue view ${ISSUE}`])
  expect(git(h.folder, "show", "--name-only", "--format=%s", "issue-7").split("\n")).toEqual([
    COMMIT, "", "README.md",
  ])
  expect(git(h.folder, "rev-list", "--count", "main")).toBe("1")
  expect([h.codex!.fake.calls("thread/start").length, h.codex!.fake.calls("turn/start").length]).toEqual([1, 1])
  expect(JSON.stringify(h.codex!.fake.calls("turn/start"))).toContain("change \\\"teh\\\" to \\\"the\\\"")
  expect(asked).toMatchObject({ addressee: CEO })
  expect(JSON.stringify(asked)).toContain(`Open a pull request for ${ISSUE}?`)
  expect(JSON.stringify(asked)).toContain(REPORT)
  await h.harness.answer(asked.id, { open: "yes" }, "option", { by: CEO })
  expect(await ended(h, thread.id, chat.id)).toBe(PR)
  expect(h.gh.calls()).toEqual([`issue view ${ISSUE}`, "pr create --head issue-7 --fill"])
  // Its agents read what earlier runs learned, and its own note is one commit of the notes, as the thread's employee.
  for (const step of ["First check this checkout", CHECK, "The person said yes"]) {
    const request = fake.requests().find((r) => JSON.stringify(r.messages).includes(step))
    expect(JSON.stringify(request?.messages)).toContain(EARLIER)
  }
  expect(noteCommits(h)).toEqual(["notes(sops/issue_to_pr): issue_to_pr r1 (@minh)"])
  const notes = fs.readFileSync(path.join(h.office.paths.company, "sops/issue_to_pr/memory/MEMORY.md"), "utf8")
  expect(notes.split("\n").filter(Boolean)).toEqual([EARLIER, NOTE])
  // The chat heard the result, the pull request's URL.
  const heard = fake.requests().find((r) => JSON.stringify(r.messages).includes("has ended. Its result"))
  expect(JSON.stringify(heard?.messages)).toContain(PR)
  await h.harness.end(chat.id)
})

test("an office stop at the question, and again after the pull request opened, repeats nothing: one pull request", async () => {
  const fake = await fakeLlm()
  fake.script(...CHAT, ...TO_QUESTION)
  const h = await office(fake)
  const { chat, thread, asked } = await toQuestion(h, fake)
  // The office stops while the thread waits on its person, after the harness's turn, and starts again.
  await h.reopen()
  h.office.codex = reopened(h.codex!).sessions
  await h.harness.restore()
  expect(h.store.getQuestion(asked.id)!.status).toBe("open")
  // Once the pull request is open, the office stops again while the model reads gh's reply.
  const [open, url] = PUBLISH
  fake.script(open!, { ...url!, hold: true })
  await h.harness.answer(asked.id, { open: "yes" }, "option", { by: CEO })
  const opened = () => fake.requests().some((r) => JSON.stringify(r.messages).includes(`"tool_call_id":"t5"`))
  await waitFor(opened, { what: "the model to read gh pr create's reply" })
  expect(h.gh.calls()).toEqual([`issue view ${ISSUE}`, "pr create --head issue-7 --fill"])
  await h.reopen()
  fake.release()
  fake.script(url!, ...LEARN)
  h.office.codex = reopened(h.codex!).sessions
  await h.harness.restore()
  expect(await ended(h, thread.id, chat.id)).toBe(PR)
  // Each side effect happened once: one read of the issue, one Codex session and turn, one pull request, one note.
  expect(h.gh.calls()).toEqual([`issue view ${ISSUE}`, "pr create --head issue-7 --fill"])
  expect([h.codex!.fake.calls("thread/start").length, h.codex!.fake.calls("turn/start").length]).toEqual([1, 1])
  expect(noteCommits(h)).toHaveLength(1)
  // One run, which replayed gh's recorded reply to the model asked again after the stop, and went on to the end.
  expect(lastResult(fake, "t5")).toContain(PR)
  expect(h.store.getSession(thread.id)!.run_ids).toHaveLength(1)
  expect(fake.pending()).toEqual([])
  await h.harness.end(chat.id)
})

/** Lets a reader still waiting on the fifo `hold` go; with none, opening it to write fails, and there is nothing to
 *  do. */
function letGo(hold: string): void {
  try {
    fs.closeSync(fs.openSync(hold, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK))
  } catch {
    // No reader.
  }
}

test("an office stop while gh pr create runs repeats nothing: the resumed agent reads its outcome is unknown, and finds the pull request", async () => {
  const fake = await fakeLlm()
  fake.script(...CHAT, ...TO_QUESTION, PUBLISH[0]!)
  const h = await office(fake)
  execFileSync("mkfifo", [h.gh.hold], { env: { PATH: "/usr/bin:/bin" } })
  onTestFinished(() => letGo(h.gh.hold))
  const { chat, thread, asked } = await toQuestion(h, fake)
  await h.harness.answer(asked.id, { open: "yes" }, "option", { by: CEO })
  // The pull request is open, and gh waits to print its URL when the office stops.
  await waitFor(() => h.gh.calls().length === 2, { what: "gh pr create to run" })
  await h.reopen()
  fake.script(runs(`"tool_call_id":"t5"`, "t5l", "gh pr list --head issue-7"), said("t5l", PR), ...LEARN)
  h.office.codex = reopened(h.codex!).sessions
  await h.harness.restore()
  expect(await ended(h, thread.id, chat.id)).toBe(PR)
  expect(lastResult(fake, "t5")).toContain("outcome is unknown")
  expect(h.gh.calls()).toEqual([`issue view ${ISSUE}`, "pr create --head issue-7 --fill", "pr list --head issue-7"])
  expect(h.store.getSession(thread.id)!.run_ids).toHaveLength(1)
  expect(fake.pending()).toEqual([])
  await h.harness.end(chat.id)
})

test("a no from the thread's person ends the thread with no pull request, and says so to the chat", async () => {
  const fake = await fakeLlm()
  fake.script(...CHAT, ...TO_QUESTION, ...LEARN)
  const h = await office(fake)
  const { chat, thread, asked } = await toQuestion(h, fake)
  await h.harness.answer(asked.id, { open: "no" }, "option", { by: CEO })
  const result = await ended(h, thread.id, chat.id)
  expect(result).toStartWith("No pull request: asked whether to open one, the answer was \"no\".")
  expect(result).toContain(REPORT)
  expect(h.gh.calls()).toEqual([`issue view ${ISSUE}`])
  expect(noteCommits(h)).toHaveLength(1)
  expect(fake.pending()).toEqual([])
  await h.harness.end(chat.id)
})

test("Esc while the thread checks the change cuts the check: it ends with no question and no pull request", async () => {
  const fake = await fakeLlm()
  fake.script(...CHAT, ...TO_QUESTION)
  const h = await office(fake)
  const { chat, thread } = await started(h)
  await waitFor(() => asked(fake, CHECK), { what: "the check's first turn" })
  await h.harness.interrupt(thread.id, { by: CEO })
  expect(await ended(h, thread.id, chat.id)).toBe("Stopped before a pull request: it was interrupted.")
  expect(h.store.listQuestions({ sessionId: thread.id })).toEqual([])
  expect(h.gh.calls()).toEqual([`issue view ${ISSUE}`])
  expect(noteCommits(h)).toEqual([])
  await h.harness.end(chat.id)
})

test("a checkout with changes stops the thread before the change, with the reader's reason, and nothing else runs", async () => {
  const fake = await fakeLlm()
  const why = "The checkout has changes nobody committed: README.md."
  fake.script(
    ...CHAT,
    runs("First check this checkout", "t0", "git status --porcelain && git branch --show-current"),
    ...reads(`"tool_call_id":"t0"`, "The checkout has changes; I stop.", { task: null, why }),
  )
  const h = await office(fake)
  fs.writeFileSync(path.join(h.folder, "README.md"), "Someone's edit.\n")
  const { chat, thread } = await started(h)
  expect(await ended(h, thread.id, chat.id)).toBe(`Stopped before the change: ${why}`)
  expect(lastResult(fake, "t0")).toContain("M README.md")
  expect(h.codex!.fake.calls("thread/start")).toEqual([])
  expect(h.store.listQuestions({ sessionId: thread.id })).toEqual([])
  expect([h.gh.calls(), noteCommits(h), fake.pending()]).toEqual([[], [], []])
  await h.harness.end(chat.id)
})
