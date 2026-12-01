/** Who may answer a question: its addressee, a person or a session, named when it is asked. Every path that answers,
 *  stops or discusses a question asks `mayAnswer` first; `fallBack` hands a question to a person. */
import type { QuestionRecord, Store } from "../store/store.ts"

/** Who acts on a question: a person, by handle, or a session (a thread that answers for itself), by id. */
export type Answerer = { readonly person: string } | { readonly session: string }

/**
 * Whether `by` may answer `question`, chat about it, send it back or stop it. A person may only when it is addressed to
 * them and to no session; a session only when it is the question's `addressee_session`. Nobody else may, the asking
 * session and its employee included.
 */
export function mayAnswer(question: Pick<QuestionRecord, "addressee" | "addressee_session">, by: Answerer): boolean {
  if ("person" in by) return question.addressee_session === null && question.addressee === by.person
  return question.addressee_session !== null && question.addressee_session === by.session
}

/**
 * Hands open question `questionId` to `person`, with `note` saying why, in one transaction: its addressee becomes
 * `person` and no session, and its card shows `note`. Only while it is open and addressed elsewhere: a question
 * already `person`'s, one that closed, or one that is gone is returned as it is (undefined when gone), so a repeat
 * does nothing.
 */
export function fallBack(store: Store, questionId: string, person: string, note: string): QuestionRecord | undefined {
  return store.transaction(() => {
    const question = store.getQuestion(questionId)
    if (question === undefined || question.status !== "open") return question
    if (mayAnswer(question, { person })) return question
    return store.readdressQuestion(questionId, person, note)
  })
}
