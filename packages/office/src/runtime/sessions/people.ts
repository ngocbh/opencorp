/** A session's people: the persons who, beside its agent, press Esc on it, cancel its background calls, end it, start
 *  SOP threads from it and dismiss the threads started there. Everyone else is refused. */
import type { CompanySnapshots } from "../../company/snapshot.ts"
import type { SessionRecord, Store } from "../store/store.ts"
import { HarnessError } from "./state.ts"

/** What reads the company at HEAD: the office's snapshots, each commit read once. */
export type AtHead = Pick<CompanySnapshots, "head">

/** The kinds of session that are threads, not chats: an SOP thread and an ask thread. */
const THREADS: ReadonlySet<string> = new Set(["sop", "ask"])

/** Whether `session` is an SOP or ask thread rather than a chat. */
export function isThread(session: Pick<SessionRecord, "kind">): boolean {
  return THREADS.has(session.kind)
}

/** The session whose people act on `session`: the chat or thread whose Codex or Claude Code instrument it is, since
 *  it does that session's work, else `session` itself (and itself when that session is gone). */
export function actsFor(store: Pick<Store, "getSession">, session: SessionRecord): SessionRecord {
  if (session.instrument_of === null) return session
  return store.getSession(session.instrument_of) ?? session
}

/**
 * `session`'s people, each once: its opener (a thread's person), and the employee's approver, who answers for every
 * session nobody opened (`approverOf` with no opener): the company's CEO, `ceo`, as HEAD names it now, as sign-in reads
 * it, never a session's commit, so a replaced CEO has no say. So the CEO may stop any of an employee's SOP and ask
 * threads.
 */
export function peopleOf(session: Pick<SessionRecord, "opened_by">, ceo: string | null): string[] {
  return [...new Set([session.opened_by, ceo].filter((handle) => handle !== null))]
}

/** The company's CEO at HEAD, who has the employee's approver's authority now; null when HEAD names none. */
export async function ceoAtHead(head: AtHead): Promise<string | null> {
  return (await head.head())?.company?.ceo ?? null
}

/** `peopleOf` `session`, the CEO read at HEAD (`ceoAtHead`). */
export async function peopleAt(head: AtHead, session: Pick<SessionRecord, "opened_by">): Promise<string[]> {
  return peopleOf(session, await ceoAtHead(head))
}

/** `@a or @b`, for a refusal's message; `nobody` for none. */
function named(people: readonly string[]): string {
  return people.length === 0 ? "nobody" : `only ${people.map((handle) => `@${handle}`).join(" or ")}`
}

/**
 * Refuses `by`'s act `what` (`end`, `press Esc on`, `start SOP threads from`, `stop`) on `session` unless `by` is one
 * of `people`, its people: 403 `not_your_chat` for a chat, 403 `forbidden` for an SOP or ask thread.
 */
export function checkPeople(
  session: Pick<SessionRecord, "kind">,
  people: readonly string[],
  by: string,
  what: string,
): void {
  if (people.includes(by)) return
  if (isThread(session)) throw new HarnessError(403, "forbidden", `${named(people)} may ${what} this thread`)
  throw new HarnessError(403, "not_your_chat", `${named(people)} may ${what} this chat`)
}

/**
 * Refuses `by`'s act `what` (`end`, `press Esc on`, `switch the model of`, ...) on `session` unless `by` is one of the
 * people of the session it acts for (`actsFor`: a Codex or Claude Code session's chat or thread), as `checkPeople`
 * refuses; an End or Esc on a thread, or on its instrument, is its Stop. The opener is always one of them, so the
 * company is read only for anyone else.
 */
export async function checkAct(
  head: AtHead,
  store: Pick<Store, "getSession">,
  session: SessionRecord,
  by: string,
  what: string,
): Promise<void> {
  const target = actsFor(store, session)
  if (by === target.opened_by) return
  const stops = isThread(target) && (what === "end" || what === "press Esc on")
  checkPeople(target, await peopleAt(head, target), by, stops ? "stop" : what)
}

/**
 * Who may dismiss SOP thread `thread`'s result: its people, and those of the session it was started from (a chat's
 * people dismiss the threads started there), each once.
 */
export async function dismissersAt(
  head: AtHead,
  store: Pick<Store, "getSession">,
  thread: SessionRecord,
): Promise<string[]> {
  const from = thread.started_from === null ? undefined : store.getSession(thread.started_from.session_id)
  const theirs = from === undefined ? [] : await peopleAt(head, from)
  return [...new Set([...(await peopleAt(head, thread)), ...theirs])]
}

/**
 * Refuses `by`'s dismiss of SOP thread `thread`'s result unless `by` is one of `people` (`dismissersAt`): 403
 * `not_your_chat` when it was started from a chat, whose threads only its people dismiss, else 403 `forbidden`.
 */
export function checkDismiss(
  store: Pick<Store, "getSession">,
  thread: SessionRecord,
  people: readonly string[],
  by: string,
): void {
  if (people.includes(by)) return
  const from = thread.started_from === null ? undefined : store.getSession(thread.started_from.session_id)
  const code = from !== undefined && !isThread(from) ? "not_your_chat" : "forbidden"
  throw new HarnessError(403, code, `${named(people)} may dismiss its result`)
}
