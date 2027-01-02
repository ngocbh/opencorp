/** A harness instrument: one chat's sessions of one harness (Codex, Claude Code), by name, as its host binds them. The
 *  agent starts a session, sends it messages, interrupts and stops it, and reads its record; it sets none of its
 *  trust. Each harness names itself (`Harness`); the rest is the same for every one.
 *
 *  **The host binds the trust**: each session is its own harness session, opened under the employee's permission (the
 *  host's `open`), on the harness's own login, asking nothing. The model names only the message, and the images the
 *  chat was sent that go with it, which the host finds (`images`).
 *
 *  **Two speakers.** The owner can open a session and write to the harness too. Every message carries its author,
 *  which the host labels for the harness and the record alike (`label`), and the owner's word wins: the driver can't
 *  interrupt or stop a turn the owner started, and every reply carries what the owner said since the driver last read.
 *
 *  **Replies.** A reply is the conversation from where the driver last read: each message once its turn has ended, as
 *  `{author, text}`, its author the one the office knows (the driver, the owner by the approver's identity, or the
 *  harness by its kind), never one read from a text, so neither the harness nor a file it reads can pose as the owner.
 *  It comes when the turn that took the driver's message ends, when the harness waits for the owner, after the call's
 *  wait (5 seconds unless the call says, at most two minutes), or at once when a steer waits for the driver (yian's
 *  `ctx.steered`: a message it hasn't read, one sent while its model wrote the call included), with the harness still
 *  working; a call that starts with one waiting still sends its message first. A long one comes in pages. While the
 *  session waits on a card, a reply names each (`pending`): its kind, whether it needs an approval or an answer, who
 *  must give it and since when, and its question. A `history` wait ends at a card the driver hasn't been told of, once
 *  for each (`Entry.told`).
 *
 *  **Background calls.** Where the host lets them (`background`), a `start` or `send` may move to the background (yian's
 *  background calls): in background mode it waits for its turn's end, however long, with no wait of its own, and ends
 *  as its reply or, once it moved, as its end note (`backgroundEnd`): the session, the turn, how it ended (completed,
 *  interrupted or failed) and the end of the harness's last message, which yian signs by its label (`<session> turn`,
 *  which yian numbers). Esc and `cutCalls` never cut it; its cancel, its time limit or its run's stop interrupt the turn
 *  the driver started. The record keeps each call's id before its message goes, and its end note once its turn ended
 *  (`calls`), or that its message couldn't be sent. A call sent again under its id (a re-attach after its worker let it
 *  go, or a resume after a crash) never sends again: it waits for its turn, or answers from its end, or, after an office
 *  restart, says the stop cut its turn off; one neither knows sends nothing, its outcome unknown. A turn that ends while
 *  no call waits on it, its call let go, tells the host (`unattached`). A call yian settles with no call left to stop
 *  its turn (`stopDetached`) interrupts the driver's turn, at once if its worker let it go, else once it does.
 *
 *  A card the turn comes to wait on goes to the driver as a quiet note of the call, unless a reply tells of it; one that
 *  came before the call moved is in the text the driver reads as it moves. Each is told once. It only tells: the card
 *  says who may answer.
 *
 *  **Esc and cut-off calls.** A call's `interrupted` signal (the owner's Esc in the chat) interrupts the turn the call
 *  waits on, and the call replies once that turn has stopped, with what the harness did so far. `cutCalls` (the chat's
 *  run stopped: its worker died, or the cost cap stopped it) ends every wait at once, and interrupts each turn a
 *  `start` or `send` waited on that the driver started, as Esc does; a turn the owner started, and one a reply already
 *  said is running, go on. `close` ends every wait and stops every session.
 *
 *  **Records.** Each session's record (`HarnessRecord`) is in the host's folder for it: the conversation, the whole
 *  trace, and its state, with the harness's own id for the session, the turn under way and where the driver last read.
 *  Calls on one session queue, a background `start` or `send` only until its message went; calls on different sessions
 *  run together.
 *
 *  **An office restart.** The office's stop leaves each live session's record waiting to be continued (`suspend`); a
 *  crash leaves it as it was. The next office's instrument of the chat takes the records as it is made: each
 *  session by its name, which no new session takes again, its history read from its record, a turn the restart cut
 *  off marked so in it, naming who started it; each is listed as its record left it. A session that was live continues
 *  on the driver's next `send`, or on the owner's next message to it, which the host opens through the harness's own
 *  resume; until then it is listed idle, and doesn't count among the live ones. A record that doesn't load, or isn't
 *  this chat's, is refused and logged. A chat that ends ends them all. */
import path from "node:path"
import { backgroundEnd } from "@ngocbh/yian"
import { type Instrument, type Message, now } from "@opencorp/protocol"
import { abortWhy } from "../../util/aborts.ts"
import { strerror } from "../../util/errors.ts"
import { newId } from "../../util/ids.ts"
import { code, fence, lastLines, oneLine } from "../../util/lines.ts"
import type { Card, HarnessEvent } from "./adapter.ts"
import { HarnessRecord, type RecordFile, type Said, loadRecords, saveNextName } from "./record.ts"
import { type Entry as Shown, type Harness, type Parsed, parseArgs, refusalText, type Reply, type ReplyStatus,
  replyText, type ToolName, TOOLS, toolSpecs } from "./tools.ts"
import type { SentImage } from "./user.ts"

/** How a wait's time passes: `after` calls `fn` once `ms` have passed, unless the cancel it returns came first. */
export interface Clock {
  after(ms: number, fn: () => void): () => void
}

/** The clock of real time. */
const REAL_CLOCK: Clock = {
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  },
}

/** What `HarnessHost.open` rejects with when the office is stopping: a session it was to continue waits, as the stop
 *  leaves it, for the office's next start. */
export class HarnessStopping extends Error {
  override name = "HarnessStopping"
}

/** A harness session's state, as its host reports it: starting until it first loads; idle, busy or waiting while
 *  live; ended or failed once it finished. */
export type ThreadState = "starting" | "idle" | "busy" | "waiting" | "ended" | "failed"

/** What a harness session waits on its human for: one card. */
export type Pending = {
  /** The card's question id. */
  id: string
  /** The card's kind; `host` for a host the session's commands wait to reach, whose card is its chat's. */
  kind: Card["kind"] | "host"
  /** An approval, which only `by` may grant, or an answer to a question. */
  needs: "approval" | "answer"
  /** The handle of who must answer. */
  by: string | null
  /** When the card was raised. */
  since: string
  /** The card's question, on one line, cut short; never an answer. */
  text: string
}

/** What a harness session tells its instrument, in order. None throws. */
export interface ThreadEvents {
  /** Each message, part and delta the session's translator writes. */
  event(e: HarnessEvent): void
  /** The session's state now. */
  state(state: ThreadState): void
  /** Everything the session waits on now: the whole list each time, empty when nothing. Told before the state it
   *  goes with; a session that ended or failed waits on nothing, said or not. */
  pending(blocks: readonly Pending[]): void
}

/** One harness session as its host opened it. */
export interface HarnessThread {
  /** Sends `text` and `images` as the driver's: a new turn, a steer of the running one, or queued until the session
   *  loads. Its user message is written (`ThreadEvents.event`) before this returns; rejects, with words the agent can
   *  act on, when the session takes no message. */
  send(text: string, images: readonly SentImage[]): Promise<unknown>
  /** Interrupts the running turn. */
  interrupt(): Promise<void>
  /** Ends the session: a running turn is interrupted and the harness closes. */
  stop(): Promise<void>
  /** The harness's own id for the session once it has one (the Codex thread's, the Claude Code session's), which a
   *  later office resumes it by. */
  harnessSessionId(): string | null
}

/** A harness session as the chat's live instrument: the registry's `LiveInstrument`, by its shape. */
export interface HarnessListing {
  readonly id: string
  readonly interactive: false
  info(): Instrument
  keys(data: string): void
  interrupt(): void
  resize(cols: number, rows: number): void
}

/** What a chat's harness instrument is bound to; the model sets none of it. */
export interface HarnessHost {
  /** The chat whose instrument it is. */
  readonly sessionId: string
  /** Who drives it: the employee's handle. */
  readonly driver: string
  /** The owner, whose turns the driver may not interrupt or stop. */
  readonly owner: string | null
  /** A message's author as the record and the harness name them, such as `@minh` or `Ngoc (owner)`. */
  label(author: string | null): string
  /** Opens harness session `id` (named `name`) under the employee's permission; its events and states go to
   *  `events`. With `resume`, the harness's own id for a session an earlier office left, it continues that session
   *  through the harness's own resume, by the same start path. Rejects, with words the agent can act on, when it can't
   *  start. */
  open(id: string, name: string, events: ThreadEvents, options?: { resume?: string }): Promise<HarnessThread>
  /** The folder of this harness's records, one folder per session by its id; made private if missing. */
  recordsDir(): string
  /** Where a warning goes: a record refused. */
  log(line: string): void
  /** Lets a message `by` someone to session `id`, one an earlier office left, continue it through `resume` first, as
   *  the driver's `send` would, when `by` is the owner; null takes that away. `resume` rejects, saying why, when it
   *  doesn't continue it. */
  resumable(id: string, resume: ((by: string | null) => Promise<void>) | null): void
  /** Lists `instrument` as the chat's; publishes a change of `id`; takes `id` out of the list. */
  list(instrument: HarnessListing): void
  changed(id: string): void
  remove(id: string): void
  /** The images the chat was sent that `ids` name, in order; rejects, naming the id, when one names no image of the
   *  chat, or more than one, or its file is gone. */
  images(ids: readonly string[]): Promise<SentImage[]>
  /** Whether a `start` or `send` may move to the background (see the module). */
  readonly background?: boolean
  /** A turn whose background call its worker let go has ended: the run's next advance takes its end. */
  unattached?(): void
}

/** What a call gets beside its arguments, as yian's `ToolContext` gives them: the owner's Esc in the chat
 *  (`interrupted`), a steer waiting for the driver (`steered`), its call id, its abort (`signal`, a `ToolAborted` saying
 *  why), its attempt (above 1 when it is sent again under its id), whether it is in background mode, and then how to
 *  send the driver a quiet note while it runs (`note`). */
export interface HarnessCallOptions {
  readonly interrupted?: AbortSignal
  readonly steered?: AbortSignal
  readonly callId?: string
  readonly signal?: AbortSignal
  readonly attempt?: number
  readonly background?: boolean
  readonly note?: (text: string) => void
}

/** A `start` or `send` as yian knows it: its call id, and what it gets in background mode (`HarnessCallOptions`). */
interface YianCall {
  readonly id: string
  readonly background: boolean
  readonly note?: (text: string) => void
}

/** A tool as the model calls it: an `OfficeTool`, by its shape. `start` and `send` are resumable, and where the host
 *  lets them, declare their background and sign their calls (`onYield`). */
export interface HarnessTool {
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly resumable?: boolean
  readonly background?: typeof BACKGROUND
  onYield?(callId: string): { label?: string; text?: string }
  call(args: Record<string, unknown>, options?: HarnessCallOptions): Promise<unknown>
}

/** How a `start` or `send` moves to the background, in seconds (yian's `background:` option, as a job's tool spec
 *  carries it): it runs 5 seconds before it moves unless the call asks, at most two minutes, and as long as its turn
 *  takes. */
export const BACKGROUND = { wait: 5, max_wait: 120, time_limit: null } as const

/** The most of a record one reply carries, in UTF-16 code units. */
export const PAGE_CHARS = 20_000
/** The most sessions of one harness one chat has live at once: each runs its own process. */
export const MAX_LIVE = 4
/** How long an interrupt or a stop waits for the harness's turn to end before it replies anyway. */
const STOP_WAIT_MS = 15_000
/** What a note shows of the harness's last message: its last lines, at most this many, in at most this many bytes. */
const NOTE_LINES = 20
const NOTE_BYTES = 2048
/** How much of the driver's message, or of an error, a note's first line shows. */
const NOTE_TEXT = 200
/** What ends an interrupted turn's last message, as the harnesses' translators write it. */
const INTERRUPTED_MARK = "[interrupted]"
/** What replies say, in `h`'s words. */
function notes(h: Harness) {
  const t = h.title
  return {
    closed: `this chat's ${t} instrument has closed`,
    running:
      `${t} is still working: you'll be told when its turn ends or needs the owner. Do other work meanwhile, or end ` +
      "your reply if you have nothing else to do.",
    waiting: `${t} waits for the owner's answer, which you can't give: you'll be told when its turn ends.`,
    early: "Your wait ended early: a message came for you, which you'll read next.",
    interrupted: `The owner interrupted you (Esc), so ${t}'s turn stopped: what ${t} did so far is above.`,
    runStopped: `This chat's run stopped, so the ${t} turn you started was interrupted; history reads what it did.`,
    ownersGoesOn: "This chat's run stopped; the owner's turn goes on, and history reads its reply.",
    readGoesOn: `This chat's run stopped; a turn ${t} runs goes on, and history reads its reply.`,
    ended: `This chat ended, so its ${t} sessions stop; history can't read them any more.`,
    stopping: `The office is stopping, so this ${t} session stops; once it starts again, send continues it.`,
    sessionEnded: `This ${t} session has ended; history still reads its record, and start begins a new one.`,
    restored: `The office restarted since ${t} last worked in this session: send continues it where it was.`,
    neverStarted: `The office restarted before ${t} started this session, so it can't be continued; start begins a new one.`,
    cutOff: (who: string) =>
      `[interrupted] The office restarted while ${t} worked on a turn ${who} started, so that turn stopped. The next ` +
      "message continues this session.",
  }
}
const OWNERS_TURN = "the owner started this turn, and the owner's word wins: only they can interrupt or stop it"
/** What a call let go by its worker answers, which nobody reads: its turn goes on. */
const LET_GO = "this call's worker let it go; its turn goes on"
/** Why a call its worker let go before its message went sent nothing. */
const LET_GO_UNSENT = "its worker let it go before it went"
const NOT_SENT = "not sent: the owner interrupted you (Esc)"
const NOT_SENT_CUT = "not sent: this chat's run stopped"
/** Why a call that ended before its message went sent nothing, by why it ended. */
const NOT_SENT_ENDED = {
  cancelled: "not sent: this call was cancelled",
  timed_out: "not sent: this call reached its time limit",
  stopped: "not sent: this chat's run stopped",
} as const

/** Why a call's wait was cut: the chat's run stopped (`cutCalls`), the instrument closed (`close`), or the office
 *  stopped (`suspend`). */
type CutWhy = "run" | "close" | "stop"

/** One of the chat's sessions. */
interface Entry {
  readonly id: string
  readonly name: string
  readonly record: HarnessRecord
  readonly created: string
  thread: HarnessThread | null
  state: ThreadState
  error: string | null
  /** The messages of the turn under way, which settle into the record when it ends, in the order they came. */
  open: Message[]
  /** The ids of the messages settled into the record, and of the driver's messages, in the order they came. */
  readonly settled: Set<string>
  readonly sent: string[]
  /** Who started the running turn, and the driver's message it works on (null when the owner started it). */
  turnBy: string | null
  command: string | null
  /** What the session waits on its human for, and the ids of those the driver has been told of. */
  pending: readonly Pending[]
  readonly told: Set<string>
  /** Where the driver last read the conversation. */
  read: number
  /** Woken on every change. */
  readonly waiters: Set<() => void>
  /** The calls on this session, one after another. */
  calls: Promise<unknown>
  /** An earlier office's live session, not continued yet: no thread, not listed, and not among the live ones. */
  restored: boolean
  /** The yian calls whose messages the turn under way took, the one that started it and those that joined it. */
  joined: Sent[]
  /** When the turn under way started, and where the conversation ended then. */
  turnStarted: number
  turnFrom: number
}

/** A `start` or `send` of the driver's, by its yian call id: its session, its turn's end note once that turn ended or
 *  its message couldn't be sent (settling `done`), whether it moved to the background, whether its worker let it go
 *  (`detached`), and how to note something to the driver while it runs, in background mode. */
interface Sent {
  readonly id: string
  readonly entry: Entry
  text: string | null
  readonly done: PromiseWithResolvers<void>
  moved: boolean
  detached: boolean
  note: ((text: string) => void) | undefined
}

/** How a wait ended. */
type Ended = "done" | "timeout" | "interrupted" | "cut" | "steered"

/** What a background `start` or `send` gives back from its session's queue once its message went: how to wait for its
 *  turn's end, which the call does outside the queue. */
class TurnWait {
  constructor(readonly wait: () => Promise<unknown>) {}
}

/** One chat's sessions of one harness, as its host binds them, and the tools the agent works them with. */
export class HarnessInstrument {
  private readonly entries: Entry[] = []
  private readonly notes: ReturnType<typeof notes>
  /** The waits of the calls running now: `cutCalls` and `close` end them, saying why as the abort's reason. */
  private readonly cuts = new Set<AbortController>()
  /** The waits of the background calls running now: `close` and `suspend` end them, never `cutCalls`. */
  private readonly backgroundCuts = new Set<AbortController>()
  /** The driver's `start` and `send` calls this instrument sent, by yian call id. */
  private readonly sent = new Map<string, Sent>()
  /** The calls running now that moved to the background before their message went, by yian call id. */
  private readonly movedEarly = new Set<string>()
  /** The background calls yian settled while their worker still had them (`stopDetached`): once it lets one go, the
   *  driver's turn it waits on stops rather than runs on. */
  private readonly settled = new Set<string>()
  private made = 0
  private closed = false
  /** Whether the chat's records have been taken (`load`). */
  private loaded = false
  /** The office stopped: what the sessions tell after changes nothing. */
  private suspended = false

  constructor(
    private readonly harness: Harness,
    private readonly host: HarnessHost,
    private readonly clock: Clock = REAL_CLOCK,
  ) {
    this.notes = notes(harness)
    this.load()
  }

  /** The model-facing tools: description, parameters, `call(args, { interrupted, steered, callId, signal, attempt,
   *  background })`. `start` and `send` are resumable: a call sent again under its id never sends twice. Where the host
   *  lets them, they declare their background and sign their calls. */
  tools(): Record<ToolName, HarnessTool> {
    const specs = toolSpecs(this.harness, this.host.background === true)
    const moves = (name: ToolName) => name === "start" || name === "send"
    const tool = (name: ToolName): HarnessTool => ({
      ...specs[name],
      ...(moves(name) ? { resumable: true } : {}),
      ...(moves(name) && this.host.background === true
        ? { background: BACKGROUND, onYield: (callId: string) => this.yielded(callId) }
        : {}),
      call: (args, options = {}) => this.call(name, args, options),
    })
    return Object.fromEntries(TOOLS.map((name) => [name, tool(name)])) as Record<ToolName, HarnessTool>
  }

  /** Whether yian call `callId` is a `start` or `send` this instrument sent, or one a session's record says an earlier
   *  office sent: sent again, it only takes up that turn, so the gate needn't decide it again. */
  ran(callId: string): boolean {
    this.load()
    return this.sent.has(callId) || this.recordOf(callId) !== undefined
  }

  /** The chat's run stopped, so nobody reads these calls' replies: ends every wait now, and interrupts each turn a
   *  `start` or `send` waited on that the driver started. A `start` still opening its session stops it. A background
   *  call goes on. */
  cutCalls(): void {
    this.cut("run")
  }

  /** Yian settled background call `callId` (cancelled, its run ended or was replaced, or a re-attach of it was refused
   *  or lost), and no call is left to stop its turn: interrupts the turn it waits on, as its cancel does, when its worker
   *  let it go (`detached`), so its end, which no one would take, isn't dropped while it runs on. Only a turn the driver
   *  started: the owner's goes on. A call its worker still has is stopped by its own abort, or, should the worker let it
   *  go first, as it does; one whose message hasn't gone yet never sends it. Resolves once the turn stopped, or after a
   *  few seconds; nothing once its turn ended. */
  async stopDetached(callId: string): Promise<void> {
    const sent = this.sent.get(callId)
    // One that hasn't sent yet never will (`send`), and one whose worker still has it stops once it lets it go.
    if (sent === undefined || (sent.text === null && !sent.detached)) {
      this.settled.add(callId)
      return
    }
    if (sent.text !== null) return
    // Its end goes to no one now: not to the host either, which would move a run that no longer has the call.
    sent.detached = false
    const { entry } = sent
    if (!entry.joined.includes(sent) || this.ownersTurn(entry) || !running(entry)) return
    await this.stopTurn(entry, {})
  }

  private cut(why: CutWhy): void {
    for (const cut of [...this.cuts]) cut.abort(why)
    if (why !== "run") for (const cut of [...this.backgroundCuts]) cut.abort(why)
  }

  /** The chat ended: ends every wait, asks every live session to stop, ends each an earlier office left, and takes
   *  each listing out; later calls are refused, and a session still opening stops once it opens. Never waits on the
   *  harness, which closes after: the chat's end must not wait on a harness that hangs. */
  async close(): Promise<void> {
    this.closed = true
    this.cut("close")
    this.load()
    for (const entry of this.entries) {
      if (entry.restored) {
        this.unrestore(entry)
        this.state(entry, "ended")
      } else if (entry.thread !== null && !finished(entry)) {
        // Already ending, or gone: nothing is left to stop.
        void entry.thread.stop().catch(() => {})
      }
      this.host.remove(entry.id)
    }
  }

  /** The office stops, and has stopped the harness sessions already: ends every wait, and each live session's record
   *  waits, interrupted, for the office's next start to continue it, with what its turn under way said so far and
   *  who started that turn. Later calls are refused, nothing the sessions tell after changes their records, and the
   *  listings go. */
  async suspend(): Promise<void> {
    this.closed = true
    this.suspended = true
    this.cut("stop")
    for (const entry of this.entries) {
      this.host.resumable(entry.id, null)
      if (!finished(entry)) {
        const open = entry.open
        entry.open = []
        for (const m of open) entry.settled.add(m.id)
        entry.record.add(open, (author) => this.host.label(author))
        entry.record.suspend()
      }
      this.host.remove(entry.id)
    }
  }

  /** Takes the sessions an earlier office left in the chat's records, once, and lists each: by its name, an ended or
   *  failed one as it finished, and a live one as that office's stop or crash left it, to continue on the driver's
   *  next `send` or the owner's next message, with a turn the restart cut off marked so first. One the harness never
   *  named can't be continued, and fails. */
  private load(): void {
    if (this.loaded) return
    this.loaded = true
    const { harness, host } = this
    let found: ReturnType<typeof loadRecords>
    try {
      found = loadRecords(harness, host.recordsDir(), { chat: host.sessionId, driver: host.driver, log: (l) => host.log(l) })
    } catch (error) {
      const why = strerror(error) ?? (error as Error).name
      host.log(`${harness.kind} sessions of chat ${host.sessionId}: their records can't be read (${why})`)
      return
    }
    this.made = Math.max(this.made, found.next - 1)
    for (const record of found.records) {
      const entry = this.restore(record)
      this.entries.push(entry)
      try {
        host.list(this.listing(entry))
      } catch (error) {
        host.log(`${harness.kind} session ${entry.id} of chat ${host.sessionId} isn't listed (${(error as Error).name})`)
      }
      if (entry.restored) host.resumable(entry.id, (by) => this.ownerWrites(entry, by))
    }
  }

  /** `by` wrote to `entry`'s session, one an earlier office left: when `by` is the owner it continues first, as the
   *  driver's `send` would, the owner's word never held back by the live sessions' cap. Rejects, saying why, for
   *  anyone else, and when it can't. */
  private ownerWrites(entry: Entry, by: string | null): Promise<void> {
    const { owner } = this.host
    if (owner === null || by !== owner) {
      return Promise.reject(new Error(`only ${this.host.label(owner)} may write in this ${this.harness.title} session`))
    }
    return this.queue(entry, async () => {
      if (!entry.restored) return
      if (this.closed) throw new Error(this.notes.closed)
      const not = await this.continue(entry, { cut: new AbortController().signal }, { owner: true })
      if (not !== null) throw new Error(not.refused ?? entry.error ?? `this ${this.harness.title} session couldn't continue`)
    })
  }

  /** `entry` is no longer one an earlier office left waiting to continue. */
  private unrestore(entry: Entry): void {
    entry.restored = false
    this.host.resumable(entry.id, null)
  }

  /** The entry of `record`, an earlier office's session. */
  private restore(record: HarnessRecord): Entry {
    const meta = record.meta
    const entry: Entry = {
      id: meta.id, name: meta.name, record, created: meta.started, thread: null, state: "idle", error: null, open: [],
      settled: new Set(), sent: [], turnBy: null, command: null, pending: [], told: new Set(), read: 0, waiters: new Set(),
      calls: Promise.resolve(), restored: false, joined: [], turnStarted: 0, turnFrom: 0,
    }
    // A position past the log's end, kept before a write of it failed, would hide what comes next.
    if (meta.read !== undefined) entry.read = Math.min(meta.read, record.conversation.end)
    if (meta.state === "ended" || meta.state === "failed") {
      entry.state = meta.state
      entry.error = meta.error ?? null
      return entry
    }
    if (meta.harnessSessionId === undefined) {
      entry.state = "failed"
      entry.error = this.notes.neverStarted
      record.end("failed", entry.error)
      return entry
    }
    if (meta.turn !== undefined) {
      record.note(this.notes.cutOff(this.host.label(meta.turn.by)))
      record.setTurn(null)
    }
    // A crash left it running: from here it is as an office stop leaves it.
    record.suspend()
    entry.restored = true
    return entry
  }

  private async call(tool: ToolName, args: Record<string, unknown>, options: HarnessCallOptions): Promise<unknown> {
    if (this.closed) return refusalText(this.notes.closed)
    const parsed = parseArgs(this.harness, tool, args)
    if (typeof parsed === "string") return refusalText(parsed)
    this.load()
    const moves = parsed.tool === "start" || parsed.tool === "send"
    const background = moves && options.background === true && this.host.background === true
    const cut = new AbortController()
    ;(background ? this.backgroundCuts : this.cuts).add(cut)
    // A background call hears no Esc and no steer (yian moves it instead): its abort ends it.
    const signals: Signals = background
      ? { cut: cut.signal, ...(options.signal === undefined ? {} : { abort: options.signal }) }
      : { interrupted: options.interrupted, cut: cut.signal, steered: options.steered }
    const call = moves && options.callId !== undefined ? { id: options.callId, background, note: options.note } : null
    try {
      // Sent again under its id: it takes up the turn it sent, never sending twice. One that neither this office nor a
      // record knows may still have sent its message (its record couldn't be written, say), so it sends nothing.
      if (call !== null && (options.attempt ?? 1) > 1) {
        const again = await this.again(call, signals)
        if (again !== null) return again
        const text = unknownNote(this.harness)
        return background ? backgroundEnd({ reply: refusalText(text), note: text }) : refusalText(text)
      }
      const done = await this.act(parsed, signals, call)
      // A background call's turn is waited for outside its session's queue: the agent's other calls on the session,
      // its interrupt and stop among them, never wait behind it.
      return done instanceof TurnWait ? await done.wait() : done
    } finally {
      this.cuts.delete(cut)
      this.backgroundCuts.delete(cut)
      if (call !== null) {
        this.movedEarly.delete(call.id)
        // It ended, though its turn may go on: a card that comes now is the next reply's to tell.
        const sent = this.sent.get(call.id)
        if (sent !== undefined && sent.note === call.note) sent.note = undefined
      }
    }
  }

  /** Runs `parsed` on its session's queue, a `start` on the session it opens; a background `start` or `send` gives back,
   *  once its message went, how to wait for its turn's end (`TurnWait`). */
  private async act(
    parsed: Parsed,
    signals: Signals,
    call: YianCall | null,
  ): Promise<unknown> {
    if (parsed.tool === "start") return await this.start(parsed, signals, call)
    const entry = this.entries.find((e) => e.name === parsed.session)
    if (entry === undefined) return refusalText(this.unknown(parsed.session))
    return await this.queue(entry, () => {
      switch (parsed.tool) {
        case "send":
          return this.sendImages(entry, parsed, signals, call)
        case "interrupt":
          return this.interrupt(entry)
        case "stop":
          return this.stop(entry)
        case "history":
          return this.history(entry, parsed, signals)
      }
    })
  }

  /** Call `id`, sent again under its id: the turn it sent, waited for in background mode (`background`) or replied
   *  on at once, or its end once it came (or that its message couldn't be sent), here or in its session's record; after
   *  an office restart, that the stop cut its turn off. Null when neither knows it. */
  private async again({ id, background, note }: YianCall, signals: Signals): Promise<unknown> {
    const sent = this.sent.get(id)
    if (sent !== undefined) {
      sent.detached = false
      sent.moved = true
      sent.note = note
      this.tell(sent.entry)
      if (!background) return this.reply(sent.entry, sent.text === null ? {} : { note: sent.text })
      return await this.ended(sent, signals)
    }
    const record = this.recordOf(id)
    if (record === undefined) return null
    const { meta } = record
    const kept = meta.calls?.find((each) => each.call === id)?.text
    const text = kept ?? cutOffNote(this.harness, meta.name)
    return background ? backgroundEnd({ reply: text, note: text }) : text
  }

  /** The record of the session whose driver's message call `callId` sent, as an earlier office kept it. */
  private recordOf(callId: string): HarnessRecord | undefined {
    return this.entries.find((e) => e.record.meta.calls?.some((each) => each.call === callId) === true)?.record
  }

  /** The label and text of call `callId` as it moves to the background: its session's turns (`codex 1 turn`, which
   *  yian numbers), the end of what the harness said in the turn so far, and each card it waits on that the driver
   *  hasn't been told of; nothing for a call that sent nothing yet. */
  private yielded(callId: string): { label?: string; text?: string } {
    const sent = this.sent.get(callId)
    if (sent === undefined) {
      this.movedEarly.add(callId)
      return {}
    }
    sent.moved = true
    const { entry } = sent
    const label = `${entry.name} turn`
    const last = [...entry.open].reverse().find((m) => m.role === "assistant" && textOf(m) !== "")
    const lines = last === undefined ? "" : lastLines(textOf(last), { lines: NOTE_LINES, bytes: NOTE_BYTES })
    const quote = fence(lines)
    const said = lines === ""
      ? [`${this.harness.title} has said nothing in this turn so far.`]
      : [`${this.harness.title}'s last message so far ends:`, quote, lines, quote]
    return { label, text: [...said, ...this.news(entry)].join("\n") }
  }

  /** A line for each card `entry` waits on that the driver hasn't been told of, which whoever asks tells it. */
  private news(entry: Entry): string[] {
    return untold(entry).map(({ id, kind, needs, by, text }) => {
      entry.told.add(id)
      const what = needs === "approval" ? "approval" : "an answer"
      // A host's text is only its name; any other is the harness's words, quoted so they never read as the office's.
      const asked = kind === "host" ? `host ${oneLine(text, NOTE_TEXT)}` : code(oneLine(text, NOTE_TEXT))
      return `${entry.name} needs ${what} from ${this.host.label(by)}: ${asked}`
    })
  }

  /** Notes each card `entry` waits on that the driver hasn't been told of, once, through a call of its turn that moved to
   *  the background; with none, the next reply tells of it. */
  private tell(entry: Entry): void {
    const call = entry.joined.find((sent) => sent.moved && sent.note !== undefined)
    if (call !== undefined) for (const line of this.news(entry)) call.note!(line)
  }

  /** The end of `sent`'s turn, once it comes or `signals` end the call: its cancel, its time limit or its run's stop
   *  interrupts the turn first when the driver started it, while a worker that let the call go leaves it running, for
   *  a re-attach or the host (`unattached`); the chat's end or the office's stop ends the wait with its note. */
  private async ended(sent: Sent, signals: Signals): Promise<unknown> {
    const { entry } = sent
    const stop = AbortSignal.any([signals.cut, ...(signals.abort === undefined ? [] : [signals.abort])])
    await until(sent.done.promise, stop)
    if (sent.text === null) {
      if (signals.cut.aborted) {
        const note = signals.cut.reason === "close" ? this.notes.ended : this.notes.stopping
        return this.reply(entry, { note })
      }
      const why = abortWhy(signals.abort) ?? "stopped"
      if (why === "detached" && !this.settled.has(sent.id)) {
        sent.detached = true
        return refusalText(LET_GO)
      }
      // The owner's turn, which the driver's message joined, goes on.
      if (this.ownersTurn(entry)) return this.reply(entry, { note: this.notes.ownersGoesOn })
      if (running(entry)) await this.stopTurn(entry, {})
      await within(sent.done.promise, STOP_WAIT_MS)
      if (sent.text === null) return this.reply(entry, { note: this.notes.runStopped })
    }
    const text = sent.text
    if (sent.moved) return backgroundEnd({ reply: text, note: text })
    return backgroundEnd({ reply: this.reply(entry), note: text })
  }

  /** Opens the next session, lists it, and sends it the first message; refused past `MAX_LIVE` live sessions. Its
   *  name's number is kept before its record is made, so no later session takes it, even after a restart. */
  private async start(
    parsed: Parsed & { tool: "start" },
    signals: Signals,
    call: YianCall | null,
  ): Promise<unknown> {
    const full = this.full("starting another")
    if (full !== null) return refusalText(full)
    let images: SentImage[]
    try {
      images = await this.host.images(parsed.images)
    } catch (error) {
      return refusalText((error as Error).message)
    }
    const id = newId()
    const { kind, title } = this.harness
    const name = `${kind} ${++this.made}`
    let record: HarnessRecord
    try {
      const dir = this.host.recordsDir()
      saveNextName(dir, kind, this.host.sessionId, this.made + 1)
      record = new HarnessRecord(this.harness, path.join(dir, id), {
        id, name, driver: this.host.driver, chat: this.host.sessionId, started: now(),
      })
    } catch (error) {
      return refusalText(`a ${title} session's record couldn't be made: ${(error as Error).message}`)
    }
    const entry: Entry = {
      id, name, record, created: now(), thread: null, state: "starting", error: null, open: [], settled: new Set(),
      sent: [], turnBy: null, command: null, pending: [], told: new Set(), read: 0, waiters: new Set(), calls: Promise.resolve(),
      restored: false, joined: [], turnStarted: 0, turnFrom: 0,
    }
    this.entries.push(entry)
    this.host.list(this.listing(entry))
    return await this.queue(entry, async () => {
      try {
        entry.thread = await this.host.open(id, name, this.events(entry))
      } catch (error) {
        entry.error = (error as Error).message
        this.state(entry, "failed")
        return this.reply(entry)
      }
      this.learn(entry)
      // Closed or cut off while it opened: nobody would read it, so it stops before any message.
      if (this.closed || signals.cut.aborted) {
        void entry.thread.stop().catch(() => {})
        return this.reply(entry, { refused: this.closed ? this.notes.closed : NOT_SENT_CUT })
      }
      return await this.send(entry, parsed.message, images, parsed.waitMs, signals, call)
    })
  }

  /** Why no more sessions may be live, before `what`: `MAX_LIVE` are, not counting those an earlier office left that
   *  haven't continued; null when one more may. */
  private full(what: string): string | null {
    const live = this.entries.filter((e) => !finished(e) && !e.restored)
    if (live.length < MAX_LIVE) return null
    const names = live.map((e) => e.name).join(", ")
    return (
      `this chat has ${MAX_LIVE} live ${this.harness.title} sessions (${names}), the most it may: send one of them the ` +
      `work, or stop one, before ${what}`
    )
  }

  /** What `entry`'s session tells it, which an observer's failure never reaches. */
  private events(entry: Entry): ThreadEvents {
    return {
      event: (e) => this.guard(entry, () => this.event(entry, e)),
      state: (state) => this.guard(entry, () => this.state(entry, state)),
      pending: (blocks) => this.guard(entry, () => this.pending(entry, blocks)),
    }
  }

  /** Keeps the harness's own id for `entry`'s session in its record once the session has one. */
  private learn(entry: Entry): void {
    if (entry.record.meta.harnessSessionId !== undefined) return
    const id = entry.thread?.harnessSessionId() ?? null
    if (id !== null) entry.record.setHarnessSession(id)
  }

  /** Continues a session an earlier office left, before a message to it goes: the host opens it through the
   *  harness's own resume. Refused past `MAX_LIVE` live sessions (unless for the `owner`'s message), and once the call
   *  was interrupted or cut. Null once it continues; else why not: `refused`, or nothing when the resume failed and
   *  failed the session. An office stopping meanwhile leaves it to continue after the next start. */
  private async continue(
    entry: Entry,
    signals: Signals,
    { owner = false }: { owner?: boolean } = {},
  ): Promise<{ refused?: string } | null> {
    const full = owner ? null : this.full(`continuing ${entry.name}`)
    if (full !== null) return { refused: full }
    if (signals.interrupted?.aborted) return { refused: NOT_SENT }
    if (signals.cut.aborted) return { refused: NOT_SENT_CUT }
    this.unrestore(entry)
    entry.state = "starting"
    entry.record.resume()
    this.host.changed(entry.id)
    try {
      entry.thread = await this.host.open(entry.id, entry.name, this.events(entry), {
        resume: entry.record.meta.harnessSessionId,
      })
    } catch (error) {
      // The office is stopping: the session waits for the next start, as the stop leaves it.
      if (this.suspended || error instanceof HarnessStopping) {
        entry.restored = true
        entry.state = "idle"
        entry.record.suspend()
        if (!this.suspended) {
          this.host.changed(entry.id)
          this.host.resumable(entry.id, (by) => this.ownerWrites(entry, by))
        }
        return { refused: this.notes.stopping }
      }
      entry.error = (error as Error).message
      this.state(entry, "failed")
      return {}
    }
    // Closed or cut off while it opened: nobody would read it, so it stops before any message.
    if (this.closed || signals.cut.aborted) {
      void entry.thread.stop().catch(() => {})
      return { refused: this.closed ? this.notes.closed : NOT_SENT_CUT }
    }
    return null
  }

  /** The driver's `send`: the chat's images it names, then the message with them; nothing is sent when one can't be
   *  found. */
  private async sendImages(
    entry: Entry,
    parsed: Parsed & { tool: "send" },
    signals: Signals,
    call: YianCall | null,
  ): Promise<unknown> {
    let images: SentImage[]
    try {
      images = await this.host.images(parsed.images)
    } catch (error) {
      return this.reply(entry, { refused: (error as Error).message })
    }
    return this.send(entry, parsed.message, images, parsed.waitMs, signals, call)
  }

  /** Sends `message` and `images` as the driver's, then waits for the turn that takes it; nothing is sent once the
   *  owner has interrupted the call, or once it ended (`endedUnsent`). A session an earlier office left continues
   *  first, and a call that ended meanwhile sends nothing. The call's id (`call`) is kept in the record before the
   *  message goes; a background call gives back how to wait for its turn's end (`ended`), which its caller does
   *  outside the session's queue. */
  private async send(
    entry: Entry,
    message: string,
    images: readonly SentImage[],
    waitMs: number,
    signals: Signals,
    call: YianCall | null = null,
  ): Promise<unknown> {
    const early = this.endedUnsent(entry, message, signals, call)
    if (early !== null) return early
    if (entry.restored) {
      const not = await this.continue(entry, signals)
      if (not !== null) return this.reply(entry, not.refused === undefined ? {} : { refused: not.refused })
      // It may have ended while the session continued.
      const ended = this.endedUnsent(entry, message, signals, call)
      if (ended !== null) return ended
    }
    if (entry.thread === null || finished(entry)) return this.reply(entry, { refused: `${entry.name} has ${entry.state}` })
    if (signals.interrupted?.aborted) return this.reply(entry, { refused: NOT_SENT })
    if (signals.cut.aborted) return this.reply(entry, { refused: NOT_SENT_CUT })
    const before = entry.sent.length
    let sent: Sent | null = null
    if (call !== null) {
      const moved = this.movedEarly.has(call.id)
      sent = {
        id: call.id, entry, text: null, done: Promise.withResolvers<void>(), moved, detached: false,
        note: call.background ? call.note : undefined,
      }
      this.sent.set(call.id, sent)
      try {
        entry.record.call(call.id)
      } catch {
        // meta.json can't be written: a re-attach after a restart then sends nothing, its outcome unknown.
      }
    }
    try {
      await entry.thread.send(message, images)
    } catch (error) {
      const why = (error as Error).message
      // Settled, so a re-attach on its way answers this, and never waits for a turn that won't come.
      if (sent !== null) this.unsent(sent, message, why)
      return this.reply(entry, { refused: why })
    }
    // The turn that takes it ends this call: a message mid-turn joins the turn under way.
    if (sent !== null) {
      entry.joined.push(sent)
      this.tell(entry)
    }
    if (sent !== null && call?.background === true) return new TurnWait(() => this.ended(sent, signals))
    // Written before the send returned, and perhaps settled already: the turn may have ended meanwhile.
    const mine = entry.sent[before]
    const taken = () => (mine !== undefined && entry.settled.has(mine)) || entry.state === "waiting" || finished(entry)
    return await this.waitTurn(entry, taken, waitMs, signals)
  }

  /** What a call to send `message` answers, sending nothing, once it ended on its way: yian settled it
   *  (`stopDetached`), or it was cancelled, timed out, stopped or let go by its worker; one let go answers a re-attach
   *  that it wasn't sent. Null while it may still send. */
  private endedUnsent(
    entry: Entry,
    message: string,
    signals: Signals,
    call: YianCall | null,
  ): string | null {
    if (call !== null && this.settled.has(call.id)) return this.reply(entry, { refused: NOT_SENT_ENDED.cancelled })
    const ended = abortWhy(signals.abort)
    if (ended === "detached" && call !== null) {
      const sent: Sent = {
        id: call.id, entry, text: null, done: Promise.withResolvers<void>(), moved: false, detached: true, note: undefined,
      }
      this.sent.set(call.id, sent)
      this.unsent(sent, message, LET_GO_UNSENT)
      return this.reply(entry, { refused: `not sent: ${LET_GO_UNSENT}` })
    }
    if (ended !== null && ended !== "detached") return this.reply(entry, { refused: NOT_SENT_ENDED[ended] })
    return null
  }

  /** `sent`'s message, `message`, couldn't be sent (`why`): its end is that, here and in its session's record. */
  private unsent(sent: Sent, message: string, why: string): void {
    const quoted = JSON.stringify(oneLine(why, NOTE_TEXT))
    sent.text = `${sent.entry.name}: your message ${code(oneLine(message, NOTE_TEXT))} wasn't sent: ${quoted}`
    try {
      sent.entry.record.ended(sent.id, sent.text)
    } catch {
      // meta.json can't be written: this office still answers from `sent`.
    }
    sent.done.resolve()
  }

  /** Waits until `taken`, the wait, a steer for the driver or a signal. On the owner's Esc, and when the chat's run
   *  stopped, interrupts the turn (on a cut, only one the driver started) and waits for it to stop. */
  private async waitTurn(entry: Entry, taken: () => boolean, waitMs: number, signals: Signals): Promise<string> {
    const ended = await this.waitFor(entry, taken, waitMs, signals)
    if (ended === "interrupted") {
      await this.stopTurn(entry, { cut: signals.cut })
      return this.reply(entry, { note: this.notes.interrupted })
    }
    if (ended !== "cut") return this.reply(entry, { early: ended === "steered" })
    if (signals.cut.reason === "close") return this.reply(entry, { note: this.notes.ended })
    if (signals.cut.reason === "stop") return this.reply(entry, { note: this.notes.stopping })
    if (!running(entry)) return this.reply(entry)
    if (this.ownersTurn(entry)) return this.reply(entry, { note: this.notes.ownersGoesOn })
    await this.stopTurn(entry, {})
    return this.reply(entry, { note: this.notes.runStopped })
  }

  /** Interrupts the running turn, and waits for it to stop (at most `STOP_WAIT_MS`, or until `signals` cut it). */
  private async stopTurn(entry: Entry, signals: Partial<Signals>): Promise<void> {
    await entry.thread?.interrupt().catch(() => {})
    await this.waitFor(entry, () => !running(entry), STOP_WAIT_MS, signals)
  }

  /** The driver's interrupt of its own running turn, which then needs no note. */
  private async interrupt(entry: Entry): Promise<string> {
    if (!running(entry)) {
      return this.reply(entry, { refused: `${this.harness.title} isn't working on a turn in ${entry.name}` })
    }
    if (this.ownersTurn(entry)) return this.reply(entry, { refused: OWNERS_TURN })
    try {
      await entry.thread!.interrupt()
    } catch (error) {
      return this.reply(entry, { refused: (error as Error).message })
    }
    await this.waitFor(entry, () => !running(entry), STOP_WAIT_MS, {})
    return this.reply(entry)
  }

  /** Ends the session, unless the owner's turn runs; one an earlier office left ends as it is, never continued. */
  private async stop(entry: Entry): Promise<string> {
    if (entry.restored) {
      this.unrestore(entry)
      this.state(entry, "ended")
      return this.reply(entry)
    }
    if (entry.thread === null || finished(entry)) return this.reply(entry)
    if (running(entry) && this.ownersTurn(entry)) return this.reply(entry, { refused: OWNERS_TURN })
    try {
      await entry.thread.stop()
    } catch (error) {
      return this.reply(entry, { refused: (error as Error).message })
    }
    await this.waitFor(entry, () => finished(entry), STOP_WAIT_MS, {})
    return this.reply(entry)
  }

  /** Reads the record: the conversation (waiting for more of it, the turn's end or a card the driver hasn't been told
   *  of), the trace, or the trace's entries holding a text, each a page from `from`. */
  private async history(entry: Entry, parsed: Parsed & { tool: "history" }, signals: Signals): Promise<string> {
    const { trace, conversation } = entry.record
    if (parsed.query !== undefined) {
      const query = parsed.query.toLowerCase()
      const found = trace.entries.filter((e) => e.text.toLowerCase().includes(query))
      return this.reply(entry, { page: pageOf(found, parsed.from ?? 0, trace.end, trace.start) })
    }
    if (parsed.trace) return this.reply(entry, { page: pageOf(trace.entries, parsed.from ?? 0, trace.end, trace.start) })
    const from = Math.min(parsed.from ?? entry.read, conversation.end)
    const fresh = () => conversation.end > from || !running(entry) || untold(entry).length > 0
    const ended = await this.waitFor(entry, fresh, parsed.waitMs, signals)
    if (ended === "interrupted") return this.reply(entry, { from, note: this.notes.interrupted })
    if (ended !== "cut") return this.reply(entry, { from, early: ended === "steered" })
    const cut = signals.cut.reason as CutWhy
    const note = cut === "close" ? this.notes.ended : cut === "stop" ? this.notes.stopping : this.notes.readGoesOn
    return this.reply(entry, { from, note })
  }

  /** The reply for `entry`: the conversation from `from` (where the driver last read, which moves past what it now
   *  reads, and is kept in the record), or the given page of the trace; a note on what to do next, unless one is
   *  given, after saying a steer ended the wait when `early`. The driver is then told of all the session waits on. */
  private reply(
    entry: Entry,
    o: { from?: number; note?: string; refused?: string; page?: Page; early?: boolean } = {},
  ): string {
    let shown = o.page
    if (shown === undefined) {
      const { conversation } = entry.record
      shown = pageOf(conversation.entries, o.from ?? entry.read, conversation.end, conversation.start)
      entry.read = shown.next
      // A reply after the office's stop reaches nobody, so the next office's reads go on from before it.
      if (!this.suspended) entry.record.setRead(entry.read)
    }
    const status = statusOf(entry.state)
    const runsOn = running(entry) && o.refused === undefined
    const said = o.note ?? (o.refused === undefined ? this.defaultNote(entry, status) : undefined)
    const note = o.early && runsOn ? [this.notes.early, said].filter(Boolean).join(" ") : said
    for (const { id } of entry.pending) entry.told.add(id)
    const pending = entry.pending.map(({ kind, needs, by, since, text }) => ({
      kind, needs, by: this.host.label(by), since, text,
    }))
    const reply: Reply = {
      session: entry.name, status, ...shown,
      ...(note === undefined ? {} : { note }),
      ...(pending.length === 0 ? {} : { pending }),
      ...(entry.error === null ? {} : { error: entry.error }),
      ...(o.refused === undefined ? {} : { refused: o.refused }),
    }
    return replyText(this.harness, reply)
  }

  private defaultNote(entry: Entry, status: ReplyStatus): string | undefined {
    if (entry.restored) return this.notes.restored
    if (status === "running" || status === "starting") return this.notes.running
    if (status === "waiting") return this.notes.waiting
    if (status === "ended") return this.notes.sessionEnded
    return undefined
  }

  /** Folds `e` into the turn's messages, as a client folds the live events. A user message while no turn runs starts
   *  one: its author's, which the record keeps until the turn settles. */
  private event(entry: Entry, e: HarnessEvent): void {
    if (e.type === "message") {
      const message = structuredClone(e.message)
      if (entry.settled.has(message.id)) return
      const wasRunning = running(entry)
      const at = entry.open.findIndex((m) => m.id === message.id)
      if (at === -1) {
        entry.open.push(message)
        if (message.role === "user" && message.author === this.host.driver) entry.sent.push(message.id)
      } else entry.open[at] = message
      if (message.role === "user" && !wasRunning) {
        entry.turnBy = message.author ?? null
        entry.command = message.author === this.host.driver ? textOf(message) : null
        entry.turnStarted = performance.now()
        entry.turnFrom = entry.record.conversation.end
        entry.record.setTurn({ by: entry.turnBy })
      }
    } else if (e.type === "part") {
      const message = entry.open.find((m) => m.id === e.messageId)
      if (message === undefined) return
      const at = message.parts.findIndex((p) => p.id === e.part.id)
      if (at === -1) message.parts.push(structuredClone(e.part))
      else message.parts[at] = structuredClone(e.part)
    } else if (e.type === "delta") {
      const part = entry.open.find((m) => m.id === e.messageId)?.parts.find((p) => p.id === e.partId)
      if (part?.type === "text") part.text += e.text
    }
    this.wake(entry)
  }

  /** What the session waits on changed: a reply that waits on the session tells the driver of a new card, else a note
   *  does (`tell`); the listing says so when it starts or stops waiting on an approval. A session that finished waits on
   *  nothing. */
  private pending(entry: Entry, blocks: readonly Pending[]): void {
    if (finished(entry)) return
    const before = waitingOn(entry)
    entry.pending = [...blocks]
    const ids = new Set(blocks.map(({ id }) => id))
    for (const id of entry.told) if (!ids.has(id)) entry.told.delete(id)
    if (waitingOn(entry) !== before) this.host.changed(entry.id)
    const read = entry.waiters.size > 0
    this.wake(entry)
    if (!read) this.tell(entry)
  }

  /** The session's state changed: when no turn runs, its messages settle into the record; once it finishes, the
   *  record ends. The harness's own id for it is kept once it has one. Each call whose message the turn took gets its
   *  end note, which the record keeps; one its worker let go tells the host. */
  private state(entry: Entry, state: ThreadState): void {
    entry.state = state
    // A session that finished tells nothing more, so what it waited on goes here.
    if (state === "ended" || state === "failed") {
      entry.pending = []
      entry.told.clear()
    }
    let ended: Sent[] = []
    if (state === "idle" || state === "ended" || state === "failed") {
      const settled = entry.open
      entry.open = []
      for (const m of settled) entry.settled.add(m.id)
      entry.record.add(settled, (author) => this.host.label(author))
      if (state === "failed") entry.error ??= lastError(settled)
      if (entry.joined.length > 0 && (settled.length > 0 || state !== "idle")) {
        const text = this.noteText(entry, state, settled)
        ended = entry.joined
        entry.joined = []
        for (const sent of ended) {
          sent.text = text
          entry.record.ended(sent.id, text)
        }
      }
      entry.turnBy = null
      entry.command = null
      entry.record.setTurn(null)
    }
    this.learn(entry)
    if (state === "ended" || state === "failed") entry.record.end(state, entry.error)
    this.host.changed(entry.id)
    this.wake(entry)
    for (const sent of ended) sent.done.resolve()
    if (ended.some((sent) => sent.detached) && !this.closed) {
      try {
        this.host.unattached?.()
      } catch {
        // The host can't move the run now; its next advance takes the end anyway.
      }
    }
  }

  /** The note of `entry`'s turn, which ended as `state` with `settled`, its messages: a first line naming the session,
   *  the turn (by the driver's message, or the owner's) and how it ended; how long it ran; the end of the harness's
   *  last message, fenced, so no line of it reads as the note's own; and, when the driver hasn't read what comes before
   *  those lines, how to. */
  private noteText(entry: Entry, state: ThreadState, settled: readonly Message[]): string {
    const { kind, title } = this.harness
    const turn = entry.command
      ? `the turn on ${code(oneLine(entry.command, NOTE_TEXT))}`
      : entry.turnBy === this.host.driver ? "your turn" : "the owner's turn"
    const last = [...settled].reverse().find((m) => m.role === "assistant" && textOf(m) !== "")
    const text = last === undefined ? "" : textOf(last)
    const failure = lastError(settled)
    // Quoted: an error is the harness's text, and no word of it may read as the note's own.
    const why = (error: string | null) => (error ? `: ${JSON.stringify(oneLine(error, NOTE_TEXT))}` : "")
    const how = state === "failed"
      ? `ended: the session failed${why(entry.error)}`
      : state === "ended"
        ? "ended: the session ended"
        : text.endsWith(INTERRUPTED_MARK)
          ? "was interrupted"
          : failure !== null ? `failed${why(failure)}` : "completed"
    const lines = lastLines(text, { lines: NOTE_LINES, bytes: NOTE_BYTES })
    const quote = fence(lines)
    const body = lines === "" ? [`${title} said nothing.`] : [`${title}'s last message ends:`, quote, lines, quote]
    // More to read than these lines: the message is cut, or others spoke in the turn since the driver last read.
    const mine = this.host.label(this.host.driver)
    const from = Math.max(entry.read, entry.turnFrom)
    const others = entry.record.conversation.entries.filter((e) => e.author !== mine && e.at + e.text.length > from)
    const unread = lines !== "" && (lines.length < text.length || others.length > 1)
      ? [`[You haven't read what comes before these lines: call ${kind}_history on ${entry.name}.]`]
      : []
    return [`${entry.name}: ${turn} ${how}`, ...body, ...unread].join("\n")
  }

  /** Runs `step`, so an observer's failure never reaches the session that told it; after the office's stop, what a
   *  session tells changes nothing. */
  private guard(entry: Entry, step: () => void): void {
    if (this.suspended) return
    try {
      step()
    } catch {
      // The record or the listing failed; the session goes on, and its record says what it could.
      this.wake(entry)
    }
  }

  /** Whether the running turn is the owner's, whose word wins. */
  private ownersTurn(entry: Entry): boolean {
    return entry.turnBy !== null && entry.turnBy !== this.host.driver
  }

  /** `entry` as the chat's instrument. */
  private listing(entry: Entry): HarnessListing {
    const { host } = this
    return {
      id: entry.id,
      interactive: false,
      info: (): Instrument => ({
        id: entry.id,
        session_id: host.sessionId,
        kind: this.harness.kind,
        name: entry.name,
        driver: host.driver,
        profile: "harness",
        interactive: false,
        size: null,
        status: statusOf(entry.state),
        waiting: waitingOn(entry),
        command: entry.command,
        error: entry.state === "failed" ? entry.error : null,
        created_at: entry.created,
        updated_at: now(),
      }),
      keys: () => {},
      // The owner's Ctrl-C on the listing: their interrupt, whoever started the turn.
      interrupt: () => void entry.thread?.interrupt().catch(() => {}),
      resize: () => {},
    }
  }

  /** Resolves once `done()` holds, after `ms`, or when a signal aborts, saying which. */
  private waitFor(entry: Entry, done: () => boolean, ms: number, signals: Partial<Signals>): Promise<Ended> {
    if (done()) return Promise.resolve("done")
    if (signals.cut?.aborted) return Promise.resolve("cut")
    if (signals.interrupted?.aborted) return Promise.resolve("interrupted")
    if (signals.steered?.aborted) return Promise.resolve("steered")
    return new Promise((resolve) => {
      const finish = (how: Ended) => {
        cancel()
        entry.waiters.delete(check)
        signals.cut?.removeEventListener("abort", onCut)
        signals.interrupted?.removeEventListener("abort", onInterrupt)
        signals.steered?.removeEventListener("abort", onSteered)
        resolve(how)
      }
      const check = () => {
        if (done()) finish("done")
      }
      const onCut = () => finish("cut")
      const onInterrupt = () => finish("interrupted")
      const onSteered = () => finish("steered")
      const cancel = this.clock.after(ms, () => finish("timeout"))
      entry.waiters.add(check)
      signals.cut?.addEventListener("abort", onCut, { once: true })
      signals.interrupted?.addEventListener("abort", onInterrupt, { once: true })
      signals.steered?.addEventListener("abort", onSteered, { once: true })
    })
  }

  private wake(entry: Entry): void {
    for (const waiter of [...entry.waiters]) waiter()
  }

  /** Runs `job` after the calls on `entry` before it. */
  private queue<T>(entry: Entry, job: () => Promise<T>): Promise<T> {
    const turn = entry.calls.then(job)
    entry.calls = turn.catch(() => undefined)
    return turn
  }

  private unknown(name: string): string {
    const names = this.entries.map((e) => e.name)
    const listed = names.length > 0 ? `the sessions are ${names.join(", ")}` : "there are none yet"
    return `no ${this.harness.title} session is named ${JSON.stringify(name)}: ${listed}; start begins a new one`
  }
}

/** What ends a call's wait: the owner's Esc in the chat, the instrument's cut, whose reason is a `CutWhy`, a steer
 *  waiting for the driver (`steered`, yian's `ctx.steered`), after which the turn goes on, and, for a background call,
 *  its abort (`abort`, a `ToolAborted`). */
type Signals = {
  readonly interrupted?: AbortSignal
  readonly cut: AbortSignal
  readonly steered?: AbortSignal
  readonly abort?: AbortSignal
}

/** Whether a turn runs, or a message waits for the thread to load. */
function running(entry: Entry): boolean {
  return entry.state === "busy" || entry.state === "waiting" || (entry.state === "starting" && entry.open.length > 0)
}

/** Whether the session has finished. */
function finished(entry: Entry): boolean {
  return entry.state === "ended" || entry.state === "failed"
}

/** What only the owner may answer that `entry` waits on, as the listing names it: an approval, or nothing. */
function waitingOn(entry: Entry): "approval" | null {
  return entry.pending.some((p) => p.needs === "approval") ? "approval" : null
}

/** What `entry` waits on that its driver hasn't been told of. */
function untold(entry: Entry): Pending[] {
  return entry.pending.filter(({ id }) => !entry.told.has(id))
}

/** A state as replies and the listing name it. */
function statusOf(state: ThreadState): ReplyStatus {
  return state === "busy" ? "running" : state
}

/** A page of a log's entries. */
type Page = { output: Shown[]; next: number; more: boolean; skipped?: true }

/** One page of `entries` (each starting at its `at`; a log's, or the ones a search found) from `from`, at most
 *  `PAGE_CHARS` of their text: an entry that won't fit fills the page, cut at the last line end in the second half of
 *  the room left when it has one, and goes on in the next page; with less than a quarter page left, it starts the next
 *  page. `end` is where the log ends, and `start` where the part
 *  of it kept in memory starts: a `from` before that is `skipped`. */
function pageOf(entries: readonly Said[], from: number, end: number, start: number): Page {
  const skipped = from < start ? ({ skipped: true } as const) : {}
  const at = Math.max(from, start)
  const output: Shown[] = []
  let used = 0
  for (const e of entries) {
    const stop = e.at + e.text.length
    if (stop <= at || e.text === "") continue
    const offset = Math.max(0, at - e.at)
    const rest = e.text.slice(offset)
    if (rest.length <= PAGE_CHARS - used) {
      output.push({ author: e.author, text: rest })
      used += rest.length
      continue
    }
    // Little room left: it starts the next page rather than leave a scrap here.
    const room = PAGE_CHARS - used
    if (used > 0 && room < PAGE_CHARS / 4) return { output, next: e.at + offset, more: true, ...skipped }
    const window = rest.slice(0, room)
    const line = window.lastIndexOf("\n")
    const cut = line >= room / 2 ? line + 1 : room
    output.push({ author: e.author, text: window.slice(0, cut) })
    return { output, next: e.at + offset + cut, more: true, ...skipped }
  }
  return { output, next: end, more: false, ...skipped }
}

/** A message's text. */
function textOf(message: Message): string {
  return message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n").trim()
}

/** The last error part among `messages`, which says why a session failed. */
function lastError(messages: readonly Message[]): string | null {
  for (const message of [...messages].reverse()) {
    const part = [...message.parts].reverse().find((p) => p.type === "error")
    if (part?.type === "error") return part.message
  }
  return null
}

/** What a call sent again that no office knows answers: it sends nothing, since it may have sent before. */
function unknownNote(harness: Harness): string {
  return "Not sent again: this call may have sent its message before, and the office has no record of it. Read the " +
    `sessions' history (${harness.kind}_history) to see what was sent before you send it again.`
}

/** The end of a turn of session `name` that an earlier office's stop cut off, as a re-attach of its call answers. */
function cutOffNote(harness: Harness, name: string): string {
  return `${name}: its turn was stopped when the office stopped\nThe office has restarted since; ` +
    `${harness.kind}_send continues the session where it was.`
}

/** Resolves once `promise` does, or `signal` aborts (at once when it has), whichever comes first. */
async function until(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  let stop: (() => void) | undefined
  const aborted = new Promise<void>((resolve) => {
    stop = () => resolve()
    signal.addEventListener("abort", stop, { once: true })
  })
  await Promise.race([promise, aborted])
  signal.removeEventListener("abort", stop!)
}

/** Resolves once `promise` does, or after `ms`, whichever comes first. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))])
  clearTimeout(timer)
}
