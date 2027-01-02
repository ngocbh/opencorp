/** One Codex session the owner drives: its app-server, its thread, its transcript and its turns. */
import path from "node:path"
import { type Message, now } from "@opencorp/protocol"
import { HarnessError, notWaiting, runState, writeState } from "../../runtime/sessions/state.ts"
import { type SessionRecord, type Store, newId } from "../../runtime/store/store.ts"
import { BROWSER_SERVER } from "../../runtime/sandbox/browser.ts"
import { codexFiltered } from "../../runtime/sandbox/harness_profile.ts"
import { browserNote } from "../../runtime/sandbox/session_browsers.ts"
import { UnsafeProfile, UnsafeWorkspace } from "../../runtime/sandbox/policy.ts"
import { type CodexProcess, CodexStartError } from "../../tools/codex/codex.ts"
import { RpcClosed, RpcError, nameOf } from "../../tools/codex/rpc.ts"
import { oneLine } from "../../util/lines.ts"
import type { ThreadEvents } from "../../tools/codex/instrument.ts"
import type { Pending as Block } from "../../tools/harness/instrument.ts"
import { type SentImage, harnessText } from "../../tools/harness/user.ts"
import { type Issued, NOT_AN_OPTION, NOT_A_NUMBER, TURNLESS, Translator, Unserved, Unshowable, declined } from "../../tools/codex/translate.ts"
import type { CodexSessions } from "./sessions.ts"
import {
  HostListUnheld,
  McpServersAdded,
  ProjectConfigLoads,
  ProxySettingsMerge,
  checkFiltered,
  checkLoaded,
  employeeLoad,
  ownerConfig,
} from "./thread.ts"

/** Milliseconds office stop waits for the session to finish the job it is in. */
export const STOP_WAIT_MS = 10_000
/** Milliseconds an ending session waits for its interrupted turn to complete before it closes the app-server anyway. */
export const END_WAIT_MS = 10_000
/** Milliseconds an answer waits for the session to write its reply. */
export const REPLY_WAIT_MS = 30_000
/** Codex's turn/start error for a thread it has unloaded. */
const NOT_LOADED = /^thread not (found|loaded)\b/
/** Codex's thread/resume error for a thread another app-server (a Codex window, `codex exec`) has loaded. */
const WRITER_LOCK = /\balready has an active writer\b/i
export const OPEN_ELSEWHERE =
  "This Codex session is open in another Codex window or process; close it there and try again."

/** Whether `error` is a request that got no answer in time (`JsonRpc.request`'s `TimeoutError`). */
function isTimeout(error: unknown): error is Error {
  return error instanceof Error && error.name === "TimeoutError"
}

/** Whether `error` is a load refused for something in the owner's Codex, whose message tells them what to do. */
function refusedForOwner(error: unknown): error is Error {
  return (
    error instanceof ProjectConfigLoads || error instanceof ProxySettingsMerge || error instanceof HostListUnheld
  )
}

/** What an error part says about a failed load: what went wrong and what to do, never Codex's stderr. */
export function why(error: unknown): string {
  if (error instanceof CodexStartError || refusedForOwner(error)) return error.message
  if (error instanceof UnsafeWorkspace) return `Codex can't run in this folder: ${error.reason} (the office log has the paths).`
  if (error instanceof UnsafeProfile) {
    return "Codex can't run under this employee's permission here; the office log says why."
  }
  if (error instanceof RpcError && WRITER_LOCK.test(error.rpcMessage)) return OPEN_ELSEWHERE
  if (error instanceof RpcError) return `Codex refused to load the thread: ${error.rpcMessage}`
  if (isTimeout(error)) return `Codex didn't answer in time: ${error.message}`
  return "Codex couldn't start; see the office log."
}

const USAGE = ["input_tokens", "cached_input_tokens", "output_tokens"] as const

/** A thread's token counts. */
export type Usage = Record<(typeof USAGE)[number], number>

/** The thread's token counts before `session` began: every earlier stretch's own counts, summed. */
export function usageBase(store: Store, session: SessionRecord): Usage {
  const base: Usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }
  let parent = session.parent_session_id ? store.getSession(session.parent_session_id) : undefined
  while (parent !== undefined) {
    for (const key of USAGE) base[key] += parent.harness_usage?.[key] ?? 0
    parent = parent.parent_session_id ? store.getSession(parent.parent_session_id) : undefined
  }
  return base
}

/** Resolves true once `promise` settles, false after `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)))
  try {
    return await Promise.race([promise.then(() => true), late])
  } finally {
    clearTimeout(timer)
  }
}

/** One item of `turn/start`'s input: a text, or an image as a `data:` URL. */
type UserInput = { type: "text"; text: string; text_elements: [] } | { type: "image"; url: string }

/** A message as `turn/start`'s input: its text, then each image inline. */
function input(text: string, images: readonly SentImage[]): UserInput[] {
  const url = (image: SentImage) => `data:${image.mime};base64,${Buffer.from(image.bytes).toString("base64")}`
  const inline = images.map((image) => ({ type: "image" as const, url: url(image) }))
  return [{ type: "text", text, text_elements: [] }, ...inline]
}

/** The messages `queued`, in order, as one turn's input: the texts of messages one after another joined by a blank
 *  line, and each image where its message put it. */
function joined(queued: readonly UserInput[][]): UserInput[] {
  const out: UserInput[] = []
  for (const item of queued.flat()) {
    const last = out.at(-1)
    if (item.type !== "text" || last?.type !== "text") out.push(item)
    else out[out.length - 1] = { ...last, text: `${last.text}\n\n${item.text}` }
  }
  return out
}

/** A JSON object from the wire: `any`, since its shape is whatever Codex sent. */
type Obj = Record<string, any>

/** A server request Codex waits on: its JSON-RPC id, its card, its method, and when its card was raised. */
export type Pending = { requestId: unknown; issued: Issued; method: string; since: string }

/** How much of a card's question an instrument is told. */
const CARD_TEXT = 200

/** An answer waiting for its reply to be written: `started` once its job runs, `givenUp` once the answerer stopped
 *  waiting before that. `settle` resolves with what the job made of it, or rejects with its error. */
type Waiter = {
  started: boolean
  givenUp: boolean
  settle: { resolve(written: boolean): void; reject(error: unknown): void }
}

/** What `thread/start` and `thread/resume` answer, as far as a load reads it. */
type Loaded = { thread: { id: string }; model?: string | null }

/** What makes a session an employee's instrument: what hears its events and states, how each message reads to Codex
 *  (its author's label around it), and what Codex is told of its speakers when the thread loads. */
export interface InstrumentOf {
  readonly observer: ThreadEvents
  wire(text: string, author: string | null): string
  readonly instructions: string
}

/** One Codex session's app-server, thread, transcript and turns.
 *
 *  Callers (`prompt`, `interrupt`, `end`, `reply`, `shutdown`) change its fields synchronously and await Codex outside
 *  any job; loads, app-server messages and process exits run as jobs on the session's own queue, one at a time, in
 *  order. A synchronous stretch is what Python's lock was: no `await` comes between a check and the write it
 *  guards. */
export class CodexSession {
  readonly owner: CodexSessions
  readonly store: Store
  readonly sessionId: string
  readonly cwd: string
  threadId: string | null
  /** Who a message with no named sender is from. */
  readonly author: string | null
  /** Set for an employee's instrument: its observer, labels and instructions. */
  readonly instrument: InstrumentOf | null
  /** The thread's token counts before this stretch. */
  readonly base: Usage
  /** The session's codex.log, where its app-servers' stderr goes. */
  readonly log: string
  readonly translator: Translator
  process: CodexProcess | null = null
  /** The app-server being started, which office stop kills too. */
  launching: CodexProcess | null = null
  /** Closing: Codex unloaded its thread; office stop kills it too. */
  retiring: CodexProcess | null = null
  loading = false
  turnId: string | null = null
  /** The messages waiting for the load, each as its input. */
  pending: UserInput[][] = []
  /** The current turn's messages as the live events built them: the turn in progress, or the last one until
   *  the next message starts one; nothing is kept after the session or the office ends. */
  turn: Message[] = []
  /** Question id -> the request Codex waits on. */
  readonly requests = new Map<string, Pending>()
  /** String(request id) -> question id. */
  readonly byRequest = new Map<string, string>()
  /** The end wait, while ending. */
  timer: ReturnType<typeof setTimeout> | null = null
  ending = false
  closed = false
  stopped = false
  #tail: Promise<void> = Promise.resolve()
  #running: Promise<void> | null = null
  /** An app-server and the run id of its requests with no turn. */
  #turnless: { proc: CodexProcess; runId: string } | null = null
  /** Answers waiting for their reply to be written. */
  readonly #replies = new Set<Waiter>()
  /** The turn id the store has for the session. */
  #storedTurn: string | null
  /** The thread has loaded once: until then a failed load fails the session, and no run state is written. */
  #loaded: boolean
  /** `turn/start` requests Codex hasn't answered yet. */
  #sending = 0
  /** The app-server that took a `turn/start` whose `turn/started` isn't handled yet. */
  #unstarted: CodexProcess | null = null
  /** The turns a `turn/started` or `turn/completed` was handled for, so a `turn/start` answer naming another one is
   *  known to start a new turn. */
  readonly #seenTurns = new Set<string>()
  /** Esc came while a message was being sent and its turn wasn't known yet: that turn is interrupted once it starts.
   *  `mark` when that Esc also dropped queued messages, which get the interrupt marker if no turn starts to carry it. */
  #interruptWanted: { mark: boolean } | null = null
  /** Turn id -> the process ids (`thread/backgroundTerminals`) of its commands that haven't ended: what an interrupt
   *  of that turn stops. A turn's go once it completes, unless an interrupt of it still reads them. */
  readonly #commands = new Map<string, Set<string>>()
  /** The turns an interrupt is stopping now, whose commands outlive their `turn/completed` until it reads them. */
  readonly #interrupting = new Set<string>()
  /** The owner's MCP servers the thread's override named at its last load: turned off, or, for a program the employee
   *  may use, started in the office's folder. */
  #serversNamed = new Set<string>()
  /** The MCP servers the employee could use at the last load. */
  #serversAllowed = new Set<string>()
  /** Whether the last load put the thread under a host list, which Codex's proxy holds it to. */
  #filtered = false

  constructor(
    owner: CodexSessions,
    session: SessionRecord,
    { author, instrument = null }: { author: string | null; instrument?: InstrumentOf | null },
  ) {
    this.owner = owner
    this.store = owner.store
    this.sessionId = session.id
    this.cwd = session.cwd
    this.threadId = session.harness_session_id
    this.#storedTurn = session.harness_turn_id
    this.#loaded = session.status !== "starting"
    this.author = author
    this.instrument = instrument
    this.base = usageBase(this.store, session)
    this.log = path.join(owner.office.paths.runDir(session.id), "codex.log")
    this.translator = new Translator(session.id, session.cwd, (e) => owner.event(this, e), owner.log)
  }

  /** Whether a job of the session's queue is running now. */
  get busy(): boolean {
    return this.#running !== null
  }

  /** Loads the thread (`thread/resume` when `resume`) as a job of the session's queue. */
  start({ resume = false }: { resume?: boolean } = {}): void {
    this.loading = true
    void this.post("load", () => this.#load(resume))
  }

  /** A message from `by` (the opener when null): `turn`, `steer` (a turn was running), or `queued` (until the thread
   *  is loaded). */
  async prompt(
    text: string | null,
    { by = null, images = [] }: { by?: string | null; images?: readonly SentImage[] } = {},
  ): Promise<"turn" | "steer" | "queued"> {
    if (this.stopped || this.closed)
      // Office stop, or a failed load not dropped yet.
      throw new HarnessError(409, "not_live", `session ${this.sessionId} has no live Codex app-server`)
    if (this.ending) throw new HarnessError(409, "ending", `session ${this.sessionId} is ending`)
    const author = by || this.author
    this.translator.user(text ?? "", author, images)
    const read = harnessText(text, images)
    // An instrument's two speakers: Codex reads each message inside its author's label.
    const message = input(this.instrument === null ? read : this.instrument.wire(read, author), images)
    if (this.loading || this.process === null) {
      this.pending.push(message)
      // A restarted office, a dead app-server, or an unloaded thread.
      if (!this.loading) this.start({ resume: true })
      this.#settle()
      return "queued"
    }
    const proc = this.process
    const busy = this.turnId !== null
    try {
      return await this.#send(proc, message, busy)
    } catch (error) {
      // A refused message leaves the session idle (or waiting on a card).
      if (error instanceof HarnessError && this.turnId === null) this.#settle()
      throw error
    }
  }

  /** Esc: drops the messages waiting for a load, interrupts a turn being started once Codex says which it is, and
   *  asks Codex to interrupt the running turn; its `turn/completed` marks it. With none of these, cancels the cards
   *  Codex asked outside any turn. */
  async interrupt(): Promise<void> {
    if (this.stopped || this.closed) return
    const turn = this.turnId
    const proc = this.process
    if (!this.ending) {
      const starting = this.#startPending
      const queued = this.pending.length > 0
      // A turn being started gets the marker once it is interrupted; a running one's turn/completed carries it, so
      // only a turn not known yet owes it to what this drops.
      if (queued) this.#dropQueued({ mark: !starting })
      if (starting && turn === null) this.#interruptWanted = { mark: queued || this.#interruptWanted?.mark === true }
      if (turn === null && !starting && !queued) this.#cancelTurnless()
    }
    if (turn !== null && proc !== null) await this.#interruptTurn(proc, turn)
  }

  /** Asks `proc` to interrupt `turn`, then to stop each command of the turn that hasn't ended. Codex's interrupt
   *  stops the turn but leaves its commands running, as the thread's background terminals: the one the cut-off call
   *  waited on, and any it started that the model didn't hear end. Each is stopped once the interrupt is answered, so
   *  no new one starts after it; a command an earlier turn left running, which the model was told runs on, goes on. */
  async #interruptTurn(proc: CodexProcess, turn: string): Promise<void> {
    this.#interrupting.add(turn)
    try {
      if (!(await this.#ask(proc, "turn/interrupt", { threadId: this.threadId, turnId: turn }))) return
      // Each command Codex wrote of before its answer is known: they are kept as their lines are read.
      for (const processId of [...(this.#commands.get(turn) ?? [])]) {
        if (!(await this.#ask(proc, "thread/backgroundTerminals/terminate", { threadId: this.threadId, processId }))) {
          return
        }
      }
    } finally {
      this.#interrupting.delete(turn)
      if (this.turnId !== turn) this.#commands.delete(turn)
    }
  }

  /** Sends `proc` request `method`; false once the app-server is gone, and its commands with it. A refusal (the turn
   *  ended meanwhile, the command too) or a Codex that hangs (its end or office stop kills it) is let go. */
  async #ask(proc: CodexProcess, method: string, params: unknown): Promise<boolean> {
    try {
      await proc.rpc!.request(method, params)
    } catch (error) {
      if (error instanceof RpcClosed) return false
      if (!(error instanceof RpcError || isTimeout(error))) throw error
    }
    return true
  }

  /** Esc with no turn: cancels each card Codex asked outside any turn, as closing an MCP client's dialog does. Posted,
   *  not awaited, so Esc never waits behind a load. */
  #cancelTurnless(): void {
    const cards = [...this.requests].filter(([, p]) => p.issued.runId.startsWith(TURNLESS)).map(([id]) => id)
    if (cards.length === 0) return
    void this.post("cancel", async () => {
      for (const questionId of cards) {
        const pending = this.requests.get(questionId)
        if (pending === undefined) continue // answered or resolved meanwhile
        // A card an earlier app-server asked has no one waiting on it any more.
        const current = this.#turnless?.proc === this.process && pending.issued.runId === this.#turnless?.runId
        const [, proc] = this.#take(questionId)
        this.#expire(questionId)
        if (!current || proc === null || !proc.alive) continue
        // Every request gets an answer; cancel grants nothing.
        if (pending.method !== "mcpServer/elicitation/request") {
          await this.#refuse(proc, pending.requestId, -32603, "the owner dismissed the request")
          continue
        }
        try {
          await proc.rpc!.reply(pending.requestId, { action: "cancel" })
        } catch (error) {
          if (!(error instanceof RpcClosed)) throw error // closed: nothing waits on the answer
        }
      }
    })
  }

  /** Drops the messages waiting for a load, as Esc does; `mark` ends the transcript with the interrupt marker. */
  #dropQueued({ mark }: { mark: boolean }): void {
    this.pending = []
    if (mark) this.#markInterrupted()
    this.#settle()
  }

  /** Ends the transcript with the interrupt marker, for messages Esc dropped before any turn took them. */
  #markInterrupted(): void {
    // One marker covers everything dropped so far.
    if (this.#interruptWanted !== null) this.#interruptWanted.mark = false
    // A turn id of its own each time: the translator closes an id only once.
    this.translator.turnCompleted(`queued-${newId()}`, "interrupted", null)
  }

  /** Forgets an Esc waiting for a turn that won't start; the messages it dropped get their marker now, unless the
   *  office stopped (restore marks them) or the session closed. */
  #forgetInterrupt(): void {
    const wanted = this.#interruptWanted
    this.#interruptWanted = null
    if (wanted?.mark && !this.stopped && !this.closed) this.#markInterrupted()
  }

  /** Ends the session: interrupts a running turn, closes the app-server, then ends through the hooks. An idle session
   *  needs nothing more: closing the app-server stops every command its thread still runs, those earlier turns left
   *  running too. */
  async end(): Promise<void> {
    if (this.stopped) throw new HarnessError(409, "not_live", `session ${this.sessionId} has no live Codex app-server`)
    if (this.ending) return // already ending (or closing): ending it again is a no-op
    if (this.closed)
      // A failed load not dropped yet.
      throw new HarnessError(409, "not_live", `session ${this.sessionId} has no live Codex app-server`)
    this.ending = true
    this.pending = []
    this.#unstarted = null
    this.#interruptWanted = null
    this.#stopTimer()
    const busy = this.turnId !== null
    this.store.updateSession(this.sessionId, notWaiting("ending"))
    if (!busy) {
      void this.post("close", () => this.#close())
      return
    }
    // Armed first: an interrupt Codex never answers fails at once when this closes the app-server.
    this.timer = setTimeout(() => void this.post("close", () => this.#close()), this.owner.endWaitMs)
    // turn/completed closes it; the end wait closes it if that never comes.
    await this.interrupt()
  }

  /** Writes Codex's reply to the answer to card `questionId` while Codex still waits for it; false if it doesn't any
   *  more, or if the reply wasn't written within `replyWaitMs` (Codex then hears the answer came too late).
   *
   *  The reply is written as a job of the session's queue, so the decision is on the tool part before any message the
   *  reply causes (the item's end, the turn's end) is handled. */
  async reply(questionId: string, answer: unknown, by: string | null): Promise<boolean> {
    if (this.stopped || this.closed) return false
    let settle!: Waiter["settle"]
    const done = new Promise<boolean>((resolve, reject) => (settle = { resolve, reject }))
    const waiter: Waiter = { started: false, givenUp: false, settle }
    this.#replies.add(waiter)
    // Skipped once the office stops or the session closes; #giveUpReplies resolves it false then.
    void this.post("reply", async () => {
      if (waiter.givenUp) {
        // The answerer gave up waiting and expired the card, so no answer can come: tell Codex now.
        const [pending, proc] = this.#take(questionId)
        if (pending !== undefined && proc !== null)
          await this.#refuse(proc, pending.requestId, -32603, "the answer came too late")
        return
      }
      waiter.started = true
      try {
        settle.resolve(await this.#writeReply(questionId, answer, by))
      } catch (error) {
        settle.reject(error) // the answerer waits on it: it must hear of the failure
      }
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), this.owner.replyWaitMs)))
    try {
      const written = await Promise.race([done, late])
      if (written !== "late") return written
      if (!waiter.started) {
        waiter.givenUp = true
        return false
      }
      return await done // being written now: Codex may have it already
    } finally {
      clearTimeout(timer)
      this.#replies.delete(waiter)
    }
  }

  /** Office stop: kills the app-server (or the one still starting or closing) and skips every job after the one in
   *  progress; the stored status stays for `restore`. Text still streaming and tools still running are stored as
   *  interrupted. Answers still waiting for their reply give up at once.
   *
   *  Once it resolves the session no longer touches the store, unless its job in progress outlived `stopWaitMs`. */
  async shutdown(): Promise<void> {
    this.stopped = true
    this.#stopTimer()
    const doomed = [this.process, this.launching, this.retiring].filter((p) => p !== null)
    this.process = null
    this.#giveUpReplies()
    // A load or a turn/start waiting on Codex fails at once.
    await Promise.all(doomed.map((p) => p.kill()))
    const running = this.#running
    if (running !== null && !(await settlesWithin(running, this.owner.stopWaitMs))) {
      // It may be writing to the transcript now; abort would race it.
      this.owner.log(
        `codex session ${this.sessionId}: its queue is still busy at office stop; its open text stays as it was`,
      )
      return
    }
    this.translator.abort()
  }

  /** Skips the session's later jobs, for a session restored only to be finished (or not at all). */
  release(): void {
    this.closed = true
    this.#giveUpReplies()
  }

  /** Settles with no app-server, as a restarted office finds the session; its next message reloads the thread. */
  idleAfterRestore(): void {
    this.#turnIs(null)
    this.#settle()
  }

  /** Records `proc` as the app-server being started, so office stop kills it; false once stopped. */
  launchingAs(proc: CodexProcess): boolean {
    if (this.stopped) return false
    this.launching = proc
    return true
  }

  /** A notification from `proc`; a command it starts or ends is kept at once, in the order Codex wrote it. */
  notified(proc: CodexProcess, method: string, params: unknown): void {
    if (proc === this.process) this.#command(method, params as Obj)
    void this.post("notification", () => this.#notification(proc, method, params as Obj))
  }

  /** A server request from `proc`, which waits for the reply to `id`. */
  requested(proc: CodexProcess, id: unknown, method: string, params: unknown): void {
    void this.post("request", () => this.#request(proc, id, method, params as Obj))
  }

  /** `proc` exited. */
  exited(proc: CodexProcess): void {
    void this.post("exited", () => this.#exited(proc))
  }

  /** Runs `job` on the session's queue after every job posted before it. A job whose turn comes after office stop or
   *  the session's close is skipped; one that throws is logged by its error's type. Never rejects. */
  post(label: string, job: () => unknown): Promise<void> {
    this.#tail = this.#tail.then(async () => {
      if (this.stopped || this.closed) return // no job touches the store any more
      const running = (async () => {
        await job()
      })().catch((error) => {
        try {
          this.owner.log(`codex session ${this.sessionId}: ${label} failed (${nameOf(error)})`)
        } catch {} // a log that throws mustn't break the queue
      })
      this.#running = running
      try {
        await running
      } finally {
        this.#running = null
      }
    })
    return this.#tail
  }

  async #load(resume: boolean): Promise<void> {
    let proc: CodexProcess
    let result: Loaded
    let servers: string[] = []
    let allowed: readonly string[] = []
    let filtered = false
    try {
      // Each load runs under the employee's permission as it is now, in a fresh temp folder.
      const prepared = await this.owner.prepare(this)
      proc = await this.owner.launch(this, prepared)
      const id = `opencorp-${this.sessionId}`
      const person = this.store.getSession(this.sessionId)!.person
      const loaded = await employeeLoad(proc.rpc!, prepared.permission, id, prepared.install, {
        ...(prepared.browser === null ? {} : { browser: prepared.browser }),
        noBrowser: (why) =>
          this.owner.log(`codex session ${this.sessionId}: @${person} is granted browser but gets none: ${why}`),
      })
      // The owner's servers the override names. The office's browser is no server of theirs: one they add by its
      // name later is refused as any they add.
      const named = (loaded.config as { mcp_servers?: Record<string, { command?: unknown }> }).mcp_servers ?? {}
      servers = Object.keys(named).filter((name) => named[name]!.command === undefined)
      allowed = prepared.permission.allowedMcp ?? []
      filtered = codexFiltered(prepared.permission)
      const { network } = prepared.permission
      // With the office's browser in the thread, what it reaches, since a refused host shows it only a connection
      // error.
      const note = named[BROWSER_SERVER]?.command === undefined || network === false ? null : browserNote(person, network)
      const told = [...(this.instrument === null ? [] : [this.instrument.instructions]), ...(note === null ? [] : [note])]
      const params = told.length === 0 ? loaded : { ...loaded, developerInstructions: told.join("\n\n") }
      // The office never reads past turns, so a resume needn't send them.
      result = (await (resume
        ? proc.rpc!.request("thread/resume", { threadId: this.threadId, excludeTurns: true, ...params })
        : proc.rpc!.request("thread/start", params))) as Loaded
      checkLoaded(result, id)
      if (filtered) await checkFiltered(proc.rpc!, result.thread.id)
    } catch (error) {
      let failure = error
      const launching = this.launching
      this.launching = null
      if (launching !== null) {
        await launching.kill()
        // It died loading the thread: its output says why.
        if (failure instanceof RpcClosed) failure = launching.startError(failure)
      }
      await this.#cantLoad(failure, launching)
      return
    }
    this.launching = null
    if (this.stopped) {
      // Office stop came during the load: write nothing, leave nothing running.
      await proc.kill()
      return
    }
    this.process = proc
    this.#serversNamed = new Set(servers)
    this.#serversAllowed = new Set(allowed)
    this.#filtered = filtered
    this.#loaded = true
    this.threadId = result.thread.id
    this.store.updateSession(this.sessionId, { harness_session_id: this.threadId, harness_model: result.model ?? null })
    await this.#flush()
  }

  async #cantLoad(error: unknown, proc: CodexProcess | null): Promise<void> {
    if (this.stopped) return // office stop: the session keeps its status for restore
    // A start error names codex.log already.
    const named = proc === null || error instanceof CodexStartError
    const where = named ? "" : `; Codex's output is in ${this.log}`
    const said = error instanceof UnsafeProfile || error instanceof UnsafeWorkspace || refusedForOwner(error)
    if (error instanceof CodexStartError || error instanceof RpcError || isTimeout(error) || said)
      this.owner.log(`codex session ${this.sessionId} can't load its thread: ${error.message}${where}`)
    else this.owner.log(`codex session ${this.sessionId} can't load its thread (${nameOf(error)})${where}`)
    // Before the error, which stays the last thing the transcript says.
    this.#forgetInterrupt()
    this.translator.error(why(error))
    this.loading = false
    this.pending = []
    this.#unstarted = null
    if (this.ending) return // the end posted meanwhile closes it
    if (this.#loaded) {
      // A reload: say why and wait for the next message.
      this.#settle()
      return
    }
    this.closed = true
    this.#giveUpReplies()
    await this.owner.finished(this, "failed")
  }

  /** Sends what waited for the load, in order, then goes idle if nothing was sent. `loading` stays set until the
   *  queue is empty, so a message that comes meanwhile waits behind the queue instead of overtaking it. */
  async #flush(): Promise<void> {
    let sent = false
    for (;;) {
      if (this.stopped || this.ending) return
      if (this.pending.length === 0) {
        this.loading = false
        if (!sent && this.turnId === null) this.#settle()
        return
      }
      const message = joined(this.pending)
      // A flush a reload posted finds no process if an exit was queued first, and fails as Python's: a narrow race.
      const proc = this.process!
      this.pending = []
      try {
        // Codex had unloaded the thread: the reload sends it.
        if ((await this.#send(proc, message, sent)) === "queued") return
        sent = true
      } catch (error) {
        if (!(error instanceof HarnessError)) throw error
        // Office stop killed the app-server: nothing refused it, and nothing is stored.
        if (this.stopped) return
        // It died: its exit says so, and the next message reloads it.
        if (!proc.alive && !proc.closing) continue
        this.translator.error(error.message)
      }
    }
  }

  /** `turn/start`: a new turn, or a steer of the running one (Codex decides; `turn/started` says which, and the
   *  answer naming a turn not seen yet says a new one started). `queued` when Codex had unloaded the thread: the
   *  message waits for the reload. First the owner's config is read again for the folder (`ownerConfig`), as a load
   *  reads it, since a turn reloads it: a project the owner trusted since the load refuses the message with the load's
   *  words, and so do settings for Codex's proxy under a host list, and an MCP server the owner added since, which the
   *  thread's override doesn't name, unless the employee may use it and Codex reaches it by URL, starting nothing (a
   *  program would start in their folder). */
  async #send(proc: CodexProcess, message: UserInput[], busy: boolean): Promise<"turn" | "steer" | "queued"> {
    this.#sending++
    this.#settle()
    try {
      const { mcpServers, stdio } = await ownerConfig(proc.rpc!, this.cwd, { filtered: this.#filtered })
      const harmless = (name: string) => this.#serversAllowed.has(name) && !stdio.includes(name)
      const added = mcpServers.filter((name) => !this.#serversNamed.has(name) && !harmless(name))
      if (added.length > 0) throw new McpServersAdded(added)
      const res = (await proc.rpc!.request("turn/start", { threadId: this.threadId, input: message })) as Obj
      const named = typeof res?.turn?.id === "string" ? (res.turn.id as string) : null
      // A new turn, unless Codex steered a turn already seen (running, or ended meanwhile) or this one's turn/started
      // was handled meanwhile: the session is busy until that comes. The id is only compared: notifications alone set
      // the turn.
      if (this.turnId === null && named !== null && !this.#seenTurns.has(named)) this.#unstarted = proc
    } catch (error) {
      if (error instanceof RpcError && NOT_LOADED.test(error.rpcMessage)) {
        this.#reload(proc, message)
        return "queued"
      }
      if (refusedForOwner(error) || error instanceof McpServersAdded) {
        throw new HarnessError(409, "codex_refused", error.message)
      }
      if (error instanceof RpcError || error instanceof RpcClosed || isTimeout(error))
        throw new HarnessError(409, "codex_refused", `Codex didn't take the message: ${error.message}`)
      throw error
    } finally {
      this.#sending--
      // A refused message starts no turn for an Esc to stop.
      if (!this.#startPending) this.#forgetInterrupt()
      this.#settle()
    }
    return busy ? "steer" : "turn"
  }

  /** Codex unloaded the thread: closes its app-server, then loads the thread again; `message` waits for it. */
  #reload(proc: CodexProcess, message: UserInput[]): void {
    if (this.stopped || this.ending) return // office stop keeps the session for restore; an end closes it
    this.pending.push(message)
    // Esc came while it was being sent: it stays unsent, and the load goes on.
    if (this.#interruptWanted) this.#dropQueued({ mark: true })
    if (this.process !== proc) {
      // Another message got there first, or the app-server died meanwhile; and if nothing is loading now, send it on
      // the new app-server, or load one.
      if (!this.loading) {
        this.loading = true
        if (this.process === null) void this.post("load", () => this.#load(true))
        else void this.post("flush", () => this.#flush())
      }
      return
    }
    this.process = null
    this.#unstarted = null
    this.loading = true
    this.retiring = proc
    void this.post("reopen", () => this.#reopen(proc))
  }

  /** Closes the app-server whose thread Codex unloaded, then loads the thread in a new one. */
  async #reopen(proc: CodexProcess): Promise<void> {
    await proc.close(this.owner.closeGraceMs) // its record goes before the reload writes the new one
    if (this.retiring === proc) this.retiring = null
    if (this.stopped) return
    await this.#load(true)
  }

  async #notification(proc: CodexProcess, method: string, params: Obj): Promise<void> {
    // An app-server that died, or was closed for a reload, still being read.
    if (proc !== this.process) return
    if (this.translator.notification(method, params)) return
    if (method === "turn/started") {
      this.#seenTurns.add(params.turn.id)
      this.#unstarted = null
      this.#turnIs(params.turn.id)
      if (this.#interruptWanted && !this.ending) {
        // This turn's turn/completed carries the marker.
        this.#interruptWanted = null
        // Esc came before Codex said which turn it started. Not awaited: a job never waits on Codex.
        const turn: string = params.turn.id
        void this.#interruptTurn(proc, turn).catch((error) =>
          this.owner.log(`codex session ${this.sessionId}: the interrupt of ${turn} failed (${nameOf(error)})`),
        )
      }
      if (!this.ending) this.#settle()
    } else if (method === "turn/completed") {
      this.#unstarted = null
      const turn = params.turn
      this.#seenTurns.add(turn.id)
      this.translator.turnCompleted(turn.id, turn.status, turn.error ?? null)
      if (turn.id === this.turnId) this.#turnIs(null)
      this.#expireTurn(turn.id)
      if (!this.#interrupting.has(turn.id)) this.#commands.delete(turn.id)
      if (this.ending) void this.post("close", () => this.#close())
      // Its expired cards may leave a turn that raced it running, no longer waiting.
      else if (this.turnId !== null || !this.loading) this.#settle()
    } else if (method === "serverRequest/resolved") {
      this.#resolved(params.requestId)
    } else if (method === "thread/tokenUsage/updated") {
      this.#usage(params.tokenUsage.total)
    } else if (method === "thread/closed") {
      await this.#lost(proc, null)
    }
  }

  /** Keeps the process id of each command a turn starts until it ends: what an interrupt of the turn stops. */
  #command(method: string, params: Obj): void {
    const item = params?.item
    if (item?.type !== "commandExecution" || typeof item.processId !== "string" || typeof params.turnId !== "string")
      return
    if (method === "item/started") {
      const running = this.#commands.get(params.turnId) ?? new Set<string>()
      this.#commands.set(params.turnId, running.add(item.processId))
    } else if (method === "item/completed") this.#commands.get(params.turnId)?.delete(item.processId)
  }

  #usage(total: Obj): void {
    // Codex counts the whole thread; a continued session keeps only its own stretch's tokens.
    const got: Usage = {
      input_tokens: total.inputTokens,
      cached_input_tokens: total.cachedInputTokens,
      output_tokens: total.outputTokens,
    }
    const usage = { ...got }
    for (const key of USAGE) usage[key] = Math.max(0, got[key] - this.base[key])
    this.store.updateSession(this.sessionId, { harness_usage: usage })
  }

  /** A server request: a card the owner answers, or a JSON-RPC error for a method the office doesn't serve or a
   *  request no card can show. An approval is declined at once with no card: Codex runs under its employee's
   *  permission, which is the fence, and asks nothing. */
  async #request(proc: CodexProcess, id: unknown, method: string, params: Obj): Promise<void> {
    if (proc !== this.process) return // its app-server is gone: no one would read the reply
    const decline = declined(method, params)
    if (decline !== null) {
      this.owner.log(`codex session ${this.sessionId}: declined ${method}; Codex runs under its employee's permission`)
      if ("error" in decline) await this.#refuse(proc, id, -32603, decline.error)
      else await this.#reply(proc, id, decline.result)
      return
    }
    const runId: string = params.turnId || this.#turnlessRun(proc)
    let issued: Issued
    try {
      issued = this.translator.card(method, params, { runId, nodeId: String(id) })
    } catch (error) {
      if (error instanceof Unserved) {
        await this.#refuse(proc, id, -32601, `OpenCorp doesn't serve ${method}`)
        return
      }
      if (error instanceof Unshowable) {
        // Codex takes the error as a refusal and goes on, rather than waiting on a card no answer satisfies.
        this.owner.log(`codex session ${this.sessionId}: no card can show ${method} ${error.message}`)
        await this.#refuse(proc, id, -32603, `OpenCorp can't show ${method} ${error.message}`)
        return
      }
      // A request shaped other than the pinned schema says: Codex would wait on it until Esc.
      this.owner.log(`codex session ${this.sessionId}: no card can be made for ${method} (${nameOf(error)})`)
      await this.#refuse(proc, id, -32603, `OpenCorp couldn't read ${method}`)
      return
    }
    const key = newId()
    try {
      this.owner.event(this, { type: "request", key, card: issued.card, runId: issued.runId, nodeId: issued.nodeId })
    } catch (error) {
      // No card to answer: Codex hears so now rather than waiting until Esc.
      this.owner.log(`codex session ${this.sessionId}: the card for ${method} wasn't shown (${nameOf(error)})`)
      await this.#refuse(proc, id, -32603, `OpenCorp couldn't show ${method}`)
      return
    }
    // Registered once the card is out; an answer to it is a later job, so it can't come before this.
    this.requests.set(key, { requestId: id, issued, method, since: now() })
    this.byRequest.set(String(id), key)
    this.#settle()
  }

  /** The run id of `proc`'s requests with no turn. Request ids restart with each app-server and a pid can come back,
   *  so each app-server gets one of its own. */
  #turnlessRun(proc: CodexProcess): string {
    if (this.#turnless?.proc !== proc) this.#turnless = { proc, runId: `${TURNLESS}${proc.pid}-${newId()}` }
    return this.#turnless.runId
  }

  /** Takes the request card `questionId` stands for off the waiting ones, with the app-server to answer it on. */
  #take(questionId: string): [Pending | undefined, CodexProcess | null] {
    const pending = this.requests.get(questionId)
    const proc = this.process
    if (pending !== undefined) {
      this.requests.delete(questionId)
      this.byRequest.delete(String(pending.requestId))
      this.#settle()
    }
    return [pending, proc]
  }

  /** Writes the reply to card `questionId` and its decision; false if Codex no longer waits on it. */
  async #writeReply(questionId: string, answer: unknown, by: string | null): Promise<boolean> {
    const [pending, proc] = this.#take(questionId)
    if (pending === undefined || proc === null || !proc.alive) return false
    let result: Record<string, unknown>
    let decision: string
    try {
      ;[result, decision] = pending.issued.reply(answer)
    } catch (error) {
      // Codex treats an error reply as a refusal and goes on; with no reply it would wait until Esc. Only the
      // translator's fixed texts are passed on; anything else is named by its type, since its text could quote the
      // answer.
      const fixed = error instanceof RangeError && (error.message === NOT_AN_OPTION || error.message === NOT_A_NUMBER)
      const said = fixed ? error.message : nameOf(error)
      this.owner.log(`codex session ${this.sessionId}: no reply can be made from the answer to ${questionId}: ${said}`)
      await this.#refuse(proc, pending.requestId, -32602, `OpenCorp couldn't use the answer: ${said}`)
      return false
    }
    try {
      await proc.rpc!.reply(pending.requestId, result)
    } catch (error) {
      if (error instanceof RpcClosed) return false
      throw error
    }
    // Codex has the reply, so the answer stands whatever is left to write; a failure is logged, not thrown.
    // `CodexSessions.answer` marks the stored question consumed once `reply` returns true.
    try {
      this.translator.decided(pending.issued, decision, by || this.author)
    } catch (error) {
      this.owner.log(`codex session ${this.sessionId}: the decision on ${questionId} wasn't written (${nameOf(error)})`)
    }
    return true
  }

  /** Codex no longer waits on `requestId`: an open card goes stale; an answer stored meanwhile is lost by `reply`
   *  resolving false. */
  #resolved(requestId: unknown): void {
    const questionId = this.byRequest.get(String(requestId))
    this.byRequest.delete(String(requestId))
    if (questionId === undefined || !this.requests.delete(questionId)) return
    this.#settle()
    this.#expire(questionId)
  }

  /** Cards of a finished turn that Codex didn't resolve go stale: it waits on them no more. Codex sends no
   *  `serverRequest/resolved` for a request an interrupt leaves waiting. */
  #expireTurn(turnId: string): void {
    for (const [questionId, pending] of [...this.requests]) {
      if (pending.issued.runId !== turnId) continue
      this.requests.delete(questionId)
      this.byRequest.delete(String(pending.requestId))
      this.#expire(questionId)
    }
  }

  /** The card `questionId` goes stale. */
  #expire(questionId: string): void {
    this.owner.event(this, { type: "request_resolved", key: questionId })
  }

  /** Answers request `id` with `result`. */
  async #reply(proc: CodexProcess, id: unknown, result: Record<string, unknown>): Promise<void> {
    try {
      await proc.rpc!.reply(id, result)
    } catch (error) {
      if (!(error instanceof RpcClosed)) throw error // closed: the app-server is gone, so nothing waits on the answer
    }
  }

  /** Answers request `id` with a JSON-RPC error. */
  async #refuse(proc: CodexProcess, id: unknown, code: number, message: string): Promise<void> {
    try {
      await proc.rpc!.replyError(id, code, message)
    } catch (error) {
      if (!(error instanceof RpcClosed)) throw error // closed: the app-server is gone, so nothing waits on the answer
    }
  }

  async #exited(proc: CodexProcess): Promise<void> {
    if (proc !== this.process || proc.closing) return
    const code = proc.proc?.exitCode ?? proc.proc?.signalCode
    this.owner.log(
      `codex app-server of session ${this.sessionId} exited unexpectedly (code ${code}); Codex's output is in ${this.log}`,
    )
    await this.#lost(proc, "Codex stopped unexpectedly. Send a message to start it again.")
  }

  /** The app-server died, or Codex unloaded the thread: finishes its turn as interrupted, expires its cards, and
   *  closes its group now; the next message reloads the thread. `said` is the error part; Codex's output stays in its
   *  codex.log, which the office log names. */
  async #lost(proc: CodexProcess, said: string | null): Promise<void> {
    this.process = null
    this.#unstarted = null
    if (said === null) this.retiring = proc // office stop kills it while it is being closed
    const turn = this.turnId
    // The stored id stays until the turn is marked interrupted, so an office stop or a crash before that still
    // leaves restore a turn to mark.
    this.turnId = null
    // Its commands went with it.
    this.#commands.clear()
    // Codex waits on none of them any more.
    for (const questionId of [...this.requests.keys()]) {
      this.requests.delete(questionId)
      this.#expire(questionId)
    }
    this.byRequest.clear()
    // A dead leader leaves its group to whatever it started (command children): kill it now, which also removes the
    // record, so an end that comes before any reload never finds them. An app-server that only unloaded the thread is
    // alive: close it through its stdin, which kills its group after.
    if (said === null) {
      await proc.close(this.owner.closeGraceMs)
      if (this.retiring === proc) this.retiring = null
    } else {
      await proc.kill()
    }
    // Office stop came meanwhile: restore marks the turn, and nothing is written after the stop.
    if (this.stopped) return
    if (turn !== null) this.translator.turnCompleted(turn, "interrupted", null)
    this.#turnIs(null)
    // No turn starts on this app-server to carry the marker of what an Esc dropped.
    this.#forgetInterrupt()
    if (said) this.translator.error(said)
    if (this.ending) void this.post("close", () => this.#close())
    else this.#settle()
  }

  async #close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.#giveUpReplies()
    this.#stopTimer()
    const doomed = [this.process, this.retiring].filter((p) => p !== null)
    // Stdin, grace, group kill, record removed: before endStatus.
    await Promise.all(doomed.map((p) => p.close(this.owner.closeGraceMs)))
    if (this.stopped) return // office stop came during the close: the session stays ending, for restore
    this.translator.abort()
    await this.owner.finished(this, "ended")
  }

  /** Sets the running turn and stores it, so a restart knows a turn was open even while a turnless card keeps the
   *  status waiting. Once the office stops the stored id stays as it was, for restore; once closed, `finished`
   *  clears it. */
  #turnIs(id: string | null): void {
    this.turnId = id
    if (this.stopped || this.closed || id === this.#storedTurn) return
    this.store.updateSession(this.sessionId, { harness_turn_id: id })
    this.#storedTurn = id
  }

  /** Whether a message was sent and its turn isn't known yet: Codex hasn't answered its `turn/start`, or hasn't sent
   *  its `turn/started`. */
  get #startPending(): boolean {
    return this.#sending > 0 || (this.#unstarted !== null && this.#unstarted === this.process)
  }

  /** Writes the run state: waiting while Codex waits on a card (on the opener), busy while a turn runs or a message
   *  waits for one, else idle; an instrument's observer hears the cards first, so whoever the state wakes finds them.
   *  Nothing before the first load, or once the office stops or the session is ending or closed. */
  #settle(): void {
    if (!this.#loaded || this.stopped || this.ending || this.closed) return
    const waiting = this.requests.size > 0
    const running = this.turnId !== null || this.pending.length > 0 || this.#startPending
    const state = runState({ waiting, running })
    writeState(this.store, this.sessionId, state, waiting ? [this.author] : [], {
      fromStarting: ["idle", "busy", "waiting"],
    })
    this.#tellPending()
    this.tell(state)
  }

  /** Tells an instrument's observer every card Codex waits on now, each with who must answer it: a question or an
   *  elicitation needs an answer, any other card an approval. An observer that throws never reaches the session. */
  #tellPending(): void {
    if (this.instrument === null) return
    const blocks = [...this.requests].map(([id, { issued, since }]): Block => {
      const { kind, question } = issued.card
      const needs = kind === "question" || kind === "elicitation" ? "answer" : "approval"
      return { id, kind, needs, by: this.author, since, text: oneLine(question, CARD_TEXT) }
    })
    try {
      this.instrument.observer.pending(blocks)
    } catch (error) {
      this.owner.log(`codex session ${this.sessionId}: its instrument didn't take what it waits on (${nameOf(error)})`)
    }
  }

  /** Tells an instrument's observer the session's state; an observer that throws never reaches the session. */
  tell(state: Parameters<ThreadEvents["state"]>[0]): void {
    try {
      this.instrument?.observer.state(state)
    } catch (error) {
      this.owner.log(`codex session ${this.sessionId}: its instrument didn't take its state (${nameOf(error)})`)
    }
  }

  /** Every answer whose reply isn't being written yet gives up at once: office stop or the close skips its job. */
  #giveUpReplies(): void {
    for (const waiter of this.#replies) if (!waiter.started) waiter.settle.resolve(false)
  }

  /** Cancels the end timer. */
  #stopTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
