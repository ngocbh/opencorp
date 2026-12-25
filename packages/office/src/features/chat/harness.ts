/** The chat harness: the office's one session harness, which checks each request, runs each yian chat through its
 *  session actor and hands a Codex session's calls to the Codex sessions, and a Claude Code session's to the Claude
 *  Code sessions. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ComposedFlow } from "@ngocbh/yian"
import { type Scheduler, realScheduler } from "@ngocbh/yian/platform"
import { type Message as RunMessage, readRunMedia } from "@ngocbh/yian/run"
import {
  type Attachment,
  CompanyDefaults,
  type DeliveryReply,
  type Message,
  OFFICE,
  type RemoveRuleRequest,
  type RuleList,
  Session,
  type SopForm,
  SopName,
  type ThreadInboxes,
  WorkItem,
  now,
  sopName,
} from "@opencorp/protocol"
import type { CompanyGit } from "../../company/git.ts"
import type { CompanySnapshots } from "../../company/snapshot.ts"
import { type CompanyRepo, loadRepo, missingPerson, personRemoved } from "../../company/loader.ts"
import {
  readRules, removeRule as removeAgentRule, RulesRefused, ruledPlaces, type StepCall, unloaded,
} from "../../company/rules.ts"
import { loadConfined } from "../../company/flows.ts"
import type { Bus } from "../../runtime/bus.ts"
import type { LiveRelay } from "./live.ts"
import { type CodexSessions, notSupported } from "../codex/sessions.ts"
import { checkFolder, checkOverlap, folderOf, unsafeWorkspace } from "../../runtime/sessions/folder.ts"
import { chatRefusal } from "../../runtime/permissions/gate.ts"
import type { Monitor } from "../../runtime/permissions/monitor.ts"
import { type Mode, MODES } from "../../runtime/permissions/policy.ts"
import { profileTools } from "../profile/manager.ts"
import { GitProfileStore } from "../../company/profile.ts"
import { fallBack, mayAnswer, personLeft, STARTER_ENDED } from "../../runtime/questions/addressee.ts"
import { Answers } from "../../runtime/questions/ask.ts"
import type { RunIndexer } from "../../runtime/runs/indexer.ts"
import { Live, type LiveRun } from "../../runtime/runs/records.ts"
import { PERSON_REMOVED, STOPPED } from "../../runtime/runs/outcomes.ts"
import {
  type AnswerKind,
  type FormsFor,
  type SessionHarness,
  approverAt,
  approverOf,
} from "../../runtime/sessions/harness.ts"
import { capRootId, checkRaise } from "../../runtime/sessions/cap.ts"
import { checkAct, checkDismiss, checkPeople, dismissersAt, peopleAt } from "../../runtime/sessions/people.ts"
import type { Instruments } from "../../runtime/sessions/instruments.ts"
import { type EmployeePermission, harnessHomes } from "../../runtime/sandbox/harness_profile.ts"
import { harnessTop } from "../../runtime/sandbox/harness_temp.ts"
import { type Hidden, hiddenPaths } from "../../runtime/sandbox/hidden.ts"
import {
  checkNotDenied, type OfficePaths as SandboxOfficePaths, SandboxPolicy, UnsafeProfile, UnsafeWorkspace,
} from "../../runtime/sandbox/policy.ts"
import { type ShellFolders, shellFolders } from "../../runtime/sandbox/shell_folders.ts"
import { openReads } from "../../runtime/sandbox/shell_reads.ts"
import type { HostAnswer, HostWait, Lease, OfficeProxy } from "../../runtime/sandbox/proxy.ts"
import {
  denyReadOf, holdsReads, listedFolders, othersWritable, personNetwork, READS_NOT_APPLIED,
} from "../../runtime/sessions/permission.ts"
import {
  DuplicateKey,
  InvalidTransition,
  LIVE,
  NotAddressed,
  NotItsPerson,
  type QuestionRecord,
  type SessionRecord,
  type Store,
  newId,
} from "../../runtime/store/store.ts"
import { GithubDesk, ghToken, originRepository } from "../../tools/github.ts"
import { packed } from "../../tools/github_push.ts"
import { WorkspaceTools } from "../../tools/workspace.ts"
import type { OfficePaths } from "../../util/home.ts"
import type { HostGrant } from "../../util/hosts.ts"
import { type JobWorker, type OfficeTool, type WorkerHandlers, errorKind, errorName } from "../../runtime/worker/rpc.ts"
import { RegistryClosed, type Worker, type WorkerRegistry } from "../../runtime/worker/spawn.ts"
import { BadConnectionName, ConnectionGone, type Connections, isFile } from "../../models/connections.ts"
import type { Hooks } from "../../runtime/sessions/hooks.ts"
import { DEADLINE_MS, ListTimeout, type ModelCache } from "../../models/models.ts"
import { type Provider, ProviderError } from "../../models/provider.ts"
import type { SummaryProbe } from "../../models/check.ts"
import {
  ASK_FLOW,
  officeFlowDir,
  askSpec,
  writeOfficeFlow,
  defaultsOf,
  type RunSpec,
  mainSpec,
  managerSpec,
  sideSpec,
  sopFlow,
  sopBound,
  sopInputs,
  sopSpec,
} from "./run_spec.ts"
import { type FlowShape, flowShape, readShape } from "../../company/flow_shape.ts"
import {
  type ActorContext, KEEP_MS, notSentWhy, SessionActor, named, ownModel, settleAnswers, shownRuns, unanswered,
} from "./session_actor.ts"
import { HarnessError, notAnAgent } from "../../runtime/sessions/state.ts"
import type { Image } from "../../runtime/sessions/attachments.ts"
import { SopSlots, takesSlot } from "./sop_slots.ts"
import { checkSopCycle } from "./sop_cycle.ts"
import { callNode, checkStarts, GROUPS, type Inherited, judgeStart, sopAt, type SopStarter } from "./sop_start.ts"
import { Sops } from "./sop_host.ts"
import { checkStartInputs, inboxSchemas, sopForms as formsOf, startInputs } from "./sop_inputs.ts"
import { SopEnds } from "./sop_end.ts"
import { StarterAsks } from "./starter_asks.ts"
import type { SopHost } from "../../tools/sops.ts"
import type { AskHost } from "../../tools/work.ts"
import { type DeliveryBy, personFlow } from "../../runtime/worker/job.ts"
import { ownToolCalls } from "../../runtime/worker/wraps.ts"
import { EmployeeTerminal } from "./terminal.ts"
import { EmployeeCodex } from "./codex.ts"
import { EmployeeClaude } from "./claude.ts"
import type { ClaudeSessions } from "../claude/sessions.ts"
import { speakers } from "../../runtime/sessions/speakers.ts"
import { type Held, nothingHeld, readHeld } from "./moves.ts"
import { heldId, imageFile, isHeldId, leftIn, pageOf, type Transcript, type TranscriptPage } from "./transcript.ts"

/** How long, in milliseconds, the stop waits for worker requests, office tool bodies and actor jobs still running. */
const STOP_WAIT_MS = 10_000
/** How many employees' SOP forms, and chat flows' calls, at a commit the harness keeps (`kept`). */
const AT_COMMIT_KEPT = 64

/** What `load` reads for employee `handle` at `commit`, loaded once and kept in `map`, the newest `AT_COMMIT_KEPT` of
 *  them, since it never changes. A load that fails is tried again by the next read. */
function keptAt<T>(map: Map<string, Promise<T>>, commit: string, handle: string, load: () => Promise<T>): Promise<T> {
  const key = `${commit} ${handle}`
  const kept = map.get(key)
  if (kept !== undefined) {
    // Read again: the newest last, so the oldest goes first.
    map.delete(key)
    map.set(key, kept)
    return kept
  }
  const loading = load()
  map.set(key, loading)
  loading.catch(() => {
    if (map.get(key) === loading) map.delete(key)
  })
  for (const old of map.keys()) {
    if (map.size <= AT_COMMIT_KEPT) break
    map.delete(old)
  }
  return loading
}

/** How long a terminal's connection waits for the answer to its host's card: long enough for a person to see it, and
 *  within what curl, git, npm, Node and Bun wait. */
const HOST_WAIT_MS = 120_000

/** Why an ask thread stops when its question leaves it, as its run's stop says it. */
const ASK_LEFT = "Stopped: its question was closed, answered or taken by its person."

/** Whether ask thread `thread` still answers `question`: it is open and addressed to the thread. */
function answers(question: QuestionRecord, thread: SessionRecord): boolean {
  return question.status === "open" && question.addressee_session === thread.id
}

/** Why a chat is on `office`: the office's default can't be read. */
const UNREAD_DEFAULT = "The office's default connection can't be read"

/** Why a Codex or Claude Code session lists or cancels no background calls. */
const NO_BACKGROUND = "a Codex or Claude Code session runs its own turns, with no background calls"

/** The connection and model a new chat starts on (`model` null: the connection's own), and a note when it isn't what
 *  was asked for. */
export type Choice = { connection: string; model: string | null; note: string | null }

/** What the chat harness uses of the office; `Office` has all of it. */
export interface ChatOffice {
  readonly paths: OfficePaths
  readonly store: Store
  readonly git: CompanyGit
  readonly bus: Bus
  readonly connections: Connections
  /** The check made once per model before a run first asks it for a reasoning summary. */
  readonly summaries: Pick<SummaryProbe, "probe">
  readonly models: ModelCache
  readonly runIndex: RunIndexer
  /** What every workspace must stay clear of. */
  readonly guards: SandboxOfficePaths
  /** The office's live Codex sessions, which calls on a Codex session go to. */
  readonly codex: CodexSessions | undefined
  /** The office's live Claude Code sessions, which calls on a Claude Code session go to. */
  readonly claude: ClaudeSessions | undefined
  readonly transcript: Transcript | undefined
  readonly live: LiveRelay | undefined
  /** Each session's live instruments: a main chat's shells are listed there. */
  readonly instruments: Instruments
  /** A run's status, nodes or end may have changed. */
  runChanged(runId: string): void
  /** The company at HEAD from git objects, loaded once per commit: the limit of SOP threads is read there. */
  readonly snapshots: Pick<CompanySnapshots, "head">
  /** The office proxy, the terminal's only way out under a host list; undefined where the office has none (a test's),
   *  and then a host-list session's commands fail closed. */
  readonly proxy: Pick<OfficeProxy, "lease"> | undefined
  /** The programs the office found at start: the GitHub CLI, whose sign-in the github tool uses, and git, which reads
   *  what it pushes. */
  readonly tools: { readonly gh?: string; readonly git?: string }
}

/** What a person's sandbox reaches on disk beside the session's folder: their listed folders, whether their commands
 *  read the whole machine (`system`), and what is hidden from them (`denyRead`, as written). `~/` is `home`, and
 *  `othersWritable` are the folders others may write. */
type Reach = Pick<EmployeePermission, "folders" | "home"> & {
  system: boolean
  denyRead: readonly string[]
  othersWritable: readonly string[]
}

/** What the chat harness is built on. `workers` is the registry its runs' workers start in; `hooks` are shared with
 *  the Codex sessions; `log` gets its warnings (default `console.error`). A new chat's choice lists models through
 *  `models` (default `office.models`) within `chooseDeadlineMs`. A chat's worker stays parked `keepMs` between run
 *  calls (default `KEEP_MS`; 0 keeps none). Auto's check asks once it runs past `checkTimeoutMs` (default
 *  `CHECK_TIMEOUT_MS`). A terminal's connection waits `hostWaitMs` for its host's card (default `HOST_WAIT_MS`).
 *  `environ` is the office's environment (default `process.env`): its `CODEX_HOME` and `CLAUDE_CONFIG_DIR` are kept
 *  read-only in a terminal's listed folders, and hidden from its open reads, which `platform` (default this one's) has
 *  on macOS alone. */
export type ChatHarnessOptions = {
  monitor: Monitor
  hooks: Hooks
  workers: WorkerRegistry
  scheduler?: Scheduler
  log?: (line: string) => void
  models?: ModelCache
  chooseDeadlineMs?: number
  keepMs?: number
  checkTimeoutMs?: number
  hostWaitMs?: number
  environ?: Record<string, string | undefined>
  platform?: string
}

/**
 * The office's session harness, the one owner of the session actors: one per live yian chat, made at its start or
 * at the first call after an office restart, and dropped once its session ended with no worker left.
 *
 * A call on a Codex session goes to `office.codex`, the Codex sessions; without them it answers 409 `not_live`, a
 * cost cap or model 422 `not_supported`, and a Codex start or continuation 422 `unsupported_harness`. A call on a
 * Claude Code session, an employee chat's instrument, goes to `office.claude`, the Claude Code sessions (409
 * `not_live` without them); its cost cap, model and mode are 422 `not_supported`, and it isn't continued. Every call
 * answers 503 `stopping` once `closeAll` has begun.
 */
export class ChatHarness implements SessionHarness {
  readonly office: ChatOffice
  readonly store: Store
  readonly monitor: Monitor
  readonly hooks: Hooks
  readonly registry: WorkerRegistry
  readonly answers: Answers
  readonly transcript: Transcript
  readonly scheduler: Scheduler
  readonly log: (line: string) => void
  readonly models: ModelCache
  readonly chooseDeadlineMs: number
  readonly #hostWaitMs: number
  readonly #harnessHomes: readonly string[]
  readonly #platform: string
  /** The office's side of the employees' SOP tools: the SOPs each may start, and the threads it started. */
  readonly sops: SopHost
  /** The office's side of `ask_question` to an employee: the ask thread that answers, and its start. */
  readonly #asks: AskHost = {
    thread: (question) => this.#askThread(question),
    admit: (threadId) => this.#admitAsk(threadId),
  }
  readonly #ctx: ActorContext
  readonly #actors = new Map<string, SessionActor>()
  /** The sessions whose record of the messages that wait couldn't be read (`#held`), each logged once. */
  readonly #heldUnread = new Set<string>()
  /** The forms of an employee's SOPs at a commit, by `<commit> <handle>`, oldest first: the same at one commit, so they
   *  are loaded once (`#formsAt`). */
  readonly #forms = new Map<string, Promise<SopForm[]>>()
  /** The tools an employee's chat flow calls itself at a commit, kept as `#forms` are (`#chatCalls`). */
  readonly #calls = new Map<string, Promise<StepCall[] | null>>()
  /** The slots the office's SOP threads run in, under the company's limit at HEAD (`#limitAtHead`). */
  readonly #slots = new SopSlots({ read: () => this.#limitAtHead() })
  /** Each ended SOP thread's end, sent to the thread it was started from. */
  readonly #ends: SopEnds
  /** Each question a thread asks its starter chat, sent to that chat. */
  readonly #starterAsks: StarterAsks
  /** Whether the restore runs: the ends wait for its end, so no actor sends before it is restored. */
  #restoring = false
  /** The offboarding under way, if any, and whether HEAD moved again meanwhile. */
  #offboarding: Promise<void> | null = null
  #offboardAgain = false
  #closed = false
  /** Whether the stop has begun: no spawn, and worker exits are dropped. */
  #stopping = false
  /** Whether the workers' channels are closed, so worker requests are refused. */
  #refusing = false
  #closing: Promise<void> | undefined
  /** Worker requests and office tool bodies running, for the stop to wait on. */
  #inFlight = 0
  /** Wakes the stop once `#inFlight` reaches zero. */
  #idle: (() => void) | undefined

  constructor(
    office: ChatOffice,
    {
      monitor,
      hooks,
      workers,
      scheduler = realScheduler,
      log = (line) => console.error(line),
      models = office.models,
      chooseDeadlineMs = DEADLINE_MS,
      keepMs = KEEP_MS,
      checkTimeoutMs,
      hostWaitMs = HOST_WAIT_MS,
      environ = process.env,
      platform = process.platform,
    }: ChatHarnessOptions,
  ) {
    this.office = office
    this.store = office.store
    this.monitor = monitor
    this.hooks = hooks
    this.registry = workers
    this.scheduler = scheduler
    this.log = log
    this.models = models
    this.chooseDeadlineMs = chooseDeadlineMs
    this.#hostWaitMs = hostWaitMs
    this.#harnessHomes = harnessHomes(environ)
    this.#platform = platform
    this.answers = new Answers(office.store, { log })
    // The office's own: a second transcript or relay would miss the first one's state.
    if (office.transcript === undefined || office.live === undefined) {
      throw new Error("the office has no transcript or live relay")
    }
    this.transcript = office.transcript
    const stopping = () => this.#stopping
    this.#ctx = {
      store: office.store,
      git: office.git,
      snapshots: office.snapshots,
      paths: office.paths,
      bus: office.bus,
      connections: office.connections,
      summaries: office.summaries,
      workers: {
        spawn: (job, dir, handlers, options) =>
          this.#stopping
            ? Promise.reject(new RegistryClosed())
            : this.registry.spawn(job, dir, this.#guard(handlers), options),
        next: (worker, job, handlers) =>
          this.#stopping
            ? Promise.reject(new RegistryClosed())
            : this.registry.next(worker as Worker, job, this.#guard(handlers)),
        park: (worker, release) => this.registry.park(worker as Worker, release),
        unpark: (worker) => this.registry.unpark(worker as Worker),
        close: (sessionId, ms) => this.registry.close(sessionId, ms),
        get closed() {
          return stopping()
        },
      },
      keepMs,
      ...(checkTimeoutMs === undefined ? {} : { checkTimeoutMs }),
      secretValues: () => this.monitor.secretValues(),
      hooks,
      answers: this.answers,
      transcript: this.transcript,
      live: office.live,
      spec: async (session) => {
        const spec = await this.spec(session)
        return { ...spec, groups: (ctx) => this.#counted(spec.groups(ctx)) }
      },
      sopFlow: (session) => this.#sopFlow(session),
      chatCalls: (session) => this.#chatCalls(session.repo_commit, session.person),
      scheduler,
      environ: workers.environ,
      runIndex: office.runIndex,
      runChanged: (runId) => office.runChanged(runId),
      capReached: (sessionId) => this.#capReached(sessionId),
      slots: this.#slots,
      log,
    }
    this.sops = new Sops({
      store: office.store,
      git: office.git,
      runs: office.paths.runs,
      startSop: (sop, inputs, starter) => this.startSop(sop, inputs, starter),
      end: (sessionId) => this.end(sessionId),
      agentMessage: (sessionId, text, signed) => this.agentMessage(sessionId, text, signed),
      log,
    })
    // A finished session's actor goes once its last worker and its hard stops have; a lingering one is dropped at
    // the next call. An active actor is a reopen's new one, already in the map, never the one that finished.
    hooks.sessionEnded.push((session) => {
      const actor = this.#actors.get(session.id)
      if (actor !== undefined && !actor.active && !actor.hasWorker) this.#drop(actor)
    })
    this.#ends = new SopEnds({
      store: office.store,
      takeEnd: (starterId, text, signed) => this.#takeFromThread(starterId, text, signed),
      log,
    })
    this.#starterAsks = new StarterAsks({
      store: office.store,
      takeAsk: (starterId, text, signed) => this.#takeFromThread(starterId, text, signed),
      delivered: (starterId) => this.#resettle(starterId),
      log,
    })
    // A session that ended answers none of the questions addressed to it: they go to their askers' persons.
    hooks.sessionEnded.push((session) => (this.#closed ? undefined : this.#addresseeEnded(session)))
    // HEAD moved: the slots take the company's limit there, and the threads that wait get the slots a raise frees; the
    // threads of a person who left stop.
    office.store.addListener((event) => {
      if (event.type !== "company.updated" || this.#closed) return
      void this.#slots.refresh()
      void this.offboard()
    })
    // A thread that ended owes its starter its end, and a starter that lives gets what its threads owe it: their ends
    // and their questions. A store listener must not wait: the sends go on the starters' actors' queues.
    office.store.addListener((event) => {
      if (event.type !== "session.updated" || this.#closed || this.#restoring) return
      const session = event.data as SessionRecord
      if (session.result !== null && session.result_delivered_at === null) void this.#ends.deliverEnd(session)
      else if (LIVE.includes(session.status) && session.status !== "ending") {
        void this.#ends.deliver(session.id)
        void this.#starterAsks.deliver(session.id)
      }
    })
    // A thread signs its starter's inbox by its name while it may still send there: the starter's worker hears of each
    // change, so its run's background calls never sign as one (`SessionActor.threadsChanged`).
    office.store.addListener((event) => {
      if ((event.type !== "session.created" && event.type !== "session.updated") || this.#closed) return
      const thread = event.data as SessionRecord
      if (thread.kind !== "sop" || thread.started_from === null) return
      this.#actors.get(thread.started_from.session_id)?.threadsChanged()
    })
    // A question a thread asks its starter chat goes to the chat as it is stored; one a restore stores goes once every
    // actor is restored.
    office.store.addListener((event) => {
      if (event.type !== "question.created" || this.#closed || this.#restoring) return
      void this.#starterAsks.deliverQuestion(event.data as QuestionRecord)
    })
    // A question its ask thread answered goes back to the asking run, by its actor; one that left its ask thread (the
    // asking call closed, or its person took it) stops that thread, whose answer nobody would take. A store listener
    // must not wait: both go on the actors' queues.
    office.store.addListener((event) => {
      if (event.type !== "question.updated" || this.#closed) return
      this.#askChanged(event.data as QuestionRecord)
    })
    // A host card that closed settles the connections that wait for it, and what its answer does goes on its chat's
    // actor's queue.
    office.store.addListener((event) => {
      if (event.type !== "question.updated" || this.#closed) return
      const card = event.data as QuestionRecord
      if (card.approval?.kind === "host") this.#actors.get(card.session_id)?.hostCardChanged(card)
    })
    // A question that moved to another addressee (a take) leaves its chat waiting on whoever had it: the chat settles
    // again. A store listener must not wait: the settle goes on the actor's queue.
    office.store.addListener((event) => {
      if (event.type !== "question.updated") return
      const question = event.data as QuestionRecord
      const session = this.store.getSession(question.session_id)
      if (question.status !== "open" || session?.status !== "waiting") return
      if (session.waiting_on.includes(question.addressee)) return
      this.#actors.get(session.id)?.resettle().catch((error: unknown) => {
        // Closed or finished meanwhile: its next settle, if any, reads the question as it is.
        if (error instanceof HarnessError) return
        this.log(`session ${session.id}: no state after a take (${errorName(error)})`)
      })
    })
  }

  /** Drops finished `actor` once its hard stops are done: until then a new run of its session waits for them. */
  #drop(actor: SessionActor): void {
    void actor.stopped.then(() => {
      if (this.#actors.get(actor.sessionId) === actor) this.#actors.delete(actor.sessionId)
    })
  }

  /**
   * Starts `handle`'s main chat in `cwd` on `harness`: a Codex chat is the Codex sessions' start; a yian chat is
   * checked (`#open`), stored `starting` with its work item and worked folder, and started by its new actor. Refused
   * 422 `refused`, storing nothing, while the rules at HEAD refuse the employee's chat flow (`chatRefusal`). Any
   * other harness is 422. A yian chat that can't start is `failed`, and the start throws: a `HarnessError` as it
   * is, else 500 `start_failed` naming the session.
   */
  async startSession(
    handle: string,
    cwd: string,
    {
      harness = "yian",
      openedBy = null,
      connection = null,
      model = null,
    }: {
      harness?: SessionRecord["harness"]
      openedBy?: string | null
      connection?: string | null
      model?: string | null
    } = {},
  ): Promise<SessionRecord> {
    this.#running()
    if (harness === "codex")
      return this.#codexOrUnsupported().startSession(handle, cwd, { harness, openedBy, connection, model })
    if (harness !== "yian") throw unsupported(harness)
    const opened = await this.#open(handle, cwd, { connection, model })
    const { rules, errors } = await readRules(this.office.git, handle, opened.head)
    const refusal = await chatRefusal({ rules, blocked: unloaded(errors) }, () => this.#chatCalls(opened.head, handle))
    if (refusal !== null) {
      throw new HarnessError(422, "refused", `Not started: ${refusal.why}. ${refusal.fix} or the flow first.`)
    }
    // Checked again before any write: the office may have begun stopping during the checks.
    this.#running()
    // One synchronous step from the first write to the actor, so every call on the session finds its actor.
    const t = now()
    const item = this.store.createWorkItem(
      WorkItem.parse({
        id: newId(),
        title: `Chat with ${opened.person.name} in ${path.basename(opened.cwd) || opened.cwd}`,
        kind: "task",
        status: "in_progress",
        requester: openedBy || (opened.repo.company ? opened.repo.company.ceo : handle),
        assignee: handle,
        created_at: t,
        updated_at: t,
      }),
    )
    const session = this.store.createSession(
      Session.parse({
        id: newId(),
        person: handle,
        harness: "yian",
        office: os.hostname(),
        cwd: opened.cwd,
        repo_commit: opened.head,
        status: "starting",
        kind: "main",
        work_item_id: item.id,
        opened_by: openedBy,
        connection: opened.connection,
        model: opened.model,
        model_note: opened.note,
        harness_session_id: null,
        parent_session_id: null,
        created_at: t,
        updated_at: t,
      }),
    )
    this.store.touchWorkedFolder(handle, opened.cwd)
    const actor = new SessionActor(this.#ctx, session.id)
    this.#actors.set(session.id, actor)
    await actor.start()
    return this.store.getSession(session.id)!
  }

  /**
   * Starts a thread of SOP `sop` with `inputs`, as `starter` starts it (`SopStarter`), and returns it as it then
   * stands: the one way an SOP thread starts.
   *
   * The employee is the starter thread's, or the one a person names. A start is refused before anything is stored,
   * each with its reason, in this order: the SOP must be listed and pass the company's lint at the new thread's commit
   * (422 `unknown_sop`, 422 `lint_failed`), still be listed at HEAD (422 `unknown_sop`), take only the inputs its flow
   * takes from a start, each message in them carrying no author or action part and none one only a run makes, and
   * each the employee's start gives one it can sign (`startInputs`), each fitting its type and its flow's asserts as
   * its run will check them (`checkStartInputs`), all 422 `invalid_inputs`, not run up the chain it would start from
   * (422 `sop_cycle`), and pass its judging (`judgeStart`, 422 `refused`): a deny rule on what its steps call,
   * `dontAsk` without allow rules on each tool module's and MCP server's tool of it, and for the employee's start its
   * host call `host sop start <sop>`, which the gate held on a card for the thread's person if it asks. Refused too as
   * a chat's start is (`#atHead`, `checkFolder`), 422 `invalid_body` for
   * a mode the office doesn't have or a start from a session that is neither the employee's call nor a person's typing,
   * 403 `not_allowed` unless the new thread's person (`Inherited.person`: who starts it outside a chat or types it in a
   * chat or thread, or the starter's approver, whom the employee's start acts for) is the CEO or a human up the
   * employee's manager chain at HEAD (`checkStarts`), so a person who left the company is refused too; checked before
   * its folder is looked at and again at HEAD as it stands just before the write, nothing awaited between that check
   * and the write (a chain change committed after that read counts as coming after the start). 403 `not_your_chat` (`forbidden` from a thread) for one typed by someone who isn't one of the
   * starter's people (`checkPeople`), 404 `not_found` for a starter session or run that doesn't exist, 422
   * `not_supported` for a starter that isn't a chat or an SOP thread, 409 `not_live` for one that ended, and 403
   * `forbidden` for the employee's start from a thread nobody answers for; a person who leaves after the check at the
   * write is caught once it is stored (`offboard`).
   *
   * Trust (`Inherited`): the employee's start, and one typed by the starter's approver, take the starter's mode, a copy
   * of its session rules (kept with the new actor, while queued too), its folder, commit, connection and model; the
   * thread's person is the starter's approver. Anyone else's start begins as a new chat does, in `auto`, in the folder
   * given or the starter's, at HEAD, on the employee's own model, its person the one who starts it; a start outside a
   * chat begins in the mode its starter picks, `auto` unless given, and is judged in it. Rules files at HEAD apply
   * beside a copy, and the gate keeps the stricter.
   *
   * The thread is stored `queued` in one transaction with its inputs as given (its run converts them as the check
   * did), each user message in the employee's signed as the employee and a person's left unsigned, as the run's own
   * user's (`startInputs`), each that holds a file, by its default too, with the file's real path (`checkStartInputs`),
   * its name
   * (`<sop> r<n>`), where it was started from
   * (`started_from`: a thread's start, the run and, for the employee's, the node), and for the employee's start its
   * key, the call (`start_key`), with the cap tree's root it spends from (the starter's root for the employee's start;
   * a person's start has its own cap). The same call made again returns the thread its key stored, as it stands, at
   * any point of its start. Its new actor admits it once it has a slot and its tree is under its cap
   * (`SessionActor.start`), its run linked to the run it was started from; a start that fails fails the thread and
   * throws as `startSession`'s does.
   */
  async startSop(sop: string, inputs: Record<string, unknown>, starter: SopStarter): Promise<SessionRecord> {
    this.#running()
    const { git } = this.office
    const fromThread = "session" in starter ? starter : null
    const key = "callId" in starter ? starter.callId : null
    // Exactly one of them: a start by the employee's call takes its starter's trust, and one typed by a person may not.
    if (key !== null && "typedBy" in starter) {
      throw new HarnessError(422, "invalid_body", "a start is the employee's call or a person's, not both")
    }
    // Neither would take the starter's trust with no one's say.
    if (fromThread !== null && key === null && !("typedBy" in starter)) {
      throw new HarnessError(422, "invalid_body", "a start from a session is the employee's call or a person's typing")
    }
    const from = fromThread === null ? null : this.#starter(fromThread.session, fromThread.runId)
    if (key !== null) {
      if (callNode(fromThread!.runId, key) === null) {
        throw new HarnessError(422, "invalid_body", "the call isn't the starter run's")
      }
      // The same call made again: the thread it made, as it stands.
      const made = this.store.sessionByStartKey(key)
      if (made !== undefined) return made
    }
    if (from !== null && !LIVE.includes(from.status)) {
      throw new HarnessError(409, "not_live", `session ${from.id} has ended`)
    }
    // Only the people of a chat or thread start threads from it by typing there.
    if (from !== null && "typedBy" in starter && starter.typedBy !== from.opened_by) {
      checkPeople(from, await peopleAt(this.office.snapshots, from), starter.typedBy, "start SOP threads from")
    }
    const handle = from?.person ?? (starter as { handle: string }).handle
    const inherited = await this.#inherited(starter, from)
    const { head, repo: atHead, person } = await this.#atHead(handle)
    // Only the CEO or a human up the employee's chain runs its SOPs, in a chat or outside one: the person who starts
    // it, or the one the employee's start acts for, its new thread's person.
    const employee = key !== null
    checkStarts(atHead, inherited.person, handle, { employee })
    const cwd = checkFolder(this.office, from?.cwd ?? (starter as { cwd: string }).cwd, this.log)
    const commit = inherited.trusted ? from!.repo_commit : head
    const pin = await git.pin(commit)
    if (!SopName.safeParse(sop).success) {
      throw new HarnessError(422, "unknown_sop", `@${handle} lists no SOP ${JSON.stringify(sop)}`)
    }
    const repo = commit === head ? atHead : loadRepo(pin)
    this.#checkDenied(repo, handle, cwd)
    const start = await sopAt(repo, pin, handle, sop, { head: atHead, log: this.log })
    const loaded = start.flow
    if (!person.sops.some((entry) => sopName(entry) === sop)) {
      throw new HarnessError(422, "unknown_sop", `@${handle} no longer lists the SOP ${sop}`)
    }
    const shape = flowShape(loaded)
    const takes = new Set(sopInputs(shape))
    const unknown = Object.keys(inputs).find((name) => !takes.has(name))
    if (unknown !== undefined) {
      throw new HarnessError(422, "invalid_inputs", `the SOP ${sop} takes no input ${JSON.stringify(unknown)}`)
    }
    // The SOP is listed at the thread's commit (`sopAt`), so its person is there.
    const bound = sopBound(repo, repo.people.get(handle)!, inherited.person, shape)
    // Signed once, here: the thread stores them so, and every run of it starts on them.
    const given = startInputs(sop, loaded, inputs, { employee, handle, repo })
    const stored = await checkStartInputs(sop, loaded, shape, given, bound, cwd)
    if (from !== null) checkSopCycle(this.store, sop, from, fromThread!.runId)
    const read = await readRules(git, handle, head)
    const files = { ...read, places: await ruledPlaces(git, read.rules, commit, head) }
    const model = inherited.trusted
      ? { connection: from!.connection ?? OFFICE, model: from!.model, note: null }
      : await this.choose(person, null, null)
    // HEAD may have moved during the checks: the start is checked again at HEAD as it stands now, with nothing awaited
    // from that check to the write. A chain change committed after that read isn't caught: the start counts as landing
    // just before it.
    const atWrite = await this.#repoNow(head, atHead)
    // Checked again before any write: the office may have begun stopping during the checks.
    this.#running()
    checkStarts(atWrite, inherited.person, handle, { employee })
    // Nothing awaits from here to the write: the trust is the starter's as it stands now, and the judging is by it, so
    // a mode or rule its approver tightened meanwhile holds.
    const trust = inherited.trusted ? this.#trustNow(from!, inherited) : inherited
    const card = key === null ? undefined : this.store.getQuestionByCall(key)
    judgeStart(sop, start, trust, files, { employee, card })
    const t = now()
    const node = key === null ? null : callNode(fromThread!.runId, key)
    const startedFrom =
      fromThread === null
        ? null
        : { session_id: fromThread.session, run_id: fromThread.runId, node_id: node, trusted: trust.trusted }
    let session: SessionRecord
    try {
      session = this.store.createSopThread(
        Session.parse({
          id: newId(),
          person: handle,
          harness: "yian",
          office: os.hostname(),
          cwd,
          repo_commit: commit,
          status: "queued",
          kind: "sop",
          sop: { name: sop, inputs: stored },
          cap_session_id: key === null ? null : capRootId(from!),
          started_from: startedFrom,
          start_key: key,
          opened_by: trust.person,
          mode: trust.mode,
          connection: model.connection,
          model: model.model,
          model_note: model.note,
          created_at: t,
          updated_at: t,
        }),
      )
    } catch (error) {
      // The same call, made again while this one ran its checks, stored it first.
      const made = key === null ? undefined : this.store.sessionByStartKey(key)
      if (error instanceof DuplicateKey && made !== undefined) return made
      throw error
    }
    this.store.touchWorkedFolder(handle, cwd)
    const actor = new SessionActor(this.#ctx, session.id)
    actor.adoptRules(trust.rules)
    this.#actors.set(session.id, actor)
    // HEAD moved since the checks read it (or can't be read now): whoever left meanwhile is caught now that the thread
    // is stored, before it runs, as offboarding catches them at a move.
    const moved = await git.head().then((now) => now !== head, () => true)
    if (moved) await this.offboard()
    await actor.start()
    return this.store.getSession(session.id)!
  }

  /**
   * The ask thread, not stored, in which employee `question.addressee` answers `question`, asked by a call of session
   * `question.session_id`'s run: queued, of kind `ask`, naming the question, in the asking session's folder, at its
   * commit, on its work item, spending from its cap tree's root, its person the asking session's person (its approver),
   * on the employee's own model as the asking session's commit sets it (`choose`), in `dontAsk`, so what a rule would
   * ask of its person is refused: it explains, and asks no one. Refused 404 `not_found` without the
   * asking session, 422 `not_an_agent` when the addressee isn't an agent with a main flow there, 403 `forbidden` when
   * nobody answers for the asking session (no one could take the question back), 503 once closed.
   */
  async #askThread(question: QuestionRecord): Promise<SessionRecord> {
    this.#running()
    const asker = this.store.getSession(question.session_id)
    if (asker === undefined) throw new HarnessError(404, "not_found", `no session ${question.session_id}`)
    const repo = loadRepo(await this.office.git.pin(asker.repo_commit))
    const employee = repo.people.get(question.addressee)
    if (employee === undefined || employee.kind !== "agent" || !employee.main) throw notAnAgent()
    const person = approverOf(asker, repo.company?.ceo ?? null)
    if (person === null) throw new HarnessError(403, "forbidden", "nobody answers for this thread, so it asks no one")
    const model = await this.choose(employee, null, null)
    const t = now()
    return Session.parse({
      id: newId(),
      person: employee.handle,
      harness: "yian",
      office: os.hostname(),
      cwd: asker.cwd,
      repo_commit: asker.repo_commit,
      status: "queued",
      kind: "ask",
      question_id: question.id,
      mode: "dontAsk",
      work_item_id: asker.work_item_id,
      cap_session_id: capRootId(asker),
      opened_by: person,
      connection: model.connection,
      model: model.model,
      model_note: model.note,
      created_at: t,
      updated_at: t,
    })
  }

  /** Starts stored ask thread `threadId`'s actor, which admits it once it has a slot and its tree is under its cap
   *  (`SessionActor.start`); a start that fails fails the thread, which hands its question back. Nothing once closed,
   *  or when it has an actor: a restore admits it. Never throws. */
  #admitAsk(threadId: string): void {
    if (this.#closed || this.#actors.has(threadId)) return
    let actor: SessionActor
    try {
      actor = new SessionActor(this.#ctx, threadId)
    } catch (error) {
      this.log(`ask thread ${threadId} can't start (${errorName(error)})`)
      return
    }
    this.#actors.set(threadId, actor)
    actor.start().catch((error: unknown) => {
      // A start that fails fails the thread, which says why where its question goes back; the office's stop leaves it
      // queued for the next restore.
      if (!(error instanceof HarnessError)) this.log(`ask thread ${threadId} can't start (${errorName(error)})`)
    })
  }

  /** `question` changed. Answered by its addressee session (its ask thread), the asking session's actor sends the
   *  answer to its run (`SessionActor.answered`). No longer open and addressed to its ask thread, a live ask thread
   *  stops: the asking call closed, or its person took it. */
  #askChanged(question: QuestionRecord): void {
    if (question.asked_to === null) return
    if (question.status === "answered" && question.addressee_session !== null) {
      this.#actors.get(question.session_id)?.answered(question.id).catch((error: unknown) => {
        // Closed or finished meanwhile: the next run call sends a stored answer again.
        if (!(error instanceof HarnessError)) this.log(`session ${question.session_id}: no answer sent (${errorName(error)})`)
      })
    }
    const thread = this.store.askThreadOf(question.id)
    if (thread === undefined || !LIVE.includes(thread.status) || answers(question, thread)) return
    void this.#stopAsk(thread)
  }

  /** Stops each live ask thread whose question is no longer open and addressed to it: one closed, answered or taken
   *  while no office ran to stop the thread (`#askChanged` acts only on changes). At restore, before any thread
   *  resumes. Never rejects. */
  async #askOrphans(): Promise<void> {
    for (const thread of this.store.listSessions({ status: [...LIVE], kind: "ask" })) {
      const question = thread.question_id === null ? undefined : this.store.getQuestion(thread.question_id)
      if (question === undefined || !answers(question, thread)) await this.#stopAsk(thread)
    }
  }

  /** Stops ask thread `thread`, whose answer nobody would take now (`SessionActor.stop`); at restore, before its own
   *  restore picks it up. One that ended meanwhile, or an office that stops, is left as it is; any other failure is
   *  logged by its type. Never rejects. */
  async #stopAsk(thread: SessionRecord): Promise<void> {
    try {
      await this.#actor(thread.id, { restoring: this.#restoring }).stop(STOPPED, ASK_LEFT)
    } catch (error) {
      if (!(error instanceof HarnessError)) this.log(`ask thread ${thread.id} can't be stopped (${errorName(error)})`)
    }
  }

  /** The company at HEAD as it stands now: `repo`, read at `head`, while HEAD is still there. */
  async #repoNow(head: string, repo: CompanyRepo): Promise<CompanyRepo> {
    const now = await this.office.git.head()
    return now === head ? repo : loadRepo(await this.office.git.pin(now))
  }

  /** `inherited`, the trust starter `from` gives, with its mode and session rules as they stand now: 409 `not_live`
   *  once it ended. */
  #trustNow(from: SessionRecord, inherited: Inherited): Inherited {
    const now = this.store.getSession(from.id)
    if (now === undefined || !LIVE.includes(now.status)) throw new HarnessError(409, "not_live", `session ${from.id} has ended`)
    // A copy: what the starter's approver allows later doesn't reach the new thread.
    const rules = [...(this.#actors.get(from.id)?.sessionRules() ?? [])]
    return { ...inherited, mode: now.mode, rules }
  }

  /** Starter session `sessionId`, which starts an SOP from its run `runId`: 404 `not_found` when either doesn't exist
   *  (or the run isn't the session's), and 422 `not_supported` unless it is a yian chat or SOP thread. */
  #starter(sessionId: string, runId: string): SessionRecord {
    const from = this.store.getSession(sessionId)
    if (from === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (!from.run_ids.includes(runId)) throw new HarnessError(404, "not_found", `no run ${runId} of session ${sessionId}`)
    if (from.harness !== "yian" || (from.kind !== "main" && from.kind !== "sop")) {
      throw new HarnessError(422, "not_supported", "only a chat or an SOP thread starts an SOP")
    }
    return from
  }

  /** What a start by `starter` gives its new thread (`Inherited`); `from` is the starter thread, if any. Refused 422
   *  `invalid_body` for a start outside a chat in a mode the office doesn't have, and 403 `forbidden` for the
   *  employee's start from a thread nobody answers for. */
  async #inherited(starter: SopStarter, from: SessionRecord | null): Promise<Inherited> {
    if (from === null) {
      const { by, mode = "auto" } = starter as { by: string; mode?: Mode }
      if (!MODES.includes(mode)) throw new HarnessError(422, "invalid_body", "mode isn't an allowed value")
      return { trusted: false, person: by, mode, rules: [] }
    }
    const approver = await this.#approverOf(from)
    const typedBy = "typedBy" in starter ? starter.typedBy : null
    if (typedBy !== null && typedBy !== approver) return { trusted: false, person: typedBy, mode: "auto", rules: [] }
    if (approver === null) throw new HarnessError(403, "forbidden", "nobody answers for this thread, so it starts nothing")
    return this.#trustNow(from, { trusted: true, person: approver, mode: from.mode, rules: [] })
  }

  /** The shape of the flow at `flow` in `pin`, `what` naming it, refused as `#loaded` refuses it. */
  async #flowShape(pin: string, flow: string, what: string): Promise<FlowShape> {
    return flowShape(await this.#loaded(pin, flow, what))
  }

  /** The flow of SOP thread `session`'s SOP at its commit, refused as `#loaded` refuses it. */
  async #sopFlow(session: SessionRecord): Promise<ComposedFlow> {
    const pin = await this.office.git.pin(session.repo_commit)
    return this.#loaded(pin, sopFlow(loadRepo(pin), session), `the SOP ${session.sop!.name}`)
  }

  /** The tools the steps of employee `handle`'s own chat flow call at `commit` (`ownToolCalls`), read once and kept, as
   *  `#formsAt` keeps forms; null when the flow doesn't load there (logged by the error's type) or yian can't say. */
  async #chatCalls(commit: string, handle: string): Promise<readonly StepCall[] | null> {
    try {
      return await keptAt(this.#calls, commit, handle, async () => {
        const pin = await this.office.git.pin(commit)
        const { main } = loadRepo(pin).people.get(handle)!
        return ownToolCalls(await loadConfined(pin, path.join(pin, personFlow(handle, main!))), GROUPS)
      })
    } catch (error) {
      this.log(`@${handle}'s chat flow doesn't load (${errorName(error)})`)
      return null
    }
  }

  /** The flow at `flow` in `pin`, loaded, `what` naming it (`the SOP <name>`). Throws 422 `lint_failed` when it doesn't
   *  load, logging why by its type: the company's lint says what is wrong. */
  async #loaded(pin: string, flow: string, what: string): Promise<ComposedFlow> {
    try {
      return await loadConfined(pin, path.join(pin, flow))
    } catch (error) {
      this.log(`${what}'s flow doesn't load (${errorName(error)})`)
      throw new HarnessError(422, "lint_failed", `${what}'s flow doesn't load; the company's lint says why`)
    }
  }

  /**
   * Starts a new run of stored session `sessionId`, which must be `starting`: a session the cards or the profile
   * manager stored, or a side chat set back to `starting` to reopen it. Its new actor replaces any it had, and starts
   * it as `SessionActor.start` does once the replaced actor's hard stops are done; returns the new run's id. Refused
   * 404 for no session, 409 `live` for one that isn't `starting`, or that this harness already started and hasn't
   * finished (a session stays `starting` until its run first shows its turn, a question or a reply), 503 once closed.
   */
  async startRun(sessionId: string): Promise<string> {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.status !== "starting") {
      throw new HarnessError(409, "live", `session ${sessionId} is ${session.status}`)
    }
    // Still `starting` while a start runs: a second actor would start a second run.
    if (this.#actors.get(sessionId)?.active) {
      throw new HarnessError(409, "live", `session ${sessionId} is already starting`)
    }
    const previous = this.#actors.get(sessionId)
    const actor = new SessionActor(this.#ctx, sessionId)
    this.#actors.set(sessionId, actor)
    await actor.start({ after: previous?.stopped })
    return actor.runId!
  }

  /**
   * Opens a profile-manager session over `handle`'s profile, opened by `by`, with `text` as its first message: stored
   * `starting` at the company's current commit on the office's default connection and its own model (with a note when
   * that is `office` only because the default can't be read or used), with no work item, then started by `startRun` and
   * prompted; it runs the office's own profile manager flow. Refused 404 `not_found` for no person, 503 once closed; a
   * start that fails is `startRun`'s.
   */
  async startManager(handle: string, text: string, { by = null }: { by?: string | null } = {}): Promise<SessionRecord> {
    this.#running()
    const { git } = this.office
    await git.commitHandEdits()
    const head = await git.head()
    const pin = await git.pin(head)
    const repo = loadRepo(pin)
    if (!repo.people.has(handle)) throw new HarnessError(404, "not_found", missingPerson(repo, handle))
    const [connection, broken] = await this.#default()
    const uses = broken === null ? null : await named(this.office.connections, OFFICE, null)
    const note = uses === null ? null : `${broken}; this chat uses ${uses}.`
    // Checked again before any write: the office may have begun stopping during the checks.
    this.#running()
    const t = now()
    const session = this.store.createSession(
      Session.parse({
        id: newId(),
        person: handle,
        harness: "yian",
        office: os.hostname(),
        cwd: fs.realpathSync(git.root),
        repo_commit: head,
        status: "starting",
        kind: "profile_manager",
        work_item_id: null,
        opened_by: by,
        connection,
        model: null,
        model_note: note,
        harness_session_id: null,
        parent_session_id: null,
        created_at: t,
        updated_at: t,
      }),
    )
    await this.startRun(session.id)
    await this.prompt(session.id, text, { by }) // the first turn takes it
    return this.store.getSession(session.id)!
  }

  /** Ends live session `sessionId` with its run's office end reason `why` (`SessionActor.abandon`): the fallback when
   *  End can't reach it. Refused 404 for no session, 409 `not_live` for one that isn't live, 503 once closed. */
  async abandon(sessionId: string, why: string): Promise<void> {
    return this.#actor(sessionId).abandon(why)
  }

  /**
   * The run spec of `session` at its pinned commit, by its kind. A main chat's and a side chat's workspace tools run
   * under a sandbox over the session's folder, checked again (422 when it is gone or unsafe), with a private tmp dir
   * under the session's folder: a main chat's as the person's `permissions` says, a side chat's read-only and
   * offline whatever it says, and both without what `deny_read` hides (422 `lint_failed` when a path can't be). A main
   * chat's commands run in its terminal, the pipes shell in that same sandbox
   * (`EmployeeTerminal`), and an employee who uses the codex or claude harness drives Codex or Claude Code sessions as
   * its instruments (`EmployeeCodex`, `EmployeeClaude`); a side chat has none of them. A side chat's runs see its question, if it has one. A profile manager
   * has only its profile tools, over the person's profile, and no workspace. An SOP thread's spec is a main chat's
   * tools and its SOP's flow, built from that flow's shape (`sopSpec`; 422 `lint_failed` when it doesn't load); a
   * chat's has its flow's shape attached, null (logged) when its flow doesn't load.
   */
  async spec(session: SessionRecord): Promise<RunSpec> {
    const pin = await this.office.git.pin(session.repo_commit)
    const built = await this.#built(session, pin)
    if (built.shape !== null) return built
    return { ...built, shape: await this.#chatShape(session, built.root ?? pin, built.flow) }
  }

  /** The shape of chat `session`'s flow at `flow` in `pin` (its code root); null when it doesn't load, logged by its
   *  type, so the chat runs as if its flow kept no queue and took no model, and its worker says why. */
  async #chatShape(session: SessionRecord, pin: string, flow: string): Promise<FlowShape | null> {
    try {
      return await readShape(pin, flow)
    } catch (error) {
      this.log(`session ${session.id}: its flow's shape can't be read (${errorName(error)})`)
      return null
    }
  }

  /** `session`'s run spec as `spec` builds it, at its pinned commit `pin`: a chat's with no shape yet. */
  async #built(session: SessionRecord, pin: string): Promise<RunSpec> {
    const { store, git } = this.office
    const repo = loadRepo(pin)
    // The office's own flow, never the company's copy, whose code would run outside every sandbox.
    const own = () => writeOfficeFlow(officeFlowDir(this.office.paths, session.id), session.kind)
    if (session.kind === "profile_manager") {
      const profile = new GitProfileStore(git, session.person)
      const tools = profileTools(store, profile, session, { maxChars: defaultsOf(repo).profile_max_chars })
      return managerSpec({ repo, tools, root: await own() })
    }
    const monitor = this.monitor
    if (session.kind === "side") {
      // A side chat explains, it doesn't act.
      const reach = await this.#reach(session, repo, { acts: false })
      const workspace = this.#workspace(session, { writable: false, network: false, reach })
      const question = session.question_id === null ? undefined : store.getQuestion(session.question_id)
      return sideSpec({ store, git, repo, session, workspace, question, root: await own() })
    }
    if (session.kind === "ask") {
      const question = session.question_id === null ? undefined : store.getQuestion(session.question_id)
      if (question === undefined) throw new HarnessError(422, "not_found", `ask thread ${session.id} has no question`)
      // An ask thread explains, it doesn't act, whatever the employee's policy says.
      const reach = await this.#reach(session, repo, { acts: false })
      const workspace = this.#workspace(session, { writable: false, network: false, reach })
      const root = await own()
      const shape = await this.#flowShape(root, ASK_FLOW, "the ask flow")
      return askSpec({ store, git, repo, session, workspace, question, root, shape })
    }
    const policy = repo.people.get(session.person)?.permissions
    const network = personNetwork(policy)
    const ask =
      typeof policy?.network === "object" && policy.network.ask
        ? (host: string, signal: AbortSignal) => this.askHost(session.id, host, { signal, waitMs: this.#hostWaitMs })
        : undefined
    const workspace = this.#workspace(session, {
      writable: policy?.filesystem.write === "workspace",
      network,
      reach: await this.#reach(session, repo, { acts: true }),
      lease: typeof network === "object" ? this.office.proxy?.lease(session.id, network, ask) : undefined,
    })
    const carried = (question: QuestionRecord) => this.answers.carried(question)
    const terminal = new EmployeeTerminal({
      shells: workspace.pipes(),
      sessionId: session.id,
      person: session.person,
      folder: this.office.paths.sessionDir(session.id),
      instruments: this.office.instruments,
      mode: () => store.getSession(session.id)?.mode ?? session.mode,
    })
    const listed = repo.people.get(session.person)?.tools ?? []
    const instrument = {
      chat: session,
      folder: this.office.paths.sessionDir(session.id),
      instruments: this.office.instruments,
      speakers: speakers(repo, session),
      runs: { folder: this.office.paths.runs, transcript: this.transcript },
    }
    const { codex: codexes, claude: claudes } = this.office
    const codex =
      codexes !== undefined && listed.includes("codex")
        ? new EmployeeCodex({ ...instrument, sessions: codexes })
        : undefined
    const claude =
      claudes !== undefined && listed.includes("claude")
        ? new EmployeeClaude({ ...instrument, sessions: claudes })
        : undefined
    // The forms of its SOPs at the session's pinned commit, which sop_start's schema is built from: a run resumed
    // later is granted the same tools, as Yian requires.
    const sopForms = await this.#formsAt(session.repo_commit, session.person, { repo, pin })
    const { sops } = this
    const asks = this.#asks
    const github = listed.includes("github")
      ? new GithubDesk({
          repository: () => originRepository(session.cwd),
          token: () => ghToken(this.office.tools.gh, process.env),
          handle: session.person,
          git: this.office.tools.git,
          pack: (commit, have, signal) => packed(workspace.pipes().run, commit, have, signal),
        })
      : undefined
    const tools = { workspace, terminal, codex, claude, github, monitor, carried, asks, sops, sopForms }
    if (session.kind === "sop") {
      const flow = sopFlow(repo, session)
      const shape = await this.#flowShape(pin, flow, `the SOP ${session.sop!.name}`)
      return sopSpec({ store, git, repo, session, shape, ...tools })
    }
    return mainSpec({ store, git, repo, session, ...tools })
  }

  /** What `session`'s person reaches in `repo`: what is hidden from them, by the company or for them alone, and, when
   *  the session `acts`, their listed folders and open reads, with the folders others may write, which stay off its
   *  PATH. */
  async #reach(session: SessionRecord, repo: CompanyRepo, { acts }: { acts: boolean }): Promise<Reach> {
    const home = this.office.guards.home ?? os.homedir()
    const policy = repo.people.get(session.person)?.permissions ?? null
    const denyRead = denyReadOf(repo, session.person)
    const folders = acts ? listedFolders(session.person, policy, home, (line) => this.log(line)) : []
    const system = acts && policy?.filesystem.read === "system"
    if (!system && folders.length === 0) return { home, denyRead, system, folders, othersWritable: [] }
    const { git, store } = this.office
    const head = loadRepo(await git.pin(await git.head()))
    const workspaces = store.listSessions({ status: [...LIVE] }).map((live) => live.cwd)
    const others = othersWritable(repo, session.person, home, { repos: [head], workspaces })
    return { home, denyRead, system, folders, othersWritable: others }
  }

  /** Refuses a new session of `handle`'s in `cwd`, a checked folder, for what `deny_read` in `repo` says, before
   *  anything is written: 422 `unsafe_workspace` when it hides the folder, 422 `lint_failed` as `#hidden` does. The
   *  session's spec checks both again, and says so where neither is applied. */
  #checkDenied(repo: CompanyRepo, handle: string, cwd: string): void {
    if (!holdsReads(this.#platform)) return
    const home = this.office.guards.home ?? os.homedir()
    const hidden = this.#hidden({ home, system: false, denyRead: denyReadOf(repo, handle) }, this.log)
    try {
      checkNotDenied(cwd, hidden?.denied ?? [])
    } catch (error) {
      if (error instanceof UnsafeWorkspace) throw unsafeWorkspace(error, this.log)
      throw error
    }
  }

  /** What `reach` hides, resolved; null when it neither opens nor hides anything, and where the sandbox can't
   *  (`holdsReads`), which `log` hears. Throws 422 `lint_failed` for a `deny_read` path the sandbox can't hold, so no
   *  session starts with it open; `log` gets the path. */
  #hidden(
    { home, system, denyRead }: Pick<Reach, "home" | "system" | "denyRead">,
    log: (line: string) => void,
  ): Hidden | null {
    if (!system && denyRead.length === 0) return null
    if (!holdsReads(this.#platform)) {
      log(READS_NOT_APPLIED)
      return null
    }
    try {
      return hiddenPaths({ home, officeHome: this.office.paths.home, harnessHomes: this.#harnessHomes, denyRead })
    } catch (error) {
      if (!(error instanceof UnsafeProfile)) throw error
      log(`the session is refused: ${JSON.stringify(error.message)}`)
      throw new HarnessError(422, "lint_failed", "a deny_read path can't be hidden; the company's lint says why")
    }
  }

  /** The workspace tools of `session`'s folder, checked again (422 when it is gone or unsafe), under a sandbox
   *  `writable` and with `network` as given (a host list's commands taking `lease`'s route), with a private tmp dir
   *  under the session's folder, `reach`'s hidden paths closed to all of them (`#hidden`), and its folders and open
   *  reads open to its commands. A listing the sandbox refuses opens
   *  none of them, and the log says why: the chat still starts, unlike a harness, which is one of its tools. */
  #workspace(
    session: SessionRecord,
    {
      writable,
      network,
      lease,
      reach,
    }: { writable: boolean; network: boolean | HostGrant; lease?: Lease | undefined; reach: Reach },
  ): WorkspaceTools {
    const { store, paths } = this.office
    const log = (line: string) => this.log(`session ${session.id}: ${line}`)
    const real = folderOf(session.cwd)
    const tmpdir = path.join(paths.sessionDir(session.id), "tmp")
    // Made before the policy, which resolves the tmp dir as an existing folder; a folder found unsafe at restore
    // therefore still leaves this office-owned dir behind.
    fs.mkdirSync(tmpdir, { recursive: true, mode: 0o700 })
    // The policy runs `checkWorkspace`, so a spec build checks the folder once; the overlap check follows it, so a
    // folder failing both keeps the workspace check's reason.
    const office = this.office.guards
    const hidden = this.#hidden(reach, log)
    let sandbox: SandboxPolicy
    try {
      let folders: ShellFolders | null = null
      if (reach.folders.length > 0) {
        const thread = { workspace: session.cwd, writable, tmpdir, office, officeHome: paths.home }
        const harness = { harnessHomes: this.#harnessHomes, tempRoot: harnessTop() }
        try {
          folders = shellFolders({ ...thread, ...harness, ...reach })
        } catch (error) {
          if (!(error instanceof UnsafeProfile)) throw error
          log(`the terminal opens none of @${session.person}'s listed folders: ${JSON.stringify(error.message)}`)
        }
      }
      const call = { workspace: real, writable, tmpdir, folders, othersWritable: reach.othersWritable }
      const open = hidden !== null && reach.system ? openReads(hidden, { ...call, path: office.path ?? [] }) : null
      const denied = hidden?.denied ?? []
      sandbox = new SandboxPolicy({ workspace: real, writable, network, tmpdir, office, folders, denied, open })
    } catch (error) {
      if (error instanceof UnsafeWorkspace) throw unsafeWorkspace(error, log)
      throw error
    }
    checkOverlap(this.office, real, log)
    return new WorkspaceTools(sandbox, { officeHome: paths.home, store, lease })
  }

  /** Continues an ended Codex session as a new one opened by `by` (the Codex sessions' continuation). */
  async continueSession(sessionId: string, { by = null }: { by?: string | null } = {}): Promise<SessionRecord> {
    this.#running()
    const old = this.store.getSession(sessionId)
    if (old === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    const claude = this.#claudeFor(sessionId)
    if (claude) return claude.continueSession(sessionId)
    if (old.harness !== "codex") throw new HarnessError(422, "not_continuable", "only a Codex session can be continued")
    return this.#codexOrUnsupported().continueSession(sessionId, { by })
  }

  /** A message from `by` (`SessionActor.prompt`); an SOP thread's goes to its `inbox` (null: its message inbox). A
   *  Codex or Claude Code session takes no `inbox`: 422 `not_supported`; its harness gets the message's `images`
   *  inline. A side chat refuses `images` 422 `not_supported`. */
  async prompt(
    sessionId: string,
    text: string | null,
    {
      by = null,
      inbox = null,
      images = [],
    }: { by?: string | null; inbox?: string | null; images?: readonly Image[] } = {},
  ): Promise<string> {
    // Only a harness session or a side chat waits for the check: a chat's message reaches its actor before an Esc
    // sent after it.
    const kind = this.store.getSession(sessionId)?.kind
    if (kind === "instrument") await this.#mayWrite(sessionId, by)
    if (kind === "side") await this.#mayDiscuss(sessionId, by)
    const claude = this.#claudeFor(sessionId)
    const codex = claude ? undefined : this.#codexFor(sessionId)
    if (inbox !== null && (claude || codex)) throw new HarnessError(422, "not_supported", "this session has no inboxes")
    if (claude) return claude.prompt(sessionId, text, { by, images })
    if (codex) return codex.prompt(sessionId, text, { by, images })
    if (text === null || images.length > 0) this.#takesImages(sessionId)
    return this.#actor(sessionId).prompt(text, { by, inbox, images })
  }

  /** `text` from an SOP thread session `starterId` started (its end, or a question it asks), for that session's
   *  message inbox, under Yian's send key and signed as `signed` says (`SessionActor.takeFromThread`): only through the
   *  actor it has, so nothing is sent to a session no restore picked up yet (409 `not_live`). */
  async #takeFromThread(starterId: string, text: string, signed: { key: string; by: DeliveryBy }): Promise<boolean> {
    this.#running()
    const actor = this.#actors.get(starterId)
    if (actor === undefined) throw new HarnessError(409, "not_live", `session ${starterId} has no live actor`)
    return actor.takeFromThread(text, signed)
  }

  /** Whether commands under chat `chatId` may reach `host`, which isn't on its employee's list: one record per chat, by
   *  host and for every port, whichever of its sessions asks (`HostCards.ask`). Never rejects; `unasked` for a chat with
   *  no actor. */
  askHost(chatId: string, host: string, wait: HostWait): Promise<HostAnswer> {
    return this.#actors.get(chatId)?.askHost(host, wait) ?? Promise.resolve("unasked")
  }

  /** Session `sessionId` settles again (`SessionActor.resettle`), if it has an actor. Never rejects. */
  #resettle(sessionId: string): void {
    this.#actors.get(sessionId)?.resettle().catch((error: unknown) => {
      // Closed or finished meanwhile: its next settle, if any, reads the questions as they are.
      if (!(error instanceof HarnessError)) this.log(`session ${sessionId}: no state (${errorName(error)})`)
    })
  }

  /**
   * Each open question addressed to session `ended`, which ended, or, with none named, to any session that isn't live
   * (as at restore, where an office stop may have come between a session's end and this), goes to its asking thread's
   * person, with a note saying why (`fallBack`): the starter chat ended, or the ask thread did. Never rejects: a
   * failure is logged by its type.
   */
  async #addresseeEnded(ended?: SessionRecord): Promise<void> {
    try {
      const open = this.store.listQuestions({ status: "open", ...(ended === undefined ? {} : { addresseeSession: ended.id }) })
      for (const question of open) {
        if (question.addressee_session === null) continue
        const addressee = ended ?? this.store.getSession(question.addressee_session)
        if (addressee !== undefined && LIVE.includes(addressee.status)) continue
        const asker = this.store.getSession(question.session_id)
        const person = asker === undefined ? null : await approverAt(this.office.git, asker)
        if (person === null) continue
        const note = addressee?.kind === "ask" ? unanswered(addressee.person, "It ended.") : STARTER_ENDED
        fallBack(this.store, question.id, person, note)
      }
    } catch (error) {
      this.log(`the questions of a session that ended can't be handed back (${errorName(error)})`)
    }
  }

  /**
   * Dismisses ended SOP thread `sessionId`'s result as `by`, who must be the thread's person or one of the people of the
   * chat or thread it was started from (`dismissersAt`): 403 `not_your_chat` (`forbidden` for one not started from a
   * chat) for anyone else, before anything changes, and the store checks it again. 404 `not_found`, 422
   * `not_supported` for a session that isn't an SOP thread, and 409 `live` while it has no result. A result already
   * dismissed stays as it was.
   */
  async dismissResult(sessionId: string, { by }: { by: string }): Promise<SessionRecord> {
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.kind !== "sop") throw new HarnessError(422, "not_supported", "only an SOP thread has a result")
    const people = await dismissersAt(this.office.snapshots, this.store, session)
    checkDismiss(this.store, session, people, by)
    try {
      return this.store.dismissResult(sessionId, by, people)
    } catch (error) {
      if (error instanceof NotItsPerson) throw new HarnessError(403, "forbidden", error.message)
      if (error instanceof InvalidTransition) throw new HarnessError(409, "live", error.message)
      throw error
    }
  }

  /**
   * Offboarding: stops each live SOP or ask thread of a person gone from `people/` at HEAD (`personRemoved`), and each
   * one whose person they were, its run ended `person_removed` and its result saying who left (an ask thread's
   * question goes back to its person with that note); and hands each open question `ask_question` addressed to one of
   * them to its asking thread's person, saying who left. A person whose file doesn't load isn't gone. Runs once at a
   * time: a call while it runs (HEAD moved again, or a start was stored) runs it again after, and waits for that. A
   * stop that fails is logged by its type, and the others go on; never rejects.
   */
  offboard(): Promise<void> {
    if (this.#offboarding !== null) {
      this.#offboardAgain = true
      return this.#offboarding
    }
    const run = async () => {
      do {
        this.#offboardAgain = false
        await this.#offboardOnce()
      } while (this.#offboardAgain && !this.#closed)
    }
    this.#offboarding = run()
      .catch((error: unknown) => this.log(`who left can't be checked (${errorName(error)})`))
      .finally(() => (this.#offboarding = null))
    return this.#offboarding
  }

  async #offboardOnce(): Promise<void> {
    const threads = this.store.listSessions({ status: [...LIVE] }).filter((s) => takesSlot(s.kind))
    // A question `ask_question` addressed to a person elsewhere: one who left can't answer it.
    const asked = this.store
      .listQuestions({ status: "open", source: "ask_question" })
      .filter((q) => q.asked_to !== null && q.addressee_session === null)
    if ((threads.length === 0 && asked.length === 0) || this.#closed) return
    let repo: CompanyRepo
    try {
      repo = loadRepo(await this.office.git.pin(await this.office.git.head()))
    } catch (error) {
      this.log(`the company at HEAD can't be read for who left (${errorName(error)})`)
      return
    }
    for (const thread of threads) {
      const left = [thread.person, thread.opened_by].find((who) => who !== null && personRemoved(repo, who))
      if (left === undefined || left === null || this.#closed) continue
      const whose = left === thread.person ? `@${left}, its employee,` : `@${left}, its person,`
      try {
        // At restore, before the thread's own restore picks it up.
        const actor = this.#actor(thread.id, { restoring: this.#restoring })
        await actor.stop(PERSON_REMOVED, `Stopped: ${whose} left the company.`)
      } catch (error) {
        // Ended meanwhile, or the office stops.
        if (error instanceof HarnessError) continue
        this.log(`session ${thread.id} can't be stopped for who left (${errorName(error)})`)
      }
    }
    for (const question of asked) {
      if (this.#closed) return
      if (!personRemoved(repo, question.addressee)) continue
      const asker = this.store.getSession(question.session_id)
      const person = asker === undefined ? null : approverOf(asker, repo.company?.ceo ?? null)
      // Its thread's person left too: the thread was stopped above, which closes the question.
      if (person === null || personRemoved(repo, person)) continue
      try {
        fallBack(this.store, question.id, person, personLeft(question.addressee))
      } catch (error) {
        this.log(`question ${question.id} can't be handed back for who left (${errorName(error)})`)
      }
    }
  }

  /** Text from an SOP thread's employee for its message inbox, under Yian's send key and signed as `signed` says
   *  (`SessionActor.agentMessage`). Any other session takes none: 422 `not_supported`. */
  async agentMessage(sessionId: string, text: string, signed: { key: string; by: DeliveryBy }): Promise<string> {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.kind !== "sop") throw new HarnessError(422, "not_supported", "only an SOP thread takes its employee's messages")
    return this.#actor(sessionId).agentMessage(text, signed)
  }

  /** `value` from `by` for an SOP thread's typed `inbox` (`SessionActor.sendValue`): only from the thread's person. A
   *  Codex or Claude Code session takes none: 422 `not_supported`. */
  async sendValue(
    sessionId: string,
    inbox: string,
    value: unknown,
    { by = null }: { by?: string | null } = {},
  ): Promise<string> {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.harness !== "yian") throw new HarnessError(422, "not_supported", "this session takes no values")
    return this.#actor(sessionId).sendValue(inbox, value, { by })
  }

  /**
   * The forms of the SOPs `starter` may start, each as its start would load it (`SopForm`). A person outside a chat
   * (`by` naming employee `handle`): the SOPs the employee lists at HEAD. A person typing in thread `session`, from its
   * run `runId` (`typedBy`): those listed at the commit the start would take (the thread's for its approver, HEAD for
   * anyone else) and still listed at HEAD, but none up the thread's chain. An SOP whose flow doesn't load, or whose
   * inputs have no JSON Schema, has no form; its start would be refused. Refused first as that person's start is: as
   * `#atHead` refuses the employee, 403 `not_your_chat` (`forbidden` for a thread's) for one who isn't one of the
   * thread's people, 403 `not_allowed`, outside a chat or in one, for anyone but the CEO or a human up the employee's
   * chain at HEAD (`checkStarts`), 404, and 409 `not_live`.
   */
  async sopForms(starter: FormsFor): Promise<SopForm[]> {
    this.#running()
    // A read: HEAD as it is, its hand edits left for a start or a chat to commit.
    const read = { handEdits: false }
    if (!("session" in starter)) {
      const { head, repo } = await this.#atHead(starter.handle, read)
      checkStarts(repo, (starter as { by?: unknown }).by, starter.handle)
      return this.#formsAt(head, starter.handle, { repo })
    }
    const from = this.#starter(starter.session, starter.runId)
    if (!LIVE.includes(from.status)) throw new HarnessError(409, "not_live", `session ${from.id} has ended`)
    if (starter.typedBy !== from.opened_by) {
      checkPeople(from, await peopleAt(this.office.snapshots, from), starter.typedBy, "start SOP threads from")
    }
    const inherited = await this.#inherited(starter, from)
    const { head, repo: atHead } = await this.#atHead(from.person, read)
    checkStarts(atHead, starter.typedBy, from.person)
    const commit = inherited.trusted ? from.repo_commit : head
    const listed = new Set(atHead.people.get(from.person)!.sops.map(sopName))
    const forms = await this.#formsAt(commit, from.person, commit === head ? { repo: atHead } : {})
    return forms.filter((form) => listed.has(form.name) && !this.#cycles(form.name, from, starter.runId))
  }

  /** The forms of `handle`'s SOPs at `commit` (`sopForms`), from `at`, that commit's repo and its pin when the caller
   *  has them: loaded once and kept (`keptAt`). */
  #formsAt(commit: string, handle: string, at: { repo?: CompanyRepo; pin?: string } = {}): Promise<SopForm[]> {
    return keptAt(this.#forms, commit, handle, async () => {
      const pin = at.pin ?? (await this.office.git.pin(commit))
      return formsOf(at.repo ?? loadRepo(pin), pin, handle, (line) => this.log(line))
    })
  }

  /** Whether a start of SOP `sop` from thread `from`'s run `runId` would run up its chain (`checkSopCycle`). */
  #cycles(sop: string, from: SessionRecord, runId: string): boolean {
    try {
      checkSopCycle(this.store, sop, from, runId)
      return false
    } catch (error) {
      if (error instanceof HarnessError && error.code === "sop_cycle") return true
      throw error
    }
  }

  /** SOP thread `sessionId`'s inboxes, read from its SOP's flow at its commit (`inboxSchemas`): what each takes, and
   *  which is its message inbox. 404 `not_found`; 422 `not_supported` for a session that isn't an SOP thread, and
   *  `lint_failed` when its flow doesn't load there (logged by the error's type). */
  async inboxes(sessionId: string): Promise<ThreadInboxes> {
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.kind !== "sop") throw new HarnessError(422, "not_supported", "only an SOP thread has inboxes to show")
    const pin = await this.office.git.pin(session.repo_commit)
    const flow = sopFlow(loadRepo(pin), session)
    const what = `the SOP ${session.sop!.name}`
    try {
      return inboxSchemas(await loadConfined(pin, path.join(pin, flow)))
    } catch (error) {
      this.log(`session ${session.id}: ${what}'s inboxes can't be read (${errorName(error)})`)
      throw new HarnessError(422, "lint_failed", `${what}'s flow doesn't load; the company's lint says why`)
    }
  }

  async steer(
    sessionId: string,
    text: string | null,
    { by = null, images = [] }: { by?: string | null; images?: readonly Image[] } = {},
  ): Promise<string> {
    // Only a harness session or a side chat waits for the check: a chat's message reaches its actor before an Esc
    // sent after it.
    const kind = this.store.getSession(sessionId)?.kind
    if (kind === "instrument") await this.#mayWrite(sessionId, by)
    if (kind === "side") await this.#mayDiscuss(sessionId, by)
    const claude = this.#claudeFor(sessionId)
    const codex = claude ? undefined : this.#codexFor(sessionId)
    if (claude) return claude.steer(sessionId, text, { by, images })
    if (codex) return codex.steer(sessionId, text, { by, images })
    if (text === null || images.length > 0) this.#takesImages(sessionId)
    return this.#actor(sessionId).steer(text, { by, images })
  }

  /** A message from `by` for the chat's next turn (`SessionActor.queue`); anyone who may prompt may queue. A Codex or
   *  Claude Code session keeps no queue, and refuses it `422 not_supported`, as a side chat refuses `images`. */
  async queue(
    sessionId: string,
    text: string | null,
    { by = null, images = [] }: { by?: string | null; images?: readonly Image[] } = {},
  ): Promise<string> {
    if (this.#chatOnly(sessionId).kind === "side") await this.#mayDiscuss(sessionId, by)
    if (text === null || images.length > 0) this.#takesImages(sessionId)
    return this.#actor(sessionId).queue(text, { by, images })
  }

  /** 422 `not_supported` unless session `sessionId`'s actor may be sent images: a side chat takes none. The session
   *  actor refuses the rest it can't take. */
  #takesImages(sessionId: string): void {
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.kind === "side") throw new HarnessError(422, "not_supported", "a side chat takes no images")
  }

  /** Takes back `by`'s unread message `messageId` (`SessionActor.withdraw`), as `by`, who must be the chat's approver:
   *  403 `forbidden` for anyone else, 422 `not_supported` for a Codex or Claude Code session. */
  async withdraw(sessionId: string, messageId: string, { by }: { by: string }): Promise<void> {
    await this.#approverOnly(sessionId, by, "take back a message")
    return this.#actor(sessionId).withdraw(messageId, { by })
  }

  /** Moves `by`'s unread message `messageId` to steer the reply or to wait for the next turn
   *  (`SessionActor.setDelivery`), as `by`, who must be the chat's approver; refused as `withdraw` is. */
  async setDelivery(
    sessionId: string,
    messageId: string,
    delivery: "steer" | "queue",
    { by }: { by: string },
  ): Promise<DeliveryReply> {
    await this.#approverOnly(sessionId, by, delivery === "queue" ? "queue a message" : "steer with a message")
    return this.#actor(sessionId).setDelivery(messageId, delivery, { by })
  }

  /**
   * The `k`th image of message `messageId` of chat `sessionId`, counted from 1 as its file parts' ids count them, read
   * from its run, for `by`, who must have sent it; unread, read, taken back or never sent, in any run of the chat. 404
   * `not_found` for no such session, message of `by`'s or image, and `media_gone` once its file is gone.
   */
  async file(sessionId: string, messageId: string, k: number, { by }: { by: string }): Promise<Attachment> {
    const session = this.store.getSession(sessionId)
    const at = messageId.lastIndexOf(":")
    const [runId, digits] = [messageId.slice(0, at), messageId.slice(at + 1)]
    const seq = /^[0-9]{1,15}$/.test(digits) ? Number(digits) : 0
    const yian = session !== undefined && session.harness === "yian"
    const recorded = yian && isHeldId(messageId) ? this.#held(session).sends : []
    const held = recorded.find((send) => heldId(send) === messageId)
    const image = () =>
      held === undefined
        ? this.transcript.image(runId, seq, k)
        : { by: held.by?.name ?? null, file: imageFile((held.event as RunMessage).parts, k) }
    const found = yian && session.run_ids.includes(runId) && seq > 0 ? image() : null
    if (found === null || found.by !== by || found.file === null) {
      throw new HarnessError(404, "not_found", `no image ${k} of a message of yours ${messageId} in session ${sessionId}`)
    }
    let bytes: Buffer
    try {
      bytes = await readRunMedia(path.join(this.office.paths.runs, runId, "log.jsonl"), found.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      throw new HarnessError(404, "media_gone", `image ${k} of message ${messageId} is no longer stored`)
    }
    return { data: bytes.toString("base64"), mime: found.file.mime!, name: found.file.name }
  }

  /** 404 for no session, 422 `not_supported` unless it is a yian chat: only a chat's flow keeps a queue. */
  #chatOnly(sessionId: string): SessionRecord {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.harness !== "yian") throw new HarnessError(422, "not_supported", "only a chat keeps a queue")
    return session
  }

  /** As `#chatOnly`, then 409 `not_live` for a session that ended, and 403 `forbidden` unless `by` is its approver,
   *  who alone may `what`. */
  async #approverOnly(sessionId: string, by: string, what: string): Promise<void> {
    const session = this.#chatOnly(sessionId)
    if (!LIVE.includes(session.status)) throw new HarnessError(409, "not_live", `session ${sessionId} has ended`)
    const approver = await this.#approverOf(session)
    if (approver === null) throw new HarnessError(403, "forbidden", `nobody may ${what} in this chat`)
    if (by !== approver) throw new HarnessError(403, "forbidden", `only @${approver} may ${what} in this chat`)
  }

  /** Ends the session (the Claude Code, Codex or chat actor's End; an SOP or ask thread's is its Stop). `by`, a
   *  person, must be one of its people (`checkAct`: 403 `not_your_chat`, or `forbidden` for a thread), and is kept
   *  as who ended it once the End is taken, unless the session was already ending: whoever began its end, the office
   *  or a person, stays the one who did. Without `by` the office ends it. */
  async end(sessionId: string, { by = null }: { by?: string | null } = {}): Promise<void> {
    if (by !== null) await this.#mayAct(sessionId, by, "end")
    const ending = this.store.getSession(sessionId)?.status === "ending"
    const claude = this.#claudeFor(sessionId)
    const codex = claude ? undefined : this.#codexFor(sessionId)
    if (claude) await claude.end(sessionId)
    else if (codex) await codex.end(sessionId)
    else await this.#actor(sessionId).end()
    if (by !== null && !ending) this.store.endedBy(sessionId, by)
  }

  /** Esc (the Claude Code, Codex or chat actor's interrupt). `by`, the person who pressed it, must be one of the
   *  session's people (`checkAct`) unless it is a card's stop, which names its `question` and is its addressee's; once
   *  the interrupt is taken they are kept as who last pressed Esc on it, unless a chat's or thread's Esc found nothing
   *  to stop and sent none. `seen`, the newest message their view shows, fences a chat's or an SOP thread's interrupt
   *  (`SessionActor.interrupt`). */
  async interrupt(
    sessionId: string,
    { question = null, by = null, seen = null }: { question?: string | null; by?: string | null; seen?: string | null } = {},
  ): Promise<void> {
    if (by !== null && question === null) await this.#mayAct(sessionId, by, "press Esc on")
    const claude = this.#claudeFor(sessionId)
    const codex = claude ? undefined : this.#codexFor(sessionId)
    // A Claude Code session has no cards, so no question reaches it; nor does a Codex card have a stop.
    let sent = true
    if (claude) await claude.interrupt(sessionId)
    else if (codex) await codex.interrupt(sessionId)
    else sent = await this.#actor(sessionId).interrupt({ question, by, seen })
    if (by !== null && sent) this.store.interruptedBy(sessionId, by)
  }

  /** The background calls of the chat's or thread's run still open (`SessionActor.backgroundOpen`); none once the
   *  session finished, whose run's end ended them. 404 for no session, 422 `not_supported` for a Codex or Claude Code
   *  session, which runs its own turns, and 409 `not_live` for one starting with no run yet. */
  async backgroundCalls(sessionId: string): Promise<{ handle: string; label: string }[]> {
    if (this.#claudeFor(sessionId) || this.#codexFor(sessionId)) throw new HarnessError(422, "not_supported", NO_BACKGROUND)
    const session = this.store.getSession(sessionId)
    if (session !== undefined && !LIVE.includes(session.status)) return []
    return this.#actor(sessionId).backgroundOpen().map(({ handle, label }) => ({ handle, label }))
  }

  /** Ctrl+X Ctrl+K (`SessionActor.cancelBackground`): cancels the background calls of the chat's or thread's run still
   *  open that `handles` names, every one when null. `by`, the person who pressed it, must be one of the session's
   *  people (`checkAct`); refused as `backgroundCalls` is. */
  async cancelBackground(
    sessionId: string,
    { by = null, handles = null }: { by?: string | null; handles?: readonly string[] | null } = {},
  ): Promise<{ cancelled: number }> {
    if (by !== null) await this.#mayAct(sessionId, by, "cancel the background calls of")
    if (this.#claudeFor(sessionId) || this.#codexFor(sessionId)) throw new HarnessError(422, "not_supported", NO_BACKGROUND)
    return this.#actor(sessionId).cancelBackground({ by, handles })
  }

  /** Refuses `by`'s act `what` on session `sessionId` unless they are one of its people (`checkAct`); a session that
   *  doesn't exist is left to the act's own 404. */
  async #mayAct(sessionId: string, by: string, what: string): Promise<void> {
    const session = this.store.getSession(sessionId)
    if (session !== undefined) await checkAct(this.office.snapshots, this.store, session, by, what)
  }

  /**
   * Sets the cost cap of session `sessionId`'s cap tree, its root's, to `usd` as `by`, who must be the root's approver
   * or the manager of its person (`checkRaise`): 403 `forbidden` for anyone else, before anything else happens. A yian
   * session raises it through its actor (`SessionActor.setCostCap`), else, once it ended, through the first live
   * thread of its tree that has an actor; then the tree's other live threads wake (`capRaised`). A Codex
   * session's cap is the Codex sessions', and a Claude Code session has none (422 `not_supported`). Returns the stored
   * session `sessionId`; 404 `not_found` for no session, and 409 `not_live` when no thread of the tree is live.
   */
  async setCostCap(sessionId: string, usd: number, { by }: { by: string }): Promise<SessionRecord> {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    await checkRaise(this.office.git, this.store, session, by)
    const claude = this.#claudeFor(sessionId)
    if (claude) return claude.notSupported(sessionId)
    const codex = this.#codexFor(sessionId, notSupported)
    if (codex) return codex.setCostCap(sessionId, usd)
    const live = this.store.capTree(capRootId(session)).filter((s) => s.harness === "yian" && LIVE.includes(s.status))
    // A root that ended still takes a raise for the threads it left running: the first of them with an actor raises
    // it (a thread still starting with none would be refused).
    const through = LIVE.includes(session.status) ? undefined : live.find((s) => this.#actors.has(s.id))
    const raiser = this.#actor(through?.id ?? sessionId)
    await raiser.setCostCap(usd, (raised) => {
      for (const s of live) this.#actors.get(s.id)?.capRaising(raised)
    })
    await Promise.all(
      live
        .filter((s) => s.id !== raiser.sessionId)
        .map((s) =>
          this.#actors.get(s.id)?.capRaised().catch((error: unknown) => {
            // Finished or closed meanwhile: nothing is left to wake.
            if (error instanceof HarnessError) return
            this.log(`session ${s.id}: no wake after a raise (${errorName(error)})`)
          }),
        ),
    )
    return this.store.getSession(sessionId)!
  }

  /** The company's `max_sop_threads` at HEAD, from git objects (`office.snapshots`, which loads each commit once);
   *  null, so the last limit stays, when there is no commit, company.yaml doesn't parse there, or it can't be read
   *  (logged by its type). Never rejects. */
  async #limitAtHead(): Promise<number | null> {
    try {
      const company = (await this.office.snapshots.head())?.company ?? null
      return company === null ? null : (company.defaults ?? CompanyDefaults.parse({})).max_sop_threads
    } catch (error) {
      this.log(`the company's limit of SOP threads can't be read at HEAD (${errorName(error)})`)
      return null
    }
  }

  /** Stops the other live threads of session `sessionId`'s cap tree at the cap its charge found the tree at: each
   *  actor checks the cap (`SessionActor.checkCap`) on its own queue. */
  #capReached(sessionId: string): void {
    const session = this.store.getSession(sessionId)
    if (session === undefined) return
    for (const other of this.store.capTree(capRootId(session))) {
      if (other.id === sessionId || !LIVE.includes(other.status)) continue
      this.#actors.get(other.id)?.checkCap().catch((error: unknown) => {
        // Finished or closed meanwhile: it spends nothing more.
        if (!(error instanceof HarnessError)) this.log(`session ${other.id}: no cap check (${errorName(error)})`)
      })
    }
  }

  /**
   * Switches the session to `connection`/`model` as `by` (the opener when null); its next turn runs on them, and a
   * reply already running finishes where it is. `by` must be one of the session's people (`checkAct`: 403
   * `not_your_chat`, or `forbidden` for a thread), and in a side chat its question's addressee (403 `forbidden`).
   * A chat keeps its run on any connection of the office, which `by`'s `/model` action tells; an SOP thread
   * switches only among its connection's models (`SessionActor.setModel`). A model equal to the connection's own
   * is stored as null, and the note is cleared.
   * A live chat switches through its actor (`SessionActor.setModel`); one `starting` that no start of this harness's
   * holds has the store written, which its start reads. A Codex session's model is Codex's own.
   * 409 `not_live` or `ending` for a session that ended or is ending; 422 `unknown_connection` for a connection not
   * on this office; 409 `connection_unusable` for one that can't be used now.
   */
  async setModel(
    sessionId: string,
    connection: string,
    model: string,
    { by = null }: { by?: string | null } = {},
  ): Promise<SessionRecord> {
    if (this.store.getSession(sessionId)?.kind === "side") await this.#mayDiscuss(sessionId, by)
    else if (by !== null) await this.#mayAct(sessionId, by, "switch the model of")
    const claude = this.#claudeFor(sessionId)
    if (claude) return claude.notSupported(sessionId)
    const codex = this.#codexFor(sessionId, notSupported)
    if (codex !== undefined) return codex.setModel(sessionId, connection, model)
    const session = this.store.getSession(sessionId)!
    if (!LIVE.includes(session.status)) throw new HarnessError(409, "not_live", `session ${sessionId} has ended`)
    if (session.status === "ending") throw new HarnessError(409, "ending", `session ${sessionId} is ending`)
    // Never the requested name: a 422 echoes nothing of the request.
    const unknown = () => new HarnessError(422, "unknown_connection", "no such connection on this office")
    let ownProvider: Provider
    try {
      if (!(await this.office.connections.names()).includes(connection)) throw unknown()
      ownProvider = await this.office.connections.resolve(connection, null)
    } catch (error) {
      if (error instanceof ConnectionGone) throw unknown()
      if (!(error instanceof ProviderError)) throw error
      // Its error may name the office's files; the log says which connection, the client gets no path.
      this.log(`connection ${connection} can't be used; session ${sessionId} stays where it is`)
      throw new HarnessError(409, "connection_unusable", `connection '${connection}' can't be used on this office now`)
    }
    const own: unknown = ownProvider.llm_config?.model
    const picked = model === own ? null : model
    // Before the switch: whether the model refuses a reasoning summary decides what the run's /model choice asks for.
    await this.office.summaries.probe(ownProvider, model)
    // Read again: the session may have started, ended or begun ending during the awaits.
    const current = this.store.getSession(sessionId)
    if (current?.status === "starting" && !this.#actors.has(sessionId)) {
      return this.store.updateSession(sessionId, { connection, model: picked, model_note: null, model_by: by })
    }
    return this.#actor(sessionId).setModel(connection, picked, { by })
  }

  /**
   * Switches the session's mode as `by`, who must be its approver (its opener, else the CEO at its pinned commit),
   * and tells its live actor (`SessionActor.modeChanged`): a switch to `dontAsk` answers its open approval cards with
   * that mode's refusal. A Codex session's mode is refused 422 `not_supported`, as Codex doesn't follow it yet. 404
   * for no session, 409 `not_live` for one that isn't live, 409 `mode_fixed` for an ask thread, which stays in
   * `dontAsk` since it asks no one, 403 `forbidden` for anyone but the approver.
   */
  async setMode(
    sessionId: string,
    mode: SessionRecord["mode"],
    { by = null }: { by?: string | null } = {},
  ): Promise<SessionRecord> {
    const claude = this.#claudeFor(sessionId)
    if (claude) return claude.notSupported(sessionId)
    const codex = this.#codexFor(sessionId, notSupported)
    if (codex !== undefined) return codex.setMode(sessionId, mode, { by })
    const live = () => {
      const session = this.store.getSession(sessionId)
      if (session === undefined || !LIVE.includes(session.status)) {
        throw new HarnessError(409, "not_live", `session ${sessionId} has ended`)
      }
      return session
    }
    const session = live()
    if (session.kind === "ask") throw new HarnessError(409, "mode_fixed", "an ask thread asks no one: it stays in dontAsk")
    const approver = await this.#approverOf(session)
    if (approver === null) throw new HarnessError(403, "forbidden", "nobody may change this chat's mode")
    if (by !== approver) throw new HarnessError(403, "forbidden", `only @${approver} may change this chat's mode`)
    // Read again: the session may have ended while the pinned company was read.
    live()
    const switched = this.store.updateSession(sessionId, { mode })
    const actor = this.#actors.get(sessionId)
    if (actor === undefined || !LIVE.includes(switched.status)) return switched
    await actor.modeChanged(mode)
    return this.store.getSession(sessionId) ?? switched
  }

  /**
   * Session `sessionId`'s rules, each with its source, and the rules files that exist but don't load: a chat with an
   * actor lists them as its commands are decided by now; any other lists its agent's and the company's at HEAD. A
   * Codex session lists none, as Codex doesn't follow the rules yet. 404 for no session.
   */
  async rules(sessionId: string): Promise<RuleList> {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.harness !== "yian") return { rules: [], errors: [] }
    const actor = this.#actors.get(sessionId)
    return actor !== undefined ? actor.rules() : readRules(this.office.git, session.person)
  }

  /**
   * Removes `rule` from session `sessionId` as `by`, who must be its approver (its opener, else the CEO at its pinned
   * commit): a session rule from its actor's, an agent rule from the agent's file, committed naming `by`, who must
   * also be the CEO or a person up the agent's chain at HEAD, live chat or ended. 404 for no session or no such rule (a
   * Codex session has none), 403 `forbidden` for anyone but the approver, and for an agent rule by an approver off the
   * chain, 409 `company_rule` for a company rule, and 409 `refused` for an agent's file that doesn't load or has changes
   * nobody committed.
   */
  async removeRule(sessionId: string, rule: RemoveRuleRequest, { by }: { by: string }): Promise<void> {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    const approver = await this.#approverOf(session)
    if (approver === null) throw new HarnessError(403, "forbidden", "nobody may change this chat's rules")
    if (by !== approver) throw new HarnessError(403, "forbidden", `only @${approver} may change this chat's rules`)
    const actor = this.#actors.get(sessionId)
    let removed = false
    try {
      if (session.harness === "yian" && actor !== undefined) removed = await actor.removeRule(rule, by)
      // With no actor the session's own rules are gone; the agent's file is still the repo's.
      else if (session.harness === "yian" && rule.source !== "session") {
        removed = await removeAgentRule(this.office.git, session.person, { ...rule, source: rule.source }, by)
      }
    } catch (error) {
      if (error instanceof RulesRefused) {
        throw new HarnessError(error.code === "forbidden" ? 403 : 409, error.code, error.message)
      }
      throw error
    }
    if (!removed) throw new HarnessError(404, "not_found", "this chat has no such rule")
  }

  /** Refused 403 unless `by` may write in session `sessionId`: in an employee's Codex or Claude Code session, its two
   *  speakers are the employee, through its tools, and its chat's approver, so only the approver writes there. */
  async #mayWrite(sessionId: string, by: string | null): Promise<void> {
    const session = this.store.getSession(sessionId)
    if (session === undefined) return
    const chat = (session.instrument_of === null ? undefined : this.store.getSession(session.instrument_of)) ?? session
    const approver = await this.#approverOf(chat)
    const title = session.harness === "claude" ? "Claude Code" : "Codex"
    if (approver === null) throw new HarnessError(403, "forbidden", `nobody may write in this ${title} session`)
    if (by !== approver) {
      throw new HarnessError(403, "forbidden", `only @${approver} may write in this ${title} session, besides its employee`)
    }
  }

  /** Refused 403 unless `by` may discuss side session `sessionId`'s question: its addressee (`mayAnswer`), since what
   *  is said there goes to the asker with the answer. `by` null is the side chat's opener, else the asking session's
   *  approver. Any other session passes. */
  async #mayDiscuss(sessionId: string, by: string | null): Promise<void> {
    const session = this.store.getSession(sessionId)
    if (session?.kind !== "side" || session.question_id === null) return
    const question = this.store.getQuestion(session.question_id)
    if (question === undefined) return
    const asker = this.store.getSession(question.session_id)
    const who = by ?? session.opened_by ?? (asker === undefined ? null : await this.#approverOf(asker))
    if (who === null || !mayAnswer(question, { person: who })) {
      throw new HarnessError(403, "forbidden", `only @${question.addressee} may chat about this question`)
    }
  }

  /** Who answers for `session` (`approverAt`): its opener, else the CEO at its pinned commit. */
  #approverOf(session: SessionRecord): Promise<string | null> {
    return approverAt(this.office.git, session)
  }

  /** The session's messages: a yian chat's from its runs' logs, with its live actor's calls in flight, the live relay
   *  told which show unread while the session is live. The logs are read on first in slices that yield to the event loop (`Transcript.refresh`),
   *  so a long log doesn't hold it; none for an SOP or ask thread, which has no transcript (a client reads its run, the last
   *  of its `run_ids`, with the run reader); 404 `not_found` without the session. */
  async messages(sessionId: string): Promise<Message[]> {
    const claude = this.#claudeFor(sessionId)
    if (claude) return claude.messages(sessionId)
    const codex = this.#codexFor(sessionId)
    if (codex) return codex.messages(sessionId)
    const before = this.store.getSession(sessionId)
    if (before === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (before.kind === "sop" || before.kind === "ask") return []
    await this.transcript.refresh(before.run_ids)
    // Read again after the wait: a run may have been replaced, or the session handed on, meanwhile.
    const handed = this.#codexFor(sessionId)
    if (handed) return handed.messages(sessionId)
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    const runIds = this.#shownRuns(session)
    const messages = this.transcript.messages(sessionId, runIds, this.#actors.get(sessionId))
    // The client now holds them unread: the relay publishes each again once the run reads it, even when the run reads
    // it before the relay next renders the run. An ended session's runs are forgotten, and nothing reads them again.
    const last = runIds.at(-1)
    if (last !== undefined && LIVE.includes(session.status)) {
      for (const message of messages) if (message.unread) this.#ctx.live.unreadShown(last, message.id)
    }
    return this.#withHeld(session, messages)
  }

  /** A page of the session's messages (`pageOf`'s): a yian chat's read from its runs' logs' ends (`Transcript.page`),
   *  newest run first, once what is cached of them is read on in slices; an empty page for an SOP or ask thread; null when
   *  `before` names no message of the session. As `messages`, the live relay is told which of the page show unread;
   *  404 `not_found` without the session. */
  async messagesPage(sessionId: string, limit: number, before: string | null): Promise<TranscriptPage | null> {
    const claude = this.#claudeFor(sessionId)
    if (claude) return pageOf(claude.messages(sessionId), limit, before)
    const codex = this.#codexFor(sessionId)
    if (codex) return pageOf(codex.messages(sessionId), limit, before)
    const ran = this.store.getSession(sessionId)
    if (ran === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (ran.kind === "sop" || ran.kind === "ask") return pageOf([], limit, before)
    await this.transcript.refresh(ran.run_ids, { cached: true })
    const handed = this.#codexFor(sessionId)
    if (handed) return pageOf(handed.messages(sessionId), limit, before)
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    const runIds = this.#shownRuns(session)
    const page = await this.transcript.page(sessionId, runIds, { limit, before }, this.#actors.get(sessionId))
    const last = runIds.at(-1)
    if (page === null || last === undefined) return page
    if (LIVE.includes(session.status)) {
      for (const message of page.messages) if (message.unread) this.#ctx.live.unreadShown(last, message.id)
    }
    return { ...page, messages: this.#withHeld(session, page.messages, { newest: before === null }) }
  }

  /** `messages` of the chat `session` (its newest, unless an older page), then those its fresh run doesn't have yet,
   *  unread: the ones still to move to it (`Transcript.unmoved`), and the ones that wait for a held one
   *  (`Transcript.waiting`). Once it ended over its cost cap or refused by the rules, or with messages that waited
   *  (`notSentWhy`), each person's message no run read is shown as never sent, and why (`Transcript.unsent`). */
  #withHeld(session: SessionRecord, messages: Message[], { newest = true }: { newest?: boolean } = {}): Message[] {
    const held = this.#held(session)
    const why = notSentWhy(this.store, session, held)
    const runIds = this.#shownRuns(session, held)
    if (why !== null) return leftIn(this.transcript.unsent(session.id, runIds, messages, why, { newest, held }), held)
    if (!newest) return leftIn(messages, held)
    const unmoved = this.transcript.unmoved(session.id, runIds, held)
    return [...leftIn([...messages, ...unmoved], held), ...this.transcript.waiting(session.id, runIds, held.sends)]
  }

  /** The runs whose logs `session`'s transcript shows (`shownRuns`). */
  #shownRuns(session: SessionRecord, held = this.#held(session)): string[] {
    return shownRuns(this.store, this.office.paths.runs, session, held)
  }

  /** What waits, or waited as it ended, for `session`'s held fresh run (`readHeld`); nothing, logged once, when its
   *  record can't be read. */
  #held(session: SessionRecord): Held {
    try {
      const held = readHeld(this.office.paths.sessionDir(session.id))
      return this.#actors.get(session.id)?.withUnrecorded(held) ?? held
    } catch (error) {
      if (!this.#heldUnread.has(session.id)) {
        this.log(`session ${session.id}: its record of the messages that wait can't be shown (${errorKind(error)})`)
      }
      this.#heldUnread.add(session.id)
      return nothingHeld()
    }
  }

  /**
   * Answers question `questionId` as `by` (its session's approver when null): a Codex session's card goes to the Codex
   * sessions, a live session's question to its actor. Any other question is stored answered, after the `answerCheck`
   * hooks; refused with 409 `not_open` when it isn't open. Refused first with 403 `forbidden` unless the answerer may
   * answer it (`mayAnswer`).
   */
  async answer(
    questionId: string,
    value: unknown,
    kind: AnswerKind,
    { by = null }: { by?: string | null } = {},
  ): Promise<QuestionRecord> {
    this.#running()
    const question = this.store.getQuestion(questionId)
    if (question === undefined) throw new HarnessError(404, "not_found", `no question ${questionId}`)
    const sid = question.session_id
    const session = sid ? this.store.getSession(sid) : undefined
    const answerer = by ?? (session === undefined ? null : await this.#approverOf(session))
    if (answerer === null || !mayAnswer(question, { person: answerer })) {
      throw new HarnessError(403, "forbidden", `only @${question.addressee} may answer this question`)
    }
    if (session?.harness === "codex") return this.#codexFor(session.id)!.answer(questionId, value, kind, { by })
    // A Claude Code session asks nothing, so no card of its is answered here.
    if (session?.harness === "claude") throw new HarnessError(409, "not_open", `question ${questionId} isn't open`)
    if (session !== undefined && LIVE.includes(session.status)) {
      return this.#actor(session.id).answer(questionId, value, kind, { by })
    }
    if (question.status !== "open") {
      throw new HarnessError(409, "not_open", `question ${questionId} is ${question.status}`)
    }
    for (const refusal of this.hooks.fire("answerCheck", question, value, kind)) {
      if (refusal) throw new HarnessError(422, "invalid_answer", String(refusal))
    }
    try {
      // Checked again as it is stored: the question read above may have been taken since.
      const stored = this.store.answerQuestion(questionId, value, kind, { person: answerer })
      // Store listeners (the cards' discussion copy) may have written to it before `answerQuestion` returned;
      // not when called from a listener or inside a transaction.
      return this.store.getQuestion(questionId) ?? stored
    } catch (error) {
      if (error instanceof InvalidTransition) {
        throw new HarnessError(409, "not_open", `question ${questionId} is no longer open`)
      }
      if (error instanceof NotAddressed) throw new HarnessError(403, "forbidden", error.message)
      throw error
    }
  }

  /** What its actors hold now, for Run Logs: each live actor's run with its status and nodes. Codex sessions have no
   *  yian runs, so they add none. */
  live(): Live {
    const runs = new Map<string, LiveRun>()
    for (const actor of this.#actors.values()) {
      const run = actor.liveRun()
      if (run !== null) runs.set(run.runId, { status: run.status, nodes: run.nodes })
    }
    return new Live(runs)
  }

  /** Closes each parked worker whose connection was removed, replaced or edited (`SessionActor.connectionsChanged`);
   *  resolves once those have exited. Never rejects. */
  async connectionsChanged(): Promise<void> {
    await Promise.all([...this.#actors.values()].map((actor) => actor.connectionsChanged()))
  }

  /**
   * At office start, after the run sweep: each live yian chat's actor restores its session from where yian's log
   * says its run stands (`SessionActor.restore`), one at a time; then the Codex sessions restore theirs, and the
   * Claude Code sessions end theirs. An actor
   * fails its own session when it can't restore it, so one session never stops another or the office's start: a
   * throw (503 `stopping`) is logged by its type and the next session goes on. Stops once the harness is closed.
   * No slot is granted until every session is restored: each SOP thread whose run must advance asks for one in turn,
   * oldest first, and the slots then go to the runs the office's stop or a crash cut off (they fit, since no more
   * ran), then to the other runs that go on, then to queued starts (`SopSlots`). Once every session is restored, a
   * question addressed to a session that isn't live goes to its asking thread's person, and the ends and questions
   * still owed to starters go out. With `crashed`, the office before this one didn't stop in order, which counts
   * against what it went down with (`MAX_CRASHES`): against no thread when it cut a chat's reply off, as the chats,
   * restored first, rest first.
   */
  async restore({ crashed = false }: { crashed?: boolean } = {}): Promise<void> {
    this.#slots.pause()
    this.#restoring = true
    try {
      await this.#slots.refresh()
      // First, so no thread of a person who left resumes or starts, nor an ask thread whose question left it.
      await this.offboard()
      await this.#askOrphans()
      this.#settleFinished()
      let chatCut = false
      for (const session of restoreOrder(this.store.listSessions({ status: [...LIVE] }))) {
        if (this.#closed) return
        if (session.harness !== "yian") continue
        // Ended since it was listed: an ask thread whose question an earlier restore closed.
        if (!LIVE.includes(this.store.getSession(session.id)?.status ?? "ended")) continue
        try {
          const counts = crashed && !(chatCut && takesSlot(session.kind))
          if (await this.#actor(session.id, { restoring: true }).restore({ crashed: counts })) chatCut = true
        } catch (error) {
          this.log(`session ${session.id} can't be restored (${errorName(error)})`)
        }
      }
    } finally {
      this.#slots.resume()
      this.#restoring = false
    }
    if (this.#closed) return
    // A session that ended while its end's hand-back was still to come addresses no question.
    await this.#addresseeEnded()
    // Every live session has its actor now: the ends and questions still owed go out. Not awaited: one a starter holds
    // (over its cap, say) goes once it can, and must not hold up the restore.
    void this.#ends.deliver()
    void this.#starterAsks.deliver()
    await this.office.codex?.restore()
    if (this.#closed) return
    await this.office.claude?.restore()
  }

  /** Settles the answers of each session that finished as the office stopped, before its worker said whether its run
   *  took them. Before any session is restored, so no worker runs. */
  #settleFinished(): void {
    for (const { session_id, run_id } of this.store.listQuestions({ status: "answered" })) {
      const session = this.store.getSession(session_id)
      if (session === undefined || session.harness !== "yian" || LIVE.includes(session.status)) continue
      settleAnswers(this.store, run_id, path.join(this.office.paths.runs, run_id, "log.jsonl"), this.log)
    }
  }

  /**
   * The office's stop, in Python's order; idempotent. Every later call answers 503 `stopping`; no worker spawns and
   * worker exits are dropped, so no actor retries a death or fails a session on the stop's own exits; the Codex
   * sessions close, then the workers, each let go without stopping its run. Once the workers' channels are closed,
   * worker requests are refused and every actor closes (a request arriving before then is served). Then it waits,
   * within `STOP_WAIT_MS`, for the worker requests and office tool bodies still running and for the job each actor ran
   * at its close. A step that fails is logged by its error's type and the later ones still run, so the stop always
   * resolves.
   */
  closeAll(): Promise<void> {
    this.#closed = true
    this.#closing ??= this.#stop()
    return this.#closing
  }

  async #stop(): Promise<void> {
    this.#stopping = true
    await this.#step("the codex sessions didn't close", async () => {
      await this.office.codex?.closeAll()
    })
    await this.#step("the claude sessions didn't close", async () => {
      await this.office.claude?.closeAll()
    })
    await this.#step("the workers didn't close", () => this.registry.closeAll(undefined, { detach: true }))
    this.#refusing = true
    await this.#step("the sessions didn't close", () => this.#drain([...this.#actors.values()].map((a) => a.close())))
  }

  /** Runs one stop step; a failure is logged by its type only (the message may quote a reply) and the stop goes on. */
  async #step(what: string, run: () => Promise<void>): Promise<void> {
    try {
      await run()
    } catch (error) {
      this.log(`the chat harness's stop: ${what} (${errorName(error)})`)
    }
  }

  /** Waits up to `STOP_WAIT_MS` for `#inFlight` to reach zero and for `tails` to settle; logs what was left. */
  async #drain(tails: Promise<void>[]): Promise<void> {
    let running = tails.length
    const settled = tails.map((tail) => tail.finally(() => void (running -= 1)))
    const idle = this.#inFlight === 0 ? Promise.resolve() : new Promise<void>((resolve) => (this.#idle = resolve))
    let timer: ReturnType<typeof setTimeout> | undefined
    const bound = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), STOP_WAIT_MS)))
    const done = await Promise.race([Promise.all([idle, ...settled]).then(() => true), bound])
    clearTimeout(timer)
    if (!done) {
      const left = `${this.#inFlight} worker requests or tool calls and ${running} session jobs`
      this.log(`chat harness: ${left} still running at the stop`)
    }
  }

  /** `handlers` as the stop needs them: each call goes to `handlers`; `parked` and `exited` are dropped once the stop
   *  began, and the requests are counted in flight, and refused once the workers' channels are closed. A hard stop in
   *  flight when the office stops never sees its worker's exit (dropped), which is harmless: nothing awaits it in a
   *  queue. */
  #guard<W extends JobWorker>(handlers: WorkerHandlers<W>): WorkerHandlers<W> {
    return {
      event: (worker, frame) => handlers.event(worker, frame),
      stream: (worker, frame) => handlers.stream(worker, frame),
      deliverReply: (worker, frame) => handlers.deliverReply(worker, frame),
      result: (worker, frame) => handlers.result(worker, frame),
      error: (worker, frame) => handlers.error(worker, frame),
      parked: (worker) => {
        if (!this.#stopping) handlers.parked(worker)
      },
      released: (worker) => handlers.released(worker),
      exited: (worker, returncode) => {
        if (!this.#stopping) handlers.exited(worker, returncode)
      },
      askUser: (worker, request, callId) => this.#inCall(() => handlers.askUser(worker, request, callId)),
      toolCall: (worker, group, name, args, callId, options) =>
        this.#inCall(() => handlers.toolCall(worker, group, name, args, callId, options)),
      gateCall: (worker, call) => this.#inCall(() => handlers.gateCall(worker, call)),
      toolYield: (worker, group, name, callId) => this.#inCall(() => handlers.toolYield(worker, group, name, callId)),
      background: (worker, frame) => {
        if (!this.#stopping) handlers.background(worker, frame)
      },
      memory: (worker, request) => this.#inCall(() => handlers.memory(worker, request)),
    }
  }

  /** `groups` with each tool's body counted in flight: a call Esc or the stop answered keeps running, and the stop
   *  waits for it. */
  #counted(groups: Record<string, Record<string, OfficeTool>>): Record<string, Record<string, OfficeTool>> {
    return Object.fromEntries(
      Object.entries(groups).map(([group, named]) => [
        group,
        Object.fromEntries(
          Object.entries(named).map(([name, tool]) => [
            name,
            { ...tool, call: (args, options) => this.#inCall(() => tool.call(args, options)) } satisfies OfficeTool,
          ]),
        ),
      ]),
    )
  }

  /** Runs `call`, counted in flight until it settles; refused once the workers' channels are closed. */
  async #inCall<T>(call: () => T): Promise<Awaited<T>> {
    if (this.#refusing) throw new Error("the office is stopping")
    this.#inFlight += 1
    try {
      return await call()
    } finally {
      this.#inFlight -= 1
      if (this.#inFlight === 0) this.#idle?.()
    }
  }

  /** Checks `handle` and `cwd` at the company's current commit, and chooses the connection and model the chat starts
   *  on; writes nothing. */
  async #open(handle: string, cwd: string, { connection, model }: { connection: string | null; model: string | null }) {
    const { head, repo, person } = await this.#atHead(handle)
    const real = checkFolder(this.office, cwd, this.log)
    this.#checkDenied(repo, handle, real)
    return { head, repo, person, cwd: real, ...(await this.choose(person, connection, model)) }
  }

  /** The company at its current commit (hand edits committed first, unless not `handEdits`, as a read leaves them),
   *  and employee `handle` there, who must be an agent with a main flow that uses the yian harness: 404 `not_found`,
   *  422 `not_an_agent` or 422 `unsupported_harness`. */
  async #atHead(handle: string, { handEdits = true }: { handEdits?: boolean } = {}) {
    if (handEdits) await this.office.git.commitHandEdits()
    const head = await this.office.git.head()
    const repo = loadRepo(await this.office.git.pin(head))
    const person = repo.people.get(handle)
    if (person === undefined) throw new HarnessError(404, "not_found", missingPerson(repo, handle))
    if (person.kind !== "agent" || !person.main) throw notAnAgent()
    // An empty list is the schema's default: the yian harness alone.
    const tools = person.tools.length ? person.tools : ["yian"]
    if (!tools.includes("yian"))
      throw new HarnessError(422, "unsupported_harness", "the person doesn't use the yian harness")
    return { head, repo, person }
  }

  /**
   * The connection and model a new chat of `person` starts on, and a note when it isn't what was asked for.
   *
   * The pick (`connection` and `model`; a model alone is on the default) if its connection is on this office and can
   * be used; else the first connection that offers `person.model`, the default first and then the others by name;
   * else the default on its own model. The default is `office`, with a note, when it can't be read or used.
   * Everything is decided within one `chooseDeadlineMs`. A model equal to the chosen connection's own is null.
   */
  async choose(
    person: { handle: string; model: string | null },
    connection: string | null,
    model: string | null,
  ): Promise<Choice> {
    const end = performance.now() + this.chooseDeadlineMs
    const connections = this.office.connections
    let names: string[]
    try {
      names = await connections.names()
    } catch (error) {
      // The spawn reads the names too, and reports why they can't be read.
      if (error instanceof ProviderError) return { connection: OFFICE, model: null, note: null }
      throw error
    }
    const [fallback, broken] = await this.#default()
    const why: string[] = []
    const picked = connection ?? fallback
    if (connection !== null || model !== null) {
      if (!names.includes(picked)) {
        why.push(`Your last pick '${picked}' isn't on this office`)
      } else if (!(await this.#usable(picked, model))) {
        why.push(`Your last pick '${picked}' can't be used on this office`)
      } else {
        const own = await this.#unlessOwn(picked, model)
        // A model picked alone is on the default, which may be office only because the default can't be read or used.
        const onBroken = connection === null && broken !== null
        const note = onBroken ? `${broken}; this chat uses ${await named(connections, OFFICE, own)}.` : null
        return { connection: picked, model: own, note }
      }
    }
    let name = fallback
    let chosen: string | null = null
    if (person.model) {
      try {
        let found: string | undefined
        for (const n of [fallback, ...names.filter((n) => n !== fallback).sort()]) {
          if (await this.#offers(n, person.model, end)) {
            found = n
            break
          }
        }
        if (found === undefined) {
          why.push(`@${person.handle} asks for ${person.model}, which no connection on this office offers`)
        } else {
          name = found
          chosen = await this.#unlessOwn(found, person.model)
        }
      } catch (error) {
        if (!(error instanceof ListTimeout)) throw error
        why.push(`Couldn't check in time which connection offers ${person.model}`)
      }
    }
    if (broken !== null && name === fallback) why.push(broken)
    const note = why.length ? `${why.join(". ")}; this chat uses ${await named(connections, name, chosen)}.` : null
    return { connection: name, model: chosen, note }
  }

  /**
   * The default connection, and why it is `office` instead (null when it isn't): the store can't be read, or the
   * connection it names can't be resolved (a subscription has no sign-in, say). Checked on every new chat, as the
   * store itself is read on every one; resolving reads local files only. The name logged and noted has passed the
   * connection name check, as every name `default()` returns does; the error's own text, which can hold file paths,
   * is never.
   */
  async #default(): Promise<[string, string | null]> {
    let name: string
    try {
      name = await this.office.connections.default()
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      // The spawn never reads the store's default, so nothing else would say why chats left it.
      this.log("the office's default connection can't be read; new chats take office as the default")
      return [OFFICE, UNREAD_DEFAULT]
    }
    if (name === OFFICE) return [OFFICE, null]
    try {
      await this.office.connections.resolve(name, null)
    } catch (error) {
      if (!(error instanceof ProviderError || error instanceof BadConnectionName)) throw error
      this.log(`the office's default connection '${name}' can't be used; new chats take office as the default`)
      return [OFFICE, `The office's default connection '${name}' can't be used`]
    }
    return [name, null]
  }

  /** Whether a run on connection `name` and `model` can be resolved now. */
  async #usable(name: string, model: string | null): Promise<boolean> {
    try {
      await this.office.connections.resolve(name, model)
      return true
    } catch (error) {
      if (!(error instanceof ProviderError || error instanceof BadConnectionName)) throw error
      this.log(`connection ${name} can't be used; a new chat doesn't start on it`)
      return false
    }
  }

  /** Whether connection `name` offers `model`, listing it by `end` (a `performance.now()`) if need be. A connection
   *  that can't be read offers nothing; rejects with `ListTimeout` if `end` passes. */
  async #offers(name: string, model: string, end: number): Promise<boolean> {
    try {
      return (await this.models.offers([name], model, { deadlineMs: end - performance.now() })).length > 0
    } catch (error) {
      if (!(error instanceof ProviderError || error instanceof BadConnectionName)) throw error
      this.log(`connection ${name} can't be read; a new chat doesn't start on it`)
      return false
    }
  }

  /** `model`, or null when it is connection `name`'s own, so the chat follows that connection's changes. */
  async #unlessOwn(name: string, model: string | null): Promise<string | null> {
    return model !== null && model === (await ownModel(this.office.connections, name)) ? null : model
  }

  /** The actor of live session `sessionId`, made if the harness has none (after an office restart): 404 for no
   *  session, 409 `not_live` for one that isn't live, or for one `starting` that it holds no actor for (unless
   *  `restoring`), 503 once closed. */
  #actor(sessionId: string, { restoring = false }: { restoring?: boolean } = {}): SessionActor {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (!LIVE.includes(session.status)) {
      const finished = this.#actors.get(sessionId)
      if (finished !== undefined) this.#drop(finished)
      throw new HarnessError(409, "not_live", `session ${sessionId} has no live run`)
    }
    let actor = this.#actors.get(sessionId)
    if (actor === undefined) {
      // Every start here holds its actor from its first write: a session `starting` with none is no start of this
      // harness's (an office stopped inside it), and an actor made now would take its last, finished run as current.
      // Only the office's restore picks it up.
      if (session.status === "starting" && !restoring) {
        throw new HarnessError(409, "not_live", `session ${sessionId} has no live run`)
      }
      actor = new SessionActor(this.#ctx, sessionId)
      this.#actors.set(sessionId, actor)
    }
    return actor
  }

  /** The Codex sessions for a call on `sessionId` if it is a Codex session, else undefined (a yian chat): 404 for no
   *  session, `without()` (409 `not_live` by default) for a Codex session with no Codex sessions, and 503 once
   *  closed. */
  #codexFor(
    sessionId: string,
    without = () => new HarnessError(409, "not_live", `session ${sessionId} has no live run`),
  ): CodexSessions | undefined {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.harness !== "codex") return undefined
    if (this.office.codex === undefined) throw without()
    return this.office.codex
  }

  /** The Claude Code sessions for a call on `sessionId` if it is a Claude Code session, else undefined: 404 for no
   *  session, 409 `not_live` for a Claude Code session with no Claude Code sessions, and 503 once closed. */
  #claudeFor(sessionId: string): ClaudeSessions | undefined {
    this.#running()
    const session = this.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    if (session.harness !== "claude") return undefined
    if (this.office.claude === undefined) {
      throw new HarnessError(409, "not_live", `session ${sessionId} has no live run`)
    }
    return this.office.claude
  }

  /** The Codex sessions, or 422 `unsupported_harness` without them. */
  #codexOrUnsupported(): CodexSessions {
    if (this.office.codex === undefined) throw unsupported("codex")
    return this.office.codex
  }

  /** 503 `stopping` once `closeAll` has begun. */
  #running(): void {
    if (this.#closed) throw new HarnessError(503, "stopping", "the office is stopping")
  }
}

/** `sessions` in the order a restart restores them: those that take no slot as listed, then the SOP threads, oldest
 *  first, so each kind of ask for a slot is granted oldest first. */
function restoreOrder(sessions: readonly SessionRecord[]): SessionRecord[] {
  const threads = sessions
    .filter((s) => takesSlot(s.kind))
    .toSorted((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
  return [...sessions.filter((s) => !takesSlot(s.kind)), ...threads]
}

function unsupported(harness: string): HarnessError {
  return new HarnessError(422, "unsupported_harness", `the ${harness} harness is not supported yet`)
}
