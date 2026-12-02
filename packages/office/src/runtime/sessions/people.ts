/** A session's people: the persons who, beside its agent, press Esc on it, end it, start SOP threads from it and
 *  dismiss the threads started there. Everyone else is refused. */
import type { CompanyGit } from "../../company/git.ts"
import { loadRepo } from "../../company/loader.ts"
import type { SessionRecord, Store } from "../store/store.ts"
import { HarnessError } from "./state.ts"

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
 * `session`'s people, each once: a chat's opener, and the employee's approver, who answers for every session nobody
 * opened (`approverOf` with no opener): the company's CEO, `ceo`, at the session's pinned commit. An SOP or ask
 * thread's is its person alone (`approverOf`).
 */
export function peopleOf(session: Pick<SessionRecord, "kind" | "opened_by">, ceo: string | null): string[] {
  if (isThread(session)) return session.opened_by !== null ? [session.opened_by] : ceo !== null ? [ceo] : []
  return [...new Set([session.opened_by, ceo].filter((handle) => handle !== null))]
}

/** `peopleOf` `session`, the CEO read at its pinned commit. */
export async function peopleAt(git: Pick<CompanyGit, "pin">, session: SessionRecord): Promise<string[]> {
  return peopleOf(session, loadRepo(await git.pin(session.repo_commit)).company?.ceo ?? null)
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
 * Refuses `by`'s act `what` (`end`, `press Esc on`) on `session` unless `by` is one of the people of the session it acts
 * for (`actsFor`: a Codex or Claude Code session's chat or thread), as `checkPeople` refuses; an act on a thread, or
 * on its instrument, is its Stop. The opener is always one of them, so the company is read only for anyone else.
 */
export async function checkAct(
  git: Pick<CompanyGit, "pin">,
  store: Pick<Store, "getSession">,
  session: SessionRecord,
  by: string,
  what: string,
): Promise<void> {
  const target = actsFor(store, session)
  if (by === target.opened_by) return
  checkPeople(target, await peopleAt(git, target), by, isThread(target) ? "stop" : what)
}

/**
 * Who may dismiss SOP thread `thread`'s result: its people, and those of the session it was started from (a chat's
 * people dismiss the threads started there), each once.
 */
export async function dismissersAt(
  git: Pick<CompanyGit, "pin">,
  store: Pick<Store, "getSession">,
  thread: SessionRecord,
): Promise<string[]> {
  const from = thread.started_from === null ? undefined : store.getSession(thread.started_from.session_id)
  const theirs = from === undefined ? [] : await peopleAt(git, from)
  return [...new Set([...(await peopleAt(git, thread)), ...theirs])]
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
