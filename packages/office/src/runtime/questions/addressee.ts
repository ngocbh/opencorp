/** Who may answer a question: its addressee, a person or a session, named when it is asked. Every path that answers,
 *  stops or discusses a question asks `mayAnswer` first, and the store asks it again as it stores an answer;
 *  `fallBack` hands a question to a person, with a note saying why. A thread's question to its starter goes to the
 *  starter chat (`starterChat`) while one takes it. */
import { type Answerer, LIVE, mayAnswer, type QuestionRecord, type SessionRecord, type Store } from "../store/store.ts"

export { type Answerer, mayAnswer }

/**
 * Hands open question `questionId` to `person`, with `note` saying why, in one transaction: its addressee becomes
 * `person` and no session, and its card shows `note`. Only while it is open and addressed elsewhere: a question
 * already `person`'s, one that closed, or one that is gone is returned as it is (undefined when gone), so a repeat
 * does nothing. `moved` says whether it moved.
 */
export function fallBack(
  store: Store,
  questionId: string,
  person: string,
  note: string,
): { question: QuestionRecord | undefined; moved: boolean } {
  return store.transaction(() => {
    const question = store.getQuestion(questionId)
    if (question === undefined || question.status !== "open" || mayAnswer(question, { person })) {
      return { question, moved: false }
    }
    return { question: store.readdressQuestion(questionId, person, note), moved: true }
  })
}

/**
 * The chat thread `thread` was started from, while it can take a question: its own starter as its row names it (a
 * session of the thread's employee whose run started it), a yian chat, live and not ending. Undefined for a thread
 * with no starter, and for a starter that is gone, ended or ending, an SOP thread, or anyone else's chat.
 */
export function starterChat(store: Store, thread: SessionRecord): SessionRecord | undefined {
  const from = thread.started_from
  if (from === null) return undefined
  const starter = store.getSession(from.session_id)
  if (starter === undefined || starter.person !== thread.person || !starter.run_ids.includes(from.run_id)) return undefined
  if (starter.harness !== "yian" || starter.kind !== "main") return undefined
  return LIVE.includes(starter.status) && starter.status !== "ending" ? starter : undefined
}

/** The note on the card of a question asked of a thread's starter, `starter` (undefined when it is gone), that takes
 *  no question (`starterChat`): it goes to the thread's person at once. */
export function starterTakesNone(starter: SessionRecord | undefined): string {
  if (starter === undefined) return "Asked of the session that started this thread, which is gone."
  const ended = !LIVE.includes(starter.status) || starter.status === "ending"
  if (starter.kind === "sop") {
    const name = starter.name ?? starter.id
    return ended
      ? `Asked of ${name}, the thread that started this one, which has ended.`
      : `Asked of ${name}, the thread that started this one: an SOP thread takes no questions.`
  }
  return ended
    ? "Asked of the chat that started this thread, which has ended."
    : "Asked of the chat that started this thread, which can't take it."
}

/** The note on the card of a question whose starter chat read it and ended its turn without an answer. */
export const STARTER_TURN = "Asked of the chat that started this thread, whose turn ended without an answer."

/** The note on the card of a question whose starter chat ended without an answer. */
export const STARTER_ENDED = "Asked of the chat that started this thread, which ended without an answer."

/** The note on the card of a question asked of person `handle`, who left the company. */
export function personLeft(handle: string): string {
  return `Asked of @${handle}, who left the company.`
}
