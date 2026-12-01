// What HQ shows of SOP and ask threads: their names, which a person's list holds, a pause, who may stop one, and its
// inputs.
import { isThread, threadState, type ThreadState } from "@opencorp/client"
import type { Question, RunSummary, Session } from "@opencorp/protocol"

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

/**
 * Why `thread` is paused, or null: a thread whose run's connection changed waits on its person with the office's note
 * in `model_note`, while none of its questions is open and its cost cap doesn't hold it. Any other model note says
 * why the thread runs on the model it does.
 */
export function pausedNote(thread: Session, questions: Iterable<Question>): string | null {
  if (thread.status !== "waiting" || thread.capped || !thread.model_note) return null
  for (const q of questions) if (q.session_id === thread.id && q.status === "open") return null
  return thread.model_note
}

/** Who answers for `thread`: its opener, else the CEO. */
export const personOf = (thread: Pick<Session, "opened_by">, ceo: string | null | undefined) =>
  thread.opened_by ?? ceo ?? null

/** Whether `viewer` may stop `thread`: it is live and theirs. The office checks again. */
export const mayStop = (thread: Session, viewer: string | undefined, ceo: string | null | undefined) =>
  viewer !== undefined && isLive(thread) && personOf(thread, ceo) === viewer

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

/** `thread`'s state, told by its run's status (`run`, when read) where its row can't tell it: an ask thread keeps no
 *  result, so one that ended was stopped when its run was. */
export function stateOn(thread: Session, run: RunSummary["status"] | undefined): ThreadState {
  const state = threadState(thread)
  return thread.kind === "ask" && state === "done" && run === "interrupted" ? "stopped" : state
}

/** Each state's dot, in Run Logs' colors (runs/format.ts); waiting keeps its halo. */
export const THREAD_DOT: Record<ThreadState, string> = {
  queued: "border border-neutral-500 border-dashed",
  running: "bg-green-600 motion-safe:animate-pulse dark:bg-green-500",
  waiting: "bg-amber-600 ring-2 ring-amber-600/40 dark:bg-amber-500",
  done: "border border-neutral-500",
  failed: "bg-red-600 dark:bg-red-500",
  stopped: "bg-neutral-300 dark:bg-neutral-600",
}
