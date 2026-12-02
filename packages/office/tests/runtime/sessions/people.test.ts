/** A session's people: its opener and the employee's approver, the CEO; who may dismiss a thread's result. */
import { expect, test } from "bun:test"
import {
  actsFor,
  checkDismiss,
  checkPeople,
  dismissersAt,
  isThread,
  peopleAt,
  peopleOf,
} from "../../../src/runtime/sessions/people.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { makeCompany } from "../../company/helpers.ts"
import { openStore, session } from "../store/helpers.ts"

/** A git whose every commit pins the base company, whose CEO is @ngocbh. */
function companyGit() {
  const root = makeCompany()
  return { pin: async () => root }
}

/** The status, code and message `act` was refused with, or "ok". */
function refusal(act: () => void): string {
  try {
    act()
    return "ok"
  } catch (error) {
    return refused(error)
  }
}

/** `error`'s status, code and message, a `HarnessError`'s. */
function refused(error: unknown): string {
  expect(error).toBeInstanceOf(HarnessError)
  const { status, code, message } = error as HarnessError
  return `${status} ${code}: ${message}`
}

test("a chat's people are its opener and the CEO, each once, and nobody's when neither is known", () => {
  const chat = (opened_by: string | null) => ({ kind: "main" as const, opened_by })
  expect(peopleOf(chat("lan"), "ngocbh")).toEqual(["lan", "ngocbh"])
  expect(peopleOf(chat("ngocbh"), "ngocbh")).toEqual(["ngocbh"])
  expect(peopleOf(chat(null), "ngocbh")).toEqual(["ngocbh"])
  expect(peopleOf(chat("lan"), null)).toEqual(["lan"])
  expect(peopleOf(chat(null), null)).toEqual([])
})

test("a thread's people are its person alone", () => {
  expect(peopleOf({ kind: "sop", opened_by: "lan" }, "ngocbh")).toEqual(["lan"])
  expect(peopleOf({ kind: "ask", opened_by: null }, "ngocbh")).toEqual(["ngocbh"])
})

test("the CEO among a session's people is read at its pinned commit", async () => {
  expect(await peopleAt(companyGit(), session({ opened_by: "lan" }))).toEqual(["lan", "ngocbh"])
})

test("an instrument's people are those of the chat or thread it works for", () => {
  const store = openStore()
  const chat = store.createSession(session({ opened_by: "lan" }))
  const codex = store.createSession(session({ harness: "codex", kind: "instrument", instrument_of: chat.id }))
  expect(actsFor(store, codex).id).toBe(chat.id)
  expect(actsFor(store, chat).id).toBe(chat.id)
  // Its chat gone: itself.
  const orphan = session({ kind: "instrument", instrument_of: "01K6A0000000000000000000ZZ" })
  expect(actsFor(store, orphan).id).toBe(orphan.id)
})

test("anyone but a session's people is refused: not_your_chat on a chat, forbidden on a thread", () => {
  const people = ["lan", "ngocbh"]
  expect(refusal(() => checkPeople({ kind: "main" }, people, "lan", "end"))).toBe("ok")
  expect(refusal(() => checkPeople({ kind: "main" }, people, "minh", "end"))).toBe(
    "403 not_your_chat: only @lan or @ngocbh may end this chat",
  )
  expect(refusal(() => checkPeople({ kind: "side" }, ["lan"], "minh", "press Esc on"))).toBe(
    "403 not_your_chat: only @lan may press Esc on this chat",
  )
  expect(refusal(() => checkPeople({ kind: "sop" }, people, "minh", "stop"))).toBe(
    "403 forbidden: only @lan or @ngocbh may stop this thread",
  )
  expect(refusal(() => checkPeople({ kind: "main" }, [], "lan", "end"))).toBe("403 not_your_chat: nobody may end this chat")
  expect([isThread({ kind: "sop" }), isThread({ kind: "ask" }), isThread({ kind: "main" })]).toEqual([true, true, false])
})

test("a thread's result is dismissed by its people and those of the chat it was started from", async () => {
  const store = openStore()
  const git = companyGit()
  const chat = store.createSession(session({ opened_by: "ann" }))
  const from = { session_id: chat.id, run_id: "run-1", node_id: null, trusted: false }
  const thread = store.createSopThread(
    session({ kind: "sop", sop: { name: "triage", inputs: {} }, opened_by: "lan", started_from: from }),
  )
  const people = await dismissersAt(git, store, thread)
  expect(people).toEqual(["lan", "ann", "ngocbh"])
  expect(refusal(() => checkDismiss(store, thread, people, "ann"))).toBe("ok")
  expect(refusal(() => checkDismiss(store, thread, people, "minh"))).toBe(
    "403 not_your_chat: only @lan or @ann or @ngocbh may dismiss its result",
  )
  // One started on the home screen has only its own people, and refuses as a thread does.
  const home = store.createSopThread(session({ kind: "sop", sop: { name: "triage", inputs: {} }, opened_by: "lan" }))
  const own = await dismissersAt(git, store, home)
  expect(own).toEqual(["lan"])
  expect(refusal(() => checkDismiss(store, home, own, "ann"))).toBe("403 forbidden: only @lan may dismiss its result")
})
