/** Who may answer a question, and handing one to a person. */
import { expect, test } from "bun:test"
import { fallBack, mayAnswer } from "../../../src/runtime/questions/addressee.ts"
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
