/** Questions: round-trips, the ask node key, status moves, first answer wins. */
import { expect, test } from "bun:test"
import { DuplicateKey, InvalidTransition, StoreError, type QuestionRecord, type Store } from "../../../src/runtime/store/store.ts"
import { openStore, question, recordEvents, session, thrown } from "./helpers.ts"

const PAGES = [
  { question: "Which db?", header: "DB", options: [{ label: "sqlite", description: "local" }, { label: "pg" }] },
  { question: "Which tests?", header: "Tests", options: [{ label: "unit" }, { label: "e2e" }], multi_select: true },
]
const SCHEMA = [
  { name: "db", type: "str" as const, required: true, enum: ["sqlite", "pg"] },
  { name: "tests", type: "list[str]" as const, required: true },
]

/** A store with one session, and the session's id (Python's `sid` fixture). */
function withSession(): { store: Store; sid: string } {
  const store = openStore()
  return { store, sid: store.createSession(session()).id }
}

type Status = QuestionRecord["status"]

/** The raw `answer` column of a question: null for SQL NULL, else its text. */
function rawAnswer(store: Store, questionId: string): unknown {
  return store.db.prepare("SELECT answer FROM questions WHERE id = ?").get(questionId)!.answer
}

test("two page question round trips", () => {
  const { store, sid } = withSession()
  const events = recordEvents(store)
  const q = question(sid, {
    title: "Setup",
    questions: PAGES,
    answer_schema: SCHEMA,
    options: ["a", "b"],
    gate: true,
    discussion: [{ role: "user", text: "why?" }],
  })
  const got = store.addQuestion(q)
  expect(got).toEqual(q)
  expect(store.getQuestion(q.id)).toEqual(q)
  expect(got.questions!.length).toBe(2)
  expect(got.questions![1]!.multi_select).toBe(true)
  expect(events.at(-1)!.type).toBe("question.created")
})

test("an ask node key is unique", () => {
  const { store, sid } = withSession()
  store.addQuestion(question(sid, { node_id: "chat#0/ask", source: "ask" }))
  const again = thrown(() => store.addQuestion(question(sid, { node_id: "chat#0/ask", source: "ask" })))
  expect(again).toBeInstanceOf(DuplicateKey)
  store.addQuestion(question(sid, { node_id: "chat#0/ask", source: "ask", run_id: "run-2" }))
  expect(store.getQuestionByNode("run-1", "chat#0/ask")!.node_id).toBe("chat#0/ask")
  expect(store.getQuestionByNode("run-1", "other")).toBeUndefined()
})

test("a question is found by its call id", () => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid, { call_id: "run-1/reply/1/0" }))
  expect(q.call_id).toBe("run-1/reply/1/0")
  expect(store.getQuestionByCall("run-1/reply/1/0")).toEqual(q)
  expect(store.getQuestionByCall("run-1/other")).toBeUndefined()
})

test("a second question with one call id is refused", () => {
  const { store, sid } = withSession()
  store.addQuestion(question(sid, { call_id: "run-1/reply/1/0" }))
  const again = thrown(() => store.addQuestion(question(sid, { call_id: "run-1/reply/1/0" })))
  expect(again).toBeInstanceOf(DuplicateKey)
  store.addQuestion(question(sid, { call_id: null }))
  store.addQuestion(question(sid, { call_id: null }))
  expect(store.listQuestions({ runId: "run-1" })).toHaveLength(3)
})

test("a questions call id cannot be changed", () => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid, { call_id: "run-1/reply/1/0" }))
  const callChange = thrown(() => store.updateQuestion(q.id, { call_id: "run-1/other" }))
  expect(callChange).toBeInstanceOf(StoreError)
  expect((callChange as Error).message).toBe('cannot change ["call_id"] this way')
  expect(store.getQuestion(q.id)!.call_id).toBe("run-1/reply/1/0")
})

test("many null node questions", () => {
  const { store, sid } = withSession()
  for (let i = 0; i < 3; i++) store.addQuestion(question(sid))
  expect(store.listQuestions({ runId: "run-1" })).toHaveLength(3)
})

test("answer is null until answered", () => {
  const { store, sid } = withSession()
  const events = recordEvents(store)
  const q = store.addQuestion(question(sid))
  expect(q.answer).toBeNull()
  expect(rawAnswer(store, q.id)).toBeNull()
  const answered = store.answerQuestion(q.id, null, "text", { person: "ngoc" })
  expect(answered.status).toBe("answered")
  expect(answered.answer).toBeNull()
  expect(rawAnswer(store, q.id)).toBe("null")
  const other = store.answerQuestion(store.addQuestion(question(sid)).id, { db: "pg" }, "option", "office")
  expect(other.answer).toEqual({ db: "pg" })
  expect(other.answer_kind).toBe("option")
  expect(events.at(-1)!.type).toBe("question.updated")
})

test.each([
  ["path0-consumed", [], "consumed"],
  ["path1-consumed", ["stale"], "consumed"],
  ["path2-stale", ["answer"], "stale"],
  ["path3-stale", ["answer", "consumed"], "stale"],
  ["path4-consumed", ["answer", "consumed"], "consumed"],
  ["path5-stale", ["stale"], "stale"],
])("status moves only forward [%s]", (_, path, bad) => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid))
  for (const step of path as ("answer" | Status)[]) {
    if (step === "answer") store.answerQuestion(q.id, "x", "text", "office")
    else store.setQuestionStatus(q.id, step)
  }
  expect(thrown(() => store.setQuestionStatus(q.id, bad as Status))).toBeInstanceOf(InvalidTransition)
})

test("status happy paths", () => {
  const { store, sid } = withSession()
  const a = store.addQuestion(question(sid))
  store.answerQuestion(a.id, "x", "text", "office")
  expect(store.setQuestionStatus(a.id, "consumed").answer).toBe("x")
  const b = store.addQuestion(question(sid))
  expect(store.setQuestionStatus(b.id, "stale").status).toBe("stale")
  expect(thrown(() => store.answerQuestion(b.id, "late", "text", "office"))).toBeInstanceOf(InvalidTransition)
  expect(thrown(() => store.setQuestionStatus(b.id, "answered"))).toBeInstanceOf(InvalidTransition)
})

test("lose answer moves an answered question to stale and drops the answer", () => {
  const { store, sid } = withSession()
  const events = recordEvents(store)
  const q = store.addQuestion(question(sid))
  store.answerQuestion(q.id, "Approve", "option", { person: "ngoc" })
  const lost = store.loseAnswer(q.id)
  expect(lost.status).toBe("stale")
  expect([lost.answer, lost.answer_kind, lost.answered_by]).toEqual([null, null, null])
  expect(rawAnswer(store, q.id)).toBeNull()
  expect(events.at(-1)!.type).toBe("question.updated")
})

test.each([
  ["path0", []],
  ["path1", ["stale"]],
  ["path2", ["answer", "consumed"]],
])("lose answer takes only an answered question [%s]", (_, path) => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid))
  for (const step of path as ("answer" | Status)[]) {
    if (step === "answer") store.answerQuestion(q.id, "x", "text", "office")
    else store.setQuestionStatus(q.id, step)
  }
  expect(thrown(() => store.loseAnswer(q.id))).toBeInstanceOf(InvalidTransition)
})

test("first answer wins", () => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid))
  store.answerQuestion(q.id, "first", "text", "office")
  expect(thrown(() => store.answerQuestion(q.id, "second", "text", "office"))).toBeInstanceOf(InvalidTransition)
  expect(store.getQuestion(q.id)!.answer).toBe("first")
})

test("a discussion stored before its entries named their author still reads, and its question updates", () => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid))
  const old = JSON.stringify([{ role: "user", text: "why?" }, { role: "assistant", text: "quota" }])
  store.db.prepare("UPDATE questions SET discussion = ? WHERE id = ?").run(old, q.id)
  const read = store.getQuestion(q.id)!
  expect(read.discussion.map(({ role, author, text }) => [role, author ?? null, text])).toEqual([
    ["user", null, "why?"],
    ["assistant", null, "quota"],
  ])
  const said = { role: "user" as const, author: "lan", text: "so?" }
  expect(store.updateQuestion(q.id, { discussion: [...read.discussion, said] }).discussion.at(-1)).toEqual(said)
})

test("update question fields", () => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid))
  const side = store.createSession(session())
  const got = store.updateQuestion(q.id, { side_session_id: side.id, discussion: [{ role: "assistant", author: null, text: "hi" }] })
  expect(got.side_session_id).toBe(side.id)
  expect(got.discussion[0]!.text).toBe("hi")
  expect(thrown(() => store.updateQuestion(q.id, { status: "answered" }))).toBeInstanceOf(StoreError)
})

test("who may answer a question changes only by readdressing it while it is open", () => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid, { addressee: "kai" }))
  for (const change of [{ addressee: "minh" }, { addressee_session: sid }, { fallback_note: "x" }, { asked_to: "manager" }]) {
    expect(thrown(() => store.updateQuestion(q.id, change))).toBeInstanceOf(StoreError)
  }
  const events: string[] = []
  store.addListener((event) => events.push(event.type))
  const moved = store.readdressQuestion(q.id, "ngoc", "@ngoc took the question")
  expect([moved.addressee, moved.addressee_session, moved.fallback_note]).toEqual(["ngoc", null, "@ngoc took the question"])
  expect(store.getQuestion(q.id)).toEqual(moved)
  expect(events).toEqual(["question.updated"])
  store.answerQuestion(q.id, "A", "text", { person: "ngoc" })
  expect(thrown(() => store.readdressQuestion(q.id, "kai", "back"))).toBeInstanceOf(InvalidTransition)
  expect(store.getQuestion(q.id)!.addressee).toBe("ngoc")
})

test("list questions filters", () => {
  const { store, sid } = withSession()
  const a = store.addQuestion(question(sid))
  const b = store.addQuestion(question(sid, { source: "ask", node_id: "n" }))
  store.answerQuestion(b.id, "x", "text", "office")
  const open = store.listQuestions({ sessionId: sid, status: "open", source: "ask_question" })
  expect(open.map((q) => q.id)).toEqual([a.id])
  const answered = store.listQuestions({ sessionId: sid, status: ["answered", "consumed"] })
  expect(answered.map((q) => q.id)).toEqual([b.id])
  // By the session it is addressed to.
  const starter = store.createSession(session())
  const c = store.addQuestion(question(sid, { addressee_session: starter.id }))
  expect(store.listQuestions({ addresseeSession: starter.id }).map((q) => q.id)).toEqual([c.id])
  expect(store.listQuestions({ addresseeSession: sid })).toEqual([])
})

test("the questions owed to a starter: open, asked of it, not yet delivered; each marked delivered once", () => {
  const { store, sid } = withSession()
  const starter = store.createSession(session())
  const other = store.createSession(session())
  const toStarter = (over: Partial<QuestionRecord> = {}) =>
    store.addQuestion(question(sid, { asked_to: "starter", addressee: "minh", addressee_session: starter.id, ...over }))
  const owed = toStarter()
  const elsewhere = toStarter({ addressee_session: other.id })
  // A starter that took no question gave its card to the person; an answered one is owed nothing.
  toStarter({ addressee: "ngoc", addressee_session: null })
  const answered = toStarter()
  store.answerQuestion(answered.id, "pg", "text", { session: starter.id })
  // An employee's ask thread is no starter.
  store.addQuestion(question(sid, { asked_to: "@kai", addressee: "kai", addressee_session: other.id }))
  expect(store.questionsOwed().map((q) => q.id)).toEqual([owed.id, elsewhere.id])
  expect(store.questionsOwed(starter.id).map((q) => q.id)).toEqual([owed.id])
  const events = recordEvents(store)
  expect(store.markQuestionDelivered(owed.id, "2026-12-01T00:00:00.000Z")).toBe(true)
  expect(store.getQuestion(owed.id)!.delivered_at).toBe("2026-12-01T00:00:00.000Z")
  expect(events.map((e) => [e.type, e.subject_id])).toEqual([["question.updated", owed.id]])
  // Once: a second mark keeps the first time.
  expect(store.markQuestionDelivered(owed.id)).toBe(false)
  expect(store.getQuestion(owed.id)!.delivered_at).toBe("2026-12-01T00:00:00.000Z")
  expect(store.questionsOwed(starter.id)).toEqual([])
  expect(store.markQuestionDelivered("01JA1Q0000000000000000000Z")).toBe(false)
  // Only the mark sets it.
  expect(thrown(() => store.updateQuestion(elsewhere.id, { delivered_at: "2026-12-01T00:00:00.000Z" }))).toBeInstanceOf(StoreError)
})

test("answer is stored as its json dump", () => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid))
  const got = store.answerQuestion(q.id, { when: new Date("2026-09-30T00:00:00.000Z"), picks: ["a", "b"] }, "text", "office")
  const dumped = { when: "2026-09-30T00:00:00.000Z", picks: ["a", "b"] }
  expect(got.answer).toEqual(dumped)
  expect(store.getQuestion(q.id)!.answer).toEqual(dumped)
})

test.each([["open"], ["stale"]])("unanswered question keeps no answer fields [%s]", (status) => {
  const { store, sid } = withSession()
  const q = question(sid, {
    status: status as "open" | "stale",
    answer: { x: 1 },
    answer_kind: "text",
    answered_by: "minh",
  })
  const got = store.addQuestion(q)
  expect([got.answer, got.answer_kind, got.answered_by]).toEqual([null, null, null])
  expect(store.getQuestion(q.id)).toEqual(got)
})

test("answered question keeps its answer fields", () => {
  const { store, sid } = withSession()
  const q = question(sid, { status: "consumed", answer: "x", answer_kind: "text", answered_by: "minh" })
  const got = store.addQuestion(q)
  expect([got.answer, got.answer_kind, got.answered_by]).toEqual(["x", "text", "minh"])
})

test("a harness question keeps its secret page", () => {
  const store = openStore()
  const sid = store.createSession(session({ harness: "codex" })).id
  const page = { question: "Paste the API key", header: "Key", options: [], secret: true }
  const q = store.addQuestion(question(sid, { source: "harness", run_id: "turn-1", node_id: "7", questions: [page] }))
  store.addQuestion(question(sid))
  expect(store.getQuestion(q.id)).toEqual(q)
  expect(q.questions![0]!.secret).toBe(true)
  expect(store.listQuestions({ source: "harness" }).map((x) => x.id)).toEqual([q.id])
})

test("questions are read by a long run id list in one statement", () => {
  // A plain `IN (?, …)` list of this size throws on Bun's SQLite.
  const { store, sid } = withSession()
  const base = Date.parse("2026-10-01T00:00:00.000Z")
  const made = ["run-1", "run-2", "run-1", "run-2"].map((runId, i) => {
    const at = new Date(base + i * 1000).toISOString()
    return store.addQuestion(question(sid, { run_id: runId, created_at: at, updated_at: at }))
  })
  const ids = Array.from({ length: 300_000 }, (_, i) => `unknown-${i}`)
  ids.push("run-2", "run-1")
  expect(store.listQuestions({ runId: ids }).map((q) => q.id)).toEqual(made.map((q) => q.id))
})

test("an answer that isnt json is refused", () => {
  const { store, sid } = withSession()
  const q = store.addQuestion(question(sid))
  const events = recordEvents(store)
  const cyclic: Record<string, unknown> = { secret: "SECRET-1234" }
  cyclic.self = cyclic
  const answers = [
    { k: 1n },
    () => "x",
    cyclic,
    Symbol("SECRET-1234"),
    { toJSON: () => undefined },
    {
      toJSON() {
        throw new Error("SECRET-1234")
      },
    },
  ]
  for (const answer of answers) {
    const error = thrown(() => store.answerQuestion(q.id, answer, "text", "office"))
    expect(error).toBeInstanceOf(StoreError)
    expect((error as StoreError).message).not.toContain("SECRET")
    expect(store.getQuestion(q.id)!.status).toBe("open")
    expect(rawAnswer(store, q.id)).toBeNull()
  }
  expect(events.filter((e) => e.type === "question.updated")).toEqual([])
})
