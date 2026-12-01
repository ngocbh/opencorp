/** Ask threads: an employee asked by another thread's `ask_question` (`to: "@handle"`, or as the asker's manager)
 *  answers in a thread of their own, read-only and offline, whose output is the answer; a thread that ends unanswered
 *  hands the question to the asking thread's person; the asking call closing first stops it; and each crash point. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { READ_TOOLS, type WorkspaceTools } from "../../../src/tools/workspace.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { QuestionRecord, SessionRecord } from "../../../src/runtime/store/store.ts"
import { STOPPED } from "../../../src/runtime/runs/outcomes.ts"
import { ASK_FLOW } from "../../../src/features/chat/run_spec.ts"
import { unanswered } from "../../../src/features/chat/session_actor.ts"
import { person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { waitFor } from "../../helpers.ts"
import {
  fakeLlm,
  type HarnessOffice,
  LAN,
  makeHarness,
  noWorkersLeft,
  ROOT,
  status,
  texts,
  toolResults,
} from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

/** kai, an employee who manages minh, whose own policy writes and reaches the network; lan, a person; and the ask
 *  flow. */
const FILES: Record<string, unknown> = {
  ...LAN,
  [ASK_FLOW]: fs.readFileSync(path.join(ROOT, ASK_FLOW), "utf8"),
  "people/kai/person.yaml": person("minh", {
    handle: "kai",
    name: "Kai",
    title: "Lead",
    harness_policy: { sandbox: "workspace-write", network: true },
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
  expect(JSON.stringify(call)).toContain("@kai answered: Postgres, since v2.")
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
  expect(h.store.listWorkItems().map((item) => item.id)).toEqual([chat.work_item_id])
  expect(h.store.listSessions().map((s) => s.id).toSorted()).toEqual([chat.id, thread.id].toSorted())
  expect(h.store.getQuestion(q.id)!.answer).toBe("I can only look; it needs a migration.")
  await waitFor(() => texts(h, chat.id).includes("Thanks."), { what: "the chat's next reply" })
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
