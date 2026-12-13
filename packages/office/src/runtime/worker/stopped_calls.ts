/** Which background calls a fresh run's start stops, read from the replaced run's yian run log: the session actor tells
 *  the person of them, and the fresh run's worker its agent (`readSeed`). */
import { type BackgroundCallInfo, inspectRun, iterRunRecords } from "@ngocbh/yian/run"

/**
 * The background calls that stop when a fresh run replaces the run at `log`: those still open, or, when that run has
 * ended (a failed reply), those its end cancelled. Not one cancelled on its own: yian tells the agent of it. Throws when
 * the log can't be read, or has a line over `maxLineBytes`.
 */
export function stoppedCalls(log: string, options: { maxLineBytes?: number } = {}): BackgroundCallInfo[] {
  const cancelled = new Set<string>()
  for (const { kind, envelope } of iterRunRecords(log, options)) {
    if (kind !== "background_cancelled") continue
    // yian doesn't export the record's class, so its field is read by the record's kind.
    for (const handle of (envelope.record as unknown as { handles: readonly string[] }).handles) cancelled.add(handle)
  }
  return inspectRun(log, options).background.filter(
    ({ handle, state, outcome }) => state === "open" || (outcome === "cancelled" && !cancelled.has(handle)),
  )
}
