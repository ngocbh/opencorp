// How an SOP or ask thread stands, as every client says it.
import type { RunSummary, Session } from "@opencorp/protocol"

/** How a thread stands: queued for a slot, running, waiting on someone, or ended done, failed or stopped. */
export type ThreadState = "queued" | "running" | "waiting" | "done" | "failed" | "stopped"

/**
 * How thread `session` stands. One that ended is told apart by how its last run ended (`run`, its run summary's status),
 * never by its result's words: `interrupted` is stopped, `failed` failed, `finished` done, and null until that is read.
 * A failed session is failed whatever its run says, and one that ended with no run was stopped.
 */
export function threadState(session: Session, run?: RunSummary["status"] | null): ThreadState | null {
  switch (session.status) {
    case "queued":
      return "queued"
    case "waiting":
      return "waiting"
    case "failed":
      return "failed"
    case "ended":
    case "interrupted":
    case "debriefing":
      if ((session.run_ids ?? []).length === 0) return "stopped"
      if (run === "finished") return "done"
      if (run === "interrupted") return "stopped"
      if (run === "failed") return "failed"
      return null
    default:
      return "running"
  }
}
