/** Question routes. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import type { Question } from "@opencorp/protocol"
import { newToken } from "../../../src/runtime/auth/tokens.ts"
import { Hooks } from "../../../src/runtime/sessions/hooks.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { Office } from "../../../src/server/office.ts"
import { register } from "../../../src/features/questions/extension.ts"
import { CodexSessions } from "../../../src/features/codex/sessions.ts"
import type { Cards } from "../../../src/features/questions/cards.ts"
import { INTERRUPTED } from "../../../src/runtime/questions/format.ts"
import type { AnswerKind, CardActor } from "../../../src/runtime/sessions/harness.ts"
import { InvalidTransition, type QuestionRecord, type Store } from "../../../src/runtime/store/store.ts"
import type { FakeLLM, ScriptedReply } from "../../../src/testing/fake_llm.ts"
import { ASK_MANAGER, card, fakeLlm, makeHarness, noWorkersLeft, ROOT, status, texts } from "../../features/chat/helpers.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { question, recordEvents, session, workItem } from "../../runtime/store/helpers.ts"
import { Answers } from "../../../src/runtime/questions/ask.ts"
import { git } from "../../company/helpers.ts"
import {
  CEO,
  type Reply,
  addHuman,
  bearer,
  giveDevice,
  makeOffice,
  request,
  served,
  standInHarness,
  ULID,
} from "../helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

// The same stand-in for the session harness as tests/features/questions/cards.test.ts, less the knobs these tests
// leave unused; no test here interrupts a session.
class StandIn implements CardActor {
  readonly hooks: Hooks
  readonly answered: [string, unknown, AnswerKind, string | null][] = []

  constructor(
    readonly store: Store,
    log: (line: string) => void = () => {},
  ) {
    this.hooks = new Hooks({ log })
  }

  async answer(id: string, value: unknown, kind: AnswerKind, { by = null }: { by?: string | null } = {}) {
    const q = this.store.getQuestion(id)
    if (q === undefined) throw new HarnessError(404, "not_found", `no question ${id}`)
    if (q.status !== "open") throw new HarnessError(409, "not_open", `question ${id} is ${q.status}`)
    for (const refusal of this.hooks.fire("answerCheck", q, value, kind))
      if (refusal) throw new HarnessError(422, "invalid_answer", refusal)
    this.answered.push([id, value, kind, by])
    try {
      return this.store.answerQuestion(id, value, kind, by === null ? "office" : { person: by })
    } catch (error) {
      if (error instanceof InvalidTransition) throw new HarnessError(409, "not_open", error.message)
      throw error
    }
  }

  async interrupt(_sessionId: string): Promise<void> {
    throw new Error("interrupt is not used by these tests")
  }
}

/** The office with the stand-in as its harness and the questions extension registered (Python's `cards`). */
function wire(office: Office, log?: (line: string) => void): { cards: Cards; actor: StandIn } {
  const actor = new StandIn(office.store, log)
  office.harness = standInHarness({
    hooks: actor.hooks,
    answer: actor.answer.bind(actor),
    interrupt: actor.interrupt.bind(actor),
  })
  register(office)
  return { cards: office.cards!, actor }
}

/** A stored question in a new stored session the CEO opened, addressed to the CEO unless `over` says. */
function openQuestion(office: Office, over?: Partial<Question>): QuestionRecord {
  const s = office.store.createSession(session({ opened_by: CEO }))
  return office.store.addQuestion(question(s.id, { addressee: CEO, ...over }))
}

/** Bearer headers for a new device of a new human, ava. */
function avaHeaders(office: Office): Record<string, string> {
  addHuman(office.paths.company, "ava")
  const token = newToken()
  giveDevice(office.paths.company, "ava", "pc", token)
  return bearer(token)
}

/** POSTs `body` as JSON, or nothing when it is null. */
function post(sock: string, target: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  if (body === null) return request(sock, "POST", target, { headers })
  return request(sock, "POST", target, {
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
}

function errorOf(r: Reply): string {
  return (r.json() as { error: string }).error
}

function ids(r: Reply): string[] {
  expect(r.status).toBe(200)
  return (r.json() as { id: string }[]).map((q) => q.id)
}

const CARD_ACTIONS: [string, string, unknown][] = [
  ["side", `/questions/${ULID}/side`, { text: "why?" }],
  ["send-back", `/questions/${ULID}/send-back`, { note: "more" }],
  ["stop", `/questions/${ULID}/stop`, null],
  ["take", `/questions/${ULID}/take`, null],
  ["carried/dismiss", `/questions/${ULID}/carried/dismiss`, null],
]

test.each(CARD_ACTIONS)("card actions need the cards extension [%s]", async (_case, target, body) => {
  const office = makeOffice()
  const { sock } = await served(office)
  const r = await post(sock, target, body)
  expect([r.status, errorOf(r)]).toEqual([501, "not_implemented"])
})

test.each(CARD_ACTIONS)("card actions on a missing question are 404 [%s]", async (_case, target, body) => {
  const office = makeOffice()
  wire(office)
  const { sock } = await served(office)
  const r = await post(sock, target, body)
  expect([r.status, errorOf(r)]).toEqual([404, "not_found"])
})

test.each([
  ["side empty text", `/questions/${ULID}/side`, { text: "" }],
  ["side blank text", `/questions/${ULID}/side`, { text: " \t" }],
  ["side no text", `/questions/${ULID}/side`, {}],
  ["send-back no note", `/questions/${ULID}/send-back`, {}],
  ["send-back extra field", `/questions/${ULID}/send-back`, { note: "x", extra: 1 }],
])("bad card action bodies are 422 [%s]", async (_case, target, body) => {
  const office = makeOffice()
  wire(office)
  const { sock } = await served(office)
  const r = await post(sock, target, body)
  expect([r.status, errorOf(r)]).toEqual([422, "invalid_body"])
})

test("dismiss a carried discussion", async () => {
  const office = makeOffice()
  wire(office)
  const { sock } = await served(office)
  const s = office.store.createSession(session())
  const old = office.store.addQuestion(question(s.id))
  const q = office.store.addQuestion(question(s.id, { addressee: CEO }))
  office.store.updateQuestion(q.id, { carried_from: old.id })
  const r = await post(sock, `/questions/${q.id}/carried/dismiss`, null)
  expect(r.status).toBe(200)
  expect((r.json() as { carried_from: string | null }).carried_from).toBeNull()
})

test("list questions by session and status", async () => {
  const office = makeOffice()
  const { sock } = await served(office)
  const s1 = office.store.createSession(session())
  const s2 = office.store.createSession(session())
  const a = office.store.addQuestion(question(s1.id))
  const b = office.store.addQuestion(question(s1.id))
  const c = office.store.addQuestion(question(s2.id))
  office.store.answerQuestion(b.id, "yes", "text", "office")
  const get = async (query: string) => ids(await request(sock, "GET", `/questions${query}`))
  expect(await get("")).toEqual([a.id, b.id, c.id])
  expect(await get(`?session=${s1.id}`)).toEqual([a.id, b.id])
  expect(await get(`?session=${s1.id}&status=open`)).toEqual([a.id])
  expect(await get("?status=open")).toEqual([a.id, c.id])
  const both = [a.id, b.id, c.id]
  expect(await get("?status=open%2Canswered")).toEqual(both)
  expect(await get("?status=open&status=answered")).toEqual(both)
})

test("list questions strips statuses and ignores an empty session", async () => {
  const office = makeOffice()
  const { sock } = await served(office)
  const a = openQuestion(office)
  const b = openQuestion(office)
  office.store.answerQuestion(b.id, "yes", "text", "office")
  expect(ids(await request(sock, "GET", "/questions?status=+open+%2C+answered+"))).toEqual([a.id, b.id])
  expect(ids(await request(sock, "GET", "/questions?session=&status=open"))).toEqual([a.id])
})

test("list questions with an unknown status or session is empty", async () => {
  const office = makeOffice()
  const { sock } = await served(office)
  openQuestion(office)
  expect(ids(await request(sock, "GET", "/questions?status=pondering"))).toEqual([])
  expect(ids(await request(sock, "GET", `/questions?session=${ULID}`))).toEqual([])
})

test("get question", async () => {
  const office = makeOffice()
  const { sock } = await served(office)
  const q = openQuestion(office)
  const r = await request(sock, "GET", `/questions/${q.id}`)
  expect(r.status).toBe(200)
  expect((r.json() as { status: string }).status).toBe("open")
})

test("missing question is 404", async () => {
  const office = makeOffice()
  const { sock } = await served(office)
  expect((await request(sock, "GET", `/questions/${ULID}`)).status).toBe(404)
  const r = await post(sock, `/questions/${ULID}/answer`, { answer: 1, answer_kind: "text" })
  expect([r.status, errorOf(r)]).toEqual([404, "not_found"])
})

test("a plain answer is credited to the verified person", async () => {
  const office = makeOffice()
  const { sock } = await served(office, { tokens: true })
  const ava = avaHeaders(office)
  const q = openQuestion(office, { addressee: "ava" })
  const r = await post(sock, `/questions/${q.id}/answer`, { answer: "a", answer_kind: "text" }, ava)
  expect(r.status).toBe(200)
  expect((r.json() as { answered_by: string }).answered_by).toBe("ava")
})

test("answer then second answer is 409", async () => {
  const office = makeOffice()
  const { sock } = await served(office)
  const q = openQuestion(office)
  const events = recordEvents(office.store)
  const r = await post(sock, `/questions/${q.id}/answer`, { answer: null, answer_kind: "text" })
  expect(r.status).toBe(200)
  expect(r.json()).toMatchObject({ status: "answered", answer: null })
  expect(events.at(-1)!.type).toBe("question.updated")
  const again = await post(sock, `/questions/${q.id}/answer`, { answer: "b", answer_kind: "option" })
  expect([again.status, errorOf(again)]).toEqual([409, "not_open"])
})

test.each([
  ["sent_back kind", JSON.stringify({ answer: 1, answer_kind: "sent_back" })],
  ["no answer", JSON.stringify({ answer_kind: "text" })],
  ["not json", "not json"],
])("bad answer body is 422 [%s]", async (_case, body) => {
  const office = makeOffice()
  const { sock } = await served(office)
  const q = openQuestion(office)
  const r = await request(sock, "POST", `/questions/${q.id}/answer`, {
    headers: { "content-type": "application/json" },
    body,
  })
  expect([r.status, errorOf(r)]).toEqual([422, "invalid_body"])
})

test("an answer goes through the cards and is credited to the verified person", async () => {
  const office = makeOffice()
  const { actor } = wire(office)
  const { sock } = await served(office, { tokens: true })
  const ava = avaHeaders(office)
  const q = openQuestion(office, { options: ["Retry", "Back off"], addressee: "ava" })
  let r = await post(sock, `/questions/${q.id}/answer`, { answer: "Maybe", answer_kind: "option" }, ava)
  expect([r.status, errorOf(r)]).toEqual([422, "invalid_answer"])
  r = await post(sock, `/questions/${q.id}/answer`, { answer: "Back off", answer_kind: "option" }, ava)
  expect(r.status).toBe(200)
  expect((r.json() as { answered_by: string }).answered_by).toBe("ava")
  expect(actor.answered).toEqual([[q.id, "Back off", "option", "ava"]])
})

test("an answer goes to the harness when there are no cards", async () => {
  const office = makeOffice()
  const actor = new StandIn(office.store)
  office.harness = standInHarness({
    hooks: actor.hooks,
    answer: actor.answer.bind(actor),
    interrupt: actor.interrupt.bind(actor),
  })
  const { sock } = await served(office)
  const q = openQuestion(office)
  const r = await post(sock, `/questions/${q.id}/answer`, { answer: "Postgres", answer_kind: "text" })
  expect(r.status).toBe(200)
  expect(actor.answered).toEqual([[q.id, "Postgres", "text", CEO]])
})

test("an answer to a codex card codex no longer waits on is 200 and stale", async () => {
  // The owner's home, the harness temp folder and the environments are temp ones, never the real home or /tmp's.
  const home = tempDir()
  const office = makeOffice({ guards: { home } })
  office.harness = new CodexSessions(office, new Hooks({ log: () => {} }), {
    command: () => {
      throw new Error("no app-server in this test")
    },
    env: () => ({ PATH: "/usr/bin:/bin", HOME: home }),
    environ: {},
    tmpBase: tempDir(),
  })
  register(office)
  const s = office.store.createSession(session({ harness: "codex", status: "idle", opened_by: CEO }))
  const q = office.store.addQuestion(question(s.id, { source: "harness", addressee: CEO, options: ["Approve", "Deny"] }))
  const { sock } = await served(office)
  const r = await post(sock, `/questions/${q.id}/answer`, { answer: "Approve", answer_kind: "option" })
  expect(r.status).toBe(200)
  expect(r.json()).toMatchObject({ status: "stale", answer: null })
})

test("stop is credited to the verified person", async () => {
  const office = makeOffice()
  const { actor } = wire(office)
  const { sock } = await served(office, { tokens: true })
  const ava = avaHeaders(office)
  const q = openQuestion(office, { addressee: "ava", asked_to: "@ava" })
  const r = await post(sock, `/questions/${q.id}/stop`, null, ava)
  expect(r.status).toBe(200)
  expect(r.json()).toMatchObject({ answer_kind: "interrupted", answered_by: "ava" })
  expect(actor.answered).toEqual([[q.id, INTERRUPTED, "interrupted", "ava"]])
})

test("only the session's approver may answer or stop its approval card", async () => {
  const office = makeOffice()
  wire(office)
  const { sock } = await served(office, { tokens: true })
  const ava = avaHeaders(office)
  const token = newToken()
  giveDevice(office.paths.company, CEO, "mac", token)
  const ceo = bearer(token)
  const approval = (sessionId: string, n: number, addressee: string) =>
    office.store.addQuestion(
      question(sessionId, {
        addressee,
        source: "approval",
        call_id: `run-1/n/${n}/0`,
        question: "rm -rf build",
        options: ["Yes"],
        approval: { kind: "command", tool: "terminal_run", action: "rm -rf build", reason: "Ask mode" },
      }),
    )
  // A chat's opener answers its cards, even over the CEO; a chat nobody opened falls to the CEO at its pinned commit.
  const byAva = office.store.createSession(session({ opened_by: "ava", status: "ended" }))
  const byCeo = office.store.createSession(session({ opened_by: CEO, status: "ended" }))
  const unopened = office.store.createSession(session({ status: "ended", repo_commit: await office.git.head() }))
  const cases = [
    [byAva, ["ava", ava], ceo, 1],
    [byCeo, [CEO, ceo], ava, 3],
    [unopened, [CEO, ceo], ava, 5],
  ] as const
  for (const [s, [approver, may], other, n] of cases) {
    const answered = approval(s.id, n, approver)
    const stopped = approval(s.id, n + 1, approver)
    let r = await post(sock, `/questions/${answered.id}/answer`, { answer: "Yes", answer_kind: "option" }, other)
    expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
    r = await post(sock, `/questions/${stopped.id}/stop`, null, other)
    expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
    expect(office.store.listQuestions({ sessionId: s.id, status: "open" })).toHaveLength(2)
    r = await post(sock, `/questions/${answered.id}/answer`, { answer: "Yes", answer_kind: "option" }, may)
    expect([r.status, (r.json() as Question).answered_by]).toEqual([200, approver])
    r = await post(sock, `/questions/${stopped.id}/stop`, null, may)
    expect([r.status, (r.json() as Question).answer_kind]).toEqual([200, "interrupted"])
  }
  // Any other question too: only its addressee answers it.
  const q = openQuestion(office)
  let r = await post(sock, `/questions/${q.id}/answer`, { answer: "pg", answer_kind: "text" }, ava)
  expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
  r = await post(sock, `/questions/${q.id}/answer`, { answer: "pg", answer_kind: "text" }, ceo)
  expect([r.status, (r.json() as Question).answered_by]).toEqual([200, CEO])
})

test("only a question's addressee answers it, chats about it, sends it back or stops it: anyone else gets 403", async () => {
  const office = makeOffice()
  const { actor } = wire(office)
  const { sock } = await served(office, { tokens: true })
  const ava = avaHeaders(office)
  const token = newToken()
  giveDevice(office.paths.company, CEO, "mac", token)
  const ceo = bearer(token)
  // The CEO's chat asked ava: the CEO, the chat's own person, isn't its addressee.
  const q = openQuestion(office, { addressee: "ava", discussion: [{ role: "user", text: "why?" }] })
  const actions: [string, unknown][] = [
    ["answer", { answer: "pg", answer_kind: "text" }],
    ["side", { text: "why ask?" }],
    ["send-back", { note: "more" }],
    ["stop", null],
    ["carried/dismiss", null],
  ]
  for (const [action, body] of actions) {
    const r = await post(sock, `/questions/${q.id}/${action}`, body, ceo)
    expect([action, r.status, errorOf(r)]).toEqual([action, 403, "forbidden"])
  }
  expect(office.store.getQuestion(q.id)!.status).toBe("open")
  expect(office.store.getQuestion(q.id)!.side_session_id).toBeNull()
  expect(actor.answered).toEqual([])
  const r = await post(sock, `/questions/${q.id}/send-back`, { note: "more" }, ava)
  expect([r.status, (r.json() as Question).answered_by]).toEqual([200, "ava"])
})

test("the asking chat's person takes a question to the manager, once, then answers it, which closes its item", async () => {
  const office = makeOffice()
  wire(office)
  const { sock } = await served(office, { tokens: true })
  const ava = avaHeaders(office)
  const token = newToken()
  giveDevice(office.paths.company, CEO, "mac", token)
  const ceo = bearer(token)
  // As Answers' listener: an item the question filed closes once it is answered.
  new Answers(office.store)
  const item = office.store.createWorkItem(workItem({ kind: "question", requester: "minh", assignee: "ava" }))
  const q = openQuestion(office, { addressee: "ava", work_item_id: item.id, asked_to: "manager" })
  // Only the chat's person (its opener, the CEO) may take it: not ava, its addressee.
  let r = await post(sock, `/questions/${q.id}/take`, null, ava)
  expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
  expect(office.store.getQuestion(q.id)!.addressee).toBe("ava")
  r = await post(sock, `/questions/${q.id}/take`, null, ceo)
  expect(r.status).toBe(200)
  expect(r.json()).toMatchObject({ addressee: CEO, addressee_session: null, fallback_note: `@${CEO} took the question` })
  // A repeat changes nothing.
  const again = await post(sock, `/questions/${q.id}/take`, null, ceo)
  expect([again.status, again.json()]).toEqual([200, r.json()])
  // Taken: ava may no longer answer it, and the CEO may.
  r = await post(sock, `/questions/${q.id}/answer`, { answer: "pg", answer_kind: "text" }, ava)
  expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
  r = await post(sock, `/questions/${q.id}/answer`, { answer: "pg", answer_kind: "text" }, ceo)
  expect([r.status, (r.json() as Question).answered_by]).toEqual([200, CEO])
  expect(office.store.getWorkItem(item.id)).toMatchObject({ status: "done", resolved_by: CEO })
  r = await post(sock, `/questions/${q.id}/take`, null, ceo)
  expect([r.status, errorOf(r)]).toEqual([409, "not_open"])
  r = await post(sock, `/questions/${ULID}/take`, null, ceo)
  expect([r.status, errorOf(r)]).toEqual([404, "not_found"])
})

test("a secret pages refused answer is not echoed", async () => {
  const SECRET = "sk-PLANTED-0123456789"
  const lines: string[] = []
  const office = makeOffice({ log: (line) => lines.push(line) })
  wire(office, (line) => lines.push(line))
  const { sock } = await served(office, { log: (line) => lines.push(line) })
  const q = openQuestion(office, {
    source: "ask",
    node_id: "p",
    questions: [{ question: "PIN?", header: "pin", options: [], secret: true }],
    answer_schema: [{ name: "pin", type: "int", required: true }],
  })
  const r = await post(sock, `/questions/${q.id}/answer`, { answer: { pin: SECRET }, answer_kind: "option" })
  expect([r.status, r.json()]).toEqual([422, { error: "invalid_answer", message: "'pin' isn't a valid answer" }])
  expect(r.text).not.toContain(SECRET)
  expect(lines.filter((line) => line.includes(SECRET))).toEqual([])
})

// --- card actions on a real chat harness over the fake LLM ------------------------------------------

const SIDE_FLOW = "shared/flows/side_chat.yaml"

const ASK: ScriptedReply = {
  tool_calls: [
    { name: "company_ask_question", arguments: { question: "Retry or back off?", options: ["Retry", "Back off"] } },
  ],
}

/** A chat harness over `fake` whose company has the side chat flow, with the questions extension, served
 *  (`tokens` as `served`'s). */
async function cardsOffice(fake: FakeLLM, { tokens = false } = {}) {
  const files = { [SIDE_FLOW]: fs.readFileSync(path.join(ROOT, SIDE_FLOW), "utf8") }
  const h = await makeHarness(fake, { files, questions: true })
  const { sock } = await served(h.office, { tokens })
  return { h, sock }
}

type CardsOffice = Awaited<ReturnType<typeof cardsOffice>>

/** Commits `manager` as `handle`'s manager in the company repo at `company`. */
function setManager(company: string, handle: string, manager: string): void {
  const file = path.join(company, "people", handle, "person.yaml")
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^manager: .*$/m, `manager: ${manager}`))
  git(company, "commit", "-qam", `${handle} reports to ${manager}`)
}

/** Starts minh's chat over the routes, waits for its first turn and sends it `text`; returns its id. */
async function chatting({ h, sock }: CardsOffice, text: string): Promise<string> {
  const r = await post(sock, "/sessions", { person: "minh", cwd: h.folder })
  expect(r.status).toBe(200)
  const sid = (r.json() as { id: string }).id
  await waitFor(() => status(h, sid) === "idle", { what: "the first turn" })
  expect((await post(sock, `/sessions/${sid}/prompt`, { text })).status).toBe(200)
  return sid
}

/** Starts minh's chat and has it ask the scripted question; returns the session id and the question id. */
async function asked(o: CardsOffice): Promise<{ sid: string; qid: string }> {
  const sid = await chatting(o, "fix the build")
  return { sid, qid: (await card(o.h, sid, "ask_question")).id }
}

/** The system prompt of the fake's request `n` (from 1). */
function systemOf(fake: FakeLLM, n: number): string {
  const [first] = fake.requests()[n - 1]!.messages as { content: unknown }[]
  return typeof first!.content === "string" ? first!.content : JSON.stringify(first!.content)
}

test("chat about a question then answer it", async () => {
  const fake = await fakeLlm()
  fake.script(ASK, { content: "Retries hide flakes." }, { content: "And cost calls." }, { content: "OK." })
  const o = await cardsOffice(fake)
  const { h, sock } = o
  const { sid, qid } = await asked(o)

  let r = await post(sock, `/questions/${qid}/side`, { text: "why ask?" })
  expect(r.status).toBe(200)
  const side = r.json() as { id: string; kind: string; question_id: string; person: string }
  expect([side.kind, side.question_id, side.person]).toEqual(["side", qid, "minh"])
  expect(h.store.getQuestion(qid)!.side_session_id).toBe(side.id)
  await waitFor(() => texts(h, side.id).join() === "Retries hide flakes." && status(h, side.id) === "idle", {
    what: "the side reply",
  })
  expect(systemOf(fake, 1)).toStartWith("You are Minh (@minh), Engineer at test-corp.")
  expect(systemOf(fake, 2)).toStartWith("You are Minh (@minh), Engineer at test-corp.")
  expect(systemOf(fake, 2)).toContain("side conversation")
  // Later messages go to the side session itself.
  expect((await post(sock, `/sessions/${side.id}/prompt`, { text: "and?" })).status).toBe(200)
  await waitFor(() => h.store.getQuestion(qid)!.discussion.length === 4, { what: "the discussion" })
  r = await post(sock, `/sessions/${side.id}/prompt`, { text: "/exit" })
  expect([r.status, errorOf(r)]).toEqual([422, "refused"])
  r = await post(sock, `/questions/${qid}/side`, { text: "/exit" })
  expect([r.status, errorOf(r)]).toEqual([422, "refused"])

  r = await post(sock, `/questions/${qid}/answer`, { answer: "Maybe", answer_kind: "option" })
  expect([r.status, errorOf(r)]).toEqual([422, "invalid_answer"])
  r = await post(sock, `/questions/${qid}/answer`, { answer: "Back off", answer_kind: "option" })
  expect(r.status).toBe(200)
  const answered = r.json() as { discussion: { text: string }[] }
  const all = ["why ask?", "Retries hide flakes.", "and?", "And cost calls."]
  expect(answered.discussion.map((e) => e.text)).toEqual(all)
  await waitFor(() => status(h, side.id) === "ended", { what: "the side session to end" })
  await waitFor(() => texts(h, sid).at(-1) === "OK.", { what: "the asker's reply" })
  r = await post(sock, `/questions/${qid}/side`, { text: "late" })
  expect([r.status, errorOf(r)]).toEqual([409, "not_open"])
})

test("a chat message from the approver answers only the question to them, and leaves an approval card open", async () => {
  const fake = await fakeLlm()
  fake.script(ASK, { content: "Backing off." }, { content: "Noted." })
  const o = await cardsOffice(fake)
  const { h, sock } = o
  const { sid, qid } = await asked(o)
  const runId = h.store.getQuestion(qid)!.run_id
  const held = h.store.addQuestion(
    question(sid, {
      run_id: runId,
      addressee: CEO,
      source: "approval",
      call_id: `${runId}/n/9/0`,
      question: "rm -rf build",
      options: ["Yes"],
      approval: { kind: "command", tool: "terminal_run", action: "rm -rf build", reason: "Ask mode" },
    }),
  )
  // The chat's opener, the CEO here, is the card's approver: their message is still no answer to it.
  expect(h.store.getSession(sid)!.opened_by).toBe(CEO)
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "Yes" })).status).toBe(200)
  await waitFor(() => texts(h, sid).at(-1) === "Backing off.", { what: "the reply to the answer" })
  expect([h.store.getQuestion(qid)!.answer, h.store.getQuestion(qid)!.answer_kind]).toEqual(["Yes", "text"])
  await waitFor(() => status(h, sid) !== "busy", { what: "the reply's end" })
  expect((await post(sock, `/sessions/${sid}/prompt`, { text: "Yes, go ahead" })).status).toBe(200)
  await waitFor(() => texts(h, sid).at(-1) === "Noted.", { what: "the next reply" })
  const card = h.store.getQuestion(held.id)!
  expect([card.status, card.answer, card.answer_kind, card.answered_by]).toEqual(["open", null, null, null])
})

test("a blank message never reopens a side chat that ended", async () => {
  const fake = await fakeLlm()
  fake.script(ASK, { content: "Retries hide flakes." })
  const o = await cardsOffice(fake)
  const { h, sock } = o
  const { qid } = await asked(o)
  const side = (await post(sock, `/questions/${qid}/side`, { text: "why ask?" })).json() as { id: string }
  await waitFor(() => status(h, side.id) === "idle" && texts(h, side.id).length > 0, { what: "the side reply" })
  expect((await post(sock, `/sessions/${side.id}/end`, null)).status).toBe(200)
  await waitFor(() => status(h, side.id) === "ended", { what: "the side session to end" })
  const requests = fake.requests().length
  const discussion = h.store.getQuestion(qid)!.discussion
  for (const text of ["   ", "\n", "\u0000"]) {
    const r = await post(sock, `/questions/${qid}/side`, { text })
    expect([r.status, r.json()]).toEqual([422, { error: "invalid_body", message: "text: isn't in the right format" }])
  }
  expect(status(h, side.id)).toBe("ended")
  expect(fake.requests().length).toBe(requests)
  expect(h.store.getQuestion(qid)!.discussion).toEqual(discussion)
})

test("a side chat open whose message is refused returns 422 and ends the side session", async () => {
  const fake = await fakeLlm()
  fake.script(ASK)
  const o = await cardsOffice(fake)
  const { h, sock } = o
  const { qid } = await asked(o)
  // A lone surrogate: the run refuses the message.
  const r = await post(sock, `/questions/${qid}/side`, { text: "\ud800" })
  expect([r.status, errorOf(r)]).toEqual([422, "refused"])
  expect(r.text).not.toContain("\\ud800")
  const sideId = h.store.getQuestion(qid)!.side_session_id!
  await waitFor(() => status(h, sideId) === "ended", { what: "the side session to end" })
  expect(texts(h, sideId, "user")).toEqual([])
  expect(h.store.getQuestion(qid)!.status).toBe("open")
})

test("send back and stop", async () => {
  const fake = await fakeLlm()
  fake.script(ASK, { content: "Retries hide flakes." }, ASK) // the sent-back reply asks again
  const o = await cardsOffice(fake)
  const { h, sock } = o
  const { sid, qid } = await asked(o)
  let r = await post(sock, `/questions/${qid}/send-back`, { note: "" })
  expect([r.status, errorOf(r)]).toEqual([422, "no_discussion"])
  const side = (await post(sock, `/questions/${qid}/side`, { text: "why ask?" })).json() as { id: string }
  await waitFor(() => status(h, side.id) === "idle" && texts(h, side.id).length > 0, { what: "the side reply" })
  r = await post(sock, `/questions/${qid}/send-back`, { note: "give me numbers" })
  expect(r.status).toBe(200)
  const sent = r.json() as { answer_kind: string; discussion: { text: string }[] }
  expect([sent.answer_kind, sent.discussion.at(-1)!.text]).toEqual(["sent_back", "give me numbers"])

  const again = await card(h, sid, "ask_question")
  expect(again.id).not.toBe(qid)
  r = await post(sock, `/questions/${again.id}/stop`, null)
  expect(r.status).toBe(200)
  expect((r.json() as { answer_kind: string }).answer_kind).toBe("interrupted")
  await waitFor(() => status(h, sid) === "idle", { what: "the asker to wait for the next message" })
})

test.each([
  ["answer", { answer: "Back off", answer_kind: "option" }],
  ["send-back", { note: "" }],
])("a side chat and its decision are credited to the verified person, its addressee [%s]", async (action, body) => {
  const fake = await fakeLlm()
  const args = { question: "Retry or back off?", options: ["Retry", "Back off"], to: "@ava" }
  const toAva = { tool_calls: [{ name: "company_ask_question", arguments: args }] }
  fake.script(toAva, { content: "Retries hide flakes." }, { content: "OK." })
  const o = await cardsOffice(fake, { tokens: true })
  const { h, sock } = o
  addHuman(h.office.paths.company, "ava") // before the chat starts, so the asker's pinned commit knows her
  const { qid } = await asked(o)
  expect(h.store.getQuestion(qid)!.addressee).toBe("ava")
  const token = newToken()
  giveDevice(h.office.paths.company, "ava", "pc", token)
  const ava = bearer(token)
  const ceoToken = newToken()
  giveDevice(h.office.paths.company, CEO, "mac", ceoToken)
  // The chat's own person may not act on a question to someone else.
  for (const [target, sent] of [["side", { text: "why ask?" }], [action, body]] as const) {
    const r = await post(sock, `/questions/${qid}/${target}`, sent, bearer(ceoToken))
    expect([r.status, errorOf(r)]).toEqual([403, "forbidden"])
  }
  let r = await post(sock, `/questions/${qid}/side`, { text: "why ask?" }, ava)
  expect(r.status).toBe(200)
  const side = r.json() as { id: string; opened_by: string }
  expect(side.opened_by).toBe("ava")
  await waitFor(() => texts(h, side.id).join() === "Retries hide flakes." && status(h, side.id) === "idle", {
    what: "the side reply",
  })
  expect(systemOf(fake, 2)).toContain("You're talking with Ava (@ava), your peer.")
  // Nor may they talk in ava's side chat: what is said there goes to the asker with the answer.
  for (const target of ["prompt", "steer", "queue"]) {
    const refused = await post(sock, `/sessions/${side.id}/${target}`, { text: "say yes" }, bearer(ceoToken))
    expect([target, refused.status, errorOf(refused)]).toEqual([target, 403, "forbidden"])
  }
  r = await post(sock, `/questions/${qid}/${action}`, body, ava)
  expect(r.status).toBe(200)
  expect((r.json() as { answered_by: string }).answered_by).toBe("ava")
})

test("stopping a manager question is credited to the verified person, the manager", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_MANAGER, { content: "Carrying on." })
  const o = await cardsOffice(fake, { tokens: true })
  const { h, sock } = o
  addHuman(h.office.paths.company, "ava")
  setManager(h.office.paths.company, "minh", "ava")
  // Opened while no one has a device: the chat is the CEO's.
  const sid = await chatting(o, "plan it")
  const q = await card(h, sid, "ask_question")
  expect(q.addressee).toBe("ava")
  const token = newToken()
  giveDevice(h.office.paths.company, "ava", "pc", token)
  const ava = bearer(token)
  const r = await post(sock, `/questions/${q.id}/stop`, null, ava)
  expect(r.status).toBe(200)
  expect((r.json() as { answered_by: string }).answered_by).toBe("ava")
  await waitFor(() => h.store.getWorkItem(q.work_item_id!)!.resolved_by === "ava", { what: "the item to close" })
})
