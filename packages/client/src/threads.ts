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
 *  names who must act, the viewer as `you`, after `cost cap reached` while its cap holds it (`waiting on @kai, you`);
 *  a stopped one who stopped it, when someone did (`stopped by @ngoc`). */
export function threadLabel(
  thread: Pick<Session, "status" | "run_ids" | "waiting_on" | "capped" | "ended_by">,
  viewer?: string,
  run?: RunSummary["status"],
): string {
  const state = threadState(thread, run)
  if (state === "stopped" && thread.ended_by) return `stopped by ${named(thread.ended_by, viewer)}`
  if (state !== "waiting") return state
  const who = (thread.waiting_on ?? []).map((h) => named(h, viewer)).join(", ")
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

/**
 * `session`'s people, as the office counts them, each once: its opener (a thread's person) and the CEO, `ceo`, who
 * answers for every session nobody opened. Only they press Esc on it, end it or stop it, start SOP threads from it and
 * dismiss the threads started there. The office decides: a client uses this to offer only what they may do.
 */
export function sessionPeople(session: Pick<Session, "opened_by">, ceo: string | null | undefined): string[] {
  return [...new Set([session.opened_by ?? null, ceo].filter((handle): handle is string => !!handle))]
}

/** Who may dismiss `thread`'s result, each once: its people, and those of `from`, the session it was started from,
 *  when the client holds it. */
export function dismissers(
  thread: Pick<Session, "opened_by">,
  ceo: string | null | undefined,
  from?: Pick<Session, "opened_by">,
): string[] {
  return [...new Set([...sessionPeople(thread, ceo), ...(from ? sessionPeople(from, ceo) : [])])]
}

/** The statuses of a session that has stopped or is stopping. */
const OVER: ReadonlySet<Session["status"]> = new Set(["ending", "ended", "failed", "interrupted"])

/** Who stopped `session`, a thread (`stopped by @lan`), or ended it, a chat (`ended by @lan`), `you` when that was
 *  `viewer`; null while it runs, and when nobody did. */
export function endedBy(session: Pick<Session, "kind" | "status" | "ended_by">, viewer?: string): string | null {
  const by = session.ended_by ?? null
  if (by === null || !OVER.has(session.status)) return null
  return `${isThread(session) ? "stopped" : "ended"} by ${named(by, viewer)}`
}

/** `handle` as a label shows it to `viewer`: `you` when it is them, else `@handle`. */
const named = (handle: string, viewer: string | undefined) => (handle === viewer ? "you" : `@${handle}`)

/** Who last pressed Esc on `session`, stopping its reply (`last Esc by @lan`, `you` when that was `viewer`); null when
 *  nobody has. */
export function lastEsc(session: Pick<Session, "interrupted_by">, viewer?: string): string | null {
  return session.interrupted_by ? `last Esc by ${named(session.interrupted_by, viewer)}` : null
}

/** Who dismissed `thread`'s result (`dismissed by @lan`, `you` when that was `viewer`); null while nobody has. */
export function dismissedBy(thread: Pick<Session, "result_dismissed_by">, viewer?: string): string | null {
  return thread.result_dismissed_by ? `dismissed by ${named(thread.result_dismissed_by, viewer)}` : null
}

/** Everything people did to `session` that it keeps, each as words to `viewer`: who ended or stopped it (`endedBy`),
 *  who last pressed Esc on it (`lastEsc`) and who dismissed its result; empty when nobody did any. */
export function whoActed(
  session: Pick<Session, "kind" | "status" | "ended_by" | "interrupted_by" | "result_dismissed_by">,
  viewer?: string,
): string[] {
  const dismissed = dismissedBy(session, viewer)
  return [endedBy(session, viewer), lastEsc(session, viewer), dismissed && `result ${dismissed}`].filter(
    (line): line is string => line !== null,
  )
}
