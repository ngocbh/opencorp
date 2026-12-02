import type { Person, Question, Session } from "@opencorp/protocol"

/**
 * The session's owner, the one person whose keys its shells take and whose word wins in it: who opened it, else the
 * company's CEO, `ceo`, as the office names them at HEAD (`OfficeState.ceo`); undefined when neither is known.
 */
export function sessionOwner(session: Pick<Session, "opened_by"> | undefined, ceo: string | null | undefined) {
  return session?.opened_by || ceo || undefined
}

/**
 * Who sent a message in a Codex or Claude Code session an employee's chat drives, as the office names its two speakers
 * to the harness: the owner by name, `<Name> (owner)`, and anyone else by handle, `@minh`. A message with no author
 * is the owner's.
 */
export function speakerLabel(author: string | null | undefined, owner: string | undefined, people: readonly Person[]) {
  if (author && author !== owner) return `@${author}`
  if (!owner) return "the owner"
  return `${people.find((p) => p.handle === owner)?.name ?? `@${owner}`} (owner)`
}

/**
 * Whether `person` may act on `question`'s card, as the office decides it: it is addressed to them, and to no session.
 * Unknown (`person` undefined) counts as theirs: the office refuses anyone else, and the card says why.
 */
export function addressedTo(question: Pick<Question, "addressee" | "addressee_session">, person: string | undefined) {
  if (person === undefined) return true
  return (question.addressee_session ?? null) === null && question.addressee === person
}
