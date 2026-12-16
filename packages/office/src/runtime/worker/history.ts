/** What a fresh chat run takes from the run it replaces, read from that run's yian run log. */
import {
  cancel,
  checkConversation,
  DeliveryRefused,
  type FoldedRun,
  foldRunLog,
  inspectRun,
  iterRunRecords,
  type Message,
  PoolCommitRecord,
  type RunLogEntry,
  TypedValue,
} from "@ngocbh/yian/run"
import {
  endOnce,
  isKept,
  keptKey,
  noteHandle,
  owed,
  quieted,
  readAgain,
  stopNote,
  stoppedCalls,
} from "./background_notes.ts"
import type { Seed } from "./job.ts"
import { errorName } from "./rpc.ts"
import { shortEnd, shortSent } from "./sop_ends.ts"
import { actionOnly, MAIN_CHAT, modelAction } from "../../company/chat_flow.ts"

/** A send of the replaced run that its agent hasn't read, or a note it owed: its inbox (the main chat's or its queue),
 *  its message, the key it was sent under, if any, and who sent it (`by`), if its record says. `from` is the seq there
 *  whose message the fresh run's copy takes the place of in the chat; null when none is replaced, as for what the
 *  agent read there, which stays shown. `at` is its place among that run's records, a seq. */
export interface UnreadSend {
  readonly inbox: string
  readonly at: number
  readonly from: number | null
  readonly message: Message
  readonly key: string | null
  readonly by: PoolCommitRecord["by"]
}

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

/** The text of yian's last message of a turn that Esc stopped (its `INTERRUPTED_MARKER`, which it doesn't export).
 *  `stopped` goes once yian exports `endedByInterrupt(messages)`, which says the same. */
const INTERRUPTED = "[interrupted by the user]"

/** yian's fixed START id: the commit under this key holds the run's inputs, and a send commits under
 *  `<START>.<inbox>`. */
export const START = "__start__"
/** The inboxes whose unread sends move, by the key a send to each commits under. */
const SEND_KEYS = new Map([MAIN_CHAT.inbox, MAIN_CHAT.queue].map((inbox) => [`${START}.${inbox}`, inbox]))
const INBOXES: ReadonlySet<string> = new Set(SEND_KEYS.values())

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
    const sends = unreadSends(records)
    unread = sends.unread
    const run = inspectRun(log)
    let { history } = seeded
    const answered = history.findLastIndex(replied) + 1
    const open = history.slice(answered)
    let kept = sends.cut
    if (run.status === "failed") {
      // Turns that say an end with its result left out were no try of their own.
      const tries = open.filter((turn) => !stopped(turn) && !turn.every(toldEnd)).length + (kept.length > 0 ? 1 : 0)
      leftOut = tries >= MAX_TRIES ? "tries" : HARMLESS_FAILURES.has(run.failure?.code) ? null : "fault"
    } else if (cut === "drop") leftOut = "fault"
    else if ((cut === "answer" || cut === "again") && !sends.esc) {
      const waits = ({ key }: UnreadSend) => cut === "answer" && isKept(key)
      const key = ({ key, at }: UnreadSend) => (isKept(key) ? key : keptKey(key ?? at))
      unread.push(...kept.filter((send) => !waits(send)).map((send) => ({ ...send, key: key(send) })))
      kept = kept.filter(waits)
    }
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
    const calls = run.background.filter((call) => INBOXES.has(call.inbox))
    unread.push(...owed(log, calls).map((note) => ({ ...note, from: note.at })))
    unread.sort((a, b) => a.at - b.at)
    const ended = stoppedCalls({ ...run, background: calls }, () => records)
    unread.push(...ended.map((call) => ({ ...stopNote(call, run.lastSeq ?? 0), from: null })))
    if (quiet) unread = unread.map(quieted)
  } catch {
    // An unreadable log moves nothing; the fresh run starts all the same.
  }
  return { ...seeded, unread, leftOut, results }
}

/** The seq of each keyed send the run at `log` has, by its key: `endOnce`'s, since an end's note is loud or quiet by
 *  whether the chat's notes were held then. */
export function sentSeqs(log: string): Map<string, number> {
  const seqs = new Map<string, number>()
  for (const { seq, envelope } of iterRunRecords(log)) {
    const { record } = envelope
    if (record instanceof PoolCommitRecord && record.sendKey !== null) seqs.set(endOnce(record.sendKey), seq)
  }
  return seqs
}

/** Whether `message` is an SOP thread's end whose result was left out before. */
function toldEnd(message: Message): boolean {
  return shortEnd(message)?.cut === false
}

/** Whether a model replied in `turn`, so its messages don't fail every reply. */
function replied(turn: Message[]): boolean {
  return turn.some((message) => message.role === "assistant")
}

/** Whether Esc stopped `turn`'s reply, as yian's last message of it says, so it didn't fail. A person who sends the
 *  same words is that message's author. */
function stopped(turn: Message[]): boolean {
  const last = turn.at(-1)
  if (last?.role !== "user" || last.author || last.parts.length !== 1) return false
  const part = last.parts[0]!
  return part.type === "text" && part.text === INTERRUPTED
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
 * The sends to the main chat's inbox and its queue, in log order, that no accepted take, steer step or withdraw
 * consumed, with their inboxes, keys and senders. A take commit counts once a success names it: a resume would make an
 * orphan one again, but the replaced run never resumes, so its events move. A withdraw's sends are the office's again
 * (Esc sends them anew, a move to the queue or back sends them to the other inbox, and a delete drops them), so none
 * is moved. Nor is a person's `/model` action: the fresh run starts on the session's model.
 *
 * One kind of consumed send moves too, since no history holds it: an action (a cancelled call's note, a shell its
 * person closed) or a background call's note read since the last turn that answered something. The flow only notes an
 * action for the next answer, and a reply that failed, or was cut off with its run, leaves nothing in the history. A
 * note moves as a quiet one then (`readAgain`): its turn came, and one that started another would fail again and again on
 * a connection that fails. A background call's note that a hold took back, or kept from being sent, is one the run owes
 * (`owed`).
 *
 * `cut` is the rest of what was read since the last turn that ended, in log order: the messages of a turn that failed,
 * or was cut off with its run. `esc` says whether an Esc stopped that turn: one logged since its first take picked a
 * message up, as yian's Stop lasts until a take does.
 */
function unreadSends(entries: readonly RunLogEntry[]): { unread: UnreadSend[]; cut: UnreadSend[]; esc: boolean } {
  const sends = new Map<number, Omit<UnreadSend, "from">>()
  const takes = new Map<number, readonly number[]>()
  /** Where each turn's take picked its messages up: at its first commit, or as it waited, at its first message. */
  const picks = new Map<string, number>()
  const waited = new Set<string>()
  const consumed = new Set<number>()
  const noted = new Set<number>()
  const cut = new Set<number>()
  let answering = false
  /** Where the turn now read began, and where the last Esc landed. */
  let [began, escaped] = [0, 0]
  const read = (seq: number) => {
    consumed.add(seq)
    const send = sends.get(seq)
    if (send === undefined) return
    if (actionOnly(send.message) || noteHandle(send.key) !== null) noted.add(seq)
    else cut.add(seq)
  }
  for (const entry of entries) {
    const record = entry.envelope.record
    if (record instanceof PoolCommitRecord) {
      // A note sent again, or sent once its hold ended, keeps the place of the record it was owed under.
      const again = record.background !== null && "again" in record.background ? record.background.again : null
      const inbox = record.nodeId === START ? SEND_KEYS.get(record.key) : undefined
      if (inbox !== undefined && record.value !== null) {
        const message = TypedValue.fromWire(record.value).toObject() as Message
        // A model the replaced run hadn't taken yet: the fresh run starts on the session's.
        if (modelAction(message)) continue
        const at = again === null ? entry.seq : (sends.get(again)?.at ?? again)
        sends.set(entry.seq, { inbox, at, message, key: record.sendKey, by: record.by })
      } else if (record.take !== null) {
        takes.set(entry.seq, record.take.events)
        // A resume makes the commit a crash dropped again, which picks nothing more up.
        if (!picks.has(record.nodeId)) {
          picks.set(record.nodeId, waited.has(record.nodeId) ? Math.min(...record.take.events) : entry.seq)
        }
      }
    } else if (entry.kind === "node_succeeded") {
      // yian doesn't export the success and step record classes, so their fields are read by the record's kind.
      const commit = (record as { commit?: unknown }).commit
      const taken = typeof commit === "number" ? (takes.get(commit) ?? []) : []
      if (taken.length > 0 && cut.size === 0) began = picks.get(entry.nodeId!)!
      for (const seq of taken) read(seq)
      if (entry.nodeId !== null && MAIN_CHAT.endsTurn(entry.nodeId)) {
        // An answered turn's end puts what it noted in the history.
        if (answering) noted.clear()
        cut.clear()
        answering = false
      }
    } else if (entry.kind === "node_started") {
      if (MAIN_CHAT.turnWorks([entry.nodeId!])) answering = true
    } else if (entry.kind === "node_waiting") {
      waited.add(entry.nodeId!)
    } else if (entry.kind === "interrupted") {
      escaped = entry.seq
    } else if (entry.kind === "inbox_withdrawn") {
      const { inbox, events } = record as { inbox?: unknown; events?: unknown }
      if (!INBOXES.has(inbox as string) || !Array.isArray(events)) continue
      // Event seqs are bigints.
      for (const event of events) consumed.add(Number(event))
    } else if (entry.kind === "node_step") {
      const step = (record as { step?: Record<string, unknown> }).step
      if (step?.kind === "steer" && INBOXES.has(step.inbox as string) && Array.isArray(step.from)) {
        // Step ints are bigints.
        for (const seq of step.from) read(Number(seq))
      }
    }
  }
  const unread = [...sends]
    .filter(([seq]) => !consumed.has(seq) || noted.has(seq))
    .map(([seq, send]) => (noted.has(seq) ? { ...readAgain(send), from: null } : { ...send, from: seq }))
  const turn = [...sends].flatMap(([seq, send]) => (cut.has(seq) ? [{ ...send, from: null }] : []))
  return { unread, cut: turn, esc: escaped > began }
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
