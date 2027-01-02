/** The run worker: read jobs from the office, run each with Yian and report it; exit after the last. */
import fs from "node:fs"
import path from "node:path"
import {
  advance,
  cancel,
  close as closeInbox,
  complete,
  type ComposedFlow,
  DeliveryRefused,
  interrupt,
  RebindRefused,
  release,
  RunBusyError,
  runFlow,
  send,
  withdraw,
} from "@ngocbh/yian"
import {
  cancelBackground,
  disposeBackground,
  type EventHook,
  holdNotes,
  inspectRun,
  type NoteEvent,
  type NoteHold,
  iterRunRecords,
  iterRunRecordsBackwards,
  LiveChannel,
  type LiveFollowFrame,
  PoolCommitRecord,
  type RunInspection,
  type RunResult,
  runLogPath,
} from "@ngocbh/yian/run"
import {
  AuthError,
  ConnectionFault,
  ConnectionUnavailable,
  type ConnectionUnavailableReason,
  isStorageError,
  onRefreshes,
  waitForRefreshes,
} from "@ngocbh/yian/llm_clients"
import { loadSkills, type Skill } from "@ngocbh/yian/skills"
import { isKept } from "./background_notes.ts"
import { cancelReplaced, readSeed } from "./history.ts"
import { MAIN_CHAT } from "../../company/chat_flow.ts"
import { loadConfined } from "../../company/flows.ts"
import { type Channel, ChannelClosed, type Frame, FrameTooLarge, fdChannel } from "./channel.ts"
import { flowFiles, flowStepCalls } from "./wraps.ts"
import {
  Delivery,
  type DeliveryBy,
  type Job,
  MESSAGE_MOVED,
  parseJob,
  SEED_GIVEN,
  SignersFrame,
  STOP_REASON,
  type WorkerEnv,
} from "./job.ts"
import { RunMedia, type StoredFile } from "./media.ts"
import { RemoteMemory } from "./remote_memory.ts"
import {
  askUserStub,
  BACKGROUND_NOTE,
  errnoFields,
  errorMessage,
  errorName,
  gateHook,
  plainAuthError,
  remoteTool,
  REPLY_TYPES,
  Rpc,
  SIGN_IN_UNUSABLE,
  TOOL_NOTE,
} from "./rpc.ts"
import { START } from "./unread_sends.ts"

export const EXIT_OK = 0
export const EXIT_FAILED = 1
export const EXIT_ORPHANED = 3
/** How long, in ms, a worker keeps answering deliveries after its last frame, waiting for the office to close. */
export const LINGER_MS = 5000

/** How yian reads an environment variable (yian doesn't export its own `Env` type). */
type Env = (name: string) => string | undefined

/** The person's listed skills that exist, in `names` order; a personal skill shadows a shared one of the same name. */
export function pickSkills(pin: string, handle: string, names: string[]): Map<string, Skill> {
  const found = loadSkills([path.join(pin, "people", handle, "skills"), path.join(pin, "shared", "skills")], {
    skipInvalid: true,
  })
  return new Map(names.filter((name) => found.has(name)).map((name) => [name, found.get(name)!]))
}

/** Yian's `tools`: each office group as remote tools, plus the question stub under yian's `ask` slot, which serves
 *  the agent tool `ask_user` and a flow's `ask` node. A group whose one tool has the group's name is that tool, which
 *  the model calls by its own name rather than `<group>_<tool>`. */
export function jobTools(job: Job, rpc: Rpc) {
  return {
    ...Object.fromEntries(
      Object.entries(job.groups).map(([group, specs]) => {
        const tools = specs.map((spec) => remoteTool(rpc, group, spec))
        return [group, tools.length === 1 && specs[0]!.name === group ? tools[0]! : tools]
      }),
    ),
    ask: askUserStub(rpc),
  }
}

/** The memory inputs of the job's flow, by name: each the office's memory of that name, over the channel, writable
 *  when the job marks it so. */
export function jobMemory(job: Job, rpc: Rpc): Record<string, RemoteMemory> {
  const memory = (name: string) => new RemoteMemory(rpc, name, { writable: job.writable.includes(name) })
  return Object.fromEntries(job.memory.map((name) => [name, memory(name)]))
}

/** A delivery's answer: a `deliver_reply` without its `type` and `id`. */
type Outcome =
  | {
      seq: number | null
      files?: StoredFile[]
      closed?: string[]
      withdrawn?: { seq: number; value: unknown }[]
      already_read?: number[]
      already_withdrawn?: number[]
      turn_over?: boolean
      handles?: string[]
    }
  | { refused: string }
  | { failed: string }

/** A queued delivery; a `moved` one is a message moved from the replaced run, which the office never sent, and
 *  `moved` hears its seq once applied, or null when it wasn't. `early`, once tried ahead of its turn, settles with
 *  whether it was applied and answered then. */
type Queued = { delivery: Delivery; moved: ((seq: number | null) => void) | null; early: Promise<boolean> | null }

/** Tries a delivery ahead of those queued before it: its outcome once applied, null when it goes in its turn after all.
 *  Null at once for one that always does. Never rejects. */
type Ahead = (delivery: Delivery) => Promise<Outcome | null> | null

/**
 * The deliveries a worker applies to its run, in order, each answered by one `deliver_reply`; a moved one is answered
 * by nobody, and writes a stderr line instead when it isn't applied.
 *
 * `held` keeps them queued until the run can take them; `open` applies them one at a time; `refusing` answers each
 * `refused: "not_started"` at once.
 */
class Deliveries {
  #state: "held" | "open" | "refusing" = "held"
  #queue: Queued[] = []
  #busy = false
  #idle: (() => void)[] = []
  #apply: ((delivery: Delivery) => Promise<Outcome>) | null = null
  #ahead: Ahead = () => null
  readonly #reply: (frame: Frame) => Promise<void>
  /** Settles once the last reply is written (or couldn't be). */
  #written: Promise<void> = Promise.resolve()

  /** Deliveries answered through `reply`, which settles once the frame is written or can't be. */
  constructor(reply: (frame: Frame) => Promise<void>) {
    this.#reply = reply
  }

  /** Sets how a delivery is applied, once the run's log is known, and how one that waits for another is tried first. */
  bind(apply: (delivery: Delivery) => Promise<Outcome>, ahead: Ahead = () => null): void {
    this.#apply = apply
    this.#ahead = ahead
  }

  /** Queues `delivery` last. On an open, idle queue it is applied before this returns. */
  push(delivery: Delivery): void {
    this.#queue.push({ delivery, moved: null, early: null })
    this.#pump()
  }

  /** Queues `deliveries` ahead of everything queued, in their order. With `moved`, they are messages moved from the
   *  replaced run: none gets a `deliver_reply`, and `moved` hears each one's seq once applied, or null when it wasn't. */
  pushFront(deliveries: readonly Delivery[], moved?: (delivery: Delivery, seq: number | null) => void): void {
    const queued = deliveries.map((delivery) => ({
      delivery,
      moved: moved === undefined ? null : (seq: number | null) => moved(delivery, seq),
      early: null,
    }))
    this.#queue.unshift(...queued)
    this.#pump()
  }

  /** Starts applying the queued deliveries, without waiting for them; a no-op unless held. */
  open(): void {
    if (this.#state !== "held") return
    this.#state = "open"
    this.#pump()
  }

  /** Answers every queued and later delivery `refused: "not_started"`; a no-op once open. */
  refuse(): void {
    if (this.#state === "open") return
    this.#state = "refusing"
    this.#pump()
  }

  /** Resolves once nothing is queued or being applied and every reply is written; on a held queue with deliveries
   *  queued, only after `open()` or `refuse()`. */
  async drained(): Promise<void> {
    if (this.#busy || this.#queue.length > 0) await new Promise<void>((resolve) => this.#idle.push(resolve))
    // The worker exits soon after, and a write still in flight at exit is lost. Frames are written in order, so the
    // last reply written means every one is.
    await this.#written
  }

  #pump(): void {
    if (this.#state === "refusing") {
      for (const queued of this.#queue.splice(0)) this.#answer(queued, { refused: "not_started" })
    } else if (this.#state === "open" && this.#queue.length > 0) {
      if (!this.#busy) {
        this.#busy = true
        // `#run` never rejects: `#apply` is bound before `open()`, and the applier catches every error.
        void this.#run(this.#queue.shift()!).finally(() => {
          this.#busy = false
          this.#pump()
        })
      }
      for (const queued of this.#queue) queued.early ??= this.#tried(queued)
      return
    }
    if (!this.#busy && this.#queue.length === 0) for (const resolve of this.#idle.splice(0)) resolve()
  }

  /** Tries `queued` ahead of its turn (`Ahead`), and answers it if that applied it; whether it did. */
  #tried(queued: Queued): Promise<boolean> | null {
    const tried = this.#ahead(queued.delivery)
    if (tried === null) return null
    return tried.then((outcome) => {
      if (outcome !== null) this.#answer(queued, outcome)
      return outcome !== null
    })
  }

  // Calls `apply` before its first await, so a delivery to the live run commits in this tick.
  async #run(queued: Queued): Promise<void> {
    if (queued.early !== null && (await queued.early)) return
    this.#answer(queued, await this.#apply!(queued.delivery))
  }

  /** Sends `queued`'s `deliver_reply`; for a moved one, tells its `moved` instead, with a stderr line when it wasn't
   *  applied. */
  #answer({ delivery, moved }: Queued, outcome: Outcome): void {
    if (moved === null) {
      this.#written = this.#reply({ type: "deliver_reply", id: delivery.id, ...outcome })
      return
    }
    if ("refused" in outcome || "failed" in outcome) {
      // The reason or the error's type only: the message's text is the person's.
      const why = "refused" in outcome ? outcome.refused : outcome.failed
      process.stderr.write(`opencorp __worker: a moved message was not delivered (${why})\n`)
    }
    moved("seq" in outcome ? outcome.seq : null)
  }
}

/** Applies a delivery to the run at `log` through yian, confined to `codeRoot` as the run is; never rejects. A
 *  refusal is answered with its reason, any other error with its name only, since a yian message can quote a
 *  value. A delivery calls no model, so it takes no connections. */
function applier(log: string, media: RunMedia, env: Env, codeRoot: string): (delivery: Delivery) => Promise<Outcome> {
  const options = { env, codeRoot }
  return async (delivery) => {
    try {
      switch (delivery.op) {
        case "send": {
          // Stored at once unless a file is still to copy, so a send applied as the run goes live commits in that tick.
          const stored = media.store(delivery.event, delivery.from ?? log)
          const { event, files } = stored instanceof Promise ? await stored : stored
          const sent = { ...options, key: delivery.key ?? null, by: delivery.by ?? null }
          const seq = await send(log, delivery.inbox, event, sent)
          return files.length === 0 ? { seq } : { seq, files }
        }
        case "complete":
          return { seq: await complete(log, delivery.call_id, delivery.result, { ...options, by: delivery.by ?? null }) }
        case "release": {
          const released = { ...options, note: delivery.note ?? null, by: delivery.by ?? null }
          return { seq: await release(log, delivery.call_id, released) }
        }
        case "close":
          return { seq: await closeInbox(log, delivery.inbox, options) }
        case "withdraw": {
          const by = delivery.by ?? null
          if (delivery.events === undefined) {
            const taken = await withdraw(log, delivery.inbox, { ...options, by })
            return { seq: null, withdrawn: taken.map(({ seq, value }) => ({ seq, value })) }
          }
          const named = await withdraw(log, delivery.inbox, { ...options, events: delivery.events, by })
          return {
            seq: null,
            withdrawn: named.withdrawn.map(({ seq, value }) => ({ seq, value })),
            already_read: [...named.alreadyRead],
            already_withdrawn: [...named.alreadyWithdrawn],
          }
        }
        case "interrupt": {
          const by = delivery.by ?? null
          const fence = delivery.seen === undefined || by === null ? delivery.seen : seenOwnSend(log, delivery.seen, by)
          const seen = fence === undefined ? {} : { seen: fence }
          const cut = await interrupt(log, delivery.inbox, { ...options, until: delivery.until, by, ...seen })
          const over = cut.turnOver === undefined ? {} : { turn_over: cut.turnOver }
          return { seq: cut.seq, closed: cut.calls.map((call) => call.callId), ...over }
        }
        case "cancel":
          return { seq: null, closed: (await cancel(log, { codeRoot })).map((call) => call.callId) }
        case "cancel_background": {
          const named = delivery.handles === undefined ? {} : { handles: delivery.handles }
          const cut = await cancelBackground(log, delivery.inbox, { ...options, ...named, by: delivery.by ?? null })
          return { seq: cut.seq, handles: [...cut.handles] }
        }
      }
    } catch (error) {
      if (error instanceof DeliveryRefused) return { refused: error.reason }
      return { failed: errorName(error) }
    }
  }
}

/**
 * `seen` raised to the seq of the newest send `by` made to the run at `log` after it, read back from the log's end, so
 * a turn the person's own message started counts as seen though their view showed nothing of it yet. The worker
 * applies deliveries in the order the office gives them, so each send of theirs that reached the office before their
 * Esc is in the log, and none after it. `seen` as it is when the log can't be read.
 */
export function seenOwnSend(log: string, seen: number, by: DeliveryBy): number {
  try {
    for (const entry of iterRunRecordsBackwards(log, { kinds: ["pool_commit"] })) {
      if (entry.seq <= seen) break
      const record = entry.envelope.record
      if (entry.nodeId !== START || !(record instanceof PoolCommitRecord)) continue
      if (record.by?.kind === by.kind && record.by.name === by.name) return entry.seq
    }
  } catch {
    // Without its own send, the fence is the view's: at worst the Esc cuts nothing of a turn it hadn't shown.
  }
  // An Esc sent again after its worker died is raised at that time, so to a send of theirs after the press if one
  // landed meanwhile: a narrow window, in which the Esc may stop that send's turn too.
  return seen
}

/** The calls a run waits on, in a frame's field names; `held` for a call the office's gate held. */
function wireWaits(waits: RunInspection["waits"]): Frame[] {
  return waits.map((w) => ({
    node: w.node,
    call_id: w.callId,
    tool: w.tool,
    inbox: w.inbox,
    deadline: w.deadline,
    settled: w.settled,
    held: w.held,
  }))
}

/** The connections a run may use, `allowed` (its job's `allow_connections`), as the office says them. */
function mayUse(allowed: readonly string[]): string {
  if (allowed.length === 1) return `a run may use only its own connection, '${allowed[0]}'`
  const names = allowed.map((name) => `'${name}'`)
  return `a run may use only the connections ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
}

/** What the office says when an agent of a run's flow asks for a connection the run may not use, for a run that may
 *  use `allowed`: Yian's words name the other by how it found it (a provider's default, or its key's variable) and the
 *  host's options. */
export function otherConnection(allowed: readonly string[]): string {
  return `${mayUse(allowed)}; an agent of its flow asked for another`
}

/** Why a fresh run can't have a connection an agent of its flow asks for, after what it asked for: nothing for one the
 *  run may not use, which the connections it may use say. */
const UNAVAILABLE: Readonly<Record<ConnectionUnavailableReason, string>> = {
  not_allowed: "",
  no_such_connection: ", which the office doesn't have",
  variable_unset: ", which the office never gives a run",
  no_default: ", which the office doesn't have",
  other_provider: ", which is another provider's",
}

/** What the office says when a fresh run's start refuses a connection an agent of its flow asks for (`error`), for a
 *  run that may use `allowed`, on its own connection `own`: what the flow asked for and why it can't have it, by its
 *  `reason`, then the connections the run may use; when it is the run's own that is gone, only that. Yian's words name
 *  how its CLI adds or allows a connection, which the office doesn't, and a provider's default by its name in the store
 *  or its key's variable. */
export function unavailableConnection(
  error: ConnectionUnavailable,
  allowed: readonly string[],
  own: string | null = null,
): string {
  if (error.reason === "no_such_connection" && error.connection !== null && error.connection === own) {
    return `the run's own connection, '${own}', is gone from the office`
  }
  const asked =
    error.reason === "variable_unset"
      ? "a key from the environment"
      : error.reason === "other_provider"
        ? `the ${error.provider} provider on the connection '${error.connection}'`
        : error.connection !== null
          ? `the connection '${error.connection}'`
          : error.provider !== null
            ? `the ${error.provider} provider's default connection`
            : "the default connection"
  const why = UNAVAILABLE[error.reason] ?? ", which it can't have"
  const may = allowed.length === 0 ? "" : `; ${mayUse(allowed)}`
  return `an agent of the run's flow asks for ${asked}${why}${may}`
}

/** What the office says when the memory input `memory` of a run's flow has no login to embed with: its provider's
 *  default connection, `connection` as Yian requested it, is gone or isn't one the run may use. No rebind helps. */
export function memoryLoginGone(memory: string, connection: string): string {
  return (
    `the memory '${memory}' has no login to embed with: its provider's default connection, '${connection}', is gone ` +
    "or isn't one this run may use; the office's owner must restore it"
  )
}

/** `error`'s message for the office to show, for a job on `job`'s connections. A connection a fresh run can't have, a
 *  memory's lost login, and an agent's ask for a connection the run may not use (not in `allow_connections`) get the
 *  office's words (`unavailableConnection`, `memoryLoginGone`, `otherConnection`). Any other `ConnectionFault`'s says
 *  which connection the run can't use and why, and Yian keeps paths and secrets out of it. yian's other credential
 *  store errors (an `AuthError` that isn't plain) may name the auth file, which the office never shows a person: fixed
 *  text in their place, and a line here naming the error's type. */
export function shownMessage(error: unknown, job: Job | null): string {
  const allowed = job?.allow_connections ?? []
  const own = job?.llm_config?.connection
  if (error instanceof ConnectionUnavailable) {
    return unavailableConnection(error, allowed, typeof own === "string" ? own : null)
  }
  if (error instanceof ConnectionFault && error.memory !== null) return memoryLoginGone(error.memory, error.connection)
  const asked = error instanceof ConnectionFault && error.recordedId === null && !allowed.includes(error.connection)
  if (allowed.length > 0 && asked) return otherConnection(allowed)
  if (error instanceof ConnectionFault || plainAuthError(error) || !(error instanceof AuthError)) return errorMessage(error)
  process.stderr.write(`opencorp __worker: ${SIGN_IN_UNUSABLE} (${error.constructor.name})\n`)
  return SIGN_IN_UNUSABLE
}

/** What the office reads of a connection or store fault that ended a job, beside its message: a `ConnectionFault`'s
 *  code, the name its run asked for the connection by, whether the run had bound it (`bound`: a call went out on it,
 *  maybe one that never finished), the provider it had there, or that its agent asks for (null when unknown), the one
 *  the flow itself writes for that agent, if it does (`written_provider`), so only a login of that one helps, and the
 *  memory input that needed it, if one did (`connection_fault`), so the office can tell its run's own connection gone
 *  or changed from an agent's ask for another or a memory's lost login; of one that kept a fresh run from starting, so
 *  it has no log (a `ConnectionUnavailable`), the name asked for (null: a default) and `written_provider`
 *  (`start_refused`); a store fault's (`StorageError`) `retryable` and `damaged` (`storage_fault`). Nothing for any
 *  other error. None holds a path or a secret. */
export function faultFields(error: unknown): Frame {
  if (error instanceof ConnectionUnavailable) {
    return { start_refused: { connection: error.connection, written_provider: error.writtenProvider } }
  }
  if (error instanceof ConnectionFault) {
    const memory = error.memory === null ? {} : { memory: error.memory }
    const { code, connection, provider, recordedId, writtenProvider } = error
    const written = writtenProvider === null ? {} : { written_provider: writtenProvider }
    return { connection_fault: { code, connection, provider, bound: recordedId !== null, ...written, ...memory } }
  }
  if (isStorageError(error)) return { storage_fault: { retryable: error.retryable, damaged: error.damaged } }
  return {}
}

/** A waiting run's `status`, `waits` and `failure` as its log says now. */
function waitingFields(log: string): Frame {
  const inspection = inspectRun(log)
  return { status: inspection.status, waits: wireWaits(inspection.waits), failure: inspection.failure }
}

/** Whether an `advance` that threw `error` was refused before it appended anything, so the office may start a fresh
 *  run in its place: a yian refusal (each is a `RangeError`: `LoadError`, `DefaultsMismatchError`, a resume refusal
 *  such as a memory whose settings differ from the recorded ones, a `RebindRefused`) and nothing of its own appended.
 *  A job that forgot the run's connections can't reach here: the `Job` requires them. */
export function notResumed(error: unknown, appended: boolean): boolean {
  return error instanceof RangeError && !appended
}

/** For an error reading a run log that a host can't fix by trying again, its errno code (`ENOENT`, `ENOTDIR`: the log
 *  or its folder is gone; `EINVAL`: it isn't a regular file, such as a FIFO, which yian refuses to read) or its type
 *  (a `RangeError`: a line that isn't a record this version reads); else null. Never its message, which quotes the
 *  log's path and values. */
export function unreadableLog(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === "ENOENT" || code === "ENOTDIR" || code === "EINVAL") return code
  return error instanceof RangeError ? errorName(error) : null
}

/** The record kinds an `advance` starts each of its appends with; no delivery writes any of them. */
const ADVANCE_KINDS = ["run_resumed", "node_woken", "node_started"]

/** Whether `advance` appended a record of its own to `log` after seq `before`; true when unsure. Each of its appends
 *  starts with a `run_resumed`, `node_woken` or `node_started` record, and no delivery writes any of them, so a
 *  delivery that lands after `advance` let go of the log, or a torn-tail repair, doesn't count. */
export function advanceAppended(log: string, before: number | null): boolean {
  if (before === null) return true
  try {
    for (const record of iterRunRecords(log, { payloads: false, kinds: ADVANCE_KINDS })) {
      if (record.seq > before) return true
    }
    return false
  } catch {
    return true
  }
}

/** The fields of an event's data that carry a run's values, which the office never reads from an event frame; a
 *  `NodeExpanded`'s `grow.seed` is one too. */
const VALUE_KEYS = ["output", "arguments", "result"]

/** The fields of an event's data the office reads (`SessionActor.#event`, `OpenNodes.apply`), besides `failure`'s
 *  `node_id`; `scope` and `scopes` name the flow call scopes a failure or an interrupt ends, `nodes` the agents
 *  an interrupt stops, and `connection` and `provider` what a model call ran on, which its charge prices. */
export const READ_KEYS = [
  "node_id", "call_id", "call_ids", "reason", "usage", "model", "connection", "provider", "error_type", "scope",
  "scopes", "nodes",
]

/** The smaller forms of an event's `data` to send when its frame is over the limit, largest first: when it has a
 *  value field, `data` with each value set to null (a `NodeExpanded` keeps its `grow.prune`), then only the fields
 *  the office reads, so a stubbed event still names its node, call and model call usage and connection, and says when
 *  it had no error. */
export function eventStubs(data: Record<string, unknown>): Frame[] {
  const stubs: Frame[] = []
  const grow = data.grow
  const growing = typeof grow === "object" && grow !== null && !Array.isArray(grow)
  if (growing || VALUE_KEYS.some((key) => Object.hasOwn(data, key))) {
    const stub: Frame = { ...data }
    for (const key of VALUE_KEYS) if (Object.hasOwn(stub, key)) stub[key] = null
    if (growing) stub.grow = { ...grow, seed: null }
    stubs.push(stub)
  }
  const minimal: Frame = {}
  for (const key of READ_KEYS) if (Object.hasOwn(data, key)) minimal[key] = data[key]
  if (data.error === null) minimal.error = null
  const failure = data.failure
  if (typeof failure === "object" && failure !== null && !Array.isArray(failure)) {
    minimal.failure = Object.hasOwn(failure, "node_id") ? { node_id: (failure as Frame).node_id } : {}
  }
  stubs.push(minimal)
  return stubs
}

/**
 * The worker's follow of its run's live channel: each follow frame goes to the office as `{type: "stream", frame}`.
 * `serve` makes one per job; `runJob` binds it to the run call's channel, which it follows from inside the first frame;
 * the office's `follow` frame restarts it with a fresh snapshot.
 */
class LiveFollow {
  readonly #channel: Channel
  #again: (() => void) | null = null
  #close: (() => void) | null = null

  /** A follow whose frames go out on `channel`. */
  constructor(channel: Channel) {
    this.#channel = channel
  }

  /** Follows `live` from inside its first frame. */
  bind(live: LiveChannel): void {
    const unsubscribe = live.subscribe(() => {
      unsubscribe()
      // `wrap` sets `last_seq` when the run boundary opens the log, so a snapshot before the first frame would be
      // stale for an advance. The channel updates its state before it sends, so this snapshot already includes this
      // frame.
      let stop = live.follow(this.#forward)
      this.#again = () => {
        stop()
        stop = live.follow(this.#forward)
      }
      this.#close = () => stop()
    })
  }

  /** Stops the current follow and follows again, from a fresh snapshot; a no-op until following has started. */
  again(): void {
    this.#again?.()
  }

  /** Stops the current follow for good: the worker moves on to its next job. */
  close(): void {
    this.#close?.()
    this.#again = null
    this.#close = null
  }

  /** Sends `frame` as a `stream` frame; a `record` frame over the channel's limit goes without its `line`, which the
   *  office reads from the log. */
  readonly #forward = (frame: LiveFollowFrame): void => {
    const bare =
      frame.type === "record" ? () => [{ type: "stream", frame: { type: "record", seq: frame.seq } }] : undefined
    // Not awaited: `send` hands the bytes over before its first await, so frames keep call order with the awaited
    // `event` and `result` frames.
    this.#channel.send({ type: "stream", frame }, bare).catch((error: unknown) => {
      if (error instanceof ChannelClosed) return
      process.stderr.write(`opencorp __worker: a live frame was not sent (${errorName(error)})\n`)
    })
  }
}

/** One job's state: whether it finished, its deliveries, its stop and its run's live follow. */
class JobState {
  finished = false
  readonly follow: LiveFollow
  readonly deliveries: Deliveries
  readonly stopper = new AbortController()

  constructor(channel: Channel) {
    this.follow = new LiveFollow(channel)
    // A reply that can't be sent (a closed channel) has nobody to read it.
    this.deliveries = new Deliveries((frame) => channel.send(frame).catch(() => {}))
  }
}

/** The frames that end a kept worker's waits, in order: `done`, `start`, a `stop` once the job finished, and null
 *  once the office closed the channel. */
class Mailbox {
  readonly #frames: (Frame | null)[] = []
  #waiter: ((frame: Frame | null) => void) | null = null

  put(frame: Frame | null): void {
    const waiter = this.#waiter
    this.#waiter = null
    if (waiter !== null) waiter(frame)
    else this.#frames.push(frame)
  }

  take(): Promise<Frame | null> {
    if (this.#frames.length > 0) return Promise.resolve(this.#frames.shift()!)
    return new Promise((resolve) => (this.#waiter = resolve))
  }
}

/** What `serve` and `readFrames` share: the current job's state, whether the worker is parked, the mailbox, the
 *  background notes it holds, the labels others sign its run's inboxes with, and whether the office detached it. */
interface WorkerState {
  job: JobState
  parked: boolean
  readonly mail: Mailbox
  readonly notes: NoteHolder
  readonly signers: Signers
  /** The office let the worker go without stopping its run (`detach`): it exits as a crash would, its background
   *  calls left open for the run's next advance to re-attach. */
  detached: boolean
}

/** The labels others sign the worker's run's inboxes with now (yian's `background.signers`): each job's, until a
 *  `signers` frame replaces them. */
interface Signers {
  labels: readonly string[]
}

/**
 * The hold this worker keeps on its run's background notes (yian's `holdNotes`): at most one, taken for a `hold_notes`
 * job before its run call and at a `hold_notes` frame, let go at a `release_notes` frame. A hold or release waits for
 * the one before it, and a failure is a stderr line by its type: the notes then go as they would.
 */
class NoteHolder {
  #log: string | null = null
  #held: Promise<NoteHold | null> | null = null
  #last: Promise<unknown> = Promise.resolve()

  /** The run whose notes it holds from now: a hold on another run's is let go first. */
  async bind(log: string): Promise<void> {
    if (this.#log === log) return
    if (this.#held !== null) await this.release()
    this.#log = log
  }

  /** Holds the run's notes; a no-op while held, or before a run is bound. */
  hold(): Promise<unknown> {
    const log = this.#log
    if (log === null || this.#held !== null) return this.#last
    const held = this.#last.then(() => holdNotes(log)).catch((error: unknown) => {
      process.stderr.write(`opencorp __worker: notes not held (${errorName(error)})\n`)
      return null
    })
    this.#held = held
    this.#last = held
    return held
  }

  /** Lets the hold go, so the notes it owes go; a no-op while none is held. */
  release(): Promise<unknown> {
    const held = this.#held
    if (held === null) return this.#last
    this.#held = null
    this.#last = held.then(async (hold) => {
      try {
        await hold?.release()
      } catch (error) {
        process.stderr.write(`opencorp __worker: notes not let go (${errorName(error)})\n`)
      }
    })
    return this.#last
  }
}

/** Whether `job` is the next job a worker kept after `previous` may run: an `advance` of the same session, run, log
 *  and pin. */
function nextOf(previous: Job, job: Job): boolean {
  return (
    job.kind === "advance" &&
    job.session_id === previous.session_id &&
    job.run_id === previous.run_id &&
    job.log === previous.log &&
    job.pin === previous.pin
  )
}

/** The jobs a worker runs outside a yian run of its own, by kind, passed in by the office's entry (`main.ts`) so this
 *  module loads none of them. */
export interface JobHandlers {
  /** A `check` job: the one-reply model check; the job's problem, or null when there is none. */
  check(job: Job, env: WorkerEnv, signal: AbortSignal): Promise<string | null>
  /** A `classify` job: Auto's check on one command; the flow's raw output, the model that answered and the calls'
   *  token usage. Rejects when the check couldn't judge, with an error whose `model` and `usage` say what it spent. */
  classify(job: Job, env: WorkerEnv, signal: AbortSignal): Promise<{ output: unknown } & Spent>
}

/** What a `classify` job spent: the model that answered and its calls' token usage. */
interface Spent {
  model: string | null
  usage: { input_tokens: number; output_tokens: number } | null
}

/** The `model` and `usage` of a failed `classify` job's `error`, each only when it reads as one, so the office can
 *  charge what the job spent. */
function spentFields(error: unknown): Partial<Spent> {
  const { model, usage } = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>
  const fields: Partial<Spent> = {}
  if (model === null || typeof model === "string") fields.model = model
  const counts = (typeof usage === "object" && usage !== null ? usage : {}) as Record<string, unknown>
  if (usage === null) fields.usage = null
  else if (Number.isFinite(counts.input_tokens) && Number.isFinite(counts.output_tokens)) {
    fields.usage = { input_tokens: counts.input_tokens as number, output_tokens: counts.output_tokens as number }
  }
  return fields
}

/**
 * Runs the jobs the office sends on `channel`; returns the exit code. A `check` job runs `handlers.check` and sends
 * only its result frame, `{type: "result", problem}`, or its `error` frame when a `stop` frame ended it; a `classify`
 * job runs `handlers.classify` the same way, its result frame `{type: "result", output, model, usage}`, and its error
 * frame carrying what it spent (`model`, `usage`). A seeded chat
 * job whose replaced run's history can't be read sends `{type: "event", name: "history_not_seeded", data:
 * {error_type}}` before its run starts.
 *
 * Each delivery (the job's `deliver` list first, then each `deliver` frame) is applied to the run with a yian host
 * call once the run has started, in order, and answered by one `deliver_reply`; ones the run can't take because it
 * never started are refused `not_started`. The last frame is `result` (or `error`: `{type: "error", message,
 * traceback}`, with the errno `code` and `syscall` of a failed system call), sent once every delivery received so far
 * is answered. After it the worker keeps applying and answering deliveries until the office closes its side
 * (or `linger` ms pass). A run's result is `{type: "result", status, run_id, output, failure, waits}`, with what the
 * fresh run after a chat's failed reply leaves out (`left_out` and, with an SOP thread's result among it,
 * `left_out_results`: `readSeed`'s `leftOut` and `results`), or, for an advance yian refused before it appended
 * anything, `{type: "result", status: "not_resumed", run_id, error_type}`
 * (and, for a refused rebind, `rebind_refused`, its code, and `at_work`, the node ids of the agents at work on the
 * name); an advance or delivery job whose log is gone or can't be read sends that result with `unreadable: true`, and
 * refuses its deliveries, as does one whose log ends inside its run start (`error_type: "unstarted"`).
 * If the office closes the channel before the job finished, `exit` is called with `EXIT_ORPHANED`: nobody can answer
 * a question or read the result.
 *
 * A `keep` job whose result is `waiting`, and that no `stop` reached, sends it with `kept: true` and stays up: the
 * office answers `done`, the worker answers every delivery it got before that, then sends `{type: "parked"}`. A parked
 * worker runs the next `start` frame's job, which must be an `advance` of the same session, run, log and pin (any
 * other is an `error` and the worker exits `EXIT_FAILED`), and ignores `follow`; the office closing its side, or a
 * `stop`, ends it with the code of its last job. A `stop` or the office closing its side before `done` ends it once
 * its deliveries are answered.
 */
export async function serve(
  channel: Channel,
  {
    env,
    linger = LINGER_MS,
    exit,
    handlers,
  }: { env: WorkerEnv; linger?: number; exit: (code: number) => void; handlers: JobHandlers },
): Promise<number> {
  const started = channel.recv()
  try {
    await started
  } catch (error) {
    if (error instanceof ChannelClosed) {
      channel.close()
      return EXIT_ORPHANED
    }
  }
  const rpc = new Rpc(channel)
  const state: WorkerState = {
    job: new JobState(channel),
    parked: false,
    mail: new Mailbox(),
    notes: new NoteHolder(),
    signers: { labels: [] },
    detached: false,
  }
  const officeClosed = readFrames(channel, rpc, state, exit)
  let start: Promise<Frame> = started
  let previous: Job | null = null
  for (;;) {
    const ran = await serveJob(channel, rpc, state.job, start, previous, env, handlers, state)
    const code = await report(channel, [ran.last], ran.code)
    if (ran.last.kept !== true || code !== EXIT_OK) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        officeClosed.then(() => state.job.deliveries.drained()),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, linger))),
      ])
      clearTimeout(timer)
      channel.close()
      return code
    }
    const ended = await state.mail.take()
    // Every delivery the office sent before `done` is answered before `parked`, as before the end of stream.
    await state.job.deliveries.drained()
    if (ended?.type !== "done" || !(await sendQuietly(channel, { type: "parked" }))) {
      channel.close()
      return code
    }
    state.parked = true
    const next = await state.mail.take()
    state.parked = false
    if (next?.type !== "start") {
      channel.close()
      return code
    }
    state.job.follow.close()
    state.job = new JobState(channel)
    start = Promise.resolve(next)
    previous = ran.job
  }
}

/** Sends `frame`; false when it can't be sent. */
async function sendQuietly(channel: Channel, frame: Frame): Promise<boolean> {
  try {
    await channel.send(frame)
    return true
  } catch {
    return false
  }
}

/** Runs the job of the `start` frame `started` resolves to on `state`, once every delivery it got is answered;
 *  returns its closing frame (with `kept: true` for a `keep` job whose run waits), its exit code and the job. A
 *  worker kept after `previous` refuses any job but the run's next advance. */
async function serveJob(
  channel: Channel,
  rpc: Rpc,
  state: JobState,
  started: Promise<Frame>,
  previous: Job | null,
  env: WorkerEnv,
  handlers: JobHandlers,
  { notes, signers }: Pick<WorkerState, "notes" | "signers">,
): Promise<{ last: Frame; code: number; job: Job | null }> {
  const { deliveries, stopper } = state
  let last: Frame
  let code: number
  let job: Job | null = null
  try {
    // A first frame that couldn't be read rejects again here, as the job's error.
    const start = await started
    if (start.type !== "start") throw new TypeError("expected a start frame")
    job = parseJob(start.job)
    if (previous !== null && !nextOf(previous, job)) {
      throw new TypeError("a kept worker runs only its run's next advance")
    }
    deliveries.pushFront(job.deliver)
    signers.labels = job.background?.signers ?? []
    if (job.kind === "check" || job.kind === "classify") {
      // A check or classify job has no run to deliver to.
      deliveries.refuse()
      last =
        job.kind === "check"
          ? { type: "result", problem: await handlers.check(job, env, stopper.signal) }
          : { type: "result", ...(await handlers.classify(job, env, stopper.signal)) }
    } else {
      last = {
        type: "result",
        ...(await runJob(job, channel, rpc, deliveries, state.follow, {
          env,
          signal: stopper.signal,
          notes,
          signers: () => signers.labels,
        })),
      }
      // After the run call a delivery applies offline, with yian taking the lock; a no-op once RunStarted opened it.
      deliveries.open()
    }
    code = EXIT_OK
  } catch (error) {
    deliveries.refuse()
    last = {
      type: "error",
      message: `${errorName(error)}: ${shownMessage(error, job)}`,
      traceback: stackFrames(error),
      ...errnoFields(error),
      ...faultFields(error),
      ...(job?.kind === "classify" ? spentFields(error) : {}),
    }
    code = EXIT_FAILED
  }
  state.finished = true
  await deliveries.drained()
  // No await from here to the send, so a reply already sent is in what the frame says.
  if (last.type === "result" && last.status === "waiting" && job !== null && job.kind !== "check") {
    try {
      const now = waitingFields(job.log)
      // `running`: a delivery after the drain holds the lock; it replies after this frame.
      if (now.status !== "running") Object.assign(last, now)
    } catch {
      // The run call's own fields still describe the run.
    }
    // A stop that came during the job still ends the worker, though the run waits.
    if (job.keep && last.status === "waiting" && !stopper.signal.aborted) last.kept = true
  }
  return { last, code, job }
}

/** Runs `job`, sending its event frames and, through `follow`, its live frames, and lets `deliveries` apply to the run
 *  once it can take them; returns the result frame's fields. A chat job runs its flow afresh; with a seed, its
 *  `summary` and `history` inputs are the replaced run's, read from that run's log (confined to the pin), or `""` and
 *  `[]` with a `history_not_seeded` event when they can't be read; the replaced run's unread messages, with `seed.cut`
 *  `answer` those of the turn cut off with it, the background notes it owed, quiet ones with `hold_notes`, and a note
 *  of each background call the replacement stops go to the fresh run first, as moved deliveries, each that replaces a
 *  message of the replaced run followed by a `message_moved` event naming that run, its seq there and its seq in the
 *  fresh run (null when it couldn't be delivered), or with `seed.hold` only after the run call, which then rests at its
 *  turn, and a `seed_given` event once it has them all; with `seed.cancel` that run is cancelled once the fresh run
 *  has started, when it hasn't finished. An advance job applies the deliveries the run can take now, then moves the
 *  run on from its log with yian's `advance` (or, with `advance: false`, only delivers); when yian refuses the advance
 *  before appending anything, the fields are `{status: "not_resumed", run_id, error_type}`, with a refused rebind's
 *  `rebind_refused` code and the agents `at_work` on the name, and the deliveries still held are refused `not_started`;
 *  so are they when the run's log is gone or can't be read, with `unreadable: true`, and when it ends inside its run
 *  start, with `error_type: "unstarted"` and `unreadable: true`.
 *  Either way, the office's gate decides each tool call the run's agents make before it runs (`gateHook`). */
async function runJob(
  job: Job,
  channel: Channel,
  rpc: Rpc,
  deliveries: Deliveries,
  follow: LiveFollow,
  {
    env,
    signal,
    notes,
    signers,
  }: { env: WorkerEnv; signal: AbortSignal; notes: NoteHolder; signers: () => readonly string[] },
): Promise<Frame> {
  const read = reader(env)
  // Under the values it runs with: yian refuses to start a run on a flow loaded under others.
  const load = () => loadConfined(job.pin, path.join(job.pin, job.flow), { env: read })
  const flow = job.kind === "chat" ? await load() : null
  let loading: Promise<ComposedFlow> | null = flow === null ? null : Promise.resolve(flow)
  const composed = () => (loading ??= load())
  const runs = path.dirname(path.dirname(job.log))
  if (job.log !== path.join(runs, job.run_id, "log.jsonl")) {
    throw new RangeError("a job's log must be <runs>/<run_id>/log.jsonl")
  }
  // A chat job makes the run's folder, and throws EEXIST if it is already there: each launch gets a fresh one. An
  // advance job's log must exist.
  const log = job.kind === "advance" ? job.log : runLogPath(runs, job.run_id)
  // An off-engine delivery recompiles the recorded flow, so it is confined to the pin as the run is.
  const media = new RunMedia(log)
  const apply = applier(log, media, read, job.pin)
  deliveries.bind(apply)
  /** Counts one thing more of what the fresh run carries as in its log (`SEED_GIVEN`). */
  let given = (_cancelled?: boolean) => {}
  /** Cancels the run the fresh run replaces, if any; `cancelled` settles once it has (`over`), or at once for none. */
  let cancelOld = async () => true
  let cancelled = Promise.resolve()
  let over = false
  /** Ends the wait of an Esc for the fresh run's first turn. */
  let taken = () => {}
  /** Whether a turn of the chat is at work. */
  let atWork = false
  for (const delivery of job.deliver) {
    if (delivery.op === "send" && delivery.from !== undefined) await media.copy([delivery.event], delivery.from)
  }
  const onEvent: EventHook = (event) => {
    // Only now: the start may be refused, and the next fresh run then takes over from the old run as it is.
    if (event.type === "RunStarted") {
      cancelled = cancelOld().then((done) => {
        over = true
        given(done)
      })
    }
    // Not awaited: a delivery waits for the run to go live, which happens after this observer returns.
    if (event.type === "RunStarted" || event.type === "RunResumed") deliveries.open()
    if (event.type === "NodeWaiting" && MAIN_CHAT.isTurn(event.nodeId)) atWork = false
    if (event.type === "NodeSucceeded" && MAIN_CHAT.isTurn(event.nodeId)) {
      atWork = true
      taken()
    }
    // A fresh run's log exists from its start: its notes can be held from then on.
    if (event.type === "RunStarted") void notes.bind(log).then(() => (job.hold_notes ? notes.hold() : notes.release()))
    // A send that fails rejects the run. An event over the frame limit goes without its values: the office reads none
    // of them, and the log keeps them. `send` picks the stub before its first await, so frames keep call order.
    const data: Frame = event.toJSON()
    let stubbed = false
    const sent = channel.send({ type: "event", name: event.type, data }, () => {
      stubbed = true
      return eventStubs(data).map((stub) => ({ type: "event", name: event.type, data: stub }))
    })
    return sent.then(() => {
      // The type only: the values are the run's.
      if (stubbed) process.stderr.write(`opencorp __worker: a ${event.type} event frame went without its values\n`)
    })
  }
  // Each job makes at most one run call, so this is one channel per run call.
  const live = new LiveChannel({
    onSubscriberError: (error) =>
      process.stderr.write(`opencorp __worker: a live frame was dropped (${errorName(error)})\n`),
  })
  follow.bind(live)
  const memory = jobMemory(job, rpc)
  // Each note of the run's background calls that lands, here or in a later job of this worker, goes to the office,
  // which moves a run at rest. Never awaited by yian: a send that fails has nobody to tell.
  const onNote = (note: NoteEvent): void => {
    const frame: Frame = {
      type: BACKGROUND_NOTE,
      kind: note.kind,
      handle: note.handle,
      quiet: note.quiet,
      seq: note.seq,
      outcome: note.outcome,
      ...(note.reattach === true ? { reattach: true } : {}),
    }
    channel.send(frame).catch(() => {})
  }
  // The run's signers are read at each call's move, so a `signers` frame reaches the next one.
  const labels = job.background
  const background =
    labels === null ? {} : { background: { people: labels.people, reserved: labels.reserved, signers, onNote } }
  const common = {
    log,
    onEvent,
    live,
    tools: jobTools(job, rpc),
    // The office decides each tool call an agent's model makes before it runs; the run is then gated for good, so
    // every advance of it passes the hook too. A flow's call names what its own steps call and the files it runs, read
    // from the job's flow (loaded once, an advance's only when it gates a flow's call).
    beforeToolCall: gateHook(rpc, {
      wraps: async (call) => flowStepCalls(await composed(), call.node, call.tool, job.groups),
      files: async (call) => {
        const { source } = call
        return source.kind === "flow"
          ? flowFiles(await composed(), job.pin, [source.path, ...source.fillings], call)
          : null
      },
    }),
    // No `completesCalls`: the office answers no tool module's `pending()`, so yian fails such a call rather than
    // leave it waiting for good. Host tools that hold their calls are unaffected.
    skills: pickSkills(job.pin, job.person, job.skills),
    signal,
    env: read,
    ...jobConnections(job),
    ...background,
  }
  let result: RunResult
  if (flow !== null) {
    let inputs = job.inputs
    /** Gives the fresh run what the replaced one never read. */
    let move = () => {}
    /** The seq there of each, by its delivery's id. */
    let copies = new Map<string, number | null>()
    /** Whether that has a message the fresh run answers by itself. */
    let answers = false
    if (job.seed !== null) {
      // All read before the old run is cancelled (`cancelOld`), as that settles what waits there: the sends it hasn't
      // read and its background calls. No worker runs it and nothing is sent to it in between, so a call of a cut-off
      // reply that reads as not run here never runs later either.
      const seeded = await readSeed(job.seed.log, job.pin, { ...job.seed, quiet: job.hold_notes })
      if (seeded.error !== null) {
        process.stderr.write(`opencorp __worker: history not seeded (${seeded.error})\n`)
        await channel.send({ type: "event", name: "history_not_seeded", data: { error_type: seeded.error } })
      }
      const { history, errors } = await media.seed(seeded.history, job.seed.log)
      for (const error of errors) {
        process.stderr.write(`opencorp __worker: a history image was not copied (${error})\n`)
      }
      await media.copy(seeded.unread.map((send) => send.message), job.seed.log)
      answers = seeded.unread.some(({ key }) => isKept(key))
      inputs = { ...job.inputs, summary: seeded.summary, history }
      if (job.seed.cancel) cancelOld = () => cancelReplaced(job.seed!.log, job.pin)
      // Ahead of the job's own deliveries, which `serve` queued first. Each goes to the inbox it was sent to and keeps
      // its key: a shell's note stays signed by its shell, and a send under a key the fresh run already has appends
      // nothing.
      const replaced = path.basename(path.dirname(job.seed.log))
      copies = new Map(seeded.unread.map(({ from }, n) => [`moved-${n}`, from]))
      // Its start, which holds the history, with the old run's cancel, and each moved message.
      let left = 1 + copies.size
      let uncancelled = {}
      given = (cancelled = true) => {
        if (!cancelled) uncancelled = { uncancelled: true }
        if (--left === 0) channel.send({ type: "event", name: SEED_GIVEN, data: uncancelled }).catch(() => {})
      }
      move = () =>
        deliveries.pushFront(
          seeded.unread.map(({ inbox, message, key, by }, n) => ({
            id: `moved-${n}`,
            op: "send",
            inbox,
            event: message,
            ...(key === null ? {} : { key }),
            ...(by === null ? {} : { by }),
            from: job.seed!.log,
          })),
          // The office shows each moved message under its new seq in place of its copy in the replaced run.
          (delivery, seq) => {
            if (seq !== null) given()
            const from = copies.get(delivery.id)!
            if (from === null) return
            const data = { run_id: replaced, from, seq }
            channel.send({ type: "event", name: MESSAGE_MOVED, data }).catch(() => {})
          },
        )
    }
    const held = job.seed?.hold === true
    const begun = new Promise<void>((resolve) => (taken = resolve))
    const take = answers && !held ? begun : null
    /** Applies an Esc to the turn at work; null when there is none, or the message ahead of it waits no more. */
    const stopNow = async (esc: Delivery): Promise<Outcome | null> => {
      await Promise.race([begun, cancelled])
      if (over || !atWork) return null
      const outcome = await apply(esc)
      return "seq" in outcome && outcome.seq !== null ? outcome : null
    }
    deliveries.bind(
      async (delivery) => {
        // Yian's Stop lasts until the run's next take, which here is still to come: an Esc waits for it, so it stops
        // the reply to that message, as it would in a run that waits for one.
        if (delivery.op === "interrupt") await take
        // Behind all that the run before left: until the office hears that this one has that (`SEED_GIVEN`), another
        // fresh run may take its place, and would know nothing of a message only this one has.
        else if (delivery.op === "send" && !over && !copies.has(delivery.id)) await cancelled
        return apply(delivery)
      },
      // That wait is as long as the old run's log, and the reply at work goes on meanwhile.
      (delivery) => (delivery.op === "interrupt" ? stopNow(delivery) : null),
    )
    if (!held) move()
    try {
      // A memory is a flow input.
      result = await runFlow(flow, { ...inputs, ...memory }, {
        ...common,
        runId: job.run_id,
        numWorkers: job.num_workers,
        llmConfig: job.llm_config,
      })
    } finally {
      await cancelled
      taken()
      // After a run call that was stopped too, so nothing the replaced run never read is lost.
      if (held) move()
    }
  } else {
    let inspection: ReturnType<typeof inspectRun>
    try {
      inspection = inspectRun(log)
    } catch (error) {
      const why = unreadableLog(error)
      if (why === null) throw error
      // Nothing was appended, so the run is as it was: the office starts a fresh run in its place.
      deliveries.refuse()
      return { status: "not_resumed", run_id: job.run_id, error_type: why, unreadable: true }
    }
    const status = inspection.status
    if (status === "unstarted") {
      // Cut inside its run start: its inputs were never recorded, so nothing can move it on or deliver to it.
      deliveries.refuse()
      return { status: "not_resumed", run_id: job.run_id, error_type: "unstarted", unreadable: true }
    }
    if (!job.advance) {
      // This job only delivers to a run at rest; a running one is someone else's to move.
      if (status === "running") throw new RunBusyError(log)
      deliveries.open()
      await deliveries.drained()
      return { run_id: job.run_id, output: null, ...waitingFields(log) }
    }
    if (status !== "running") {
      // A waiting run reads its deliveries when it wakes, and an ended one refuses them; no RunResumed comes. Offline,
      // an interrupt names the agents a stopped run left in flight on its inbox, which stop when they run again and
      // ask for no connection, whether or not they called their model: so an Esc frees a turn stuck on a login that
      // is gone.
      deliveries.open()
      await deliveries.drained()
    }
    // A stop that came while the deliveries applied would make `advance` throw though it appended nothing; the run
    // is then as its log says, as after a job that only delivers.
    if (signal.aborted) return { run_id: job.run_id, output: null, ...waitingFields(log) }
    // A standing hold before the advance, whose reconcile then keeps the notes it owes for the hold's release.
    await notes.bind(log)
    await (job.hold_notes ? notes.hold() : notes.release())
    // Read before the deliveries applied: none writes a run_resumed, node_woken or node_started record.
    const before = inspection.lastSeq
    try {
      result = await advance({
        ...common,
        // Every advance of an unfinished run binds its memories again; a run with none takes no `memory`.
        ...(job.memory.length > 0 ? { memory } : {}),
        codeRoot: job.pin,
        // `null` keeps the recorded bound: a changed one would make a waiting run write RunResumed.
        numWorkers: null,
        ...(Object.keys(job.rebind).length > 0 ? { rebind: job.rebind } : {}),
      })
    } catch (error) {
      if (!notResumed(error, advanceAppended(log, before))) throw error
      deliveries.refuse()
      // The type only, and a refused rebind's code and agents: a yian message can quote a value or a path.
      const refused =
        error instanceof RebindRefused ? { rebind_refused: error.code, at_work: [...error.atWork] } : {}
      return { status: "not_resumed", run_id: job.run_id, error_type: errorName(error), ...refused }
    }
    // A crash resume keeps the recall the run started with; a memory that changed since is only worth a line.
    for (const drift of result.memoryDrift) {
      process.stderr.write(`opencorp __worker: memory ${drift.input} changed since the run started\n`)
    }
  }
  // Told here, so the office says what the fresh run does: only a worker reads a history back.
  const failed = result.status === "failed" && MAIN_CHAT.turnWorks([result.failure?.nodeId ?? ""])
  const seeded = failed ? await readSeed(log, job.pin) : null
  return {
    status: result.status,
    run_id: result.runId,
    output: result.output,
    failure: result.failure,
    waits: wireWaits(result.waits),
    ...(seeded === null ? {} : { left_out: seeded.leftOut }),
    ...(seeded?.results == null ? {} : { left_out_results: seeded.results }),
  }
}

/** How yian reads a variable of `env`: its own entries only. */
function reader(env: WorkerEnv): Env {
  return (name) => (Object.hasOwn(env, name) ? env[name] : undefined)
}

/** The connections `job`'s run calls get, as yian's `runFlow` and `advance` take them: its store, or `false` for a
 *  run that calls no model, and the only names of it the run may use. Never the user's own store. */
export function jobConnections(job: Pick<Job, "connections" | "allow_connections">): {
  connections: string | false
  allowConnections: readonly string[]
} {
  return { connections: job.connections ?? false, allowConnections: job.allow_connections }
}

/**
 * Routes office frames until the channel closes or a frame can't be read: a delivery, `stop` and `follow` to the
 * current job (a `stop` after the job finished, `done` and `start` go to the mailbox; a parked worker ignores
 * `follow`); `hold_notes` and `release_notes` to the worker's hold on its run's background notes, parked or not;
 * `signers` to the labels its run's background calls avoid, parked or not; `tool_note` to the tool call it names; and
 * `detach`, which detaches the worker from its background calls (yian's `disposeBackground`) and calls
 * `exit(EXIT_ORPHANED)` without stopping the run. Then rejects pending and later requests and, unless the job has
 * finished or the worker was detached, stops the run and calls `exit(EXIT_ORPHANED)`; then puts null in the mailbox.
 * Never rejects.
 */
async function readFrames(
  channel: Channel,
  rpc: Rpc,
  state: WorkerState,
  exit: (code: number) => void,
): Promise<void> {
  try {
    for (;;) {
      const frame = await channel.recv()
      const job = state.job
      if (frame.type === "hold_notes") {
        void state.notes.hold()
      } else if (frame.type === "release_notes") {
        void state.notes.release()
      } else if (frame.type === "signers") {
        const parsed = SignersFrame.safeParse(frame)
        if (!parsed.success) throw new TypeError("a signers frame is malformed")
        state.signers.labels = parsed.data.labels
      } else if (frame.type === "detach") {
        // The office goes away: the run isn't stopped, so its background calls stay open, as after a crash.
        state.detached = true
        void disposeBackground()
          .catch((error: unknown) => process.stderr.write(`opencorp __worker: not detached (${errorName(error)})\n`))
          .finally(() => exit(EXIT_ORPHANED))
      } else if (frame.type === "deliver") {
        const { type: _, ...fields } = frame
        const parsed = Delivery.safeParse(fields)
        if (!parsed.success) throw new TypeError("a deliver frame is malformed")
        // Never awaited here: a delivery can wait on the run, which may need store replies only this loop delivers.
        job.deliveries.push(parsed.data)
      } else if (frame.type === "stop") {
        if (!job.finished) job.stopper.abort(new Error(STOP_REASON))
        else state.mail.put(frame)
      } else if (frame.type === "follow") {
        // A no-op before the run's first frame and for a check or classify job; after the run call it sends one last
        // snapshot and nothing after it.
        if (!state.parked) job.follow.again()
      } else if (frame.type === "done" || frame.type === "start") {
        state.mail.put(frame)
      } else if (frame.type === TOOL_NOTE) {
        rpc.note(frame)
      } else if (typeof frame.type === "string" && REPLY_TYPES.has(frame.type)) {
        rpc.deliver(frame)
      }
    }
  } catch (error) {
    if (!(error instanceof ChannelClosed)) {
      process.stderr.write(`opencorp __worker: bad office frame (${errorName(error)})\n`)
    }
  }
  // Store requests take no signal; in process, they end here.
  rpc.close(new ChannelClosed())
  if (!state.job.finished && !state.detached) {
    // So an in-process run stops too; in the worker process `exit` ends everything first.
    state.job.stopper.abort(new Error("the office closed the channel"))
    exit(EXIT_ORPHANED)
  }
  state.mail.put(null)
}

/**
 * Sends the closing `frames` in order; returns the exit code. A frame too large to send, or one that fails to send
 * for another reason, is replaced by an `error` frame and makes the code `EXIT_FAILED`; a closed channel makes it
 * `EXIT_ORPHANED`.
 */
export async function report(channel: Channel, frames: Frame[], code: number): Promise<number> {
  for (const frame of frames) {
    try {
      await channel.send(frame)
    } catch (error) {
      if (error instanceof ChannelClosed) return EXIT_ORPHANED
      // Another error's message could quote the frame.
      const message =
        error instanceof FrameTooLarge
          ? `FrameTooLarge: ${error.message}`
          : `${errorName(error)}: the frame could not be sent`
      code = EXIT_FAILED
      try {
        await channel.send({ type: "error", message, traceback: "" })
      } catch (error) {
        return error instanceof ChannelClosed ? EXIT_ORPHANED : EXIT_FAILED
      }
    }
  }
  return code
}

/** The stack frame lines of `error`'s stack (never its message, which could quote the job); "" if it has none. */
function stackFrames(error: unknown): string {
  try {
    if (!(error instanceof Error) || typeof error.stack !== "string") return ""
    return error.stack
      .split("\n")
      .filter((line) => /^\s+at /.test(line))
      .join("\n")
  } catch {
    // A getter or a revoked Proxy can throw.
    return ""
  }
}

/** Whether `fd` is a socket, as the office's channel is; false when `fd` isn't open. */
export function isOfficeChannel(fd: number): boolean {
  try {
    return fs.fstatSync(fd).isSocket()
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "EBADF") return false
    throw error
  }
}

/**
 * The `__worker` mode: serves the jobs the office sends on fd 3, then exits with the code. Exits
 * `EXIT_ORPHANED` at once when fd 3 isn't a socket: Bun keeps a pipe of its own at fd 3 when the parent passes
 * none, so an open fd 3 alone doesn't mean an office is there. An fstat error other than EBADF is thrown on purpose:
 * it means a broken process, not a missing channel.
 */
export async function main(_argv: string[], env: WorkerEnv, handlers: JobHandlers): Promise<never> {
  if (!isOfficeChannel(3)) {
    process.stderr.write("opencorp __worker: no office channel on fd 3\n")
    process.exit(EXIT_ORPHANED)
  }
  // `process.exit`, not a return: a read blocked on fd 3 would keep the event loop alive. Each exit first lets a
  // subscription's refresh under way save its token (at most a minute): the old one may already be revoked.
  const exit = (c: number) => void waitForRefreshes().finally(() => process.exit(c))
  // systemd sends it to every process of the office's unit at once.
  process.on("SIGTERM", () => exit(EXIT_ORPHANED))
  const channel = fdChannel(3)
  // The office kills no worker while a refresh is out (`Worker.end`).
  onRefreshes((out) => void channel.send({ type: "refreshing", out }).catch(() => {}))
  const code = await serve(channel, { env, exit, handlers })
  // Every exit detaches: a background call still open re-attaches at the run's next advance, as after a crash.
  await disposeBackground().catch(() => {})
  await waitForRefreshes()
  process.exit(code)
}
