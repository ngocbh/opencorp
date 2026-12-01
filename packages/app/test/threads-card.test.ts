import { expect, test } from "bun:test"
import type { Question } from "@opencorp/protocol"
import { answerOf, cardOf } from "../src/threads/card"

const q = (over: Partial<Question> = {}) =>
  ({ id: "Q", session_id: "S", source: "ask_question", status: "open", addressee: "ann", title: null,
     question: "Which db?", options: [], questions: null, answer_schema: [], ...over }) as Question

test("an agent's question: its options to pick, or a typed answer", () => {
  const card = cardOf(q({ options: ["Postgres", "SQLite"] }))!
  expect([card.header, card.question, card.options.map((o) => o.label), card.typed]).toEqual([
    "Question", "Which db?", ["Postgres", "SQLite"], true])
  expect(answerOf(card, { option: 1 })).toEqual({ answer: "SQLite", answer_kind: "option" })
  expect(answerOf(card, { text: "  MySQL " })).toEqual({ answer: "MySQL", answer_kind: "text" })
  // Typed text wins over a pick, as on the TUI's card; nothing picked or typed is no answer.
  expect(answerOf(card, { option: 0, text: "MySQL" })).toEqual({ answer: "MySQL", answer_kind: "text" })
  expect(answerOf(card, { text: "   " })).toBeUndefined()
  expect(cardOf(q({ title: "Database" }))!.header).toBe("Database")
})

test("a flow's ask: a yes or no, a choice from its enum, or typed, by its one answer field", () => {
  const field = (type: string, extra = {}) =>
    q({ source: "ask", answer_schema: [{ name: "answer", type, required: true, enum: null, fields: null, ...extra }] } as any)
  const yes = cardOf(field("bool"))!
  expect([yes.options.map((o) => o.label), yes.typed]).toEqual([["Yes", "No"], false])
  expect(answerOf(yes, { option: 1 })).toEqual({ answer: false, answer_kind: "option" })
  const pick = cardOf(field("str", { enum: ["low", "high"] }))!
  expect([pick.options.map((o) => o.label), pick.typed]).toEqual([["low", "high"], false])
  expect(cardOf(field("int"))!.typed).toBe(true)
  expect(answerOf(cardOf(field("int"))!, { text: "3" })).toEqual({ answer: "3", answer_kind: "text" })
  // A list to pick several from, an object, or several fields: the TUI answers those.
  expect(cardOf(field("list[str]", { enum: ["a", "b"] }))).toBeUndefined()
  expect(cardOf(field("object"))).toBeUndefined()
  expect(
    cardOf(q({ source: "ask", answer_schema: [
      { name: "a", type: "str", required: true, enum: null, fields: null },
      { name: "b", type: "str", required: true, enum: null, fields: null },
    ] })),
  ).toBeUndefined()
})

test("a one-page question card answers as a record by its header; several pages or picks are the TUI's", () => {
  const page = { header: "DB", question: "Which db?", options: [{ label: "Postgres", description: "" }], multi_select: false, secret: false }
  const card = cardOf(q({ questions: [page] }))!
  expect([card.header, card.options.map((o) => o.label), card.typed]).toEqual(["DB", ["Postgres"], true])
  expect(answerOf(card, { option: 0 })).toEqual({ answer: { DB: "Postgres" }, answer_kind: "option" })
  expect(answerOf(card, { text: "MySQL" })).toEqual({ answer: { DB: "MySQL" }, answer_kind: "text" })
  expect(cardOf(q({ questions: [{ ...page, secret: true }] }))!.secret).toBe(true)
  expect(cardOf(q({ questions: [page, { ...page, header: "Cache" }] }))).toBeUndefined()
  expect(cardOf(q({ questions: [{ ...page, multi_select: true }] }))).toBeUndefined()
  // A schema naming the header's choices allows only them, with no typed answer.
  const only = cardOf(q({ questions: [{ ...page, options: [...page.options, { label: "Redis", description: "" }] }],
    answer_schema: [{ name: "DB", type: "str", required: true, enum: ["Postgres"], fields: null }] }))!
  expect([only.options.map((o) => o.label), only.typed]).toEqual([["Postgres"], false])
})

test("an approval or a Codex card is the TUI's to answer", () => {
  expect(cardOf(q({ source: "approval", options: ["Yes", "No"] }))).toBeUndefined()
  expect(cardOf(q({ source: "harness", options: ["Approve"] }))).toBeUndefined()
})
