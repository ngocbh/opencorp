// A question card HQ answers on a thread's page: one page, picked or typed, as the TUI's card answers it.
import type { AnswerField, AnswerRequest, Question } from "@opencorp/protocol"

/** One choice on a card; `value` is what the answer carries when it is picked. */
export type CardOption = { label: string; description: string; value: unknown }

/** What a card asks: its options, whether a typed answer is taken (and is a secret to mask), and the header its answer
 *  is a record under (null: the answer is the value itself). */
export type Card = {
  header: string
  question: string
  options: CardOption[]
  typed: boolean
  secret: boolean
  record: string | null
}

// Types a flow's answer field takes as text; the office converts the text to the type.
const TYPED = new Set<AnswerField["type"]>(["str", "int", "float", "date", "datetime"])

const choice = (label: string): CardOption => ({ label, description: "", value: label })

/** The card a flow's `ask` shows for its one `answer` field, or undefined when HQ can't show it. */
function fieldCard(q: Question, f: AnswerField): Card | undefined {
  const card = { header: q.title ?? "Question", question: q.question, options: [], typed: false, secret: false, record: null }
  if (f.type === "bool")
    return {
      ...card,
      options: [
        { label: "Yes", description: "", value: true },
        { label: "No", description: "", value: false },
      ],
    }
  if (f.type === "str" && f.enum) return { ...card, options: f.enum.map(choice) }
  if (TYPED.has(f.type) && !f.enum) return { ...card, typed: true }
  return undefined
}

/**
 * How HQ shows `q` to answer it, or undefined when it can't, so its addressee answers it in the TUI: an approval or a
 * Codex card (the TUI shows the whole call), a card of several pages or several picks, and a flow's question with
 * several fields or one HQ can't type.
 */
export function cardOf(q: Question): Card | undefined {
  if (q.source === "approval" || q.source === "harness") return undefined
  const schema = q.answer_schema ?? []
  if (q.questions?.length) {
    if (q.questions.length > 1) return undefined
    const page = q.questions[0]!
    if (page.multi_select) return undefined
    const only = schema.find((f) => f.name === page.header && f.enum)?.enum
    return {
      header: page.header,
      question: page.question,
      options: page.options
        .filter((o) => !only || only.includes(o.label))
        .map((o) => ({ label: o.label, description: o.description ?? "", value: o.label })),
      typed: !only,
      secret: page.secret === true,
      record: page.header,
    }
  }
  if (q.source === "ask" && schema.length)
    return schema.length === 1 && schema[0]!.name === "answer" ? fieldCard(q, schema[0]!) : undefined
  return {
    header: q.title ?? "Question",
    question: q.question,
    options: (q.options ?? []).map(choice),
    typed: true,
    secret: false,
    record: null,
  }
}

/** The answer to `card` from its typed `text` (which wins, as on the TUI's card) or its picked `option`; undefined
 *  while neither gives one. */
export function answerOf(card: Card, given: { option?: number; text?: string }): AnswerRequest | undefined {
  const text = card.typed ? (given.text ?? "").trim() : ""
  const picked = given.option === undefined ? undefined : card.options[given.option]
  if (!text && !picked) return undefined
  const value = text || picked!.value
  return { answer: card.record === null ? value : { [card.record]: value }, answer_kind: text ? "text" : "option" }
}
