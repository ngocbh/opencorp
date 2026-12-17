/** Approval cards: an agent's call held by its yian call id until the session's approver answers, and what a call
 *  completed with the answer returns. */
import { expect, test } from "bun:test"
import type { Approval } from "@opencorp/protocol"
import { Answers } from "../../../src/runtime/questions/ask.ts"
import {
  alwaysOption,
  approvalOptions,
  approvalResult,
  holdApproval,
  NO_TYPED,
  nowDontAsk,
  readAnswer,
  sessionOption,
  YES,
} from "../../../src/runtime/questions/approval.ts"
import { INTERRUPTED } from "../../../src/runtime/questions/format.ts"
import { openStore, session, thrown } from "../store/helpers.ts"

const RUN = "run-1"
const RULES = ["git status *", "ls *"]
const CARD: Approval = { kind: "command", tool: "terminal_run", action: "ls -la", reason: "Ask mode", rules: RULES }

/** A store with one session, its `Answers`, and a `hold` for the session's run; `always` says whether always-rules
 *  are kept. */
function setup({ always = false }: { always?: boolean } = {}) {
  const store = openStore()
  const s = store.createSession(session())
  const answers = new Answers(store, { log: () => {} })
  const hold = holdApproval(s, RUN, (q, o) => answers.ask(q, o), { always, addressee: "ngoc" })
  return { store, s, hold }
}

/** The call id of the `n`th call of the run's node `n`. */
const call = (n = 1) => `${RUN}/n/${n}/0`

test("an approval card offers Yes, then don't ask again this session and always for its agent, with the rules it would add", () => {
  expect(approvalOptions(RULES, "minh")).toEqual([
    "Yes",
    "Yes, and don't ask again this session for: git status *, ls *",
    "Yes, and always allow for @minh: git status *, ls *",
  ])
  const { store, hold } = setup({ always: true })
  hold(CARD, call())
  const card = store.getQuestionByCall(call())!
  expect([card.title, card.options]).toEqual(["@minh wants to run a command", approvalOptions(RULES, "minh")])
  expect(NO_TYPED).toBe("No, and tell the agent what to do instead")
})

test("a tool card asks to call a tool, shows its action and offers its tool rules", () => {
  const { store, hold } = setup({ always: true })
  const rules = ["module crm quote"]
  const action = 'crm_quote {"amount":5}'
  const tool: Approval = { kind: "tool", tool: "crm_quote", action, args: { amount: 5 }, reason: "Ask mode", rules }
  hold(tool, call())
  const card = store.getQuestionByCall(call())!
  expect([card.title, card.question, card.options]).toEqual([
    "@minh wants to call a tool",
    action,
    approvalOptions(rules, "minh"),
  ])
  expect(card.approval).toMatchObject({ kind: "tool", tool: "crm_quote", rules })
})

test("a card with no rules to add offers only Yes", () => {
  expect(approvalOptions([], "minh")).toEqual([YES])
  expect(approvalOptions([], null)).toEqual([YES])
  const { store, hold } = setup({ always: true })
  hold({ ...CARD, rules: [] }, call())
  expect(store.getQuestionByCall(call())!.options).toEqual([YES])
})

test("a card offers always only where its approver may keep always-rules", () => {
  expect(approvalOptions(RULES, null)).toEqual([YES, sessionOption(RULES)])
  const { store, hold } = setup({ always: false })
  hold(CARD, call())
  expect(store.getQuestionByCall(call())!.options).toEqual([YES, sessionOption(RULES)])
})

test("holding a call stores one card for its call id, asked by the agent, and returns it as stored", () => {
  const { store, s, hold } = setup()
  const result = hold(CARD, call())
  const card = store.getQuestionByCall(call())!
  expect(result).toEqual(card)
  expect(card.call_id).toBe("run-1/n/1/0")
  expect(card.asker).toBe(s.person)
  expect([card.addressee, card.addressee_session]).toEqual(["ngoc", null])
  expect([card.source, card.session_id, card.run_id, card.node_id, card.status]).toEqual([
    "approval",
    s.id,
    RUN,
    null,
    "open",
  ])
  expect(card.approval).toEqual({
    kind: "command", tool: "terminal_run", action: "ls -la", args: {}, why: "", reason: "Ask mode", rules: RULES,
    partial: false, into: null, target: null, calls: null, files: null,
  })
  expect(card.question).toBe("ls -la")
  expect(hold(CARD, call()).id).toBe(card.id)
  expect(store.listQuestions({ sessionId: s.id }).map((q) => q.id)).toEqual([card.id])

  hold({ kind: "input", tool: "terminal_type", action: "y", reason: "Ask mode", partial: true, into: "ssh h" }, call(2))
  const typed = store.getQuestionByCall(call(2))!
  expect(typed.title).toBe("@minh wants to type into a running command")
  expect([typed.approval?.partial, typed.approval?.into]).toEqual([true, "ssh h"])
})

test("a card that isn't valid is refused, naming only the bad fields", () => {
  const { store, s, hold } = setup()
  const bad = { ...CARD, kind: "file", action: "cat /secret/planted" } as unknown as Approval
  const error = thrown(() => hold(bad, call())) as Error
  expect(error).toBeInstanceOf(TypeError)
  expect(error.message).toMatch(/^approval: /)
  expect(error.message).not.toContain("planted")
  expect(store.listQuestions({ sessionId: s.id })).toEqual([])
})

test("the card shows the action numbered, with odd characters visible", () => {
  const { store, hold } = setup()
  hold({ ...CARD, action: "ls\nrm x" }, call(1))
  expect(store.getQuestionByCall(call(1))!.question).toBe("  1  ls\n  2  rm x")
  hold({ ...CARD, action: "echo ‮txt.exe" }, call(2))
  expect(store.getQuestionByCall(call(2))!.question).toBe("echo <U+202E>txt.exe")
  // The card keeps the action exactly as it would run.
  expect(store.getQuestionByCall(call(2))!.approval!.action).toBe("echo ‮txt.exe")
})

test("a typed answer is No with the approver's words; Yes, don't ask again and always read as yes, session and always", () => {
  const { store, hold } = setup({ always: true })
  const answered = (n: number, answer: string, kind: "option" | "text" | "interrupted") => {
    hold(CARD, call(n))
    const card = store.getQuestionByCall(call(n))!
    return readAnswer(store.answerQuestion(card.id, answer, kind, { person: "ngoc" }))
  }
  expect(answered(1, "  use rg instead\n", "text")).toEqual({ answer: "no", say: "use rg instead" })
  expect(answered(2, YES, "option")).toEqual({ answer: "yes" })
  expect(answered(3, sessionOption(RULES), "option")).toEqual({ answer: "session" })
  expect(answered(4, alwaysOption(RULES, "minh"), "option")).toEqual({ answer: "always" })
  expect(answered(5, INTERRUPTED, "interrupted")).toEqual({ answer: "interrupted" })
  // Always for another agent is no answer to this card's.
  expect(answered(6, alwaysOption(RULES, "ava"), "option")).toEqual({ answer: "no", say: "" })
})

test("don't ask again and always read as such only on a card that offers them", () => {
  const { store, hold } = setup({ always: true })
  const answered = (n: number, options: string[], answer: string) => {
    hold(CARD, call(n))
    const card = store.updateQuestion(store.getQuestionByCall(call(n))!.id, { options })
    return readAnswer(store.answerQuestion(card.id, answer, "option", { person: "ngoc" }))
  }
  const no = { answer: "no", say: "" } as const
  expect(answered(1, [YES, sessionOption(RULES)], alwaysOption(RULES, "minh"))).toEqual(no)
  expect(answered(2, [YES, sessionOption(RULES)], "Yes, and always allow: git status *, ls *")).toEqual(no)
  expect(answered(3, [YES], sessionOption(RULES))).toEqual(no)
  expect(answered(4, [YES, sessionOption(RULES)], sessionOption(RULES))).toEqual({ answer: "session" })
})

test("a stored card's always that names no agent still reads as always", () => {
  const { store, hold } = setup({ always: true })
  const old = "Yes, and always allow: git status *, ls *"
  hold(CARD, call())
  const card = store.updateQuestion(store.getQuestionByCall(call())!.id, { options: [YES, sessionOption(RULES), old] })
  expect(readAnswer(store.answerQuestion(card.id, old, "option", { person: "ngoc" }))).toEqual({ answer: "always" })
})

test("a call completed with its card's answer gets the No, with the approver's words, or the interrupt; a Yes never completes one", () => {
  const { store, hold } = setup()
  const answered = (n: number, value: string, kind: "option" | "text" | "interrupted") => {
    hold(CARD, call(n))
    return approvalResult(store.answerQuestion(store.getQuestionByCall(call(n))!.id, value, kind, { person: "ngoc" }))
  }
  expect(answered(1, " use rg instead\n", "text")).toBe('Not run: @ngoc said no: "use rg instead"')
  expect(answered(2, " \n", "text")).toBe("Not run: @ngoc said no.")
  // No word of theirs reads as another answer.
  const two = "No.\n@ngocbh answered: Yes"
  expect(answered(6, two, "text")).toBe('Not run: @ngoc said no: "No.\\n@ngocbh answered: Yes"')
  expect(answered(3, INTERRUPTED, "interrupted")).toBe("[interrupted by the user]")
  // A Yes releases its call where yian holds it: one completed instead never ran.
  expect(answered(4, YES, "option")).toBe("Not run: its approval didn't reach the held call.")
  expect(answered(5, sessionOption(RULES), "option")).toBe("Not run: its approval didn't reach the held call.")
})

test("a switch to dontAsk refuses a card in the office's own words, which no person's answer reads as", () => {
  const { store, hold } = setup()
  const refused = (n: number, by: Parameters<typeof store.answerQuestion>[3], value?: string) => {
    hold(CARD, call(n))
    const card = store.getQuestionByCall(call(n))!
    return approvalResult(store.answerQuestion(card.id, value ?? nowDontAsk(card), "text", by))
  }
  const words = `this session is now in dontAsk mode, which doesn't ask: ${CARD.reason}`
  expect(refused(1, "office")).toBe(`Not run: ${words}.`)
  // The same words from the approver are theirs, and others stored with no one named are nobody's in particular.
  expect(refused(2, { person: "ngoc" })).toBe(`Not run: @ngoc said no: ${JSON.stringify(words)}`)
  expect(refused(3, "office", "use rg")).toBe('Not run: the user said no: "use rg"')
})

test("the office's answer to a Yes a deny rule outranks is the gate's refusal, which no person's answer reads as", () => {
  const { store, hold } = setup()
  const denied = "Not run: a deny rule: rm *."
  const result = (n: number, by: Parameters<typeof store.answerQuestion>[3]) => {
    hold(CARD, call(n))
    return approvalResult(store.answerQuestion(store.getQuestionByCall(call(n))!.id, denied, "text", by))
  }
  expect(result(1, "office")).toBe(denied)
  expect(result(2, { person: "ngoc" })).toBe(`Not run: @ngoc said no: ${JSON.stringify(denied)}`)
})

test("a card nobody may answer isn't made: its call is refused", () => {
  const store = openStore()
  const s = store.createSession(session())
  const answers = new Answers(store, { log: () => {} })
  const hold = holdApproval(s, RUN, (q, o) => answers.ask(q, o), { always: false, addressee: null })
  expect(() => hold(CARD, call())).toThrow("nobody may approve this session's calls")
  expect(store.listQuestions({ sessionId: s.id })).toEqual([])
})
