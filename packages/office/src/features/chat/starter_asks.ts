/** A thread's question to its starter chat (`ask_question` with `to: "starter"`) as the chat hears it: the one message
 *  the chat's run gets of it (`askMessage`), and the delivery that sends it (`StarterAsks`). */
import { groupToolName } from "../../company/naming.ts"
import { starterChat } from "../../runtime/questions/addressee.ts"
import { HarnessError } from "../../runtime/sessions/state.ts"
import type { QuestionRecord, SessionRecord, Store } from "../../runtime/store/store.ts"
import type { DeliveryBy } from "../../runtime/worker/job.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import { fenced } from "../../util/lines.ts"
import { jsonLine } from "../../util/redact.ts"
import { startedHere } from "./sop_end.ts"

/** The name a chat's model calls the company group's `answer_question` by. */
export const ANSWER_QUESTION_CALL = groupToolName("company", "answer_question")

/** The key question `questionId` is sent to its starter under: the starter's run takes it once, however often it is
 *  sent. */
export function askKey(questionId: string): string {
  return `ask:${questionId}`
}

/** Who sends thread `thread`'s `question` to its starter: the run that asked, by the thread's name. Read from the rows
 *  alone, so every send of it is the same send. */
export function askAuthor(thread: SessionRecord, question: QuestionRecord): DeliveryBy {
  return { kind: "run", name: thread.name ?? thread.id, run: question.run_id }
}

/** The message thread `thread`'s starter chat gets of `question`: which thread asks, who started it there when that
 *  isn't the chat's approver (`startedHere`), the question, fenced, and its choices, as JSON, so no word of them reads
 *  as the office's, and how to answer. Read from the rows alone, so every send of it is the same send; one the run has
 *  in an older office's words counts as sent (its key, `askKey`). */
export function askMessage(thread: SessionRecord, question: QuestionRecord): string {
  const choices =
    question.options.length === 0
      ? ""
      : `\n\nThe choices it offers (you may answer otherwise): ${jsonLine(question.options)}`
  return (
    `The SOP thread ${thread.name ?? thread.id} (${thread.id}), ${startedHere(thread)}, asks you (question ` +
    `${question.id}):\n\n${fenced(question.question)}${choices}\n\n` +
    `Answer it in this turn with ${ANSWER_QUESTION_CALL}, question_id "${question.id}". If this turn ends ` +
    "without an answer, the question goes to the thread's person."
  )
}

/** What the delivery of the questions to starters uses. */
export interface AsksHost {
  readonly store: Store
  /** Sends `text` to session `starterId`'s message inbox under `signed.key`, signed `signed.by`: true once its run has
   *  it, false when the session has no message inbox. Throws `HarnessError` when it can't take it now. */
  takeAsk(starterId: string, text: string, signed: { key: string; by: DeliveryBy }): Promise<boolean>
  /** Session `starterId`'s run has a question it was asked now: whether a turn left it unanswered is checked again. */
  delivered(starterId: string): void
  log(line: string): void
}

/**
 * Sends each question a thread asked its starter chat to that chat, and only there: one message keyed
 * `ask:<question id>` to the chat's message inbox, while the question is open and addressed to the chat, and the chat
 * lives (`starterChat`). Its row's `delivered_at` is set once the chat's run has it. One the chat can't take now (the
 * office stops, say) is owed: it goes when the chat is live again, or at the next restore; the key keeps it one message.
 */
export class StarterAsks {
  readonly #host: AsksHost
  /** The questions being sent now: a second send waits for the next chance. */
  readonly #sending = new Set<string>()

  constructor(host: AsksHost) {
    this.#host = host
  }

  /** Sends the questions owed to session `starterId`, or to every starter when none is named. Never rejects. */
  async deliver(starterId?: string): Promise<void> {
    let owed: QuestionRecord[]
    try {
      owed = this.#host.store.questionsOwed(starterId)
    } catch (error) {
      this.#host.log(`the questions owed to starters can't be read (${errorName(error)})`)
      return
    }
    await Promise.all(owed.map((question) => this.#send(question)))
  }

  /** Sends `question`, if it is owed. Never rejects. */
  deliverQuestion(question: QuestionRecord): Promise<void> {
    return this.#send(question)
  }

  /** Sends `given`, as it stands now, if it is owed, to the chat it is addressed to while that chat is still its
   *  thread's live starter; marks it delivered once the chat's run has it. Never rejects: a failure is logged by its
   *  type, and the question stays owed. */
  async #send(given: QuestionRecord): Promise<void> {
    if (this.#sending.has(given.id)) return
    this.#sending.add(given.id)
    try {
      const { store } = this.#host
      // As it stands now: an event's copy may be older.
      const question = store.getQuestion(given.id)
      if (question === undefined || question.status !== "open" || question.asked_to !== "starter") return
      if (question.addressee_session === null || question.delivered_at !== null) return
      const thread = store.getSession(question.session_id)
      if (thread === undefined) return
      const starter = starterChat(store, thread)
      if (starter === undefined || starter.id !== question.addressee_session) return
      const signed = { key: askKey(question.id), by: askAuthor(thread, question) }
      if (!(await this.#host.takeAsk(starter.id, askMessage(thread, question), signed))) return
      if (store.markQuestionDelivered(question.id)) this.#host.delivered(starter.id)
    } catch (error) {
      // It can't be taken now: it goes when its starter is live again.
      if (!(error instanceof HarnessError)) {
        this.#host.log(`question ${given.id} can't be sent to its starter (${errorName(error)})`)
      }
    } finally {
      this.#sending.delete(given.id)
    }
  }
}
