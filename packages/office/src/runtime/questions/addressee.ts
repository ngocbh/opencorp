/** Who may answer a question: its addressee, a person or a session, named when it is asked. Every path that answers,
 *  stops or discusses a question asks `mayAnswer` first, and the store asks it again as it stores an answer;
 *  `fallBack` hands a question to a person. */
import { type Answerer, mayAnswer, type QuestionRecord, type Store } from "../store/store.ts"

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
