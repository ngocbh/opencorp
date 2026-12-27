/** The office's live Codex sessions, each with its own app-server. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { type Message, OFFICE, Question, Session, WorkItem, now } from "@opencorp/protocol"
import type { Connections } from "../../models/connections.ts"
import type { Hooks } from "../../runtime/sessions/hooks.ts"
import { mayAnswer } from "../../runtime/questions/addressee.ts"
import { ProviderError } from "../../models/provider.ts"
import { HarnessError, continueFirst, notAnAgent, notWaiting, resumable } from "../../runtime/sessions/state.ts"
import type { CompanyGit } from "../../company/git.ts"
import { loadRepo, missingPerson } from "../../company/loader.ts"
import type { Bus } from "../../runtime/bus.ts"
import type { Tools } from "../../runtime/service/programs.ts"
import { type AnswerKind, type SessionHarness, approverAt } from "../../runtime/sessions/harness.ts"
import { type EmployeePermission, gitRootOf, harnessHomes } from "../../runtime/sandbox/harness_profile.ts"
import type { OfficePaths as SandboxOfficePaths } from "../../runtime/sandbox/policy.ts"
import {
  InvalidTransition,
  NotAddressed,
  LIVE,
  NotFound,
  type QuestionRecord,
  type SessionRecord,
  type Store,
  newId,
} from "../../runtime/store/store.ts"
import type { OfficePaths } from "../../util/home.ts"
import { startTime } from "../../util/proc.ts"
import { workerEnv } from "../../runtime/worker/spawn.ts"
import type { HarnessEvent } from "../../tools/harness/adapter.ts"
import {
  CLOSE_GRACE_MS,
  CodexProcess,
  CodexStartError,
  appServerCommand,
  nativeCodex,
} from "../../tools/codex/codex.ts"
import { nameOf } from "../../tools/codex/rpc.ts"
import { type HarnessThread, employeePermission } from "../../runtime/sessions/permission.ts"
import { checkFolder } from "../../runtime/sessions/folder.ts"
import { CodexSession, END_WAIT_MS, type InstrumentOf, REPLY_WAIT_MS, STOP_WAIT_MS } from "./session.ts"
import { instructions } from "../../runtime/sessions/speakers.ts"
import type { ThreadEvents } from "../../tools/codex/instrument.ts"
import { markInterrupted } from "../../tools/codex/record.ts"
import type { SentImage } from "../../tools/harness/user.ts"
import { authoredText } from "@ngocbh/yian"
import {
  fenceIn,
  freshFolder,
  mcpFolder,
  mcpRoot,
  removeFolder,
  sweepTemp,
} from "../../runtime/sandbox/harness_temp.ts"
import { type BrowserInstall, browserInstall } from "../../runtime/sandbox/browser.ts"
import type { OfficeProxy } from "../../runtime/sandbox/proxy.ts"
import { type SessionBrowser, SessionBrowsers } from "../../runtime/sandbox/session_browsers.ts"
import { bunRuntime } from "../../platform.ts"
import { harnessTemp, threadEnv } from "./thread.ts"
import { copiesFolder, threadCodex } from "./install.ts"

/** What a yian chat's session calls answer, until the chat harness serves them. */
const NOT_SERVED = "yian chats are not served yet"

/** What the Codex sessions use of the office; `Office` has all of it. */
export interface CodexOffice {
  readonly paths: OfficePaths
  readonly store: Store
  readonly git: CompanyGit
  readonly bus: Bus
  readonly connections: Connections
  /** The programs the daemon resolved at start; spawn only these. */
  readonly tools: Tools
  /** What every workspace must stay clear of. */
  readonly guards: SandboxOfficePaths
  /** The office's proxy, which leases a browser's route; set after these sessions, so read when a thread loads. */
  readonly proxy?: Partial<Pick<OfficeProxy, "browserLease">> | undefined
}

/** What `CodexSessions.launch` needs of a session. */
export type Launchable = Pick<CodexSession, "sessionId" | "cwd" | "launchingAs" | "notified" | "requested" | "exited">

/** What one load of a session's thread runs: the app-server's command and environment, its employee's permission,
 *  and the folder Codex runs from (its install, or the office's copy of it: `threadCodex`). */
export type Prepared = {
  command: string[]
  env: Record<string, string>
  permission: EmployeePermission
  install: string
  /** The office's browser for this load, when the employee is granted one and it can start (`SessionBrowsers`). */
  browser: SessionBrowser | null
}

/** How `CodexSessions` starts app-servers, how long it waits, and where its warnings go. */
export type CodexSessionsOptions = {
  /** Replaces the `codex app-server` command of the codex the daemon pinned; tests pass the fake's. */
  command?: () => string[]
  /** An app-server's environment (default the worker environment). */
  env?: () => Record<string, string>
  /** Where the harness temp folder is (`harnessTemp`; default `/tmp`); tests pass their own. */
  tmpBase?: string
  /** The office's environment (default `process.env`), whose `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `XDG_CACHE_HOME`
   *  are read. */
  environ?: Record<string, string | undefined>
  /** The platform (default this one's): the office's browser is macOS's only. */
  platform?: NodeJS.Platform
  /** The installed browser, or null for none (default `browserInstall` of the office's browser folder). */
  browser?: () => BrowserInstall | null
  /** The Bun that runs the browser's server (default this office's, `bunRuntime`). */
  bun?: () => string
  closeGraceMs?: number
  stopWaitMs?: number
  endWaitMs?: number
  replyWaitMs?: number
  /** Where warnings go (default `console.error`). */
  log?: (line: string) => void
}

/** Each live Codex session of the office, with its own app-server. Until the chat harness takes over, it is also the
 *  office's session harness: a yian chat's answer and Esc are handled here as the chat harness handles them with no
 *  live run, and its other session calls answer 501; the Codex calls stay here after that.
 *
 *  `hooks` are the chat harness's: Codex sessions fire `promptCheck` on a message, `answerCheck` on an answer,
 *  `questionStored` when a Codex request becomes a card, and `endStatus` and `sessionEnded` when a session ends (never
 *  the run hooks: Codex turns are not office runs). */
export class CodexSessions implements SessionHarness {
  readonly office: CodexOffice
  readonly store: Store
  readonly hooks: Hooks
  readonly closeGraceMs: number
  readonly stopWaitMs: number
  readonly endWaitMs: number
  readonly replyWaitMs: number
  readonly log: (line: string) => void
  readonly #command: (() => string[]) | undefined
  readonly #env: () => Record<string, string>
  readonly #tmpBase: string | undefined
  readonly #environ: Record<string, string | undefined>
  readonly #browsers: SessionBrowsers
  readonly #live = new Map<string, CodexSession>()
  /** Set by `closeAll`: no session starts after office stop. */
  #closed = false
  /** The tail of the continuations' serial section. */
  #continuing: Promise<unknown> = Promise.resolve()
  /** How the owner's message continues each instrument session an office restart cut off (`resumable`). */
  readonly #resumers = new Map<string, (by: string | null) => Promise<void>>()

  constructor(office: CodexOffice, hooks: Hooks, options: CodexSessionsOptions = {}) {
    this.office = office
    this.store = office.store
    this.hooks = hooks
    this.#command = options.command
    this.#env = options.env ?? (() => workerEnv(process.env))
    this.#tmpBase = options.tmpBase
    this.#environ = options.environ ?? process.env
    this.closeGraceMs = options.closeGraceMs ?? CLOSE_GRACE_MS
    this.stopWaitMs = options.stopWaitMs ?? STOP_WAIT_MS
    this.endWaitMs = options.endWaitMs ?? END_WAIT_MS
    this.replyWaitMs = options.replyWaitMs ?? REPLY_WAIT_MS
    this.log = options.log ?? ((line) => console.error(line))
    this.#browsers = new SessionBrowsers({
      harness: "codex",
      platform: options.platform ?? process.platform,
      proxy: () => this.office.proxy,
      install: options.browser ?? (() => browserInstall(office.paths.browser)),
      installRoot: office.paths.browser,
      runtime: options.bun ?? bunRuntime,
      mcpRoot: () => this.#mcpRoot(),
      ps: office.tools.ps,
      log: (line) => this.log(line),
    })
  }

  /** The live session `sessionId`, if it has one. */
  get(sessionId: string): CodexSession | undefined {
    return this.#live.get(sessionId)
  }

  /** Starts `handle`'s Codex chat in `cwd`: work item, session, worked folder, then the load of its own thread.
   *
   *  `openedBy` is the human who opened it; the work item is theirs (the CEO's when null). `connection` is their
   *  pick for the session's debrief. A start that fails before anything is live leaves the session `failed` and
   *  rejects with the start's `HarnessError`, or 500 `start_failed` naming it for anything else; a load that fails
   *  later fails the session with why. `harness` must be `codex`: a yian chat is 501 and any other harness 422.
   *  `model` is ignored, since a Codex session runs on Codex's own model; the connection serves only its debrief. */
  async startSession(
    handle: string,
    cwd: string,
    {
      harness = "codex",
      openedBy = null,
      connection = null,
    }: {
      harness?: SessionRecord["harness"]
      openedBy?: string | null
      connection?: string | null
      model?: string | null
    } = {},
  ): Promise<SessionRecord> {
    if (harness === "yian") throw new HarnessError(501, "not_implemented", NOT_SERVED)
    if (harness !== "codex")
      throw new HarnessError(422, "unsupported_harness", `the ${harness} harness is not supported yet`)
    const session = await this.#open(handle, cwd, { openedBy, connection })
    try {
      await this.start(session)
    } catch (error) {
      await this.#failed(session.id, error, `can't start Codex session ${session.id}`)
    }
    return this.store.getSession(session.id)!
  }

  /** Continues an ended Codex session: a new session on the same Codex thread, which it resumes.
   *
   *  The new session is `by`'s, in the same person and folder, at the company's current commit, with its own work
   *  item and token counts. A resume Codex refuses fails the new session with why. */
  async continueSession(sessionId: string, { by = null }: { by?: string | null } = {}): Promise<SessionRecord> {
    const old = this.store.getSession(sessionId)
    if (old === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (old.harness !== "codex") throw new HarnessError(422, "not_continuable", "only a Codex session can be continued")
    if (old.instrument_of !== null) {
      throw new HarnessError(
        422,
        "not_continuable",
        "this Codex session was an employee's instrument: only its employee starts another, from their chat",
      )
    }
    // Its first load failed.
    if (!old.harness_session_id)
      throw new HarnessError(
        422,
        "not_continuable",
        "this Codex session never loaded its thread, so there is nothing to continue",
      )
    if (LIVE.includes(old.status)) throw new HarnessError(409, "live", `session ${sessionId} is still open`)
    const session = await this.#serial(async () => {
      const thread = this.store
        .listSessions()
        .filter((s) => s.harness === "codex" && s.harness_session_id === old.harness_session_id)
      const holder = thread.find((s) => LIVE.includes(s.status))
      if (holder !== undefined) throw new HarnessError(409, "live", `this Codex thread is open in session ${holder.id}`)
      // The newest stretch on the thread is the parent, whichever one was asked for: the chain stays one line, so
      // each stretch's token counts start after every earlier one's.
      const newest = thread.reduce((a, b) =>
        b.created_at > a.created_at || (b.created_at === a.created_at && b.id > a.id) ? b : a,
      )
      // The continued session's connection, so this stretch's debrief runs on the same office model.
      return this.#open(old.person, old.cwd, {
        openedBy: by,
        connection: old.connection,
        harnessSessionId: old.harness_session_id,
        parentSessionId: newest.id,
      })
    })
    try {
      await this.start(session, { resume: true })
    } catch (error) {
      await this.#failed(session.id, error, `can't continue session ${sessionId}`)
    }
    return this.store.getSession(session.id)!
  }

  /** Loads `session`'s thread in a new app-server, as a job of the session's queue; a failure there fails the
   *  session. Rejects only if the session can't be set up at all, before anything is live. `instrument` makes it an
   *  employee's instrument. */
  async start(
    session: SessionRecord,
    { resume = false, instrument = null }: { resume?: boolean; instrument?: InstrumentOf | null } = {},
  ): Promise<void> {
    const author = await this.opener(session)
    if (this.#closed) return // the office is stopping: the session stays as it is, for restore
    const live = new CodexSession(this, session, { author, instrument })
    this.#live.set(session.id, live)
    live.start({ resume })
  }

  /**
   * Starts Codex session `id` as the instrument of `chat`, a live chat whose employee drives it: its child session
   * (`kind: "instrument"`, `instrument_of`), with no work item of its own, in the chat's folder and at its commit, on
   * a new thread under the employee's permission. Codex reads each message inside its author's `label`, and is told
   * when the thread loads that `owner`'s word wins; `observer` hears its events and states.
   *
   * Refused (`HarnessError`) for a person who doesn't use the codex harness at the chat's commit, a folder the
   * session-folder checks refuse, or an office that is stopping; a load that fails later fails the session, and the
   * observer hears so.
   */
  async startInstrument(
    chat: SessionRecord,
    id: string,
    { observer, label, owner }: { observer: ThreadEvents; label: (author: string | null) => string; owner: string | null },
  ): Promise<SessionRecord> {
    if (this.#closed) throw new HarnessError(503, "stopping", "the office is stopping")
    await this.#usesCodex(chat)
    const real = checkFolder(this.office, chat.cwd, this.log)
    const t = now()
    const session = this.store.createSession(
      Session.parse({
        id,
        person: chat.person,
        harness: "codex",
        office: os.hostname(),
        cwd: real,
        repo_commit: chat.repo_commit,
        status: "starting",
        kind: "instrument",
        work_item_id: null,
        opened_by: chat.opened_by,
        connection: chat.connection,
        model: null,
        model_note: null,
        harness_session_id: null,
        parent_session_id: null,
        instrument_of: chat.id,
        created_at: t,
        updated_at: t,
      }),
    )
    const instrument = instrumentOf(chat, { observer, label, owner })
    try {
      await this.start(session, { instrument })
    } catch (error) {
      await this.#failed(session.id, error, `can't start the Codex instrument ${session.id}`)
    }
    return this.store.getSession(session.id)!
  }

  /**
   * Continues Codex session `id`, an instrument of `chat` that an office restart cut off, on its thread `threadId`:
   * the same child session, live again, its thread loaded in a new app-server with `thread/resume`, by the path a new
   * one's load takes (the employee's permission at the chat's commit, a fresh temp folder, the checks of Codex's
   * install and of a trusted project's config), with the speakers as `startInstrument` sets them. Cards it left open
   * go stale.
   *
   * Refused as `startInstrument` is, as `resumable` refuses a session that isn't that chat's on that thread, and 409
   * `live` for one live here; a load that fails later fails the session, and the observer hears so.
   */
  async resumeInstrument(
    chat: SessionRecord,
    id: string,
    threadId: string,
    { observer, label, owner }: { observer: ThreadEvents; label: (author: string | null) => string; owner: string | null },
  ): Promise<SessionRecord> {
    const stopping = () => new HarnessError(503, "stopping", "the office is stopping")
    const live = () => new HarnessError(409, "live", `Codex session ${id} is live`)
    if (this.#closed) throw stopping()
    if (this.#live.has(id)) throw live()
    const old = resumable(this.store, chat, id, { harness: "codex", harnessSessionId: threadId, log: this.log })
    await this.#usesCodex(chat)
    const real = checkFolder(this.office, chat.cwd, this.log)
    const author = await this.opener(old)
    // Again after the waits; from here on nothing waits, so restore can't end it between.
    if (this.#closed) throw stopping()
    if (this.#live.has(id)) throw live()
    for (const q of this.store.listQuestions({ sessionId: id, status: "open" })) {
      try {
        this.store.setQuestionStatus(q.id, "stale")
      } catch (error) {
        if (!(error instanceof InvalidTransition)) throw error
      }
    }
    const session = this.store.updateSession(id, {
      ...notWaiting("starting"), harness_turn_id: null, cwd: real, repo_commit: chat.repo_commit,
    })
    const resumed = new CodexSession(this, session, { author, instrument: instrumentOf(chat, { observer, label, owner }) })
    this.#live.set(id, resumed)
    resumed.start({ resume: true })
    return session
  }

  /** Refused (`HarnessError`) unless `chat`'s person uses the codex harness at the chat's commit. */
  async #usesCodex(chat: SessionRecord): Promise<void> {
    const repo = loadRepo(await this.office.git.pin(chat.repo_commit))
    const person = repo.people.get(chat.person)
    if (person === undefined) throw new HarnessError(404, "not_found", missingPerson(repo, chat.person))
    if (!person.tools.includes("codex")) {
      throw new HarnessError(
        422,
        "unsupported_harness",
        `@${chat.person} doesn't use the codex harness: the owner adds codex to their person's tools`,
      )
    }
  }

  /** A message: `turn`, `steer` (a turn was running), or `queued` (until the thread is loaded). One to an instrument
   *  session an office restart cut off continues it first, through its chat's instrument. */
  async prompt(
    sessionId: string,
    text: string | null,
    { by = null, images = [] }: { by?: string | null; images?: readonly SentImage[] } = {},
  ) {
    const session = this.#codexSession(sessionId)
    if (text !== null)
      for (const refusal of this.hooks.fire("promptCheck", session, text))
        if (refusal) throw new HarnessError(422, "refused", String(refusal))
    if (!this.#live.has(sessionId)) await continueFirst(this.#resumers.get(sessionId), by)
    return this.#must(sessionId).prompt(text, { by, images })
  }

  /** Lets a message to instrument session `id`, which an office restart cut off, continue it first through `resume`
   *  (its chat's instrument); null takes that away. */
  resumable(id: string, resume: ((by: string | null) => Promise<void>) | null): void {
    if (resume === null) this.#resumers.delete(id)
    else this.#resumers.set(id, resume)
  }

  /** A steer is a `prompt`: Codex steers a running turn by itself. */
  async steer(
    sessionId: string,
    text: string | null,
    options: { by?: string | null; images?: readonly SentImage[] } = {},
  ) {
    return this.prompt(sessionId, text, options)
  }

  /** Esc. A Codex session interrupts its turn. Any other session has no live run here: a live one is left as it is
   *  (asleep, as the chat harness leaves a session with no run); one that isn't live is 409. */
  async interrupt(sessionId: string): Promise<void> {
    const session = this.store.getSession(sessionId)
    if (session === undefined || session.harness === "codex") {
      await this.#must(sessionId).interrupt()
      return
    }
    if (!LIVE.includes(session.status)) throw new HarnessError(409, "not_live", `session ${sessionId} has no live run`)
    // Asleep, waking or finishing: nothing runs to stop.
  }

  /** Answers question `questionId` as `by` (the session's opener when null) after the `answerCheck` hooks: stores
   *  the answer (secret pages as `[secret]`), then replies if Codex still waits. Only the question's addressee may
   *  answer it (`mayAnswer`): anyone else is refused 403 `forbidden` first. The store's open → answered move picks the
   *  one answer that replies, and a second answer is 409 `not_open`; a replied card is `consumed`. A question of a
   *  session on another harness is only stored, as given.
   *
   *  An answer Codex no longer waits for, or that no reply can be made from, is returned with the card `stale` and no
   *  decision: Codex resolved the request first, its turn ended, the app-server died, the office stopped, the reply
   *  waited longer than `replyWaitMs` (Codex hears it came too late), or the answer isn't one Codex takes (Codex hears
   *  it failed). */
  async answer(
    questionId: string,
    value: unknown,
    kind: AnswerKind,
    { by = null }: { by?: string | null } = {},
  ): Promise<QuestionRecord> {
    const question = this.store.getQuestion(questionId)
    if (question === undefined) throw new HarnessError(404, "not_found", `no question ${questionId}`)
    const session = this.store.getSession(question.session_id)!
    const live = session.harness === "codex" ? this.#live.get(question.session_id) : undefined
    const who = by || (live ? live.author : await this.opener(session))
    if (who === null || !mayAnswer(question, { person: who })) {
      throw new HarnessError(403, "forbidden", `only @${question.addressee} may answer this question`)
    }
    if (question.status !== "open")
      throw new HarnessError(409, "not_open", `question ${questionId} is ${question.status}`)
    for (const refusal of this.hooks.fire("answerCheck", question, value, kind))
      if (refusal) throw new HarnessError(422, "invalid_answer", String(refusal))
    if (session.harness !== "codex") {
      // Not a Codex card: stored as the chat harness stores an answer with no live run to hand it to.
      return this.#storeAnswer(questionId, value, kind, who)
    }
    this.#storeAnswer(questionId, masked(question, value), kind, who)
    // The secret itself is only ever in this call's arguments, until the reply.
    const replied = live !== undefined && (await live.reply(questionId, value, who))
    if (replied) {
      try {
        this.store.setQuestionStatus(questionId, "consumed")
      } catch (error) {
        // Codex has the reply, so the answer stands.
        this.log(`codex session ${question.session_id}: card ${questionId} wasn't marked consumed (${nameOf(error)})`)
      }
    } else this.store.loseAnswer(questionId)
    return this.store.getQuestion(questionId)!
  }

  /** `store.answerQuestion` as `by`, its addressee, checked again as it is stored: an answer that lost the race to
   *  another is 409 `not_open`, and one to a question taken meanwhile 403 `forbidden`. */
  #storeAnswer(questionId: string, value: unknown, kind: AnswerKind, by: string): QuestionRecord {
    try {
      return this.store.answerQuestion(questionId, value, kind, { person: by })
    } catch (error) {
      if (error instanceof InvalidTransition) throw new HarnessError(409, "not_open", error.message)
      if (error instanceof NotAddressed) throw new HarnessError(403, "forbidden", error.message)
      throw error
    }
  }

  /** Ends the session `sessionId`. */
  async end(sessionId: string): Promise<void> {
    this.#codexSession(sessionId)
    await this.#must(sessionId).end()
  }

  /** Not supported on a Codex session (see `#notSupported`). */
  setCostCap(sessionId: string, _usd: number): Promise<SessionRecord> {
    return this.#notSupported(sessionId)
  }

  /** Not supported on a Codex session (see `#notSupported`). */
  setModel(sessionId: string, _connection: string, _model: string): Promise<SessionRecord> {
    return this.#notSupported(sessionId)
  }

  /** Not supported on a Codex session, which runs under its employee's permission and asks nothing (see
   *  `#notSupported`). */
  setMode(sessionId: string, _mode: SessionRecord["mode"], _options?: { by?: string | null }): Promise<SessionRecord> {
    return this.#notSupported(sessionId)
  }

  /** The Codex session's current turn, what a client reads before following its live events: empty when it isn't
   *  live. */
  messages(sessionId: string): Message[] {
    this.#codexSession(sessionId)
    return this.currentTurn(sessionId)
  }

  /** Office stop: kills every app-server and skips every session's later jobs; sessions keep their status for
   *  `restore`, and the next load makes a fresh temp folder. Once it resolves, no Codex session touches the store
   *  (unless a job outlived `stopWaitMs`). */
  async closeAll(): Promise<void> {
    this.#closed = true
    const live = [...this.#live.values()]
    this.#live.clear()
    // In parallel, so the stop stays bounded by one session's wait, whatever the number of sessions.
    await Promise.all(
      live.map(async (session) => {
        await session.shutdown()
        this.#browsers.end(session.sessionId)
        this.#dropTemp(session.sessionId)
      }),
    )
  }

  /** After an office restart, for each Codex session that was live. Idle stays idle with no app-server (its next
   *  message reloads the thread). Busy, or with a turn stored as open, becomes idle with `[interrupted]`: Codex
   *  reports that turn interrupted on resume and never reruns it. Waiting with no turn open becomes idle without it.
   *  Starting fails. Ending finishes ending. Open cards go stale. */
  async restore(): Promise<void> {
    this.#sweep()
    for (const session of this.store.listSessions({ status: [...LIVE] })) {
      if (this.#closed) return // the office is stopping: what is left stays as it is, for the next restore
      if (session.harness !== "codex" || this.#live.has(session.id)) continue
      try {
        await this.#restore(session) // one that can't be restored mustn't stop the others, or the office
      } catch (error) {
        this.log(`can't restore Codex session ${session.id} (${nameOf(error)})`)
      }
    }
  }

  async #restore(session: SessionRecord): Promise<void> {
    const cards = this.store.listQuestions({ sessionId: session.id, status: "open" })
    if (session.instrument_of !== null) {
      await this.#endInstrument(session, cards)
      return
    }
    // Inside a turn (waiting on a turnless card can be either): Codex reports that turn interrupted. The stored id
    // alone counts too: a crash between writing it and writing busy leaves the row idle.
    const inTurn = session.status === "busy" || session.harness_turn_id !== null
    for (const q of cards) {
      try {
        this.store.setQuestionStatus(q.id, "stale")
      } catch (error) {
        if (!(error instanceof InvalidTransition)) throw error // answered meanwhile: no app-server waits on it
      }
    }
    // No stored tool parts to mark: a clean stop emitted them as interrupted; after a crash they are gone with the
    // stream.
    const live = new CodexSession(this, session, { author: await this.opener(session) })
    if (this.#closed) {
      // Office stop came meanwhile.
      live.release()
      return
    }
    this.#live.set(session.id, live)
    if (session.status === "starting" || !session.harness_session_id) {
      live.translator.error("The office restarted before Codex started. Start a new chat.")
      live.release()
      await this.finished(live, "failed")
    } else if (session.status === "ending") {
      live.release()
      await this.finished(live, "ended")
    } else {
      if (inTurn) live.translator.turnCompleted("restored", "interrupted", null)
      live.idleAfterRestore()
    }
  }

  /** Ends an instrument session an office restart found live: its chat's instrument went with the office, so nothing
   *  drives it until that chat's next instrument continues it (`resumeInstrument`). Its cards go stale, and its record
   *  is marked interrupted. One continued meanwhile is left as it is. */
  async #endInstrument(session: SessionRecord, cards: readonly QuestionRecord[]): Promise<void> {
    for (const q of cards) {
      try {
        this.store.setQuestionStatus(q.id, "stale")
      } catch (error) {
        if (!(error instanceof InvalidTransition)) throw error
      }
    }
    try {
      markInterrupted(path.join(this.office.paths.sessionDir(session.instrument_of!), "codex", session.id))
    } catch (error) {
      this.log(`codex session ${session.id}: its record wasn't marked interrupted (${nameOf(error)})`)
    }
    const live = new CodexSession(this, session, { author: await this.opener(session) })
    live.release()
    if (this.#closed || this.#live.has(session.id)) return
    live.translator.error("The office restarted, so this Codex session stopped; its employee's next message continues it.")
    await this.finished(live, "ended")
  }

  /** Drops `live` and ends its session: `ended` (or the first `endStatus`, such as `debriefing`) or `failed`.
   *  `sessionEnded` fires once. An instrument's observer hears it ended or failed. */
  async finished(live: CodexSession, status: "ended" | "failed"): Promise<void> {
    if (this.#live.get(live.sessionId) === live) this.#live.delete(live.sessionId)
    const session = this.store.getSession(live.sessionId)!
    let final: SessionRecord["status"] = status
    if (status === "ended") {
      final = this.hooks.fire("endStatus", session).find((s) => s) ?? "ended"
      // First, so no client sees an ended session with its work still open.
      if (session.work_item_id) this.store.updateWorkItem(session.work_item_id, { status: "done" })
    }
    // An end wait that timed out mid turn leaves the turn id: an ended session runs no turn.
    const updated = this.store.updateSession(live.sessionId, { ...notWaiting(final), harness_turn_id: null })
    this.#browsers.end(live.sessionId)
    this.#dropTemp(live.sessionId)
    live.tell(status)
    await this.hooks.notify("sessionEnded", updated)
  }

  /** Removes what a crashed office left in the harness temp folder and the MCP folder: the folders of each of this
   *  office's sessions with no live app-server here (the next load makes fresh ones), and a doctor probe's whose
   *  process is gone. */
  #sweep(): void {
    const ours = (name: string) => !this.#live.has(name) && this.store.getSession(name) !== undefined
    // Before their folders go: the Chromium of a session whose app-server the last office didn't close.
    this.#browsers.sweep((folder) => this.#live.has(folder))
    for (const [what, root] of [
      ["temp", () => harnessTemp(this.#tmpBase)],
      ["MCP", () => this.#mcpRoot()],
    ] as const) {
      try {
        sweepTemp(root(), ours, this.log)
      } catch (error) {
        this.log(`codex: the harness ${what} folder wasn't swept (${nameOf(error)})`)
      }
    }
  }

  /** Removes session `sessionId`'s temp and MCP folders, once no app-server of it runs; a failure is logged, not
   *  thrown. */
  #dropTemp(sessionId: string): void {
    try {
      removeFolder(harnessTemp(this.#tmpBase), sessionId)
      removeFolder(this.#mcpRoot(), sessionId)
    } catch (error) {
      this.log(`codex session ${sessionId}: its temp folder wasn't removed (${nameOf(error)})`)
    }
  }

  /** Codex's MCP folder in the office's home (`<OPENCORP_HOME>/office/mcp/codex`): a folder per session whose employee
   *  may use MCP servers, which start in its empty folder. */
  #mcpRoot(): string {
    return mcpRoot(this.office.paths.mcp, "codex")
  }

  /** What one load of `live`'s thread runs (`Prepared`): the pinned Codex (its native binary, `nativeCodex`) or the
   *  test's command, as the thread's sandbox can run it (`threadCodex`: the office's copy in the owner's cache when it
   *  is installed in a folder the permission denies); the worker environment with the harness PATH and a fresh,
   *  private temp folder as TMPDIR (`/tmp/opencorp-<uid>/codex/<session>`); and the employee's permission over that
   *  folder, the fence beside it, the folder's git root, the harnesses' own config folders where the office's
   *  environment sets them apart, and, when they may use MCP servers, a fresh MCP folder of the session's in the
   *  office's home, where those start; and the office's browser, when they are granted one (`SessionBrowsers`), which
   *  takes that MCP folder too.
   *  Codex as it will run is checked first (`checkCodexInstall`), since it runs as the owner. Throws `CodexMissing`
   *  with no Codex, and as the checks do. */
  async prepare(live: Pick<Launchable, "sessionId" | "cwd">): Promise<Prepared> {
    const pinned = this.office.tools.codex
    const command = this.#command
      ? this.#command()
      : appServerCommand(pinned === undefined ? undefined : nativeCodex(pinned).run, process.env.OPENCORP_CODEX_BIN)
    const root = harnessTemp(this.#tmpBase)
    const permission = await this.permission(live.sessionId, {
      gitRoot: gitRootOf(live.cwd),
      tmpdir: freshFolder(root, live.sessionId),
      fence: fenceIn(root),
      harnessHomes: harnessHomes(this.#environ),
      tempRoot: path.dirname(root),
    })
    const person = this.store.getSession(live.sessionId)!.person
    const browser = await this.#browsers.start(live.sessionId, person, permission)
    if ((permission.allowedMcp ?? []).length > 0 || browser !== null) {
      permission.mcpHome = mcpFolder(this.#mcpRoot(), live.sessionId)
    }
    const codex = await threadCodex(
      permission,
      { run: command[0]!, install: nativeCodex(command[0]!).install },
      copiesFolder(permission.home, this.#environ),
      this.log,
    )
    const env = threadEnv(this.#env(), permission)
    return { command: [codex.run, ...command.slice(1)], env, permission, install: codex.install, browser }
  }

  /** The session's employee's permission for one harness thread in its folder, from the people at the session's
   *  pinned commit (`employeePermission`): `~/` is the owner's home, and the log notes each listed folder that mounts
   *  nothing. What the people at head may write, and every live session's folder, stay off its PATH. */
  async permission(sessionId: string, thread: HarnessThread): Promise<EmployeePermission> {
    const session = this.store.getSession(sessionId)!
    const { git, guards, paths } = this.office
    const repo = loadRepo(await git.pin(session.repo_commit))
    const head = loadRepo(await git.pin(await git.head()))
    const workspaces = this.store.listSessions({ status: [...LIVE] }).map((live) => live.cwd)
    const office = { home: guards.home ?? os.homedir(), officeHome: paths.home, guards }
    return employeePermission(repo, session, thread, office, this.log, { repos: [head], workspaces })
  }

  /** Who a message with no named sender is from: the session's opener, else the pinned company's CEO. */
  opener(session: SessionRecord): Promise<string | null> {
    return approverAt(this.office.git, session)
  }

  /** A copy of the live session's current turn; empty when it isn't live. */
  currentTurn(sessionId: string): Message[] {
    const live = this.#live.get(sessionId)
    return live ? structuredClone(live.turn) : []
  }

  /** Handles what `live`'s translator writes: messages, parts and deltas go on the bus as live events, and are kept
   *  in the session's current turn; a request's card is stored as an open question addressed to the session's
   *  approver (`live.author`; `questionStored` fires), and a resolved one goes stale.
   *
   *  Synchronous: it runs inside a session job, or synchronously from `prompt`. A card the store refuses, or one
   *  nobody may answer, throws, so the request gets a JSON-RPC error. */
  event(live: CodexSession, e: HarnessEvent): void {
    const session_id = live.sessionId
    remember(live, e)
    if (live.instrument !== null && (e.type === "message" || e.type === "part" || e.type === "delta")) {
      try {
        live.instrument.observer.event(e)
      } catch (error) {
        this.log(`codex session ${session_id}: its instrument didn't take an event (${nameOf(error)})`)
      }
    }
    if (e.type === "message") this.office.bus.publishLive({ type: "message.updated", session_id, data: e.message })
    else if (e.type === "part")
      this.office.bus.publishLive({ type: "part.updated", session_id, data: { message_id: e.messageId, part: e.part } })
    else if (e.type === "delta")
      this.office.bus.publishLive({
        type: "part.delta",
        session_id,
        data: { message_id: e.messageId, part_id: e.partId, text: e.text },
      })
    else if (e.type === "request") {
      const session = this.store.getSession(session_id)!
      if (live.author === null) throw new Error("nobody may answer this session's cards")
      const t = now()
      const stored = this.store.addQuestion(
        Question.parse({
          id: e.key,
          session_id,
          run_id: e.runId,
          node_id: e.nodeId,
          source: "harness",
          asker: session.person,
          addressee: live.author,
          work_item_id: session.work_item_id,
          title: e.card.title,
          question: e.card.question,
          options: e.card.options,
          questions: e.card.questions,
          answer_schema: e.card.answer_schema,
          status: "open",
          created_at: t,
          updated_at: t,
        }),
      )
      void this.hooks.notify("questionStored", stored)
    } else if (e.type === "request_resolved") {
      try {
        this.store.setQuestionStatus(e.key, "stale")
      } catch (error) {
        // Answered meanwhile: its reply finds no request and loses the answer.
        if (error instanceof InvalidTransition) return
        if (!(error instanceof NotFound)) throw error
        this.log(`codex session ${session_id}: card ${e.key} is gone`)
      }
    }
  }

  /** A started, initialized app-server for `live` running `command` in its cwd with `env` (`prepare`'s); rejects
   *  with `CodexStartError` if `live` is already stopped. */
  async launch(live: Launchable, { command, env }: Pick<Prepared, "command" | "env">): Promise<CodexProcess> {
    const runDir = this.office.paths.runDir(live.sessionId)
    const key = `harness:${live.sessionId}`
    // Each callback says which app-server it came from, so the session drops what an earlier one still sends.
    const proc: CodexProcess = new CodexProcess({
      command,
      cwd: live.cwd,
      env,
      log: path.join(runDir, "codex.log"),
      onNotification: (method, params) => live.notified(proc, method, params),
      onRequest: (id, method, params) => live.requested(proc, id, method, params),
      onExit: (p) => live.exited(p),
      environ: this.#environ,
      logLine: this.log,
      track: (pid) => {
        // A 0 start time never matches a process, so the reaper never signals such a row.
        this.store.recordWorker(key, { pid, pgid: pid, startTime: startTime(pid) ?? 0 })
        // Only its own record: a later app-server of the same session has the same key.
        return () => this.store.removeWorker(key, pid)
      },
    })
    // Before it spawns, so office stop can kill it mid-handshake.
    if (!live.launchingAs(proc)) throw new CodexStartError("The office is stopping.")
    // Made 0o700 here: CodexProcess.start's mkdir uses the default mode, the umask may narrow ours, and a dir left
    // by an earlier app-server keeps its old mode.
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(runDir, 0o700)
    await proc.start()
    return proc
  }

  /** Fails session `sessionId` if it is still `starting`, then rejects: a `HarnessError` as it is, anything else
   *  logged by type as `what` and as 500 `start_failed`. */
  async #failed(sessionId: string, error: unknown, what: string): Promise<never> {
    if (this.store.getSession(sessionId)?.status === "starting") {
      const session = this.store.updateSession(sessionId, notWaiting("failed"))
      await this.hooks.notify("sessionEnded", session)
    }
    if (error instanceof HarnessError) throw error
    // The type only: the message can quote anything.
    this.log(`${what} (${nameOf(error)})`)
    throw new HarnessError(500, "start_failed", `session ${sessionId} failed to start; see the office log`)
  }

  /** Runs `body` after every earlier one has settled, so two continuations can't both find the thread free. */
  #serial<T>(body: () => Promise<T>): Promise<T> {
    const run = this.#continuing.then(() => body())
    this.#continuing = run.catch(() => undefined)
    return run
  }

  /** Checks `handle` and `cwd` at the company's current commit, then stores the Codex session `starting` with its
   *  work item and worked folder; nothing runs yet. Every check comes before any write. */
  async #open(
    handle: string,
    cwd: string,
    {
      openedBy,
      connection,
      harnessSessionId = null,
      parentSessionId = null,
    }: {
      openedBy: string | null
      connection: string | null
      harnessSessionId?: string | null
      parentSessionId?: string | null
    },
  ): Promise<SessionRecord> {
    await this.office.git.commitHandEdits()
    const head = await this.office.git.head()
    const repo = loadRepo(await this.office.git.pin(head))
    const person = repo.people.get(handle)
    if (person === undefined) throw new HarnessError(404, "not_found", missingPerson(repo, handle))
    if (person.kind !== "agent") throw notAnAgent()
    if (!person.tools.includes("codex"))
      throw new HarnessError(422, "unsupported_harness", "the person doesn't use the codex harness")
    const real = checkFolder(this.office, cwd, this.log)
    const chosen = await startConnection(this.office, connection, this.log)
    const t = now()
    const item = this.store.createWorkItem(
      WorkItem.parse({
        id: newId(),
        title: `Chat with ${person.name} in ${path.basename(real) || real}`,
        kind: "task",
        status: "in_progress",
        requester: openedBy || (repo.company ? repo.company.ceo : handle),
        assignee: handle,
        created_at: t,
        updated_at: t,
      }),
    )
    const session = this.store.createSession(
      Session.parse({
        id: newId(),
        person: handle,
        harness: "codex",
        office: os.hostname(),
        cwd: real,
        repo_commit: head,
        status: "starting",
        kind: "main",
        work_item_id: item.id,
        opened_by: openedBy,
        connection: chosen,
        model: null,
        model_note: null,
        harness_session_id: harnessSessionId,
        parent_session_id: parentSessionId,
        created_at: t,
        updated_at: t,
      }),
    )
    this.store.touchWorkedFolder(handle, real)
    return session
  }

  /** The stored session `sessionId` if it is a Codex session: 404 when there is none, 501 for a yian chat. */
  #codexSession(sessionId: string): SessionRecord {
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.harness !== "codex") throw new HarnessError(501, "not_implemented", NOT_SERVED)
    return session
  }

  /** 404 for no session, 501 for a yian chat, and 422 not_supported for a Codex session, which runs on Codex's own
   *  model and login. */
  async #notSupported(sessionId: string): Promise<never> {
    this.#codexSession(sessionId)
    throw notSupported()
  }

  #must(sessionId: string): CodexSession {
    const live = this.#live.get(sessionId)
    if (live !== undefined) return live
    if (this.store.getSession(sessionId) === undefined)
      throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    throw new HarnessError(409, "not_live", `session ${sessionId} has no live Codex app-server`)
  }
}

/** The 422 `not_supported` a Codex session's cost cap, model or mode call answers. */
export function notSupported(): HarnessError {
  return new HarnessError(422, "not_supported", "a Codex session runs on Codex's own model and login")
}

/** The connection a new session starts on: `requested` if it is on this office, else the office's default (`office`
 *  when the names or the default can't be read); `log` gets a line when the default can't be read. Nothing is
 *  probed, so a start never waits on the network. */
export async function startConnection(
  office: Pick<CodexOffice, "connections">,
  requested: string | null,
  log: (line: string) => void,
): Promise<string> {
  let names: string[]
  try {
    names = await office.connections.names()
  } catch (error) {
    if (error instanceof ProviderError) return OFFICE
    throw error
  }
  let fallback: string
  try {
    fallback = await office.connections.default()
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error
    // Nothing else would say why chats left the default.
    log("the office's default connection can't be read; new chats take office as the default")
    fallback = OFFICE
  }
  return requested && names.includes(requested) ? requested : fallback
}

/** Folds a message, part or delta into `live`'s current turn, as a client folds the live events: a user message that
 *  comes while no turn runs, after the assistant answered, starts a new turn. Clones, since the translator keeps
 *  changing its parts. */
function remember(live: CodexSession, e: HarnessEvent): void {
  if (e.type === "message") {
    const message = e.message
    // A message queued during a load or a steer joins the turn; a load's error or restore marker stays until then.
    if (message.role === "user" && live.turnId === null && live.turn.some((m) => m.role === "assistant"))
      live.turn = []
    const at = live.turn.findIndex((m) => m.id === message.id)
    if (at === -1) live.turn.push(structuredClone(message))
    else live.turn[at] = structuredClone(message)
  } else if (e.type === "part") {
    const message = live.turn.find((m) => m.id === e.messageId)
    if (message === undefined) return
    const at = message.parts.findIndex((p) => p.id === e.part.id)
    if (at === -1) message.parts.push(structuredClone(e.part))
    else message.parts[at] = structuredClone(e.part)
  } else if (e.type === "delta") {
    const part = live.turn.find((m) => m.id === e.messageId)?.parts.find((p) => p.id === e.partId)
    if (part?.type === "text") part.text += e.text
  }
}

/** `answer` as stored: on a card with a secret page, only the values of its other pages are kept, and anything else
 *  (a secret page's value, an unknown key, an answer that isn't a record) is `[secret]`. */
export function masked(question: QuestionRecord, answer: unknown): unknown {
  const pages = question.questions ?? []
  if (!pages.some((p) => p.secret)) return answer
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return "[secret]"
  const safe = new Set(pages.filter((p) => !p.secret).map((p) => p.header))
  return Object.fromEntries(Object.entries(answer).map(([k, v]) => [k, safe.has(k) ? v : "[secret]"]))
}

/** What makes a Codex session `chat`'s instrument: `observer` hears it, each message reads to Codex inside its
 *  author's `label`, and Codex is told at each load that `owner`'s word wins. */
function instrumentOf(
  chat: SessionRecord,
  { observer, label, owner }: { observer: ThreadEvents; label: (author: string | null) => string; owner: string | null },
): InstrumentOf {
  return {
    observer,
    wire: (text, author) => authoredText(label(author), text),
    instructions: instructions(label, chat.person, owner),
  }
}
