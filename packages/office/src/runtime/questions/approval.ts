/** Approval cards: an agent's call held, by its yian call id, until the session's approver picks Yes, Yes and
 *  don't ask again, Yes and always where they may keep it, or types what to do instead. Nothing here waits: yian holds
 *  the call, and the session's gate releases it on a Yes or completes it with any other answer. A host card
 *  (`hostCard`) holds no call: connections to its host wait for it, and its answer lasts for the session
 *  (`hostState`). */
import {
  APPROVAL_NO, APPROVAL_YES, type Approval, approvalAlwaysOption, approvalSessionOption, Question, now, validationMessage,
} from "@opencorp/protocol"
import { newId, type QuestionRecord, type SessionRecord } from "../store/store.ts"
import { jsonLine, strip } from "../../util/redact.ts"
import { shownAction } from "../../util/show.ts"
import type { OnQuestion } from "./ask.ts"
import { INTERRUPTED } from "./format.ts"

// The protocol's labels, which the office's clients pick by.
export const YES = APPROVAL_YES
export const sessionOption = approvalSessionOption
export const alwaysOption = approvalAlwaysOption
/** The typed row's label: a typed answer is No, and its text reaches the agent. */
export const NO_TYPED = "No, and tell the agent what to do instead"

/** "Always" as a card stored before the label named its agent offered it: still read as "always", which its host
 *  then keeps only as it keeps any other. */
const UNNAMED_ALWAYS = (rules: readonly string[]) => `Yes, and always allow: ${rules.join(", ")}`

/** What a held call completed on a Yes returns: a Yes releases its call, so a completed one never ran. */
const NOT_RELEASED = "Not run: its approval didn't reach the held call."

/** Where a host stands in a chat, by its newest card there: nobody was asked, its card is open, or a person allowed or
 *  refused it. */
export type HostState =
  | { readonly kind: "unasked" }
  | { readonly kind: "open"; readonly card: QuestionRecord }
  | { readonly kind: "allowed" | "refused" }

/** What `newest`, a host's newest card in its chat (undefined for none), says of it. Only a person's answer lasts: after
 *  an interrupt, a card that went stale or the office's own No, the host is asked about again. */
export function hostState(newest: QuestionRecord | undefined): HostState {
  if (newest === undefined || newest.status === "stale") return { kind: "unasked" }
  if (newest.status === "open") return { kind: "open", card: newest }
  const { answer } = readAnswer(newest)
  if (answer === "interrupted" || newest.answered_by === null) return { kind: "unasked" }
  return { kind: answer === "no" ? "refused" : "allowed" }
}

/** The card that asks `addressee` whether the commands of `session`'s employee may reach public name `host`, for run
 *  `runId`; with `always`, that person may keep it in the employee's list. With `claude`, the employee uses Claude Code,
 *  whose own proxy connects an allowed name whatever it resolves to, so the card says so. */
export function hostCard(
  session: SessionRecord,
  runId: string,
  host: string,
  { always, claude, addressee }: { always: boolean; claude: boolean; addressee: string },
): QuestionRecord {
  const t = now()
  const rules = [host]
  return Question.parse({
    id: newId(),
    session_id: session.id,
    run_id: runId,
    node_id: null,
    call_id: null,
    source: "approval",
    asker: session.person,
    addressee,
    work_item_id: session.work_item_id,
    title: `@${session.person} wants to reach a host`,
    question: shownAction(host),
    options: [sessionOption(rules), ...(always ? [alwaysOption(rules, session.person)] : []), APPROVAL_NO],
    approval: {
      kind: "host",
      tool: "network",
      action: host,
      reason:
        `it isn't in network.hosts for @${session.person}. Allowing it opens every port, and commands can send it ` +
        "anything they can read." +
        (claude
          ? ` @${session.person}'s Claude Code also connects if the name resolves to a private address on your network.`
          : ""),
      rules,
    },
    status: "open",
    created_at: t,
    updated_at: t,
  })
}

/** The card a call is held on: the protocol's `Approval`, with its rules read-only. */
export type HeldCard = Omit<Approval, "rules"> & { readonly rules?: readonly string[] }

export type ApprovalAnswer =
  | { readonly answer: "yes" | "session" | "always" }
  | { readonly answer: "no"; readonly say: string }
  | { readonly answer: "interrupted" }

/** A card's options: Yes; with rules to add, "don't ask again this session" for them; and "always" for them, kept in
 *  agent `always`'s rules file, where the host keeps them there for the card's approver (null: not offered). */
export function approvalOptions(rules: readonly string[], always: string | null): string[] {
  if (rules.length === 0) return [YES]
  return always === null ? [YES, sessionOption(rules)] : [YES, sessionOption(rules), alwaysOption(rules, always)]
}

/** What an answered card says. An option is read against the card's own rules and agent (its asker), so only the
 *  exact Yes labels are a yes, a stored card's unnamed "always" among them, and "don't ask again" or "always" only when
 *  the card offers it; any other answer is No, with the approver's words, trimmed, when they typed some. */
export function readAnswer(question: QuestionRecord): ApprovalAnswer {
  const { answer, answer_kind: kind } = question
  if (kind === "interrupted") return { answer: "interrupted" }
  if (kind === "option" && typeof answer === "string") {
    const rules = question.approval?.rules ?? []
    if (answer === YES) return { answer: "yes" }
    // Every answer is checked against the card's options as it is stored, but not on every path that stores one.
    const offered = rules.length > 0 && question.options.includes(answer)
    if (offered && answer === sessionOption(rules)) return { answer: "session" }
    const always = [alwaysOption(rules, question.asker), UNNAMED_ALWAYS(rules)]
    if (offered && always.includes(answer)) return { answer: "always" }
  }
  return { answer: "no", say: kind === "text" && typeof answer === "string" ? strip(answer) : "" }
}

/** What the office answers open `card` with, as no one's answer, when its session is switched to `dontAsk`. */
export function nowDontAsk(card: QuestionRecord): string {
  return `this session is now in dontAsk mode, which doesn't ask: ${card.approval?.reason ?? ""}`
}

/** What a held call completed with its card's answer returns, after the gate's "Not run:": the office's own refusal
 *  (`nowDontAsk`, or the gate's), the approver's No, naming who answered, or an interrupt. An approver's words are a
 *  JSON string, so none reads as the office's or as another answer. A Yes releases the call instead; one completed
 *  never ran. Never runs anything. */
export function approvalResult(question: QuestionRecord): string {
  const read = readAnswer(question)
  if (read.answer === "interrupted") return INTERRUPTED
  if (read.answer === "no") {
    const { answer, answered_by } = question
    // Only the office's own answers name no one.
    if (answered_by === null && answer === nowDontAsk(question)) return `Not run: ${answer}.`
    // The gate's refusal (`cardDenied`), as the office answers a Yes that the rules outrank.
    if (answered_by === null && String(answer).startsWith("Not run: ")) return String(answer)
    const no = `Not run: ${answered_by ? `@${answered_by}` : "the user"} said no`
    return read.say === "" ? `${no}.` : `${no}: ${jsonLine(read.say)}`
  }
  return NOT_RELEASED
}

/** A `hold` for `session`'s run `runId`: stores the card, addressed to `addressee` (the session's approver), through
 *  `onQuestion` (one per call id) and returns it as stored. A card that doesn't make a valid question throws a
 *  `TypeError` naming only the bad fields, and one nobody may answer (`addressee` null) throws an `Error`. `always`
 *  says whether the host keeps always-rules in the session's agent's file for that approver, which the card then
 *  offers. */
export function holdApproval(
  session: SessionRecord,
  runId: string,
  onQuestion: OnQuestion,
  { always, addressee }: { always: boolean; addressee: string | null },
): (card: HeldCard, callId: string) => QuestionRecord {
  return (card, callId) => {
    if (addressee === null) throw new Error("nobody may approve this session's calls")
    const t = now()
    const what =
      card.kind === "tool" ? "call a tool" : card.kind === "input" ? "type into a running command" : "run a command"
    const data = {
      id: newId(),
      session_id: session.id,
      run_id: runId,
      node_id: null,
      call_id: callId,
      source: "approval",
      asker: session.person,
      addressee,
      work_item_id: session.work_item_id,
      title: `@${session.person} wants to ${what}`,
      // What the approver reads is what runs: odd characters escaped, a script numbered.
      question: typeof card.action === "string" ? shownAction(card.action) : "",
      options: approvalOptions(Array.isArray(card.rules) ? card.rules : [], always ? session.person : null),
      approval: card,
      status: "open",
      created_at: t,
      updated_at: t,
    }
    const parsed = Question.safeParse(data)
    // Only validationMessage's text leaves: the ZodError and its issues can quote the card's values.
    if (!parsed.success) throw new TypeError(validationMessage(Question, parsed.error, data))
    return onQuestion(parsed.data)
  }
}
