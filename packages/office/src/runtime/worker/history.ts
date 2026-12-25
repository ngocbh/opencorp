/** What a fresh chat run takes from the run it replaces, read from that run's yian run log. */
import {
  cancel,
  checkConversation,
  DeliveryRefused,
  endedByFailure,
  type FoldedRun,
  foldRunLog,
  inspectRun,
  iterRunRecords,
  type Message,
  nodeView,
  PoolCommitRecord,
  type RunInspection,
  type RunLogEntry,
  unfinishedMessages,
} from "@ngocbh/yian/run"
import { quieted } from "./background_notes.ts"
import type { Seed } from "./job.ts"
import { errorName } from "./rpc.ts"
import { shortEnd, shortSent } from "./sop_ends.ts"
import { carriedOver, needsCancel, replied, START, type TurnReply, type UnreadSend } from "./unread_sends.ts"
import { actionOnly, MAIN_CHAT } from "../../company/chat_flow.ts"

/** What a fresh run takes from the run it replaces. */
export interface Seeded {
  readonly summary: string
  /** The kept turns, one list of messages each; one trailing empty turn dropped. The last one is a turn that failed or
   *  was cut off with the run: what its take read, then what its reply did; or, when that did nothing yet, only what is
   *  kept of what it had read and isn't in `unread`. It ends with yian's note of which it was, but for a turn cut off
   *  before its reply started, and waits for the next message. */
  readonly history: Message[][]
  /** The replaced run's sends its agent hasn't read (`unreadSends`), each with its key, so a shell's note stays the
   *  shell's, the notes it owed (`owed`), and what a turn cut off with the run had read, when the fresh run is to
   *  answer that by itself, in the order they came; then a note of each background call of the main chat the
   *  replacement stops (`stopNote`). */
  readonly unread: UnreadSend[]
  /** Why what was sent since a model last replied is left out, when it is: the reply's failure may be its `fault`, or
   *  it was the `MAX_TRIES`th failed one in a row (`tries`). */
  readonly leftOut: "fault" | "tries" | null
  /** The SOP threads whose results are left out with it, by name, and whether no person's message is (`alone`): the
   *  history's last turn then says that each ended. Null when none is. */
  readonly results: { readonly threads: readonly string[]; readonly alone: boolean } | null
  /** The type of the error that kept the history from being seeded; `null` when it was seeded. */
  readonly error: string | null
}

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
 *  provider may give a code above for a message it refuses. One cut off, or stopped by Esc, isn't counted. A fold leaves
 *  the last four turns alone (`keep` of `compact_history.yaml`): raise this past that, and it folds a failed one away. */
const MAX_TRIES = 3

/**
 * The `summary` and `history` the run logged at `log` carried last: its last accepted turn end's, or, when it
 * finished no turn, its START inputs'; and what its agent hasn't read (`Seeded.unread`). So it is read before the run is
 * cancelled, and nothing may move the run on in between: a tool call this says never ran would then run. The log is
 * read with CODE references confined to `codeRoot`. With `quiet`, while the chat's background notes are held (Esc's
 * hold), each of those moves as a quiet one, which starts no turn: nothing may until a person speaks.
 *
 * The messages of a turn cut off with the run are kept as the history's last turn, so nothing answers them until a
 * person speaks: a reply that always fails would else be tried again and again, each time at a cost. With `cut`
 * `answer` they go to the fresh run as sends instead, which answers them by itself, but only once each (`keptKey`), and
 * never after a reply that failed, nor in a turn that Esc stopped; with `again`, of a run whose reply never started,
 * once more too. With `drop`, after a failure not in `HARMLESS_FAILURES`, or at the `MAX_TRIES`th failed reply in a
 * row, any message no reply has answered may be why: they are left out, and so are the history's turns since the last
 * one a model replied in (`leftOut` says why). Only that an SOP thread ended stays, without its result (`results`).
 *
 * That turn keeps what its reply did before it failed or was cut off too, so the next reply doesn't do it again: its
 * words, its tool calls and their results, and what it read meanwhile, until the turn is left out. Yian's note at its
 * end says which it was, and only a turn that ends with the one for a failure (`endedByFailure`) is a failed try. The
 * fresh run still answers that turn's messages by itself with `answer`: they come again after that note. A reply that
 * had finished answered its messages, so none goes again. One that can't be read is worth a stderr line, and only its
 * messages are kept then.
 *
 * Never rejects: a failed fold seeds `""` and `[]`, with the error's type in `error`, and still reads the sends from the
 * records; a log that can't be read gives none.
 */
export async function readSeed(
  log: string,
  codeRoot: string,
  { quiet = false, cut = "keep", without }: { quiet?: boolean } & Partial<Pick<Seed, "cut" | "without">> = {},
): Promise<Seeded> {
  let entries: RunLogEntry[] | null = null
  let seeded: Omit<Seeded, "unread" | "leftOut" | "results">
  let leftOut: Seeded["leftOut"] = null
  let results: Seeded["results"] = null
  try {
    const { records } = await foldRunLog(log, { codeRoot })
    entries = records.map((record) => record.entry)
    seeded = { ...carried(records), error: null }
  } catch (error) {
    seeded = { summary: "", history: [], error: errorName(error) }
  }
  let unread: UnreadSend[] = []
  try {
    const records = entries ?? [...iterRunRecords(log)]
    const run = inspectRun(log)
    const { moves, kept, took, reply } = carriedOver(log, () => records, run, { cut, without })
    unread = quiet ? moves.map(quieted) : moves
    let { history } = seeded
    const before = [...history.flat(), ...took]
    const did = reply === null ? [] : await replyDid(log, reply, codeRoot, before)
    const answered = history.findLastIndex(replied) + 1
    const open = history.slice(answered)
    // Its messages can't be why the run ended, as whatever did came after the answer.
    const over = reply?.done === true && did.length > 0
    let turn = kept.map(({ message }) => message)
    // An unfinished reply's last message is yian's note: one alone says that the reply did nothing yet.
    if (over || did.length > 1) turn = [...took, ...did]
    else if (kept.length > 0) turn.push(...(did.length > 0 ? did : await failedNote(log, run, codeRoot)))
    if (!over && run.status === "failed") {
      // A reply to a background call's note alone has no message to leave out.
      const tries = open.filter(endedByFailure).length + (kept.length > 0 && endedByFailure(turn) ? 1 : 0)
      leftOut = tries >= MAX_TRIES ? "tries" : HARMLESS_FAILURES.has(run.failure?.code) ? null : "fault"
    } else if (!over && cut === "drop") leftOut = "fault"
    if (leftOut !== null) {
      const left = [
        ...open.flat().map((message) => ({ end: shortEnd(message), person: fromPerson(message) })),
        ...kept.map((send) => ({ end: shortSent(send), person: send.by?.kind !== "run" })),
      ]
      const ends = left.flatMap(({ end }) => end ?? [])
      const threads = ends.filter((end) => end.cut).map((end) => end.name)
      const said = left.some(({ end, person }) => end === null && person)
      if (threads.length > 0) results = { threads, alone: !said }
      history = [...history.slice(0, answered), ...(ends.length > 0 ? [ends.map(({ message }) => message)] : [])]
    }
    else if (turn.length > 0) history = [...history, turn]
    seeded = { ...seeded, history }
  } catch {
    // An unreadable log moves nothing; the fresh run starts all the same.
  }
  return { ...seeded, unread, leftOut, results }
}

/** What `reply` of the run logged at `log` did, as messages that go after `before`: all it added once it had finished,
 *  else what it did until it failed or was cut off, with yian's note of which last. None, with one stderr line, when
 *  that can't be read or isn't a conversation after `before`. */
async function replyDid(
  log: string,
  { nodeId, attempt, done }: TurnReply,
  codeRoot: string,
  before: readonly Message[],
): Promise<Message[]> {
  try {
    let did: unknown
    if (done) {
      const { outputs } = await nodeView(log, nodeId, attempt, { codeRoot })
      did = outputs.find(({ name }) => name === "new_messages")?.value
    } else did = await unfinishedMessages(log, nodeId, { codeRoot })
    if (!Array.isArray(did)) throw new TypeError("the reply's messages can't be read")
    checkConversation([...before, ...(did as Message[])])
    return did as Message[]
  } catch (error) {
    process.stderr.write(`opencorp __worker: what a cut-off reply did was not seeded (${errorName(error)})\n`)
    return []
  }
}

/** Yian's note that a turn failed, for one that `run`, logged at `log`, failed in with no reply to read it from, such as
 *  in the summary of the older turns: the note of the agent that failed. None when the run didn't fail, or a node that
 *  is no agent did, whose failure always leaves the turn out. */
async function failedNote(log: string, run: RunInspection, codeRoot: string): Promise<Message[]> {
  const nodeId = run.failure?.nodeId
  if (run.status !== "failed" || nodeId == null) return []
  try {
    return ((await unfinishedMessages(log, nodeId, { codeRoot })) ?? []).slice(-1) as Message[]
  } catch {
    return []
  }
}

/** Whether a person sent `message`, of a history, which doesn't say who did. Yian's own, such as an Esc's, has no
 *  author; a background call's note and an SOP thread's question start with the name they are signed with. */
function fromPerson(message: Message): boolean {
  const { author, parts } = message
  const text = parts[0]?.type === "text" ? parts[0].text : ""
  const signed = [`${author} (handle \``, `The SOP thread ${author} (`].some((head) => text.startsWith(head))
  return Boolean(author) && !actionOnly(message) && !signed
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
 * Cancels the run at `log` when it hasn't finished, with CODE references confined to `codeRoot`. Never rejects: a
 * cancel that fails writes one stderr line with the refusal's reason or the error's type, the run is left as it is, and
 * it gives false.
 */
export async function cancelReplaced(log: string, codeRoot: string): Promise<boolean> {
  try {
    if (needsCancel(inspectRun(log).status)) await cancel(log, { codeRoot })
    return true
  } catch (error) {
    const why = error instanceof DeliveryRefused ? error.reason : errorName(error)
    process.stderr.write(`opencorp __worker: the replaced run was not cancelled (${why})\n`)
    return false
  }
}
