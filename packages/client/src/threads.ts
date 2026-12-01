// How an SOP or ask thread stands, as clients show it.
import type { RunSummary, Session } from "@opencorp/protocol"

/** An SOP or ask thread's state: queued for a slot, running (its run works, or rests until a message), waiting on
 *  someone, or how it ended: done, failed or stopped. `ended` is a thread that ended whose last run hasn't said how
 *  yet: read it (`GET /runs/{id}`). */
export type ThreadState = "queued" | "running" | "waiting" | "ended" | "done" | "failed" | "stopped"

/** Whether `session` is a thread: an SOP thread, or an ask thread. */
export const isThread = (session: Pick<Session, "kind">) => session.kind === "sop" || session.kind === "ask"

/** How a thread's last run ended, by its status in Run Logs. */
const ENDED_AS: Partial<Record<RunSummary["status"], ThreadState>> = {
  finished: "done",
  failed: "failed",
  interrupted: "stopped",
}

/**
 * `thread`'s state, from its status and, once it ended, its last run's status `run` when read, never its result's
 * words. A failed thread failed; one that ended with no run was stopped before it started; any other ended thread
 * ended as its run did, and is `ended` while its run's status is unknown or not final.
 */
export function threadState(thread: Pick<Session, "status" | "run_ids">, run?: RunSummary["status"]): ThreadState {
  switch (thread.status) {
    case "queued":
    case "waiting":
    case "failed":
      return thread.status
    case "ended":
    case "interrupted":
      if ((thread.run_ids ?? []).length === 0) return "stopped"
      return (run && ENDED_AS[run]) ?? "ended"
    default:
      return "running"
  }
}

/** What `thread`'s state says to `viewer` (its last run's status `run` as `threadState` takes it): a waiting one
 *  names who must act, the viewer as `you`, after `cost cap reached` while its cap holds it (`waiting on @kai, you`). */
export function threadLabel(
  thread: Pick<Session, "status" | "run_ids" | "waiting_on" | "capped">,
  viewer?: string,
  run?: RunSummary["status"],
): string {
  const state = threadState(thread, run)
  if (state !== "waiting") return state
  const who = (thread.waiting_on ?? []).map((h) => (h === viewer ? "you" : `@${h}`)).join(", ")
  const on = who ? `waiting on ${who}` : "waiting"
  return thread.capped ? `cost cap reached, ${on}` : on
}

/**
 * Why a paused thread waits: its model note, which says what changed of its run's connection. Nothing on a session
 * marks a pause but that note, and a thread may hold another (why it didn't start on the model asked for), so the note
 * counts only while it waits with no open question (`asking`) and under its cost cap. Null otherwise.
 */
export function threadNote(
  thread: Pick<Session, "status" | "model_note" | "capped">,
  asking: boolean,
): string | null {
  if (thread.status !== "waiting" || asking || thread.capped) return null
  return thread.model_note ?? null
}
