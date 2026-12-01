import { applyCompany, upsertSession, type OfficeState, type Snapshot } from "@opencorp/client"
import type { Session } from "@opencorp/protocol"

/** Current work, which HQ fetches, counts and lists; a queued SOP thread waits for a slot to run in. An idle session
 *  is history, reopened with /sessions in the TUI. */
export const ACTIVE: Session["status"][] = ["starting", "queued", "busy", "waiting", "ending", "debriefing"]

/** The other SOP threads HQ lists: one resting until a message is live, and one that ended shows its result until its
 *  person dismisses it. */
export const THREADS_KEPT: Session["status"][] = ["idle", "ended", "failed"]

/** Whether an SOP thread read for `THREADS_KEPT` stays: it rests, or its result waits to be dismissed. */
const kept = (thread: Session) =>
  thread.status === "idle" || ((thread.result ?? null) !== null && (thread.result_dismissed_at ?? null) === null)

/**
 * HQ's snapshot on every (re)connect: the company at HEAD, active sessions and the SOP threads it keeps, open
 * questions, and costs since `from()`. It replaces every open question it held, so the sync never re-reads them by id
 * (HQ serves no route for that).
 */
export function hqSnapshot(from: () => string): Snapshot {
  return async (client) => {
    const [view, sessions, threads, questions, costs] = await Promise.all([
      client.company.get(),
      client.sessions.list({ status: ACTIVE, limit: 500 }),
      client.sessions.list({ kind: "sop", status: THREADS_KEPT, limit: 500 }),
      client.questions.list({ status: "open" }),
      client.costs.since(from()),
    ])
    return (s: OfficeState) => {
      applyCompany(s, view)
      s.sessions = []
      for (const session of [...sessions, ...threads.filter(kept)]) upsertSession(s, session)
      for (const [id, q] of Object.entries(s.questions)) if (q.status === "open") delete s.questions[id]
      for (const q of questions) s.questions[q.id] = q
      s.costs = costs
    }
  }
}
