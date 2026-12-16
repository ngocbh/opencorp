/** What a fresh chat run takes from the run it replaces, read from that run's yian run log. */
import {
  cancel,
  checkConversation,
  DeliveryRefused,
  endedByInterrupt,
  type FoldedRun,
  foldRunLog,
  inspectRun,
  iterRunRecords,
  type Message,
  PoolCommitRecord,
  type RunLogEntry,
} from "@ngocbh/yian/run"
import { quieted } from "./background_notes.ts"
import type { Seed } from "./job.ts"
import { errorName } from "./rpc.ts"
import { shortEnd, shortSent } from "./sop_ends.ts"
import { carriedOver, START, type UnreadSend } from "./unread_sends.ts"
import { actionOnly, MAIN_CHAT } from "../../company/chat_flow.ts"

/** What a fresh run takes from the run it replaces. */
export interface Seeded {
  readonly summary: string
  /** The kept turns, one list of messages each; one trailing empty turn dropped. The last one holds only what a turn
   *  cut off with the run had read, when that is kept and isn't in `unread`: it waits for the next message. */
  readonly history: Message[][]
  /** The replaced run's sends its agent hasn't read (`unreadSends`), each with its key, so a shell's note stays the
   *  shell's, the notes it owed (`owed`), and what a turn cut off with the run had read, when the fresh run is to
   *  answer that by itself, in the order they came; then a note of each background call of the main chat the
   *  replacement stops (`stopNote`). */
  readonly unread: UnreadSend[]
  /** Why what was sent since a model last replied is left out, when it is: the reply's failure may be its `fault`, or
   *  it was the `MAX_TRIES`th failed one in a row (`tries`). */
  readonly leftOut: "fault" | "tries" | null
  /** The SOP threads whose results are left out with it, by name, and whether nothing else is (`alone`): the history's
   *  last turn then says that each ended. Null when none is. */
  readonly results: { readonly threads: readonly string[]; readonly alone: boolean } | null
  /** The type of the error that kept the history from being seeded; `null` when it was seeded. */
  readonly error: string | null
}

/** How the replaced run's log is read: under `env`, that run's environment, with CODE references confined to
 *  `codeRoot`. */
type SeedOptions = { env: (name: string) => string | undefined; codeRoot: string }

/** The codes of the failures that say no message caused them: the messages of a reply that failed with one stay in the
 *  conversation. It lists what is safe, not what isn't, as a message kept that fails every reply would end the chat. */
const HARMLESS_FAILURES: ReadonlySet<unknown> = new Set([
  "provider.auth",
  "provider.auth_storage",
  "provider.rate_limit",
  "provider.quota",
  "provider.unavailable",
])

/** The failed reply in a row that leaves out what was sent since the last one that didn't fail, whatever its code: a
 *  provider may give a code above for a message it refuses. So fewer turns than this are ever kept unanswered, and
 *  a fold leaves the last four alone (`keep` of `compact_history.yaml`): raise this past that, and it folds one away. */
const MAX_TRIES = 3

/**
 * The `summary` and `history` the run logged at `log` carried last: its last accepted turn end's, or, when it
 * finished no turn, its START inputs'; and what its agent hasn't read (`Seeded.unread`), so it is read before the run is
 * cancelled. With `quiet`, while the chat's background notes are held (Esc's hold), each of those moves as a quiet one,
 * which starts no turn: nothing may until a person speaks.
 *
 * The messages of a turn cut off with the run are kept as the history's last turn, so nothing answers them until a
 * person speaks: a reply that always fails would else be tried again and again, each time at a cost. With `cut`
 * `answer` they go to the fresh run as sends instead, which answers them by itself, but only once each (`keptKey`), and
 * never after a reply that failed, nor in a turn that Esc stopped; with `again`, of a run whose reply never started,
 * once more too. With `drop`, after a failure not in `HARMLESS_FAILURES`, or at the `MAX_TRIES`th failed reply in a
 * row, any message no reply has answered may be why: they are left out, and so are the history's turns since the last
 * one a model replied in (`leftOut` says why). Only that an SOP thread ended stays, without its result (`results`).
 *
 * Never rejects: a failed fold seeds `""` and `[]`, with the error's type in `error`, and still reads the sends from the
 * records; a log that can't be read gives none.
 */
export async function readSeed(
  log: string,
  options: SeedOptions,
  { quiet = false, cut = "keep" }: { quiet?: boolean; cut?: Seed["cut"] } = {},
): Promise<Seeded> {
  let entries: RunLogEntry[] | null = null
  let seeded: Omit<Seeded, "unread" | "leftOut" | "results">
  let leftOut: Seeded["leftOut"] = null
  let results: Seeded["results"] = null
  try {
    const { records } = await foldRunLog(log, options)
    entries = records.map((record) => record.entry)
    seeded = { ...carried(records), error: null }
  } catch (error) {
    seeded = { summary: "", history: [], error: errorName(error) }
  }
  let unread: UnreadSend[] = []
  try {
    const records = entries ?? [...iterRunRecords(log)]
    const run = inspectRun(log)
    const { moves, kept } = carriedOver(log, () => records, run, cut)
    unread = quiet ? moves.map(quieted) : moves
    let { history } = seeded
    const answered = history.findLastIndex(replied) + 1
    const open = history.slice(answered)
    if (run.status === "failed") {
      // A reply that Esc stopped didn't fail, and a turn that says an end with its result left out was no try.
      const tried = open.filter((turn) => !endedByInterrupt(turn) && !turn.every(toldEnd))
      const tries = tried.length + (kept.length > 0 ? 1 : 0)
      leftOut = tries >= MAX_TRIES ? "tries" : HARMLESS_FAILURES.has(run.failure?.code) ? null : "fault"
    } else if (cut === "drop") leftOut = "fault"
    if (leftOut !== null) {
      const left = [
        ...open.flat().map((message) => ({ message, end: shortEnd(message) })),
        ...kept.map((send) => ({ message: send.message, end: shortSent(send) })),
      ]
      const ends = left.flatMap(({ end }) => end ?? [])
      const threads = ends.filter((end) => end.cut).map((end) => end.name)
      // Yian's own message, such as an Esc's, has no author.
      const said = left.some(({ message, end }) => end === null && message.author && !actionOnly(message))
      if (threads.length > 0) results = { threads, alone: !said }
      history = [...history.slice(0, answered), ...(ends.length > 0 ? [ends.map(({ message }) => message)] : [])]
    }
    else if (kept.length > 0) history = [...history, kept.map(({ message }) => message)]
    seeded = { ...seeded, history }
  } catch {
    // An unreadable log moves nothing; the fresh run starts all the same.
  }
  return { ...seeded, unread, leftOut, results }
}

/** Whether `message` is an SOP thread's end whose result was left out before. */
function toldEnd(message: Message): boolean {
  return shortEnd(message)?.cut === false
}

/** Whether a model replied in `turn`, so its messages don't fail every reply. */
function replied(turn: Message[]): boolean {
  return turn.some((message) => message.role === "assistant")
}

/** `readSeed`'s `summary` and `history`, from the folded `records`; throws what keeps them from being seeded. */
function carried(records: FoldedRun["records"]): { summary: string; history: Message[][] } {
  let start: unknown = null
  let end: unknown = null
  for (const { entry, value } of records) {
    const record = entry.envelope.record
    // An orphan commit's value is null: no success accepted it.
    if (value === null || !(record instanceof PoolCommitRecord)) continue
    if (MAIN_CHAT.endsTurn(record.key)) end = value.toObject()
    else if (record.key === START && start === null) start = value.toObject()
  }
  // A person's own main flow could type these fields otherwise; the chat lint checks only their names.
  const { summary, history } = (end ?? start ?? {}) as { summary?: unknown; history?: unknown }
  if (typeof summary !== "string" || !Array.isArray(history) || !history.every(Array.isArray)) {
    throw new TypeError("the carried summary or history has the wrong type")
  }
  const turns = history as Message[][]
  // A close with nothing queued appends an empty turn.
  const kept = turns.at(-1)?.length === 0 ? turns.slice(0, -1) : turns
  checkConversation(kept.flat())
  return { summary, history: kept }
}

/**
 * Cancels the run at `log` when it hasn't finished, under `env` with CODE references confined to `codeRoot`. Never
 * rejects: a cancel that fails writes one stderr line with the refusal's reason or the error's type, and the run is
 * left as it is.
 */
export async function cancelReplaced(log: string, { env, codeRoot }: SeedOptions): Promise<void> {
  try {
    const { status } = inspectRun(log)
    // Not an `unstarted` run: yian refuses to cancel a log cut inside its run start, and nothing can move it on.
    if (status === "running" || status === "waiting" || status === "stopped" || status === "crashed") {
      await cancel(log, { env, codeRoot })
    }
  } catch (error) {
    const why = error instanceof DeliveryRefused ? error.reason : errorName(error)
    process.stderr.write(`opencorp __worker: the replaced run was not cancelled (${why})\n`)
  }
}
