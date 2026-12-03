// What HQ shows of SOP and ask threads: their names, which a person's list holds, a pause, who may stop one, and its
// inputs.
import { dismissers, isThread, sessionPeople, type ThreadState, threadNote } from "@opencorp/client"
import type { Question, Session } from "@opencorp/protocol"

/** Statuses of a thread that has ended. */
const ENDED = new Set<Session["status"]>(["ended", "failed", "interrupted"])

/** Whether `thread` hasn't ended: queued, running, resting until a message, or waiting on someone. */
export const isLive = (thread: Pick<Session, "status">) => !ENDED.has(thread.status)

/** What a thread is: an SOP thread, or an ask thread (an employee answering a question). */
export const threadKind = (thread: Pick<Session, "kind">) => (thread.kind === "ask" ? "ask thread" : "SOP thread")

/** A thread's name: an SOP thread's (`triage r1`), else its SOP's, else what it is. */
export const threadName = (thread: Pick<Session, "kind" | "name" | "sop">) =>
  thread.kind === "sop" ? (thread.name ?? thread.sop?.name ?? threadKind(thread)) : threadKind(thread)

/**
 * `person`'s threads among `sessions`, in their order: the live ones, and the SOP threads that ended with a result
 * nobody dismissed. An ask thread keeps no result: its answer went to its question.
 */
export function personThreads(sessions: readonly Session[], person: string): Session[] {
  return sessions.filter(
    (x) =>
      x.person === person &&
      isThread(x) &&
      (isLive(x) || (x.kind === "sop" && (x.result ?? null) !== null && (x.result_dismissed_at ?? null) === null)),
  )
}

/** Why `thread` is paused, or null (`threadNote`): its model note while it waits under its cost cap and none of its
 *  `questions` is open. */
export function pausedNote(thread: Session, questions: Iterable<Question>): string | null {
  let asking = false
  for (const q of questions) if (q.session_id === thread.id && q.status === "open") asking = true
  return threadNote(thread, asking)
}

/** Who answers for `thread`: its opener, else the CEO. */
export const personOf = (thread: Pick<Session, "opened_by">, ceo: string | null | undefined) =>
  thread.opened_by ?? ceo ?? null

/** Whether `viewer` may stop `thread`: it is live, and they are one of its people (`sessionPeople`). The office checks
 *  again. */
export const mayStop = (thread: Session, viewer: string | undefined, ceo: string | null | undefined) =>
  viewer !== undefined && isLive(thread) && sessionPeople(thread, ceo).includes(viewer)

/** Whether `viewer` may fill `thread`'s typed inboxes: it is live, and they are its person (`personOf`), since a typed
 *  item often decides something. The office checks again. */
export const mayFill = (thread: Session, viewer: string | undefined, ceo: string | null | undefined) =>
  viewer !== undefined && isLive(thread) && personOf(thread, ceo) === viewer

/** Whether `viewer` may dismiss `thread`'s result: it has one not yet dismissed, and they are one of its people or of
 *  the people of the session it was started from, when `sessions` holds it (`dismissers`). The office checks again. */
export function mayDismiss(
  thread: Session,
  viewer: string | undefined,
  ceo: string | null | undefined,
  sessions: readonly Session[],
): boolean {
  if (viewer === undefined || (thread.result ?? null) === null || (thread.result_dismissed_at ?? null) !== null) return false
  const from = thread.started_from ? sessions.find((x) => x.id === thread.started_from!.session_id) : undefined
  return dismissers(thread, ceo, from).includes(viewer)
}

/** An SOP thread's inputs as rows of name and text: a string as it is, anything else as indented JSON. */
export function inputRows(inputs: Record<string, unknown>): [string, string][] {
  return Object.entries(inputs).map(([name, value]) => [
    name,
    typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value)),
  ])
}

/** The newer of two copies of one session (`a` on a tie), or whichever there is. */
export function newest(a: Session | undefined, b: Session | undefined): Session | undefined {
  if (!a || !b) return a ?? b
  return b.updated_at > a.updated_at ? b : a
}

/** The run whose status tells how `thread` ended (its last), when it ended and that isn't known from its row: not
 *  while it is live, nor once it failed or when it ended with no run. */
export function endedRun(thread: Pick<Session, "status" | "run_ids">): string | undefined {
  return isLive(thread) || thread.status === "failed" ? undefined : thread.run_ids?.at(-1)
}

/** Each state's dot, in Run Logs' colors (runs/format.ts); waiting keeps its halo. */
export const THREAD_DOT: Record<ThreadState, string> = {
  queued: "border border-neutral-500 border-dashed",
  ended: "border border-neutral-500",
  running: "bg-green-600 motion-safe:animate-pulse dark:bg-green-500",
  waiting: "bg-amber-600 ring-2 ring-amber-600/40 dark:bg-amber-500",
  done: "border border-neutral-500",
  failed: "bg-red-600 dark:bg-red-500",
  stopped: "bg-neutral-300 dark:bg-neutral-600",
}
