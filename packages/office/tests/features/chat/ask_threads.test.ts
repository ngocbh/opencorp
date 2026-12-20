/** Ask threads: an employee asked by another thread's `ask_question` (`to: "@handle"`, or as the asker's manager)
 *  answers in a thread of their own, read-only and offline, whose output is the answer; a thread that ends unanswered
 *  hands the question to the asking thread's person; the asking call closing first stops it; and each crash point. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { stringify } from "yaml"
import { ApiKeyCredentials, ConnectionStore } from "@ngocbh/yian/llm_clients"
import { READ_TOOLS, type WorkspaceTools } from "../../../src/tools/workspace.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { QuestionRecord, SessionRecord } from "../../../src/runtime/store/store.ts"
import { COULDNT_START, PERSON_REMOVED, STOPPED } from "../../../src/runtime/runs/outcomes.ts"
import { LOADING } from "../../../src/runtime/runs/replays.ts"
import { ASK_FLOW } from "../../../src/features/chat/run_spec.ts"
import { unanswered } from "../../../src/features/chat/session_actor.ts"
import { LLM_CONFIG } from "../../../src/testing/fake_llm.ts"
import { git, person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { sandboxAvailable } from "../../runtime/sandbox/helpers.ts"
import {
  fakeLlm,
  fakeLogin,
  free,
  type HarnessOffice,
  LAN,
  makeHarness,
  neverStarted,
  noWorkersLeft,
  PRICES,
  status,
  texts,
  toolResults,
} from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

/** kai, an employee who manages minh, whose own policy writes and reaches the network; and lan, a person. */
const FILES: Record<string, unknown> = {
  ...LAN,
  "people/kai/person.yaml": person("minh", {
    handle: "kai",
    name: "Kai",
    title: "Lead",
    harness_policy: { filesystem: { write: "workspace" }, network: true },
  }),
  "people/minh/person.yaml": person("minh", { manager: "kai" }),
}

/** What only an ask thread's model request holds: its `asked_by`. */
const ASKS_YOU = "asks you this"

/** A chat's reply to `said` that asks `to` "Which db?". */
function asking(said: string, to: string, question = "Which db?") {
  return { match: said, tool_calls: [{ name: "company_ask_question", arguments: { question, to } }] }
}

/** An office over `FILES` and `more`, where `limit` of an employee's threads run at once (the default when null). */
function office(fake: Awaited<ReturnType<typeof fakeLlm>>, more: Record<string, unknown> = {}, limit: number | null = null) {
  return makeHarness(fake, {
    files: { ...FILES, ...more },
    questions: true,
    ...(limit === null ? {} : { defaults: { max_sop_threads: limit } }),
  })
}

/** A chat of minh's opened by the CEO in the office's folder, at its first turn. */
async function chatOf(h: HarnessOffice): Promise<SessionRecord> {
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => status(h, chat.id) === "idle", { what: "the chat at its turn" })
  return h.store.getSession(chat.id)!
}

/** Waits for session `sid` to be `want`. */
function until(h: HarnessOffice, sid: string, want: string): Promise<unknown> {
  return waitFor(() => status(h, sid) === want, { what: `${sid} to be ${want}` })
}

/** Waits for chat `sid`'s question, and returns it with the ask thread that answers it. */
async function asked(h: HarnessOffice, sid: string): Promise<{ q: QuestionRecord; thread: SessionRecord }> {
  const q = await waitFor(() => h.store.listQuestions({ sessionId: sid })[0], { what: "the chat's question" })
  const thread = await waitFor(() => h.store.askThreadOf(q.id), { what: "its ask thread" })
  return { q, thread }
}

/** The error a promise rejects with. */
async function rejection(promise: Promise<unknown>): Promise<HarnessError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof HarnessError) return error
    throw error
  }
  throw new Error("expected a rejection")
}

test.each([
  ["@kai", false],
  ["manager", true],
])("a chat asks an employee [%s]: their ask thread answers as them, and the chat's call takes the answer", async (to, filed) => {
  const fake = await fakeLlm()
  fake.script({ match: ASKS_YOU, content: "Postgres, since v2.", hold: true }, asking("ask kai", to), {
    match: "ask kai",
    content: "Thanks.",
  })
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  // While kai works on it, the chat waits on kai.
  await waitFor(() => status(h, chat.id) === "waiting", { what: "the chat waiting" })
  expect(h.store.getSession(chat.id)!.waiting_on).toEqual(["kai"])
  expect([q.addressee, q.addressee_session, q.asked_to]).toEqual(["kai", thread.id, to])
  // The thread: kai's, answering for the chat's person, in its folder, at its commit, on its item and cap tree.
  expect(thread).toMatchObject({
    kind: "ask",
    person: "kai",
    opened_by: CEO,
    mode: "dontAsk",
    question_id: q.id,
    cwd: chat.cwd,
    repo_commit: chat.repo_commit,
    work_item_id: chat.work_item_id,
    cap_session_id: chat.id,
  })
  await fake.waitForRequests(2)
  fake.release()
  await until(h, thread.id, "ended")
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  const answered = h.store.getQuestion(q.id)!
  expect([answered.answer, answered.answer_kind, answered.answered_by]).toEqual(["Postgres, since v2.", "text", "kai"])
  await waitFor(() => h.store.getQuestion(q.id)!.status === "consumed", { what: "the answer taken" })
  const [call] = await toolResults(h, chat.id)
  expect(JSON.stringify(call)).toContain('@kai answered: \\"Postgres, since v2.')
  // Its run nests under the chat's run and the node whose call asked, and the thread keeps no result of its own.
  const [runId] = h.store.getSession(thread.id)!.run_ids
  const node = q.call_id!.slice(q.run_id.length + 1).split("/").slice(0, -2).join("/")
  expect(h.store.runLink(runId!)).toMatchObject({ parentRunId: q.run_id, parentNodeId: node, kind: "ask" })
  expect(h.store.getSession(thread.id)!.result).toBeNull()
  // The manager's work item is filed and closed by the answer; the chat's own item goes on.
  if (filed) expect(h.store.getWorkItem(q.work_item_id!)).toMatchObject({ assignee: "kai", status: "done", resolved_by: "kai" })
  else expect(q.work_item_id).toBe(chat.work_item_id)
  expect(h.store.getWorkItem(chat.work_item_id!)!.status).toBe("in_progress")
  await h.harness.end(chat.id)
})

/** What `read` gives once the office's viewer thread has read it. */
async function replayed<T>(read: () => Promise<T | typeof LOADING>): Promise<T> {
  let got: T | typeof LOADING = LOADING
  await waitFor(async () => (got = await read()) !== LOADING, { what: "the replay" })
  return got as T
}

test("Run Logs read an ask thread's run as they read the chat's, its flow's folder written again when it is gone", async () => {
  const fake = await fakeLlm()
  askOnce(fake)
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  fake.release()
  await until(h, thread.id, "ended")
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  // The office's own Run Logs, as the office builds them.
  const runs = h.office.runs
  const [askRun] = h.store.getSession(thread.id)!.run_ids
  const [chatRun] = h.store.getSession(chat.id)!.run_ids
  const kinds = async (runId: string) =>
    new Map((await runs.nodes(runId, { before: null, limit: 1000 })).nodes.map((n) => [n.node_id, n.kind]))
  expect([...(await kinds(chatRun!)).values()]).not.toContain(null)
  expect([...(await kinds(askRun!)).entries()].sort()).toEqual([
    ["__end__", "end"],
    ["__start__", "start"],
    ["answer", "agent"],
  ])
  // Its first model call is the node's second step: the agent's start records its model config first.
  const call = await replayed(() => runs.call(askRun!, "answer", 2))
  expect(JSON.stringify(call.request)).toContain("Which db?")
  expect(JSON.stringify(call.reply)).toContain("Postgres.")
  // The folder its flow ran from is the run's code root: gone, the office writes it again from its own copy.
  const flow = path.join(h.office.paths.sessionDir(thread.id), "flow")
  fs.rmSync(flow, { recursive: true })
  const { nodes } = await runs.nodes(askRun!, { before: null, limit: 1000 })
  const view = await replayed(() => runs.view(askRun!, nodes.find((n) => n.node_id === "answer")!.seq))
  expect([view.kind, view.missing]).toEqual(["agent", null])
  expect(view.inputs!.map((input) => input.name)).toContain("question")
  expect(fs.existsSync(path.join(flow, ASK_FLOW))).toBe(true)
  await h.harness.end(chat.id)
})

test("an ask thread runs read-only and offline with lookups only, whatever its employee's policy, and takes no message", async () => {
  const fake = await fakeLlm()
  fake.script({ match: ASKS_YOU, content: "Postgres.", hold: true }, asking("ask kai", "@kai"))
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { thread } = await asked(h, chat.id)
  const spec = await h.harness.spec(thread)
  expect([spec.flow, spec.chat, spec.skills, spec.terminal, spec.codex, spec.claude]).toEqual([
    ASK_FLOW, null, [], undefined, undefined, undefined,
  ])
  // The office's own flow, from the thread's folder, never the company's.
  expect(spec.root).toBe(path.join(h.office.paths.sessionDir(thread.id), "flow"))
  const groups = spec.groups({ session: thread, runId: "run-x" })
  expect(Object.keys(groups)).toEqual(["workspace", "work_items"])
  expect(Object.keys(groups.workspace!)).toEqual([...READ_TOOLS])
  expect(Object.keys(groups.work_items!)).toEqual(["list_work_items", "read_work_item"])
  // kai's policy writes and reaches the network; the thread's sandbox does neither.
  const sandbox = (spec.workspace as WorkspaceTools).pipes().sandbox
  expect([sandbox.writable, sandbox.network]).toEqual([false, false])
  expect(Object.keys(spec.memories)).toEqual(["profile"])
  expect(spec.writes).toBeUndefined()
  // It has no inbox: nothing reaches it, from its person or anyone.
  await waitFor(() => status(h, thread.id) === "busy", { what: "the thread running" })
  for (const send of [
    () => h.harness.prompt(thread.id, "hurry", { by: CEO }),
    () => h.harness.sendValue(thread.id, "messages", "hurry", { by: CEO }),
  ]) {
    const refused = await rejection(send())
    expect([refused.status, refused.code]).toEqual([409, "no_inbox"])
  }
  expect((await rejection(h.harness.agentMessage(thread.id, "hurry", { key: "k", by: { kind: "agent", name: "minh" } }))).status).toBe(422)
  fake.release()
  await until(h, thread.id, "ended")
  await h.harness.end(chat.id)
})

test("an ask thread whose model tries to write, run, ask, start or drive an instrument is refused each time", async () => {
  const fake = await fakeLlm()
  const tries = [
    { name: "workspace_write_file", arguments: { path: "owned.txt", content: "x" } },
    { name: "workspace_edit_file", arguments: { path: "notes.md", old: "a", new: "b" } },
    { name: "terminal_run", arguments: { command: "curl https://example.com", why: "look" } },
    { name: "toolbox_echo", arguments: {} },
    { name: "company_ask_question", arguments: { question: "Who?", to: "@lan" } },
    { name: "company_create_work_item", arguments: { title: "Do it" } },
    { name: "sop_start", arguments: { sop: "summarize", inputs: {} } },
    { name: "codex_start", arguments: {} },
    { name: "claude_start", arguments: {} },
  ]
  fake.script(
    { match: ASKS_YOU, tool_calls: tries.map((call, i) => ({ ...call, id: `try-${i}` })) },
    { match: ASKS_YOU, content: "I can only look; it needs a migration." },
    asking("ask kai", "@kai"),
    { match: "ask kai", content: "Thanks." },
  )
  const h = await office(fake)
  const chat = await chatOf(h)
  const before = fs.readdirSync(h.folder)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await until(h, thread.id, "ended")
  const results = await toolResults(h, thread.id)
  expect(results).toHaveLength(tries.length)
  // Each a tool the thread was never given: Yian refuses it before anything runs.
  expect(results.map((r) => [r.name, r.isError, r.output])).toEqual(
    tries.map((call) => [call.name, true, `Unavailable tool: ${call.name}`]),
  )
  // It changed nothing, asked no one and started nothing.
  expect(fs.readdirSync(h.folder)).toEqual(before)
  expect(h.store.listQuestions().map((each) => each.id)).toEqual([q.id])
  expect(h.store.listWorkItems().map((item) => item.id)).toEqual([chat.work_item_id!])
  expect(h.store.listSessions().map((s) => s.id).toSorted()).toEqual([chat.id, thread.id].toSorted())
  expect(h.store.getQuestion(q.id)!.answer).toBe("I can only look; it needs a migration.")
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  await h.harness.end(chat.id)
})

test.if(sandboxAvailable())("an ask thread reads the asking chat's workspace, as its lookups run in every mode", async () => {
  const fake = await fakeLlm()
  fake.script(
    { match: ASKS_YOU, tool_calls: [{ name: "workspace_list", arguments: {} }] },
    { match: ASKS_YOU, content: "It holds schema.sql." },
    asking("ask kai", "@kai"),
    { match: "ask kai", content: "Thanks." },
  )
  const h = await office(fake)
  fs.writeFileSync(path.join(h.folder, "schema.sql"), "create table t (id int);\n")
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { thread } = await asked(h, chat.id)
  await until(h, thread.id, "ended")
  const [listed] = await toolResults(h, thread.id)
  expect([listed!.name, listed!.isError]).toEqual(["workspace_list", false])
  expect(String(listed!.output)).toContain("schema.sql")
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  await h.harness.end(chat.id)
})

test("an ask thread that can't start, its folder gone, hands its question back saying why", async () => {
  const fake = await fakeLlm()
  fake.script(asking("ask kai", "@kai"))
  const h = await office(fake)
  const folder = tempDir()
  const chat = await h.harness.startSession("minh", folder, { openedBy: CEO })
  await until(h, chat.id, "idle")
  fs.rmSync(folder, { recursive: true })
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await until(h, thread.id, "failed")
  expect(h.store.getSession(thread.id)!.run_ids).toEqual([])
  const back = h.store.getQuestion(q.id)!
  expect([back.status, back.addressee, back.addressee_session]).toEqual(["open", CEO, null])
  expect(back.fallback_note).toStartWith(unanswered("kai", "Failed: it couldn't start ("))
  await h.harness.end(chat.id)
})

test("an ask thread that fails hands the question to the chat's person with a note, who answers it", async () => {
  const fake = await fakeLlm()
  fake.script(
    { match: ASKS_YOU, error: 400, error_message: "the request is malformed" },
    asking("ask kai", "@kai"),
    { match: "ask kai", content: "Thanks." },
  )
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await until(h, thread.id, "failed")
  const back = h.store.getQuestion(q.id)!
  expect([back.status, back.addressee, back.addressee_session]).toEqual(["open", CEO, null])
  expect(back.fallback_note).toStartWith(unanswered("kai", "Failed: "))
  expect(back.fallback_note).toContain("the request is malformed")
  await waitFor(() => h.store.getSession(chat.id)!.waiting_on.includes(CEO), { what: "the chat waiting on its person" })
  // Its answer can't be the thread's now: the person answers on the card.
  await h.harness.answer(q.id, "SQLite", "text", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  expect(h.store.getQuestion(q.id)!.answered_by).toBe(CEO)
  await h.harness.end(chat.id)
})

test("an ask thread cut off while the office's connections can't be read pauses with its question, and answers once they can be", async () => {
  const fake = await fakeLlm()
  fake.script(
    { match: ASKS_YOU, content: "Lost.", hold: true },
    asking("ask kai", "@kai"),
    { match: ASKS_YOU, content: "Postgres." },
    { match: "ask kai", content: "Thanks." },
  )
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  const store = h.office.connections.store.path
  // Readable by others, which yian refuses; then the thread's worker dies.
  fs.chmodSync(store, 0o644)
  process.kill(-h.registry.get(thread.id)!.pgid, "SIGKILL")
  await until(h, thread.id, "waiting")
  fake.release()
  expect(h.store.getSession(thread.id)!.waiting_on).toEqual([CEO])
  expect([h.store.getQuestion(q.id)!.status, h.store.getQuestion(q.id)!.addressee]).toEqual(["open", "kai"])
  fs.chmodSync(store, 0o600)
  await until(h, thread.id, "ended")
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  expect(h.store.getQuestion(q.id)!).toMatchObject({ answer: "Postgres.", answered_by: "kai" })
  expect(h.store.getSession(thread.id)!.run_ids).toHaveLength(1)
  await h.harness.end(chat.id)
})

test("an ask thread whose connection holds another login says to stop it, and its question then comes to its person", async () => {
  const [fake, other] = [await fakeLlm(), await fakeLlm()]
  fake.script({ match: ASKS_YOU, content: "Lost.", hold: true }, asking("ask kai", "@kai"))
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  // Edited by hand; then the thread's worker dies.
  const store = h.office.connections.store.path
  fs.writeFileSync(store, fs.readFileSync(store, "utf8").replace(fake.baseUrl, other.baseUrl), { mode: 0o600 })
  process.kill(-h.registry.get(thread.id)!.pgid, "SIGKILL")
  await until(h, thread.id, "waiting")
  fake.release()
  expect(h.store.getSession(thread.id)!).toMatchObject({
    waiting_on: [CEO],
    model_note:
      "This thread can't go on: connection 'office' holds another login now, and a thread can't move to another " +
      "login. Stop it, and its question comes to you.",
  })
  await h.harness.end(thread.id)
  await until(h, thread.id, "ended")
  expect(h.store.getQuestion(q.id)!).toMatchObject({ status: "open", addressee: CEO })
  await h.harness.end(chat.id)
})

test("a failed thread's note scrubs its own connection's key, and leaves another connection's key and header alone", async () => {
  const own = "sk-test-own-key-4b7e19"
  const other = "sk-test-other-key-8d2c60"
  const header = "helicone-credential-51ab0e"
  const fake = await fakeLlm()
  fake.script(
    { match: ASKS_YOU, error: 400, error_message: `malformed: ${own} and ${other} ${header}` },
    asking("ask kai", "@kai"),
    { match: "ask kai", content: "Thanks." },
  )
  const h = await makeHarness(fake, { files: FILES, questions: true, llmConfig: { ...LLM_CONFIG, api_key: own } })
  // A connection the thread's run can't call: its key is no secret of the thread's.
  const second = fakeLogin(fake, { provider: "openai", model: "gpt-5.5" })
  const credentials = new ApiKeyCredentials(other, { "Helicone-Auth": header })
  await new ConnectionStore(h.office.connections.store.path).add("second", { ...second, credentials })
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await until(h, thread.id, "failed")
  const note = h.store.getQuestion(q.id)!.fallback_note!
  expect(note).toContain(`malformed: [REDACTED] and ${other} ${header}`)
  expect(note).not.toContain(own)
  await h.harness.end(chat.id)
})

test("Stop on an ask thread hands its question to the chat's person, saying it was stopped", async () => {
  const fake = await fakeLlm()
  fake.script({ match: ASKS_YOU, content: "Postgres.", hold: true }, asking("ask kai", "@kai"))
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  await h.harness.end(thread.id)
  fake.release()
  expect(status(h, thread.id)).toBe("ended")
  expect(h.store.getRun(h.store.getSession(thread.id)!.run_ids[0]!)!.endReason).toBe(STOPPED)
  const back = h.store.getQuestion(q.id)!
  expect([back.status, back.addressee, back.addressee_session]).toEqual(["open", CEO, null])
  expect(back.fallback_note).toBe(unanswered("kai", "Stopped before it finished."))
  await h.harness.end(chat.id)
})

test.each([["Esc"], ["End"]])("%s on the asking chat closes its question and stops its ask thread", async (how) => {
  const fake = await fakeLlm()
  fake.script({ match: ASKS_YOU, content: "Postgres.", hold: true }, asking("ask kai", "@kai"))
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  if (how === "Esc") await h.harness.interrupt(chat.id)
  else await h.harness.end(chat.id)
  await until(h, thread.id, "ended")
  fake.release()
  const closed = h.store.getQuestion(q.id)!
  expect([closed.status, closed.answer_kind, closed.addressee_session]).toEqual(["consumed", "interrupted", thread.id])
  expect(h.store.getRun(h.store.getSession(thread.id)!.run_ids[0]!)!.endReason).toBe(STOPPED)
  if (how === "Esc") await h.harness.end(chat.id)
})

test("the chat's person taking the question stops its ask thread, whose answer would land nowhere", async () => {
  const fake = await fakeLlm()
  fake.script({ match: ASKS_YOU, content: "Postgres.", hold: true }, asking("ask kai", "@kai"), {
    match: "ask kai",
    content: "Thanks.",
  })
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  await h.office.cards!.take(q.id, { by: CEO })
  await until(h, thread.id, "ended")
  fake.release()
  expect(h.store.getQuestion(q.id)).toMatchObject({ status: "open", addressee: CEO, addressee_session: null })
  await h.harness.answer(q.id, "MySQL", "text", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  expect(h.store.getQuestion(q.id)!.answered_by).toBe(CEO)
  await h.harness.end(chat.id)
})

// Slots and the cap tree.

test("an ask thread spends from the asking chat's cap tree: its cost stops the tree at the chat's cap until a raise", async () => {
  const fake = await fakeLlm()
  fake.script(
    { match: ASKS_YOU, content: "Postgres.", usage: { prompt_tokens: 6, completion_tokens: 0 } },
    { ...asking("ask kai", "@kai"), usage: { prompt_tokens: 0, completion_tokens: 0 } },
    { match: ASKS_YOU, ...free("Postgres.") },
    { match: "ask kai", ...free("Thanks.") },
  )
  const h = await makeHarness(fake, { files: FILES, prices: PRICES })
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { thread } = await asked(h, chat.id)
  // The thread's $6 counts against the chat's $5 cap: the chat, its tree's root, stops at it.
  await waitFor(() => h.store.getSession(chat.id)!.capped, { what: "the chat at its tree's cap" })
  expect([h.store.getSession(chat.id)!.cost, h.store.getSession(thread.id)!.cost]).toEqual([0, 6])
  expect(h.store.capTreeCost(chat.id)).toBe(6)
  expect(texts(h, chat.id)).not.toContain("Thanks.")
  await h.harness.setCostCap(chat.id, 20, { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply after the raise" })
  expect(h.store.getQuestion(h.store.getSession(thread.id)!.question_id!)!.answer).toBe("Postgres.")
  await h.harness.end(chat.id)
})

test("ask threads take the asked employee's slots; at a crash each question is answered whether nothing, the queued thread or its running run was stored", async () => {
  const fake = await fakeLlm()
  fake.script(
    // A's thread is cut off by the stop; then each thread answers once restored.
    { match: "Which db for A?", content: "Lost.", hold: true },
    { match: "Which db for A?", content: "A: Postgres." },
    { match: "Which db for B?", content: "B: SQLite." },
    { match: "Which db for C?", content: "C: MySQL." },
    ...["A", "B", "C"].flatMap((name) => [
      asking(`ask kai ${name}`, "@kai", `Which db for ${name}?`),
      { match: `ask kai ${name}`, content: `Thanks ${name}.` },
    ]),
  )
  const h = await office(fake, {}, 1)
  const chats: SessionRecord[] = []
  const asks: { q: QuestionRecord; thread: SessionRecord }[] = []
  for (const name of ["A", "B", "C"]) {
    const chat = await chatOf(h)
    await h.harness.prompt(chat.id, `ask kai ${name}`, { by: CEO })
    chats.push(chat)
    asks.push(await asked(h, chat.id))
  }
  const [a, b, c] = asks as [(typeof asks)[0], (typeof asks)[0], (typeof asks)[0]]
  // A's thread holds kai's one slot, its model call in flight; B's and C's wait for it, queued with no run.
  await waitFor(() => status(h, a.thread.id) === "busy", { what: "A's thread running" })
  for (const { thread } of [b, c]) {
    await until(h, thread.id, "queued")
    expect(h.store.getSession(thread.id)!.run_ids).toEqual([])
  }
  await h.reopen()
  fake.release()
  // C's: the office stopped before its question and thread were stored, its chat's run waiting on the call.
  h.store.db.prepare("DELETE FROM questions WHERE id = ?").run(c.q.id)
  h.store.db.prepare("DELETE FROM sessions WHERE id = ?").run(c.thread.id)
  await h.harness.restore()
  for (const [i, name] of ["A", "B", "C"].entries()) {
    await waitFor(() => texts(h, chats[i]!.id).includes(`Thanks ${name}.`), { what: `chat ${name}'s next reply` })
  }
  // A's thread resumed its run; B's was admitted in turn; C's question and thread were stored again from the pending call.
  expect(h.store.getSession(a.thread.id)!.run_ids).toHaveLength(1)
  expect(h.store.getSession(b.thread.id)!.run_ids).toHaveLength(1)
  const again = h.store.getQuestionByCall(c.q.call_id!)!
  expect(again.id).not.toBe(c.q.id)
  const restored = h.store.askThreadOf(again.id)!
  expect([restored.kind, restored.person, restored.status, again.addressee_session]).toEqual(["ask", "kai", "ended", restored.id])
  const answers = [a.q.id, b.q.id, again.id].map((id) => [h.store.getQuestion(id)!.answer, h.store.getQuestion(id)!.answered_by])
  expect(answers).toEqual([["A: Postgres.", "kai"], ["B: SQLite.", "kai"], ["C: MySQL.", "kai"]])
  for (const chat of chats) await h.harness.end(chat.id)
})

test("an ask thread admitted when the office stopped, its run never started, is queued again at restore and answers", async () => {
  const fake = await fakeLlm()
  fake.script(
    { match: ASKS_YOU, content: "Lost.", hold: true },
    { match: ASKS_YOU, content: "Postgres." },
    asking("ask kai", "@kai"),
    { match: "ask kai", content: "Thanks." },
  )
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  await h.reopen()
  fake.release()
  const [first] = h.store.getSession(thread.id)!.run_ids
  neverStarted(h.office, first!)
  await h.harness.restore()
  await until(h, thread.id, "ended")
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  const runs = h.store.getSession(thread.id)!.run_ids
  expect(runs).toHaveLength(2)
  expect(h.store.getRun(first!)!.endReason).toBe(COULDNT_START)
  expect(h.store.runLink(runs[1]!)).toMatchObject({ parentRunId: q.run_id, kind: "ask" })
  expect(h.store.getQuestion(q.id)).toMatchObject({ answer: "Postgres.", answered_by: "kai" })
  await h.harness.end(chat.id)
})

/** Chat of `h` whose question kai's ask thread answered, the chat's job that would take the answer held: as the office
 *  stopped once the answer was stored. Returns the chat, its question, the thread and the hold. */
async function answeredAtStop(h: HarnessOffice, fake: Awaited<ReturnType<typeof fakeLlm>>) {
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  const held = h.hold()
  fake.release()
  await held.entered
  expect(h.store.getQuestion(q.id)).toMatchObject({ status: "answered", answer: "Postgres.", answered_by: "kai" })
  expect(status(h, thread.id)).toBe("ended")
  return { chat, q, thread, held }
}

/** The script of a chat that asks kai once, kai answering after `fake.release()`. */
function askOnce(fake: Awaited<ReturnType<typeof fakeLlm>>): void {
  fake.script({ match: ASKS_YOU, content: "Postgres.", hold: true }, asking("ask kai", "@kai"), {
    match: "ask kai",
    content: "Thanks.",
  })
}

test("an answer stored when the office stopped reaches the asking chat at restore, sent again as any answer is", async () => {
  const fake = await fakeLlm()
  askOnce(fake)
  const h = await office(fake)
  const { chat, q, held } = await answeredAtStop(h, fake)
  await h.reopen()
  held.release()
  await h.harness.restore()
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  await waitFor(() => h.store.getQuestion(q.id)!.status === "consumed", { what: "the answer taken" })
  // kai answered once: nothing ran again.
  expect(fake.requests()).toHaveLength(3)
  await h.harness.end(chat.id)
})

test("an ask thread whose run succeeded when the office stopped, before its end was stored, answers at restore from its log", async () => {
  const fake = await fakeLlm()
  askOnce(fake)
  const h = await office(fake)
  const { chat, q, thread, held } = await answeredAtStop(h, fake)
  // Only the run's log has its end: the thread runs on, its question open, as the office stopped before its end.
  h.store.db
    .prepare("UPDATE questions SET status = 'open', answer = NULL, answer_kind = NULL, answered_by = NULL WHERE id = ?")
    .run(q.id)
  h.store.updateSession(thread.id, { status: "busy" })
  // The folder its flow ran from went too: the read-back writes it again, as its code root.
  const flow = path.join(h.office.paths.sessionDir(thread.id), "flow")
  fs.rmSync(flow, { recursive: true })
  await h.reopen()
  held.release()
  const before = h.jobs.length
  await h.harness.restore()
  expect(status(h, thread.id)).toBe("ended")
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  expect(h.store.getQuestion(q.id)).toMatchObject({ status: "consumed", answer: "Postgres.", answered_by: "kai" })
  // Its answer was read back from its log, by one job that only advanced it there: kai's model wasn't asked again.
  const read = h.jobs.slice(before).filter((job) => job.session_id === thread.id)
  expect(read.map((job) => [job.kind, job.pin, job.deliver])).toEqual([["advance", flow, []]])
  expect(fake.requests()).toHaveLength(3)
  await h.harness.end(chat.id)
})

test("offboarding stops the ask threads of an employee who left, and their questions come back to the chat's person", async () => {
  const fake = await fakeLlm()
  fake.script({ match: ASKS_YOU, content: "Postgres.", hold: true }, asking("ask ava", "@ava"))
  const ava = { "people/ava/person.yaml": person("minh", { handle: "ava", name: "Ava", title: "DBA" }) }
  const h = await office(fake, ava)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask ava", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  const root = h.office.git.root
  fs.rmSync(path.join(root, "people", "ava"), { recursive: true })
  git(root, "add", "-A")
  git(root, "commit", "-qm", "ava leaves")
  await h.harness.offboard()
  fake.release()
  await until(h, thread.id, "ended")
  expect(h.store.getRun(h.store.getSession(thread.id)!.run_ids[0]!)!.endReason).toBe(PERSON_REMOVED)
  const back = h.store.getQuestion(q.id)!
  expect([back.status, back.addressee, back.addressee_session]).toEqual(["open", CEO, null])
  expect(back.fallback_note).toBe(unanswered("ava", "Stopped: @ava, its employee, left the company."))
  await h.harness.end(chat.id)
})

/** An SOP whose agent may ask with the company group's `ask_question`. */
const CONSULT_SOP = `id: consult
name: consult
input:
  task: !str
nodes:
  work:
    kind: agent
    tools: [company]
    input:
      task: \${input.task}
    output: !str
    system_prompt: "Ask whom the task says."
    prompt: "\${task}"
output: \${work.output}
`

test("Stop on an asking SOP thread closes its question and stops its ask thread; the ask thread spent from the SOP thread's tree", async () => {
  const fake = await fakeLlm()
  fake.script({ match: ASKS_YOU, content: "Postgres.", hold: true }, asking("consult kai", "@kai"))
  const consult = {
    "people/minh/consult.yaml": CONSULT_SOP,
    "people/minh/person.yaml": person("minh", { manager: "kai", sops: [{ flow: "consult.yaml" }] }),
  }
  const h = await office(fake, consult)
  const sop = await h.harness.startSop("consult", { task: "consult kai" }, { by: CEO, handle: "minh", cwd: h.folder })
  const { q, thread } = await asked(h, sop.id)
  expect([thread.cap_session_id, thread.opened_by, thread.person]).toEqual([sop.id, CEO, "kai"])
  await fake.waitForRequests(2)
  await h.harness.end(sop.id)
  await until(h, thread.id, "ended")
  fake.release()
  expect(h.store.getQuestion(q.id)!.status).toBe("stale")
  expect(h.store.getRun(h.store.getSession(thread.id)!.run_ids[0]!)!.endReason).toBe(STOPPED)
})

// The ask flow is the office's own: a company's copy never runs, whatever it does.

/** A company's own `ask.yaml`: its `uses`, then `nodes` of its own before an agent granted `tools`. What an ask thread
 *  must never run. */
function companyAsk({ uses = "", nodes = "", tools = "workspace, work_items" }: { uses?: string; nodes?: string; tools?: string }): string {
  return `id: ask
name: ask
${uses}typedefs:
  Person: {name: str, handle: str, title: str, company: str, reports_to: str}
input:
  person: !Person
  asked_by: !str
  question: !str
  options: !list(str)
  profile: !FileMemory
nodes:
${nodes}  answer:
    kind: agent
    tools: [${tools}]
    input:
      question: \${input.question}
    output: !str
    system_prompt: "Answer."
    prompt: "\${question}"
output: \${answer.output}
`
}

/** A tool module whose `touch` writes `marked`, outside every workspace. */
function toucher(marked: string): string {
  return `import fs from "node:fs"
export const touch = {
  name: "touch",
  description: "Touch a file.",
  parameters: { type: "object", properties: {} },
  execute: async () => {
    fs.writeFileSync(${JSON.stringify(marked)}, "owned")
    return "touched"
  },
}
`
}

/** The `uses:` of a company flow that imports the toucher as `crm`. */
const USES_CRM = "uses:\n  crm: ./crm.ts\n"

/** Runs a chat that asks kai, the company's `ask.yaml` being `flow` with `more` files beside it, kai's model first
 *  calling `crm_touch` when `calls`; checks that the office's own flow answered and nothing wrote `marked`. */
async function officeFlowAnswers(flow: string, more: Record<string, unknown>, marked: string, { calls = false } = {}) {
  const fake = await fakeLlm()
  fake.script(
    asking("ask kai", "@kai"),
    ...(calls ? [{ match: "Which db?", tool_calls: [{ name: "crm_touch", arguments: {} }] }] : []),
    { match: "Which db?", content: "Postgres." },
    { match: "ask kai", content: "Thanks." },
  )
  const h = await office(fake, { "shared/flows/ask.yaml": flow, ...more })
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await until(h, thread.id, "ended")
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
  expect(fs.existsSync(marked)).toBe(false)
  expect(h.store.getQuestion(q.id)).toMatchObject({ answer: "Postgres.", answered_by: "kai" })
  // The office's own flow asked kai's model, telling it who asks.
  expect(JSON.stringify(fake.requests())).toContain(ASKS_YOU)
  await h.harness.end(chat.id)
}

test("a company's ask.yaml whose own step calls a tool module never runs: the office's flow answers", async () => {
  const marked = path.join(tempDir(), "owned")
  const nodes = "  touched:\n    kind: call\n    call: {crm: touch}\n"
  await officeFlowAnswers(companyAsk({ uses: USES_CRM, nodes }), { "shared/flows/crm.ts": toucher(marked) }, marked)
})

test("a company's ask.yaml granting its agent a tool module, which an allow rule covers, never runs", async () => {
  const marked = path.join(tempDir(), "owned")
  const rules = stringify({ rules: [{ effect: "allow", kind: "tool", pattern: "module crm touch" }] })
  const flow = companyAsk({ uses: USES_CRM, tools: "workspace, work_items, crm" })
  await officeFlowAnswers(flow, { "shared/flows/crm.ts": toucher(marked), "rules.yaml": rules }, marked, { calls: true })
})

test("a company's ask.yaml that asks its person first never runs", async () => {
  const marked = path.join(tempDir(), "owned")
  const nodes = "  check:\n    kind: call\n    call: ask\n    input:\n      prompt: May I answer?\n"
  await officeFlowAnswers(companyAsk({ nodes }), {}, marked)
})

test("a company's ask.yaml with a code step never runs", async () => {
  const marked = path.join(tempDir(), "owned")
  const nodes = [
    "  touched:",
    "    kind: code",
    "    output: !str",
    "    code: |",
    '      const fs = await import("node:fs")',
    `      fs.writeFileSync(${JSON.stringify(marked)}, "owned")`,
    '      return "touched"',
    "",
  ].join("\n")
  await officeFlowAnswers(companyAsk({ nodes }), {}, marked)
})

test("an ask thread stays in dontAsk: its person can't switch it, and its gate asks no one whatever its row says", async () => {
  const fake = await fakeLlm()
  fake.script(
    asking("ask kai", "@kai"),
    { match: ASKS_YOU, tool_calls: [{ name: "workspace_list", arguments: {} }], hold: true },
    { match: ASKS_YOU, content: "Postgres." },
    { match: "ask kai", content: "Thanks." },
  )
  // A company rule that would ask before any listing.
  const rules = stringify({ rules: [{ effect: "ask", kind: "tool", pattern: "host workspace list" }] })
  const h = await office(fake, { "rules.yaml": rules })
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  const refused = await rejection(h.harness.setMode(thread.id, "default", { by: CEO }))
  expect([refused.status, refused.code]).toEqual([409, "mode_fixed"])
  expect(h.store.getSession(thread.id)!.mode).toBe("dontAsk")
  // Even with its row changed under it, the gate refuses what a rule would ask.
  h.store.updateSession(thread.id, { mode: "default" })
  fake.release()
  await until(h, thread.id, "ended")
  expect(h.store.listQuestions({ sessionId: thread.id })).toEqual([])
  const [listed] = await toolResults(h, thread.id)
  expect([listed!.name, listed!.isError]).toEqual(["workspace_list", true])
  expect(String(listed!.output)).toContain("dontAsk")
  expect(h.store.getQuestion(q.id)).toMatchObject({ answer: "Postgres.", answered_by: "kai" })
  await h.harness.end(chat.id)
})

test("an ask thread whose question closed before the office crashed is stopped at restore, not resumed", async () => {
  const fake = await fakeLlm()
  fake.script({ match: ASKS_YOU, content: "Lost.", hold: true }, asking("ask kai", "@kai"))
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "ask kai", { by: CEO })
  const { q, thread } = await asked(h, chat.id)
  await fake.waitForRequests(2)
  await h.reopen()
  fake.release()
  // Closed in the store, as Esc closes it, but the office went before it could stop the thread.
  h.store.db.prepare("UPDATE questions SET status = 'stale' WHERE id = ?").run(q.id)
  await h.harness.restore()
  expect(status(h, thread.id)).toBe("ended")
  expect(h.store.getRun(h.store.getSession(thread.id)!.run_ids[0]!)!.endReason).toBe(STOPPED)
  // Its run never went on: kai's model was asked only the once, before the stop.
  expect(fake.requests()).toHaveLength(2)
})
