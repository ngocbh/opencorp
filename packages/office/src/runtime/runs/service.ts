/** The Run Logs reads: the list of runs, from the office's rows, the session actor's memory and yian's run index
 *  (no run log is read for it); and, per run, its page and its agents' model calls, from its log. What replays the log
 *  (a node's view, a model call rebuilt, a derived record) is read on the viewer thread, and answers LOADING while it
 *  takes longer than an ask waits. */
import fs from "node:fs"
import path from "node:path"
import type { Readable } from "node:stream"
import type {
  Event,
  RunCall,
  RunCallList,
  RunDetail,
  RunEvent,
  RunEventPage,
  RunNodeDetail,
  RunNodePage,
  RunNodeView,
  RunPage,
  RunSummary,
} from "@opencorp/protocol"
import type { RunIndexRow } from "@ngocbh/yian/run"
import { NotFound, type RunRow, type SessionRecord, type Store } from "../store/store.ts"
import { errorName } from "../worker/rpc.ts"
import { attemptNumber, cameTo, latestAttempt, nodeDetail, runNode } from "./attempt.ts"
import { callAt, nodeCalls, runCalls } from "./calls.ts"
import { runUpdated } from "./notify.ts"
import {
  type Attempt,
  attemptAt,
  FOLD_BYTES,
  type FoldOptions,
  type Index,
  isDerived,
  logStream,
  nodePage,
  NotALog,
  readEvent,
  readEvents,
  RunLogReader,
  UnreadableLog,
} from "./reader.ts"
import { FAILED_ENDS, FINAL, Inspections, Live, readIndex, Summaries, YianRuns } from "./records.ts"
import type { Replayed, ReplayJob } from "./replay.ts"
import { LOADING, ReplayFailed, Replays } from "./replays.ts"

export { LOADING } from "./replays.ts"

export const PAGE = 50
/** How many rows a filtered list reads at a time. */
export const BATCH = 100
/** The most runs one list request looks at to fill a filtered page; `next` resumes after them. */
export const SCAN_CAP = 1_000
/** The statuses of a run with no end yet (an interrupted one may have either). */
export const OPEN_STATUSES: ReadonlySet<string> = new Set(["running", "waiting", "idle"])

export const NOT_STARTED = "no run log: the run didn't start"
export const NOT_STARTED_YET = "not started yet"
export const LOG_GONE = "the run log is gone"

/** The run has no log to read: it didn't start, or the file is gone. */
export class NoLog extends Error {
  override name = "NoLog"
}

/** The run's log is longer than the office reads model calls or node views from. */
export class LogTooLarge extends Error {
  override name = "LogTooLarge"
}

/** Yian couldn't read the run's model calls, rebuild one, or read a node's view; the message names only why (its
 *  error's type). */
export class ReadFailed extends Error {
  override name = "ReadFailed"
}

/** Whether `error` says the log doesn't exist (its `fs` error), or isn't a regular file (NotALog). */
function isMissing(error: unknown): boolean {
  return error instanceof NotALog || (error as { code?: unknown } | null)?.code === "ENOENT"
}

/** A list request's filters and paging. */
export interface RunFilters {
  flow?: string | null
  person?: string | null
  status?: Iterable<string>
  q?: string | null
  since?: string | null
  until?: string | null
  recent?: string | null
  before?: string | null
  limit?: number
}

/** The list's filters: a run matches all that are set (any one of `statuses`); `since` (inclusive) and `until`
 *  (exclusive) bound its launch time; with `recent`, a run matches when it's open (running, waiting or idle) or
 *  launched at or after it. A top-level run shows when it or a run it started matches.
 *
 *  The store applies the launch range to the rows it pages: top-level rows launched in it or with a child launched
 *  in it, exactly the ones the range alone shows. So only the other filters need summaries. For `recent` it pages
 *  the rows with no end or launched since, and a summary says which of those with no end are open. */
export class RunFilter {
  readonly flow: string | null
  readonly person: string | null
  readonly statuses: ReadonlySet<string>
  /** Any part of a run id, trimmed. */
  readonly q: string | null
  readonly since: string | null
  readonly until: string | null
  readonly recent: string | null

  constructor(filters: RunFilters = {}) {
    this.flow = filters.flow || null
    this.person = filters.person || null
    this.statuses = new Set(filters.status ?? [])
    this.q = filters.q?.trim() || null
    this.since = filters.since || null
    this.until = filters.until || null
    this.recent = filters.recent || null
  }

  /** Whether matching a run needs more than its row's launch time. */
  get summariesNeeded(): boolean {
    return !!(this.flow || this.person || this.statuses.size > 0 || this.q || this.recent)
  }

  /** Whether only runs with no end yet can match: every wanted status is one of an open run. */
  get openOnly(): boolean {
    return this.statuses.size > 0 && [...this.statuses].every((s) => OPEN_STATUSES.has(s))
  }

  /** Whether `run` matches every filter set. */
  matches(run: RunSummary): boolean {
    return (
      (!this.flow || run.flow === this.flow) &&
      (!this.person || run.driver === this.person || (run.participants ?? []).includes(this.person)) &&
      (this.statuses.size === 0 || this.statuses.has(run.status)) &&
      (!this.q || run.run_id.includes(this.q.toUpperCase())) &&
      (!this.since || run.launched_at >= this.since) &&
      (!this.until || run.launched_at < this.until) &&
      (!this.recent || OPEN_STATUSES.has(run.status) || run.launched_at >= this.recent)
    )
  }
}

/** What one request reads once: the runs yian ended, and the summaries built from yian's facts. */
interface ListRead {
  ended: string[]
  summaries: Summaries
}

/** The Run Logs list and run pages. Logs and reasons are shown as stored, reasons and node errors cut only for
 *  length. */
export class RunLogs {
  readonly #store: Store
  readonly #runsDir: string
  // Kept for the office's life, so a log is read whole once while its index stays cached.
  readonly #reader: RunLogReader
  readonly #codeRoot: ((session: SessionRecord) => Promise<string>) | undefined
  readonly #live: () => Live
  readonly #index: () => ReadonlyMap<string, RunIndexRow>
  // Kept for the office's life, so ended runs' inspections stay cached.
  readonly #inspections: Inspections
  readonly #batch: number
  readonly #scanCap: number
  readonly #callBytes: number
  readonly #log: (line: string) => void
  // Kept for the office's life, so a settled replay's result stays kept.
  readonly #replays: Replays
  readonly #waitMs: number | undefined

  constructor(options: {
    store: Store
    runsDir: string
    live?: () => Live
    /** yian's run index by run id: the office's `RunIndexer` rows, which its thread reads after each update. The
     *  default reads the index file on every call, for tests. */
    index?: () => ReadonlyMap<string, RunIndexRow>
    inspections?: Inspections
    batch?: number
    scanCap?: number
    /** The longest log whose model calls, node views and derived records are read (FOLD_BYTES by default): a list
     *  parses the whole log, and the rest replay it, in memory. */
    callBytes?: number
    log?: (line: string) => void
    reader?: RunLogReader
    /** Reads what replays a log; the default on the viewer thread. */
    replays?: Replays
    /** How long a read that replays the log waits before it answers LOADING (`WAIT_MS` by default). */
    waitMs?: number
    /** The code root of a session's runs, which a log's recorded flow compiles under and yian holds each read of it
     *  to: its pinned company worktree, or an ask thread's own flow folder. */
    codeRoot?: (session: SessionRecord) => Promise<string>
  }) {
    this.#store = options.store
    this.#runsDir = options.runsDir
    this.#reader = options.reader ?? new RunLogReader()
    this.#codeRoot = options.codeRoot
    this.#log = options.log ?? (() => {})
    this.#live = options.live ?? (() => new Live())
    this.#index = options.index ?? (() => readIndex(this.#runsDir, this.#log))
    this.#inspections = options.inspections ?? new Inspections(options.runsDir)
    this.#batch = options.batch ?? BATCH
    this.#scanCap = options.scanCap ?? SCAN_CAP
    this.#callBytes = options.callBytes ?? FOLD_BYTES
    this.#replays = options.replays ?? new Replays({ log: this.#log })
    this.#waitMs = options.waitMs
  }

  /** Stops the viewer thread; a read that replays the log fails after this. */
  close(): Promise<void> {
    return this.#replays.close()
  }

  /** Top-level runs after run `before` (newest first) that the filters show, at most `limit`: a run shows when it
   *  or a run it started matches. Each carries how many runs it started, not the runs. */
  page(filters: RunFilters = {}): RunPage {
    return this.#page(new RunFilter(filters), null, filters.before ?? null, filters.limit ?? PAGE)
  }

  /** The runs started from run `parent` that match the filters, paged as `page` is; NotFound if `parent` has no
   *  row. */
  children(parent: string, filters: RunFilters = {}): RunPage {
    return this.#page(new RunFilter(filters), parent, filters.before ?? null, filters.limit ?? PAGE)
  }

  /** Where a run's log is: derived from the runs folder, never stored. */
  logPath(runId: string): string {
    return path.join(this.#runsDir, runId, "log.jsonl")
  }

  /** A run page's header: the run with its parent and children, usage, what its log's first record says, and
   *  whether the log can be read; NotFound if there is no such run. */
  async detail(runId: string): Promise<RunDetail> {
    const { row, session } = this.#one(runId)
    const { yian, summaries } = this.#read()
    const run = summaries.build([row], { children: summaries.children([runId]) }).get(runId)!
    const indexRow = yian.row(runId)
    const parentId = run.parent_run_id ?? null
    const parentRow = parentId === null ? undefined : this.#store.getRun(parentId)
    const parent = parentRow ? (summaries.build([parentRow]).get(parentRow.runId) ?? null) : null
    return {
      run,
      parent,
      repo_commit: session.repo_commit,
      usage: {
        input_tokens: indexRow?.inputTokens ?? 0,
        output_tokens: indexRow?.outputTokens ?? 0,
        usd: this.#store.runUsageUsd(runId),
      },
      ...(await this.#logState(row, indexRow)),
    }
  }

  /** The header's log fields: whether the run's log can be read, and what its first record says. */
  async #logState(
    row: RunRow,
    indexRow: RunIndexRow | undefined,
  ): Promise<Pick<RunDetail, "log_state" | "log_message" | "flow_fingerprint" | "models">> {
    const file = this.logPath(row.runId)
    const gone = { log_state: "missing", log_message: LOG_GONE } as const
    if (!fs.existsSync(file)) {
      if (row.endReason === null && indexRow === undefined) {
        return { log_state: "not_started", log_message: NOT_STARTED_YET }
      }
      // A failed office end with no log: the run never wrote one.
      if (row.endReason !== null && FAILED_ENDS.has(row.endReason)) {
        return { log_state: "not_started", log_message: NOT_STARTED }
      }
      return gone
    }
    let index: Index
    try {
      index = await this.#reader.index(file)
    } catch (error) {
      // An unknown or retired schema, a line that isn't a record, seqs out of order.
      if (error instanceof UnreadableLog) return { log_state: "unsupported_schema", log_message: error.message }
      if (isMissing(error)) return gone
      throw error
    }
    return { log_state: "ok", flow_fingerprint: index.fingerprint, models: index.models }
  }

  /** Node attempts that started before seq `before`, newest first, with their kinds, errors cut (see `runNode`);
   *  NotFound without the run, NoLog without its log, UnreadableLog for a log this office can't read. */
  async nodes(runId: string, { before, limit }: { before: number | null; limit: number }): Promise<RunNodePage> {
    const { file, index, session } = await this.#logIndex(runId)
    const fold = await this.#fold(session)
    const kinds = fold ? await this.#reader.kinds(file, index, fold) : null
    const page = nodePage(index, { before, limit })
    return {
      nodes: page.nodes.map((a) => runNode(a, kinds)),
      dividers: page.dividers.map(([seq, retried]) => ({ seq, retried })),
      next_before: page.nextBefore,
      dropped: page.dropped,
    }
  }

  /** The node attempt whose start record is seq `seq`, with its detail from its records (see `nodeDetail`); NotFound
   *  without the run or such an attempt, else as `nodes`. */
  async node(runId: string, seq: number): Promise<RunNodeDetail> {
    const { file, index, session } = await this.#logIndex(runId)
    const attempt = this.#attempt(runId, index, seq)
    const fold = await this.#fold(session)
    const kinds = fold ? await this.#reader.kinds(file, index, fold) : null
    return nodeDetail(file, index, attempt, kinds)
  }

  /**
   * The view of the node attempt whose start record is seq `seq`: its inputs and outputs with their types, read by
   * yian's `nodeView` under the code root of the session's runs on the viewer thread (a flow call's or a loop's outputs
   * from a second view, of what returns its value); LOADING while it is read. A settled attempt's view is kept.
   * NotFound, NoLog or UnreadableLog as `node`, LogTooLarge for a log over `callBytes`, ReadFailed when yian can't read
   * it.
   */
  async view(runId: string, seq: number, signal?: AbortSignal): Promise<RunNodeView | typeof LOADING> {
    const { file, index, session } = await this.#logIndex(runId)
    const attempt = this.#attempt(runId, index, seq)
    if (index.offset > this.#callBytes) throw this.#tooLarge("node values")
    const { ender, outcome } = attempt.status === "expanded" ? cameTo(index, attempt) : { ender: null, outcome: null }
    const n = attemptNumber(index, attempt)
    const endN = ender === null ? null : attemptNumber(index, ender)
    if (n === null || (ender !== null && endN === null)) {
      throw new ReadFailed("this office can't read this node's values (its run has too many node attempts)")
    }
    // Once settled, an attempt's view can't change; a flow call's or a loop's once what returns its value has.
    const settled = (a: Attempt) => a.status !== "open" && a.status !== "waiting"
    const keep = settled(attempt) && (attempt.status !== "expanded" || outcome === "succeeded" || outcome === "failed")
    const fold = await this.#fold(session)
    const job: ReplayJob = {
      kind: "view",
      log: file,
      nodeId: attempt.nodeId,
      attempt: n,
      ender: ender === null || ender.status !== "succeeded" ? null : { nodeId: ender.nodeId, attempt: endN! },
      codeRoot: fold?.codeRoot ?? null,
      maxBytes: this.#callBytes,
    }
    // One that can still change is read again once it moves on.
    const key = [index, "view", attempt.nodeId, n, keep ? "" : `${attempt.status}:${outcome}`] as const
    const options = { keep, pinned: this.#pinned(fold), signal, what: "read this node's values" }
    return this.#ask<RunNodeView>(runId, key, job, options)
  }

  /** Whether a replay under `fold` read under the session's code root: false when it couldn't be had, and a result
   *  then may say the flow doesn't load where the code root would cure it. True with no code root to ask for. */
  #pinned(fold: FoldOptions | undefined): boolean {
    return this.#codeRoot === undefined || fold !== undefined
  }

  /**
   * The replay `job` under `key` (the log's index and what names the read in it, beside the job's code root), its
   * result kept when `keep` and it was read under the session's code root (`pinned`: one read without it may say the
   * flow doesn't load, which the code root cures), its failure a ReadFailed saying it couldn't `what` and naming only
   * why; LogTooLarge for a log that grew past `callBytes` while the replay waited, ReplaysBusy for a full queue; see
   * `Replays.ask`.
   */
  async #ask<T extends Replayed>(
    runId: string,
    [index, ...names]: readonly [Index, ...(string | number)[]],
    job: ReplayJob,
    { keep, pinned, signal, what }: { keep: boolean; pinned: boolean; signal: AbortSignal | undefined; what: string },
  ): Promise<T | typeof LOADING> {
    // A log replaced at the same path is another log.
    const key = JSON.stringify([job.log, `${index.dev}:${index.ino}`, job.codeRoot, ...names])
    try {
      return await this.#replays.ask<T>(key, job, { keep: keep && pinned, waitMs: this.#waitMs, signal })
    } catch (error) {
      if (!(error instanceof ReplayFailed)) throw error
      this.#log(`run ${runId}: this office couldn't ${what} (${error.message})`)
      if (error.message === "LogGrew") throw this.#tooLarge(job.kind === "call" ? "model calls" : "node values")
      throw new ReadFailed(`this office can't ${what} (${error.message})`)
    }
  }

  /** The attempt of run `runId` whose start record is seq `seq`; NotFound when none starts there. */
  #attempt(runId: string, index: Index, seq: number): Attempt {
    const attempt = attemptAt(index, seq)
    if (attempt === null) throw new NotFound(`run ${runId} has no node attempt at record ${seq}`)
    return attempt
  }

  /** Records after seq `after`, as stored but cut for size; NotFound, NoLog or UnreadableLog as `nodes`. */
  async events(runId: string, { after, limit }: { after: number | null; limit: number }): Promise<RunEventPage> {
    const { file, index } = await this.#logIndex(runId)
    return readEvents(file, index, { after, limit })
  }

  /**
   * The record with `seq`; a derived commit of a log no longer than `callBytes`, with the session's code root,
   * with the value it accepted, rebuilt on the viewer thread (LOADING meanwhile, then kept) and as written when it
   * can't be. NotFound if there is none.
   */
  async event(runId: string, seq: number, signal?: AbortSignal): Promise<RunEvent | typeof LOADING> {
    const { file, index, session } = await this.#logIndex(runId)
    const found = readEvent(file, index, seq)
    if (found === null) throw new NotFound(`run ${runId} has no record ${seq}`)
    if (!isDerived(found) || index.offset > this.#callBytes) return found
    const fold = await this.#fold(session)
    if (fold === undefined) return found
    const job: ReplayJob = { kind: "record", log: file, seq, codeRoot: fold.codeRoot, maxBytes: this.#callBytes }
    try {
      // A commit's value never changes once written.
      const options = { keep: true, pinned: true, signal, what: "rebuild a record" }
      return (await this.#ask<RunEvent | null>(runId, [index, "record", seq], job, options)) ?? found
    } catch (error) {
      if (!(error instanceof ReadFailed)) throw error
      return found
    }
  }

  /** The model calls agent node `node` made (every agent node's when not given), oldest first, as yian's `agentCalls`
   *  lists them; NotFound, NoLog or UnreadableLog as `nodes`, LogTooLarge for a log over `callBytes`, ReadFailed when
   *  yian can't list them. */
  async calls(runId: string, node?: string): Promise<RunCallList> {
    const { file } = await this.#callLog(runId)
    return { calls: this.#listed(runId, () => (node === undefined ? runCalls(file) : nodeCalls(file, node))) }
  }

  /**
   * Model call `n` of agent node `node` (the `n` of any of its attempts), rebuilt by yian's `agentCall` under the
   * code root of the session's runs on the viewer thread: its request, attempts, reply and tool results; LOADING while
   * it is read. It is kept once it can't change: its node's last attempt has ended, so no tool result or interrupt can
   * still be recorded for it. NotFound when the node made no such call, LogTooLarge for a log over `callBytes` (when
   * asked, or once its turn comes), ReadFailed when yian can't rebuild it, else as `calls`.
   */
  async call(runId: string, node: string, n: number, signal?: AbortSignal): Promise<RunCall | typeof LOADING> {
    const { file, index, session } = await this.#callLog(runId)
    const entry = callAt(this.#listed(runId, () => nodeCalls(file, node)), n)
    // The message names neither: they are what the client sent.
    if (entry === undefined) throw new NotFound(`run ${runId} has no such model call`)
    const last = latestAttempt(index, node)
    const keep = last !== null && last.status !== "open" && last.status !== "waiting"
    const fold = await this.#fold(session)
    const job: ReplayJob = { kind: "call", log: file, node, n: entry.n, codeRoot: fold?.codeRoot ?? null,
                             maxBytes: this.#callBytes }
    // One that can still change is read again once its node or one of its tool calls moves on.
    const results = entry.tool_calls?.filter((tool) => tool.result_n != null).length ?? 0
    const key = [index, "call", node, entry.n, keep ? "" : `${last?.seq}:${last?.status}:${results}`] as const
    const options = { keep, pinned: this.#pinned(fold), signal, what: "rebuild this model call" }
    return this.#ask<RunCall>(runId, key, job, options)
  }

  /** The run's log, its index and its session, as `#logIndex` gives them; LogTooLarge when the log is over
   *  `callBytes`. */
  async #callLog(runId: string): Promise<{ file: string; index: Index; session: SessionRecord }> {
    const found = await this.#logIndex(runId)
    if (found.index.offset > this.#callBytes) throw this.#tooLarge("model calls")
    return found
  }

  /** A log over `callBytes`, too large to read its `what` (model calls, node values) here. */
  #tooLarge(what: string): LogTooLarge {
    const mib = Math.floor(this.#callBytes / 2 ** 20)
    return new LogTooLarge(`this run's log is over ${mib} MiB, too large to read its ${what} here; download it`)
  }

  /** `read`, a read of yian's call list, its failure a ReadFailed that names only its type. */
  #listed<T>(runId: string, read: () => T): T {
    try {
      return read()
    } catch (error) {
      this.#log(`the model calls of run ${runId} couldn't be listed (${errorName(error)})`)
      throw new ReadFailed(`this office can't read this run's model calls (${errorName(error)})`)
    }
  }

  /** The index of the log `file`, brought up to date, for a live stream to start near a seq and to check the records
   *  it sends against; null when the log can't be indexed (another schema, a line it refuses, not a regular file,
   *  gone, any other error), and the stream then sends `reset`. Never rejects, so the stream can start it before it
   *  needs it. */
  async logIndex(file: string): Promise<Index | null> {
    try {
      return await this.#reader.index(file)
    } catch {
      return null
    }
  }

  /** The whole log as it is now, as stored. It needs no index, so a log this office can't read still downloads.
   *  The log is opened before this resolves, so one removed meanwhile is NoLog, not a cut-off download. */
  async log(runId: string): Promise<Readable> {
    this.#one(runId)
    try {
      return await logStream(this.logPath(runId))
    } catch (error) {
      if (isMissing(error)) throw new NoLog(`run ${runId} has no log`)
      throw error
    }
  }

  /** The run's run.updated, from its summary (one live read, one index read); null without its row or session. */
  runUpdated(runId: string): Event | null {
    const row = this.#store.getRun(runId)
    if (row === undefined) return null
    const run = this.#read().summaries.build([row]).get(runId)
    if (!run) return null
    return runUpdated(runId, run.session_id, run.parent_run_id ?? null, run.status, run.current_nodes ?? [])
  }

  /** The run's row and its session; NotFound without either. */
  #one(runId: string): { row: RunRow; session: SessionRecord } {
    const row = this.#store.getRun(runId)
    const session = row && this.#store.getSession(row.sessionId)
    if (!row || !session) throw new NotFound(`no run ${runId}`)
    return { row, session }
  }

  /** One read of memory and of yian's index, for summaries. */
  #read(): { yian: YianRuns; summaries: Summaries } {
    const live = this.#live()
    const yian = new YianRuns(this.#index(), this.#inspections)
    return { yian, summaries: new Summaries(this.#store, live, yian, { fresh: this.#live, log: this.#log }) }
  }

  /** The run's log, its index brought up to date, and its session; NoLog when the log doesn't exist or isn't a
   *  regular file. */
  async #logIndex(runId: string): Promise<{ file: string; index: Index; session: SessionRecord }> {
    const { session } = this.#one(runId)
    const file = this.logPath(runId)
    try {
      return { file, index: await this.#reader.index(file), session }
    } catch (error) {
      if (isMissing(error)) throw new NoLog(`run ${runId} has no log`)
      throw error
    }
  }

  /** How a log of `session`'s is replayed: under the code root of its runs; undefined without one. */
  async #fold(session: SessionRecord): Promise<FoldOptions | undefined> {
    if (!this.#codeRoot) return undefined
    try {
      return { env: () => undefined, codeRoot: await this.#codeRoot(session) }
    } catch (error) {
      this.#log(`the code root for a run page failed (${errorName(error)})`)
      return undefined
    }
  }

  /** A page of top-level runs, or of `parent`'s children.
   *
   *  The store pages rows in the launch range. Other filters are applied to summaries built a batch of rows at a
   *  time, so a filtered page may stop after the scan cap with fewer runs; `next` resumes.
   *
   *  Memory is read first, then yian's index and the store, then memory again per batch (`Summaries`): a run that
   *  ends or starts while the page is built never reads as interrupted. */
  #page(wanted: RunFilter, parent: string | null, before: string | null, limit: number): RunPage {
    const live = this.#live()
    const yian = new YianRuns(this.#index(), this.#inspections)
    const ended: string[] = []
    for (const row of yian.rows()) if (FINAL.has(row.status)) ended.push(row.runId)
    if (parent !== null && this.#store.getRun(parent) === undefined) throw new NotFound(`no run ${parent}`)
    const summaries = new Summaries(this.#store, live, yian, { fresh: this.#live, log: this.#log })
    return this.#rows(wanted, parent, before, limit, { ended, summaries })
  }

  #rows(wanted: RunFilter, parent: string | null, before: string | null, limit: number, request: ListRead): RunPage {
    const read = (cursor: string | null, ask: number) =>
      this.#store.runPage({
        before: cursor,
        limit: ask,
        parent,
        since: wanted.since,
        until: wanted.until,
        recent: wanted.recent,
        ended: request.ended,
      })
    const out: RunSummary[] = []
    let cursor = before
    let scanned = 0
    let exhausted = false
    while (out.length < limit && scanned < this.#scanCap) {
      const ask = wanted.summariesNeeded ? Math.min(this.#batch, this.#scanCap - scanned) : limit - out.length
      const rows = read(cursor, ask)
      const built = request.summaries.build(rows)
      const kids = parent === null ? this.#matchingChildren(rows, wanted, request) : new Set<string>()
      for (const row of rows) {
        scanned += 1
        cursor = row.runId
        const run = built.get(row.runId)
        // Without filters past the range, every row the store gave shows (a top-level one launched before the
        // range is there for a child launched in it).
        if (run && (!wanted.summariesNeeded || wanted.matches(run) || kids.has(row.runId))) {
          out.push(run)
          if (out.length === limit) break
        }
      }
      if (rows.length < ask) {
        // The store has nothing after these rows.
        exhausted = rows.length === 0 || cursor === rows.at(-1)!.runId
        break
      }
    }
    const more = !exhausted && cursor !== null && read(cursor, 1).length > 0
    return { runs: out, next: more ? cursor : null }
  }

  /** The ids of those of `rows` with a child that matches `wanted` (none to check without filters). The store
   *  leaves out the children the launch range, `recent` or an open-only status filter can't match. */
  #matchingChildren(rows: RunRow[], wanted: RunFilter, request: ListRead): Set<string> {
    if (rows.length === 0 || !wanted.summariesNeeded) return new Set()
    const parentOf = new Map<string, string>()
    for (const [parentId, kids] of this.#store.childRuns(rows.map((r) => r.runId))) {
      for (const kid of kids) parentOf.set(kid, parentId)
    }
    const kids = this.#store.runsAmong([...parentOf.keys()], {
      since: wanted.since,
      until: wanted.until,
      recent: wanted.recent,
      ended: request.ended,
      openOnly: wanted.openOnly,
    })
    const built = request.summaries.build(kids)
    const out = new Set<string>()
    for (const kid of kids) {
      const run = built.get(kid.runId)
      if (run && wanted.matches(run)) out.add(parentOf.get(kid.runId)!)
    }
    return out
  }
}
