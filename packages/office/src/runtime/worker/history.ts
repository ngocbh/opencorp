/** What a fresh chat run takes from the run it replaces, read from that run's yian run log. */
import {
  type BackgroundCallInfo,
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
import { errorName } from "./rpc.ts"
import { stoppedCalls } from "./stopped_calls.ts"
import { actionOnly, MAIN_CHAT, modelAction } from "../../company/chat_flow.ts"

/** A send of the replaced run that its agent hasn't read: its inbox (the main chat's or its queue), its seq there, its
 *  message, the key the office sent it under, if any, and who sent it (`by`), if its record says. `seq` is null for a
 *  note the replaced run never had (`stopNote`). */
export interface UnreadSend {
  readonly inbox: string
  readonly seq: number | null
  readonly message: Message
  readonly key: string | null
  readonly by: PoolCommitRecord["by"]
}

/** What a fresh run takes from the run it replaces. */
export interface Seeded {
  readonly summary: string
  /** The kept turns, one list of messages each; one trailing empty turn dropped. */
  readonly history: Message[][]
  /** The replaced run's sends its agent hasn't read (`unreadSends`), each with its key, so a shell's note stays the
   *  shell's; then a note of each background call of the main chat the replacement stops (`stopNote`). */
  readonly unread: UnreadSend[]
  /** The type of the error that kept the history from being seeded; `null` when it was seeded. */
  readonly error: string | null
}

/** How the replaced run's log is read: under `env`, that run's environment, with CODE references confined to
 *  `codeRoot`. */
type SeedOptions = { env: (name: string) => string | undefined; codeRoot: string }

/** yian's fixed START id: the commit under this key holds the run's inputs, and a send commits under
 *  `<START>.<inbox>`. */
export const START = "__start__"
/** The inboxes whose unread sends move, by the key a send to each commits under. */
const SEND_KEYS = new Map([MAIN_CHAT.inbox, MAIN_CHAT.queue].map((inbox) => [`${START}.${inbox}`, inbox]))
const INBOXES: ReadonlySet<string> = new Set(SEND_KEYS.values())
// A turn's end in the main chat's LOOP; nested ends such as `chat#3/context/compacted/__end__` don't match.
const TURN_END = new RegExp(`^${MAIN_CHAT.turn.split("/")[0]}#\\d+/__end__$`)

/**
 * The `summary` and `history` the run logged at `log` carried last: its last accepted turn end's, or, when it
 * finished no turn, its START inputs'; and its unread sends to the main chat's inbox and its queue, with a note of each
 * call it left running there, so it is read before the run is cancelled. Never rejects: a failed fold seeds `""` and
 * `[]`, with the error's type in `error`, and still reads the unread sends from the records; a log that can't be read
 * moves none.
 */
export async function readSeed(log: string, options: SeedOptions): Promise<Seeded> {
  let entries: RunLogEntry[] | null = null
  let seeded: Omit<Seeded, "unread">
  try {
    const { records } = await foldRunLog(log, options)
    entries = records.map((record) => record.entry)
    seeded = { ...carried(records), error: null }
  } catch (error) {
    seeded = { summary: "", history: [], error: errorName(error) }
  }
  let unread: UnreadSend[] = []
  try {
    unread = unreadSends(entries ?? [...iterRunRecords(log)])
    unread.push(...stoppedCalls(log).filter((call) => INBOXES.has(call.inbox)).map(stopNote))
  } catch {
    // An unreadable log moves nothing; the fresh run starts all the same.
  }
  return { ...seeded, unread }
}

/** `readSeed`'s `summary` and `history`, from the folded `records`; throws what keeps them from being seeded. */
function carried(records: FoldedRun["records"]): { summary: string; history: Message[][] } {
  let start: unknown = null
  let end: unknown = null
  for (const { entry, value } of records) {
    const record = entry.envelope.record
    // An orphan commit's value is null: no success accepted it.
    if (value === null || !(record instanceof PoolCommitRecord)) continue
    if (TURN_END.test(record.key)) end = value.toObject()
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
 * Two kinds of consumed sends move too, since no history holds them: an action (a cancelled call's note, a shell its
 * person closed) taken since the last turn that answered something, which the flow only notes for the next answer; and
 * a background call's note that a hold took back (Esc's, or the cost cap's) and yian hasn't sent again. One held before
 * it was ever sent is in no record, so it is lost if its worker went without sending it, until yian lists it (yian#2012).
 */
function unreadSends(entries: readonly RunLogEntry[]): UnreadSend[] {
  const sends = new Map<number, Omit<UnreadSend, "seq">>()
  const takes = new Map<number, readonly number[]>()
  const consumed = new Set<number>()
  const noted = new Set<number>()
  const withheld = new Set<number>()
  let answering = false
  const read = (seq: number) => {
    consumed.add(seq)
    if (actionOnly(sends.get(seq)?.message)) noted.add(seq)
  }
  for (const entry of entries) {
    const record = entry.envelope.record
    if (record instanceof PoolCommitRecord) {
      if (record.background !== null && "again" in record.background) withheld.delete(record.background.again)
      const inbox = record.nodeId === START ? SEND_KEYS.get(record.key) : undefined
      if (inbox !== undefined && record.value !== null) {
        const message = TypedValue.fromWire(record.value).toObject() as Message
        // A model the replaced run hadn't taken yet: the fresh run starts on the session's.
        if (modelAction(message)) continue
        sends.set(entry.seq, { inbox, message, key: record.sendKey, by: record.by })
      } else if (record.take !== null) {
        takes.set(entry.seq, record.take.events)
      }
    } else if (entry.kind === "node_succeeded") {
      // yian doesn't export the success and step record classes, so their fields are read by the record's kind.
      const commit = (record as { commit?: unknown }).commit
      for (const seq of typeof commit === "number" ? (takes.get(commit) ?? []) : []) read(seq)
      if (entry.nodeId !== null && TURN_END.test(entry.nodeId)) {
        // An answered turn's end puts what it noted in the history.
        if (answering) noted.clear()
        answering = false
      }
    } else if (entry.kind === "node_started") {
      if (MAIN_CHAT.turnWorks([entry.nodeId!])) answering = true
    } else if (entry.kind === "inbox_withdrawn") {
      const { inbox, events, by } = record as { inbox?: unknown; events?: unknown; by?: PoolCommitRecord["by"] }
      if (!INBOXES.has(inbox as string) || !Array.isArray(events)) continue
      for (const event of events) {
        // Event seqs are bigints.
        const seq = Number(event)
        consumed.add(seq)
        // Only a hold withdraws as the call's own tool.
        if (by?.kind === "tool") withheld.add(seq)
      }
    } else if (entry.kind === "node_step") {
      const step = (record as { step?: Record<string, unknown> }).step
      if (step?.kind === "steer" && INBOXES.has(step.inbox as string) && Array.isArray(step.from)) {
        // Step ints are bigints.
        for (const seq of step.from) read(Number(seq))
      }
    }
  }
  return [...sends]
    .filter(([seq]) => !consumed.has(seq) || noted.has(seq) || withheld.has(seq))
    .map(([seq, send]) => ({ seq, ...send }))
}

/**
 * What the fresh run's agent is told of a background call the replacement stopped, which its history may say still
 * runs: a quiet note in the form of yian's own, which starts no turn and the chat doesn't show. Its key names the call,
 * so a run gets it once.
 */
function stopNote({ handle, inbox, tool, label }: BackgroundCallInfo): UnreadSend {
  const why = "the chat went on in a fresh run. Its outcome is unknown; check before retrying."
  const summary = `${label} (handle \`${handle}\`) was stopped: ${why}`
  const part = { type: "action", tool: "background", summary, arguments: { handle, tool } } as const
  const message: Message = { role: "user", author: label, parts: [part] }
  return { inbox, seq: null, message, key: `background:${handle}:stopped`, by: null }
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
