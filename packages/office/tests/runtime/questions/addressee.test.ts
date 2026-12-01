/** Who may answer a question, the starter chat a thread's question goes to, and handing one to a person. */
import { expect, test } from "bun:test"
import { fallBack, mayAnswer, starterChat, starterTakesNone } from "../../../src/runtime/questions/addressee.ts"
import { NotAddressed } from "../../../src/runtime/store/store.ts"
import { openStore, question, session } from "../store/helpers.ts"

test("a person may answer only a question addressed to them and to no session", () => {
  const sid = "01JA1S0000000000000000000A"
  const to = (addressee: string, addressee_session: string | null = null) => ({ addressee, addressee_session })
  expect(mayAnswer(to("ngoc"), { person: "ngoc" })).toBe(true)
  expect(mayAnswer(to("ngoc"), { person: "kai" })).toBe(false)
  // The asker is never its own addressee's stand-in.
  expect(mayAnswer(to("ngoc"), { person: "minh" })).toBe(false)
  expect(mayAnswer(to("ngoc", sid), { person: "ngoc" })).toBe(false)
  expect(mayAnswer(to("ngoc", sid), { session: sid })).toBe(true)
  expect(mayAnswer(to("ngoc", sid), { session: "01JA1S0000000000000000000B" })).toBe(false)
  expect(mayAnswer(to("ngoc"), { session: sid })).toBe(false)
})

test("a question falls back to a person once, only while it is open and addressed elsewhere", () => {
  const store = openStore()
  const sid = store.createSession(session()).id
  const q = store.addQuestion(question(sid, { addressee: "kai" }))
  const { question: moved, moved: did } = fallBack(store, q.id, "ngoc", "@ngoc took the question")
  expect(did).toBe(true)
  expect([moved!.addressee, moved!.addressee_session, moved!.fallback_note]).toEqual(["ngoc", null, "@ngoc took the question"])
  expect(mayAnswer(moved!, { person: "ngoc" })).toBe(true)
  expect(mayAnswer(moved!, { person: "kai" })).toBe(false)
  // A repeat finds it the person's already, and changes nothing.
  expect(fallBack(store, q.id, "ngoc", "another note")).toEqual({ question: moved, moved: false })
  // A closed one stays where it was.
  const answered = store.addQuestion(question(sid, { addressee: "kai" }))
  store.answerQuestion(answered.id, "A", "text", { person: "kai" })
  expect(fallBack(store, answered.id, "ngoc", "late").question!.addressee).toBe("kai")
  expect(fallBack(store, "01JA1Q0000000000000000000Z", "ngoc", "gone")).toEqual({ question: undefined, moved: false })
})

test("the store checks who answers against the question as stored, in the answer's own transaction", () => {
  const store = openStore()
  const sid = store.createSession(session()).id
  const q = store.addQuestion(question(sid, { addressee: "kai" }))
  // Taken from kai before kai's answer lands: kai's answer is refused, and the question stays the taker's.
  fallBack(store, q.id, "ngoc", "@ngoc took the question")
  expect(() => store.answerQuestion(q.id, "A", "text", { person: "kai" })).toThrow(NotAddressed)
  expect(() => store.answerQuestion(q.id, "A", "text", { person: "kai" })).toThrow("only @ngoc")
  expect(store.getQuestion(q.id)).toMatchObject({ status: "open", addressee: "ngoc", answered_by: null })
  expect(store.answerQuestion(q.id, "B", "text", { person: "ngoc" }).answered_by).toBe("ngoc")
  // The office's own close names no one, and isn't checked.
  const other = store.addQuestion(question(sid, { addressee: "kai" }))
  expect(store.answerQuestion(other.id, "[interrupted by the user]", "interrupted", "office").status).toBe("answered")
})

test("who answered follows from who answers: the person, the session's person, or no one for the office", () => {
  const store = openStore()
  const sid = store.createSession(session()).id
  const thread = store.createSession(session({ person: "kai" }))
  const toPerson = store.addQuestion(question(sid, { addressee: "ngoc" }))
  const toSession = store.addQuestion(question(sid, { addressee: "kai", addressee_session: thread.id }))
  const closed = store.addQuestion(question(sid, { addressee: "ngoc" }))
  expect(store.answerQuestion(toPerson.id, "A", "text", { person: "ngoc" }).answered_by).toBe("ngoc")
  // A session answers only the question addressed to it, and is credited as its person.
  expect(() => store.answerQuestion(toSession.id, "B", "text", { person: "kai" })).toThrow(NotAddressed)
  expect(() => store.answerQuestion(toSession.id, "B", "text", { session: sid })).toThrow(NotAddressed)
  expect(store.answerQuestion(toSession.id, "B", "text", { session: thread.id }).answered_by).toBe("kai")
  expect(store.answerQuestion(closed.id, "[interrupted by the user]", "interrupted", "office").answered_by).toBeNull()
})

test("a thread's starter chat is its own: the employee's live yian chat whose run started it, not ending", () => {
  const store = openStore()
  const chat = store.createSession(session({ person: "minh", run_ids: ["run-0", "run-1"] }))
  const thread = (over: Partial<Parameters<typeof session>[0]> = {}) =>
    session({
      kind: "sop",
      started_from: { session_id: chat.id, run_id: "run-0", node_id: "reply", trusted: true },
      ...over,
    })
  expect(starterChat(store, thread())?.id).toBe(chat.id)
  // No starter; a starter gone, or another employee's chat, or a run of the chat that didn't start it.
  expect(starterChat(store, thread({ started_from: null }))).toBeUndefined()
  const gone = { session_id: "01JA1S000000000000000000ZZ", run_id: "run-0", node_id: null, trusted: false }
  expect(starterChat(store, thread({ started_from: gone }))).toBeUndefined()
  expect(starterChat(store, thread({ person: "kai" }))).toBeUndefined()
  expect(starterChat(store, thread({ started_from: { ...thread().started_from!, run_id: "run-9" } }))).toBeUndefined()
  // A chat that is ending or ended, an SOP thread or another harness's session takes no question.
  for (const over of [{ status: "ending" }, { status: "ended" }, { kind: "sop" }, { harness: "codex" }] as const) {
    store.updateSession(chat.id, over)
    expect(starterChat(store, thread())).toBeUndefined()
    store.updateSession(chat.id, { status: "idle", kind: "main", harness: "yian" })
  }
  expect(starterChat(store, thread())?.id).toBe(chat.id)
})

test("a card asked of a starter that takes no question says which and why", () => {
  expect(starterTakesNone(undefined)).toBe("Asked of the session that started this thread, which is gone.")
  expect(starterTakesNone(session({ status: "ended" }))).toBe("Asked of the chat that started this thread, which has ended.")
  expect(starterTakesNone(session({ status: "ending" }))).toBe("Asked of the chat that started this thread, which has ended.")
  expect(starterTakesNone(session({ status: "idle", person: "kai" }))).toBe(
    "Asked of the chat that started this thread, which can't take it.",
  )
  const sop = { kind: "sop", name: "review r1", sop: { name: "review", inputs: {} } } as const
  expect(starterTakesNone(session({ ...sop, status: "idle" }))).toBe(
    "Asked of review r1, the thread that started this one: an SOP thread takes no questions.",
  )
  expect(starterTakesNone(session({ ...sop, status: "failed" }))).toBe(
    "Asked of review r1, the thread that started this one, which has ended.",
  )
})
