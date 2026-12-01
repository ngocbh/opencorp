/** Who may answer a question, and handing one to a person. */
import { expect, test } from "bun:test"
import { fallBack, mayAnswer } from "../../../src/runtime/questions/addressee.ts"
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
  const moved = fallBack(store, q.id, "ngoc", "@ngoc took the question")!
  expect([moved.addressee, moved.addressee_session, moved.fallback_note]).toEqual(["ngoc", null, "@ngoc took the question"])
  expect(mayAnswer(moved, { person: "ngoc" })).toBe(true)
  expect(mayAnswer(moved, { person: "kai" })).toBe(false)
  // A repeat finds it the person's already, and changes nothing.
  const again = fallBack(store, q.id, "ngoc", "another note")!
  expect(again).toEqual(moved)
  // A closed one stays where it was.
  const answered = store.addQuestion(question(sid, { addressee: "kai" }))
  store.answerQuestion(answered.id, "A", "text", "kai")
  expect(fallBack(store, answered.id, "ngoc", "late")!.addressee).toBe("kai")
  expect(fallBack(store, "01JA1Q0000000000000000000Z", "ngoc", "gone")).toBeUndefined()
})
