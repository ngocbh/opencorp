/** Why a tool call the office runs for a worker must end, as the worker says it: the reason its `signal` aborts with. */

/** Why an office tool call must end: its call was cancelled (`cancelled`), ran for its time limit (`timed_out`), was
 *  let go by its worker, whose work may run on to be taken up again later (`detached`), or its run stopped
 *  (`stopped`). */
export type AbortWhy = "cancelled" | "timed_out" | "detached" | "stopped"

/** Every `AbortWhy`. */
export const ABORT_WHYS: readonly AbortWhy[] = ["cancelled", "timed_out", "detached", "stopped"]

/** An office tool call's abort reason: why it must end (`AbortWhy`). */
export class ToolAborted extends Error {
  override name = "ToolAborted"

  constructor(readonly why: AbortWhy) {
    super(`the tool call was ${why === "timed_out" ? "stopped at its time limit" : why}`)
  }
}

/** Why `signal` aborted, when a `ToolAborted` aborted it; null while it hasn't aborted, and for any other reason. */
export function abortWhy(signal: AbortSignal | undefined): AbortWhy | null {
  if (signal?.aborted !== true) return null
  const reason: unknown = signal.reason
  return reason instanceof ToolAborted ? reason.why : null
}
