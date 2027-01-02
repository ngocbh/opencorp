/** What a chat's fresh run is to get of the sends of the run it replaces, read from that run's log records. It drives no
 *  run, so the office reads it too. */
import {
  endedUnfinished,
  inspectRun,
  iterRunRecords,
  type Message,
  PoolCommitRecord,
  type RunInspection,
  type RunLogEntry,
  TypedValue,
} from "@ngocbh/yian/run"
import { endOnce, isKept, keptKey, noteHandle, owed, ownKey, readAgain, stopNote, stoppedCalls } from "./background_notes.ts"
import type { Seed } from "./job.ts"
import { actionOnly, MAIN_CHAT, modelAction } from "../../company/chat_flow.ts"

/** yian's fixed START id: the commit under this key holds the run's inputs, and a send commits under
 *  `<START>.<inbox>`. */
export const START = "__start__"
/** The inboxes whose unread sends move, by the key a send to each commits under. */
const SEND_KEYS = new Map([MAIN_CHAT.inbox, MAIN_CHAT.queue].map((inbox) => [`${START}.${inbox}`, inbox]))
const INBOXES: ReadonlySet<string> = new Set(SEND_KEYS.values())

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

/** The reply of a turn, once it started: its node, which of that node's starts the last one is, from 1, and whether it
 *  finished (`done`). */
export interface TurnReply {
  readonly nodeId: string
  readonly attempt: number
  readonly done: boolean
}

/** Of the run logged at `log`, its records read by `records` and it inspected as `run`: what goes to the fresh run that
 *  replaces it by its seed's `cut` and `without` (`moves`: `Seeded.unread`, none of it quiet), and of the turn cut off
 *  with it, what was read that waits in the history instead (`kept`: all of it once its reply finished), what its take
 *  read (`took`), and its `reply`. */
export function carriedOver(
  log: string,
  records: () => Iterable<RunLogEntry>,
  run: RunInspection,
  { cut, without = [] }: Pick<Seed, "cut" | "without">,
): { moves: UnreadSend[]; kept: UnreadSend[]; took: Message[]; reply: TurnReply | null } {
  const sends = unreadSends(records())
  const { took, reply } = sends
  const open = run.status !== "failed" && !sends.esc && !reply?.done
  const answers = open && (cut === "answer" || cut === "again")
  const waits = ({ key }: UnreadSend) => !answers || (cut === "answer" && isKept(key))
  const key = ({ key, at }: UnreadSend) => (isKept(key) ? key : keptKey(key ?? at))
  const calls = run.background.filter((call) => INBOXES.has(call.inbox))
  const moves = [
    ...sends.unread.filter(({ at }) => !without.includes(at)),
    ...sends.cut.filter((send) => !waits(send)).map((send) => ({ ...send, key: key(send) })),
    ...owed(log, calls).map((note) => ({ ...note, from: note.at })),
  ]
    .map((send) => ({ ...send, key: ownKey(send.message, send.key) }))
    .sort((a, b) => a.at - b.at)
  const ended = stoppedCalls({ ...run, background: calls }, records)
  moves.push(...ended.map((call) => ({ ...stopNote(call, run.lastSeq ?? 0), from: null })))
  return { moves, kept: sends.cut.filter(waits), took, reply }
}

/** A send a fresh run was to get from the run it replaced: when it came there (`sent`), and its seq in the fresh run,
 *  null when that doesn't have it (`took`). */
export interface DueSend extends UnreadSend {
  readonly sent: string
  readonly took: number | null
}

/** What the fresh run logged at `to` was to get from the run it replaced, logged at `log`, by its `seed`, in the order
 *  its worker gives it (`Seeded.unread`), and whether it has each, by its key: an end's note is loud or quiet by
 *  whether the chat's notes were held then. Read from the records alone, none over `maxLineBytes` long; throws what
 *  keeps a log from being read. */
export function dueSends(
  log: string,
  seed: Pick<Seed, "cut" | "without">,
  to: string,
  options: { maxLineBytes: number },
): DueSend[] {
  const took = new Map<string, number>()
  for (const { seq, envelope } of iterRunRecords(to, options)) {
    const { record } = envelope
    if (record instanceof PoolCommitRecord && record.sendKey !== null) took.set(endOnce(record.sendKey), seq)
  }
  const sent = new Map<number, string>()
  const records = function* () {
    for (const entry of iterRunRecords(log, options)) {
      sent.set(entry.seq, entry.at)
      yield entry
    }
  }
  const { moves } = carriedOver(log, records, inspectRun(log, options), seed)
  return moves.map((send) => ({
    ...send,
    sent: sent.get(send.at)!,
    took: send.key === null ? null : (took.get(endOnce(send.key)) ?? null),
  }))
}

/**
 * The sends to the main chat's inbox and its queue, in log order, that no accepted take, steer step or withdraw
 * consumed, with their inboxes, keys and senders. A take commit counts once a success names it: a resume would make an
 * orphan one again, but the replaced run never resumes, so its events move. A withdraw's sends are the office's again
 * (Esc sends them anew, a move to the queue or back sends them to the other inbox, and a delete drops them), so none
 * is moved. Nor is a person's `/model` action: the fresh run starts on the session's model.
 *
 * One kind of consumed send moves too, since no history may hold it: an action (a cancelled call's note, a shell its
 * person closed) or a background call's note read since the last turn that ended having read a message, answered or, as
 * the chat closed, not. The flow only notes an action for the next such turn, and of a turn that failed, or was cut off
 * with its run, the history has a note only with the steps of its reply, so the next reply may read it twice. A note
 * moves as a quiet one then (`readAgain`): its turn came, and one that started another would fail again and again on a
 * connection that fails. A background call's note that a hold took back, or kept from being sent, is one the run owes
 * (`owed`).
 *
 * `cut` is the rest of what was read since the last turn that ended, in log order: the messages of a turn that failed,
 * or was cut off with its run. `took` is what that turn's take read, a background call's note too, but no action, and
 * `reply` its reply, null before one started. `esc` says whether an Esc stopped that turn: one logged since its first
 * take picked a message up, as yian's Stop lasts until a take does.
 */
function unreadSends(entries: Iterable<RunLogEntry>): {
  unread: UnreadSend[]
  cut: UnreadSend[]
  took: Message[]
  reply: TurnReply | null
  esc: boolean
} {
  const sends = new Map<number, Omit<UnreadSend, "from">>()
  const takes = new Map<number, readonly number[]>()
  /** Where each turn's take picked its messages up: at its first commit, or as it waited, at its first message. */
  const picks = new Map<string, number>()
  const waited = new Set<string>()
  const consumed = new Set<number>()
  const noted = new Set<number>()
  const cut = new Set<number>()
  const took = new Set<number>()
  let reply = null as TurnReply | null
  /** Whether the turn now read has read more than actions. */
  let said = false
  /** Where the turn now read began, and where the last Esc landed. */
  let [began, escaped] = [0, 0]
  const read = (seq: number) => {
    consumed.add(seq)
    const send = sends.get(seq)
    if (send === undefined) return
    said ||= !actionOnly(send.message)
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
    } else if (entry.kind === "node_started") {
      const { nodeId } = entry
      if (MAIN_CHAT.isReply(nodeId)) reply = { nodeId: nodeId!, attempt: (reply?.attempt ?? 0) + 1, done: false }
    } else if (entry.kind === "node_succeeded") {
      if (reply !== null && entry.nodeId === reply.nodeId) reply = { ...reply, done: true }
      // yian doesn't export the success and step record classes, so their fields are read by the record's kind.
      const commit = (record as { commit?: unknown }).commit
      const taken = typeof commit === "number" ? (takes.get(commit) ?? []) : []
      if (taken.length > 0 && cut.size === 0) began = picks.get(entry.nodeId!)!
      for (const seq of taken) {
        read(seq)
        took.add(seq)
      }
      if (entry.nodeId !== null && MAIN_CHAT.endsTurn(entry.nodeId)) {
        // Its end puts what it read, and what was noted before, in the history.
        if (said) noted.clear()
        cut.clear()
        took.clear()
        reply = null
        said = false
      }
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
  const heard = [...sends].flatMap(([seq, { message }]) => (took.has(seq) && !actionOnly(message) ? [message] : []))
  return { unread, cut: turn, took: heard, reply, esc: escaped > began }
}

/** Whether a model replied in `turn`, so its messages don't fail every reply: not when the reply failed or was cut off,
 *  whatever it did before. */
export function replied(turn: readonly Message[]): boolean {
  return turn.some((message) => message.role === "assistant") && !endedUnfinished(turn)
}

/** Whether a run of `status` could still be moved on, so its end is a cancel. Not an `unstarted` one: yian refuses to
 *  cancel a log cut inside its run start, and nothing can move it on. */
export function needsCancel(status: RunInspection["status"]): boolean {
  return status === "running" || status === "waiting" || status === "stopped" || status === "crashed"
}
