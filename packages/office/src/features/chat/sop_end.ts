/** An SOP thread's end as its starter hears it: its result (`threadResult`), the one message its starter's run gets
 *  of it, and the delivery that sends that message (`SopEnds`). */
import { SOP_RESULT_BYTES } from "@opencorp/protocol"
import { STOPPED } from "../../runtime/runs/outcomes.ts"
import { HarnessError } from "../../runtime/sessions/state.ts"
import { LIVE, type SessionRecord, type Store } from "../../runtime/store/store.ts"
import type { Frame } from "../../runtime/worker/channel.ts"
import type { DeliveryBy } from "../../runtime/worker/job.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import { fenced } from "../../util/lines.ts"

/** What a result over `SOP_RESULT_BYTES` ends with, in place of the rest. */
export const RESULT_CUT = "\n\n[Cut here: the result was over 64 KiB. The thread's run log holds all of it.]"

/** How a thread ended, as `threadResult` words it: `ended` or `failed`, the frame that ended its run (`succeeded`
 *  carries the output), the office's end reason for its run, and why it failed as the office says it, with `hint`. */
export interface ThreadEnd {
  readonly status: "ended" | "failed"
  readonly frame: Frame | null
  readonly why: string | null
  readonly failed: string
  readonly hint: string | null
}

/** An SOP thread's result as `end` gives it, cut to `SOP_RESULT_BYTES` (`cutResult`): the run's output as text when it
 *  succeeded, else why it failed or was stopped. */
export function threadResult(end: ThreadEnd): string {
  if (end.status === "failed") return cutResult(`Failed: ${end.failed}${end.hint === null ? "" : ` ${end.hint}`}`)
  if (end.frame?.type === "result" && end.frame.status === "succeeded") return cutResult(outputText(end.frame.output))
  return cutResult(end.why === null || end.why === STOPPED ? "Stopped before it finished." : `Stopped: ${end.why}.`)
}

/** A run's output as text: a string as it is, any other value as indented JSON. */
export function outputText(output: unknown): string {
  if (typeof output === "string") return output
  if (output === null || output === undefined) return "It finished with no output."
  try {
    return JSON.stringify(output, null, 2) ?? String(output)
  } catch {
    return String(output)
  }
}

/** `text`, well formed, when it fits in `SOP_RESULT_BYTES` of UTF-8; else as much of it as fits, cut between
 *  characters, with `RESULT_CUT` after. */
export function cutResult(text: string): string {
  const whole = text.toWellFormed()
  const encoder = new TextEncoder()
  if (encoder.encode(whole).length <= SOP_RESULT_BYTES) return whole
  const room = SOP_RESULT_BYTES - encoder.encode(RESULT_CUT).length
  let used = 0
  let end = 0
  for (const char of whole) {
    const point = char.codePointAt(0)!
    const bytes = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4
    if (used + bytes > room) break
    used += bytes
    end += char.length
  }
  return whole.slice(0, end) + RESULT_CUT
}

/** The key thread `threadId`'s end is sent under: its starter's run takes it once, however often it is sent. */
export function endKey(threadId: string): string {
  return `sop-end:${threadId}`
}

/** Who sends ended thread `thread`'s end: the thread's run, by the thread's name. Read from its row alone, so every
 *  send of it is the same send. */
export function endAuthor(thread: SessionRecord): DeliveryBy {
  const run = thread.run_ids.at(-1)
  return { kind: "run", name: thread.name ?? thread.id, ...(run === undefined ? {} : { run }) }
}

/** How thread `thread`'s messages to its starter say it came from: `started from here`, or `started here by @lan` for a
 *  start someone other than the starter's approver typed there. Those messages are signed by the thread's run, whose
 *  words they are, not by whoever started it, so only the text names them. Read from its row alone. */
export function startedHere(thread: SessionRecord): string {
  const by = thread.started_from?.trusted === false ? thread.opened_by : null
  return by === null ? "started from here" : `started here by @${by}`
}

/** The message ended thread `thread`'s starter gets: which thread it is, who started it there when that isn't the
 *  starter's approver (`startedHere`), how it ended, and its result, fenced, so no line of it reads as another
 *  thread's end or the office's words. Read from its row alone, so every send of it is the same send;
 *  one the run has in an older office's words counts as sent (its key, `endKey`). */
export function endMessage(thread: SessionRecord): string {
  const how = thread.status === "failed" ? "failed" : "ended"
  const name = `${thread.name ?? thread.id} (${thread.id})`
  return `The SOP thread ${name}, ${startedHere(thread)}, has ${how}. Its result:\n\n${fenced(thread.result ?? "")}`
}

/** What the delivery of the threads' ends uses. */
export interface EndsHost {
  readonly store: Store
  /** Sends `text` to session `starterId`'s message inbox under `signed.key`, signed `signed.by`: true once its run has
   *  it, false when the session has no message inbox. Throws `HarnessError` when it can't take it now. */
  takeEnd(starterId: string, text: string, signed: { key: string; by: DeliveryBy }): Promise<boolean>
  log(line: string): void
}

/**
 * Sends each ended SOP thread's end to the thread it was started from, its starter, and only there: one message keyed
 * `sop-end:<thread id>` to the starter's message inbox, while the starter lives. Its row's `result_delivered_at` is set
 * once the starter's run has it. One the starter can't take now (it is queued, paused, or the office stops) is owed:
 * it goes when the starter is live again, or at the next restore; the key keeps it one message. A starter with no
 * message inbox, or one that ended, never gets it.
 */
export class SopEnds {
  readonly #host: EndsHost
  /** The threads whose end is being sent now: a second send waits for the next chance. */
  readonly #sending = new Set<string>()

  constructor(host: EndsHost) {
    this.#host = host
  }

  /** Sends the ends owed to session `starterId`, or to every starter when none is named. Never rejects. */
  async deliver(starterId?: string): Promise<void> {
    let owed: SessionRecord[]
    try {
      owed = this.#host.store.endsOwed(starterId)
    } catch (error) {
      this.#host.log(`the ends owed to starters can't be read (${errorName(error)})`)
      return
    }
    await Promise.all(owed.map((thread) => this.#send(thread)))
  }

  /** Sends thread `thread`'s end, if it is owed. Never rejects. */
  deliverEnd(thread: SessionRecord): Promise<void> {
    return this.#send(thread)
  }

  /** Sends `given`'s end, as it stands now, if it is owed, to its own starter while that one lives; marks it delivered
   *  once the starter's run has it. Never rejects: a failure is logged by its type, and the end stays owed. */
  async #send(given: SessionRecord): Promise<void> {
    if (this.#sending.has(given.id)) return
    this.#sending.add(given.id)
    try {
      const { store } = this.#host
      // As it stands now: an event's copy may be older.
      const thread = store.getSession(given.id)
      if (thread === undefined || thread.kind !== "sop" || thread.result === null) return
      if (thread.result_delivered_at !== null || thread.started_from === null) return
      const from = thread.started_from
      const starter = store.getSession(from.session_id)
      // Its own starter only, as its row names it: the employee's chat or thread whose run started it, still live.
      if (starter === undefined || starter.person !== thread.person || !starter.run_ids.includes(from.run_id)) return
      if (starter.harness !== "yian" || (starter.kind !== "main" && starter.kind !== "sop")) return
      if (!LIVE.includes(starter.status) || starter.status === "ending") return
      const signed = { key: endKey(thread.id), by: endAuthor(thread) }
      if (await this.#host.takeEnd(starter.id, endMessage(thread), signed)) store.markEndDelivered(thread.id)
    } catch (error) {
      // It can't be taken now: it goes when its starter is live again.
      if (!(error instanceof HarnessError)) {
        this.#host.log(`the end of thread ${given.id} can't be sent (${errorName(error)})`)
      }
    } finally {
      this.#sending.delete(given.id)
    }
  }
}
