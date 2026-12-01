/** The cycle guard of an SOP start: a thread never starts an SOP that runs up the chain it was started from. */
import { HarnessError } from "../../runtime/sessions/state.ts"
import type { SessionRecord, Store } from "../../runtime/store/store.ts"

/**
 * Refuses a start of SOP `sop` from `starter`'s run `runId` (its newest run by default) with 422 `sop_cycle` when
 * `sop` is the starter's SOP, or that of any thread up its chain: each run's link to the run that started it
 * (`run_links`), to the top, and each of those runs' session's SOP. A chat runs no SOP, so it never refuses one.
 * Links that loop end the walk.
 */
export function checkSopCycle(
  store: Pick<Store, "runLink" | "sessionForRun">,
  sop: string,
  starter: SessionRecord,
  runId: string | null = starter.run_ids.at(-1) ?? null,
): void {
  const refuse = (thread: SessionRecord) => {
    const which = thread.id === starter.id ? "this thread" : (thread.name ?? `thread ${thread.id}`)
    return new HarnessError(422, "sop_cycle", `${sop} can't start here: ${which} runs it, up the chain it would start from`)
  }
  if (starter.sop?.name === sop) throw refuse(starter)
  const seen = new Set<string>()
  for (let run = runId; run !== null && !seen.has(run); ) {
    seen.add(run)
    const link = store.runLink(run)
    if (link === undefined) return
    const above = store.sessionForRun(link.parentRunId)
    if (above?.sop?.name === sop) throw refuse(above)
    run = link.parentRunId
  }
}
