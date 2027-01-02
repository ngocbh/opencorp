/** One live chat session: a serial queue that drives the session's yian run one worker job per run call, the way
 *  `yian chat` does (deliver, then `advance`, again while the run waits), its worker process kept between calls. */
import fs from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { ComposedFlow } from "@ngocbh/yian"
import { type Scheduler, SLEEP_CHUNK_MS } from "@ngocbh/yian/platform"
import {
  backgroundCalls,
  inspectRun,
  iterRunRecords,
  iterRunRecordsBackwards,
  type LiveViewCall,
  pendingCalls,
  type RunInspection,
  RunLogLineTooLongError,
  type Message as RunMessage,
  staticPathOf,
  type TakeInbox,
  takeInboxes,
} from "@ngocbh/yian/run"
import {
  CompanyDefaults, type Message, now, OFFICE, type RemoveRuleRequest, type RuleFileError, WorkItem,
} from "@opencorp/protocol"
import type { z } from "zod"
import type { CompanyGit } from "../../company/git.ts"
import type { Rule, StepCall } from "../../company/rules.ts"
import { loadRepo } from "../../company/loader.ts"
import type { Bus } from "../../runtime/bus.ts"
import type { LiveRelay } from "./live.ts"
import { oneLine } from "../../util/lines.ts"
import { redact } from "../../util/redact.ts"
import { fallBack, mayAnswer, STARTER_TURN } from "../../runtime/questions/addressee.ts"
import {
  type Answers,
  isAskQuestionCall,
  makeAskUser,
  type OnQuestion,
} from "../../runtime/questions/ask.ts"
import { approvalResult, readAnswer } from "../../runtime/questions/approval.ts"
import type { CheckRunner } from "../../runtime/permissions/classifier.ts"
import { changesGithub, chatRefusal, type ChatRefusal } from "../../runtime/permissions/gate.ts"
import { formatAnswer, MAX_ANSWER_BYTES } from "../../runtime/questions/format.ts"
import type { RunIndexer } from "../../runtime/runs/indexer.ts"
import { endedScopes, growsFlowCall, inScopes, OpenNodes } from "../../runtime/runs/nodes.ts"
import { LINE_CAP, refresh } from "../../runtime/runs/reader.ts"
import {
  COULDNT_RESUME,
  COULDNT_START,
  ENDED_OVER_CAP,
  ENDED_REFUSED,
  flowLabel,
  OFFICE as OFFICE_DRIVER,
  OFFICE_CRASHED,
  REBIND_REFUSED,
  STOPPED,
  WORKER_REPLACED,
  WORKER_STOPPED,
} from "../../runtime/runs/outcomes.ts"
import type { LiveRun } from "../../runtime/runs/records.ts"
import type { HostAnswer, HostWait } from "../../runtime/sandbox/proxy.ts"
import { type AnswerKind, approverOf } from "../../runtime/sessions/harness.ts"
import { type AtHead, checkPeople, peopleAt } from "../../runtime/sessions/people.ts"
import {
  InvalidTransition,
  NotAddressed,
  LIVE,
  newId,
  type QuestionRecord,
  type RunRow,
  type SessionRecord,
  type Store,
  StoreUnwritable,
  type WorkItemRecord,
} from "../../runtime/store/store.ts"
import type { Env } from "../../util/env.ts"
import type { OfficePaths } from "../../util/home.ts"
import { shownMessage, stoppedCalls } from "../../runtime/worker/background_notes.ts"
import { type Frame, FrameTooLarge, MAX_FRAME } from "../../runtime/worker/channel.ts"
import {
  byPerson,
  type Delivery,
  type DeliveryBy,
  type Job,
  MESSAGE_MOVED,
  type Seed,
  SEED_GIVEN,
  STOP_REASON,
} from "../../runtime/worker/job.ts"
import {
  type AskRequest,
  BaseHandlers,
  type CallSignals,
  errnoFields,
  errorKind,
  errorName,
  type OfficeTool,
  SIGN_IN_UNUSABLE,
  type WorkerHandlers,
  type OfficeGatedCall,
} from "../../runtime/worker/rpc.ts"
import { RunMedia, type Stored } from "../../runtime/worker/media.ts"
import { RegistryClosed, type Worker, workerEnv } from "../../runtime/worker/spawn.ts"
import type { MemoryWrites } from "../../runtime/worker/memory_host.ts"
import { dueSends, needsCancel } from "../../runtime/worker/unread_sends.ts"
import {
  BadConnectionName,
  type CapPrices,
  ConnectionGone,
  type Connections,
  configHash,
  runRecord,
  runsOnSubscription,
  runSecrets,
  storeSecrets,
} from "../../models/connections.ts"
import { type CallUsage, type ChargedCall, callUsd, costCap } from "../../models/cost.ts"
import type { Hooks } from "../../runtime/sessions/hooks.ts"
import { capPolicy, capPolicyAt, capRoot, capRootId } from "../../runtime/sessions/cap.ts"
import { type LlmConfig, type Provider, ProviderError } from "../../models/provider.ts"
import { mentionsReasoning, summaryOf, withoutSummary } from "../../models/summaries.ts"
import type { SummaryProbe } from "../../models/check.ts"
import type { ModelChoice } from "../../company/flow_shape.ts"
import { chatJob, perTurnModel, type RunSpec, runCodeRoot } from "./run_spec.ts"
import type { ClosedShell } from "./terminal.ts"
import { ChatApprovals } from "./approvals.ts"
import { releasedIn, takenIn } from "./gate.ts"
import { changeLine, ownerWords } from "./owner_words.ts"
import { HostCards } from "./host_cards.ts"
import type { Mode, Rule as PolicyRule, Where } from "../../runtime/permissions/policy.ts"
import { HarnessError, notWaiting, runState, SETTLED, writeState } from "../../runtime/sessions/state.ts"
import type { Image } from "../../runtime/sessions/attachments.ts"
import { imageRefusal, imagesLabel, writtenText } from "./images.ts"
import {
  CAP_HELD,
  capHeldKey,
  conversationOf,
  heldId,
  heldMessage,
  isHeldId,
  leftIn,
  type LiveCalls,
  messageId,
  sendUnder,
  startNamesProvider,
  sentUnread,
  type Transcript,
  turnOpen,
  userMessage,
  withdrawnSends,
} from "./transcript.ts"
import {
  apart,
  type Crashes,
  type Held,
  HeldDamaged,
  type HeldSeed,
  type HeldSend,
  type Move,
  nothingHeld,
  readHeld,
  readMoves,
  readNotesHeld,
  readTakenBack,
  readUntoldEsc,
  sameMove,
  setHeldAside,
  type UntoldEsc,
  withCut,
  writeHeld,
  writeMoves,
  writeNotesHeld,
  writeTakenBack,
} from "./moves.ts"
import { actionOnly, type ChatFlow, MAIN_CHAT, modelAction } from "../../company/chat_flow.ts"
import { askKey } from "./starter_asks.ts"
import { judgeQueued } from "./sop_start.ts"
import { type SlotAsk, type SopSlots, takesSlot } from "./sop_slots.ts"
import { cutResult, outputText, threadResult } from "./sop_end.ts"
import { sentValue } from "./sop_inputs.ts"

/** What every actor of an office shares. */
export interface ActorContext {
  readonly store: Store
  readonly git: CompanyGit
  /** The company at HEAD (the office's snapshots), whose CEO has the employee's approver's authority now. */
  readonly snapshots: AtHead
  readonly paths: OfficePaths
  readonly bus: Pick<Bus, "publishLive">
  readonly connections: Connections
  /** The check made once per model before a run first asks it for a reasoning summary; none checks nothing. */
  readonly summaries?: Pick<SummaryProbe, "probe">
  readonly workers: {
    spawn(
      job: Job,
      sessionDir: string,
      handlers: WorkerHandlers<ActorWorker>,
      options: { env: Record<string, string> },
    ): Promise<ActorWorker>
    /** Runs `job` with `handlers` in the session's parked `worker`; false when it is gone. */
    next(worker: ActorWorker, job: Job, handlers: WorkerHandlers<ActorWorker>): Promise<boolean>
    /** Counts `worker` as parked; `release` must end it when the office keeps too many. */
    park(worker: ActorWorker, release: () => void): void
    /** No longer counts `worker` as parked. */
    unpark(worker: ActorWorker): void
    /** Stops the worker of session `sessionId` (a check's job's, here), waiting up to `ms`. */
    close(sessionId: string, ms?: number): Promise<number | null>
    /** Whether the office is stopping, so none starts. */
    readonly closed: boolean
  }
  /** How long, in ms, Auto's check may take before it asks (default `CHECK_TIMEOUT_MS`). */
  readonly checkTimeoutMs?: number
  /** Runs Auto's check in place of a `classify` worker job: for tests. */
  readonly runCheck?: CheckRunner
  /** The company's asset secret values, which no model may read (the monitor's); none when absent. */
  readonly secretValues?: () => Promise<string[]>
  /** How long, in ms, a worker stays parked after a run call that left its run waiting; 0 keeps none (default
   *  `KEEP_MS`). */
  readonly keepMs?: number
  /** How often, in ms, a parked worker's connection, or a paused session's, is read again (default `CHECK_MS`). */
  readonly checkMs?: number
  /** How many bytes of deliveries, as JSON, a worker's start frame carries (default `START_BYTES`). */
  readonly startBytes?: number
  readonly hooks: Hooks
  readonly answers: Answers
  readonly transcript: Pick<
    Transcript,
    | "forget" | "unread" | "sentMessage" | "heldBefore" | "send" | "sends" | "withdrawn" | "keyed" | "shown" | "takes" | "messages"
    | "unsent" | "waiting" | "copies" | "hasRead"
  >
  /** The office's live relay, fed each worker's live frames; the actor's `calls` reads it. */
  readonly live: Pick<LiveRelay, "frame" | "detach" | "calls" | "forget" | "unreadShown">
  /** The run spec of `session` (Python's restorers); may throw a `HarnessError`. */
  spec(session: SessionRecord): RunSpec | Promise<RunSpec>
  /** The loaded flow of SOP thread `session`'s SOP at its commit; may throw a `HarnessError`. */
  sopFlow(session: SessionRecord): Promise<ComposedFlow>
  /** The tools the steps of chat `session`'s own flow call, at its commit; null when they can't be read. */
  chatCalls(session: SessionRecord): Promise<readonly StepCall[] | null>
  /** The clock and sleeps of the wake-at timer (yian's `Scheduler`; `realScheduler` in the office). */
  readonly scheduler: Scheduler
  /** The office's environment its workers start from, for a worker's env (`workerEnv`): the chat harness passes its
   *  registry's. */
  readonly environ: Env
  /** The office's run index, brought up to date before an ended run is reported; the chat harness passes
   *  `office.runIndex`. */
  readonly runIndex?: Pick<RunIndexer, "update">
  /** Called when run `runId`'s status, nodes or end may have changed; the office coalesces the calls and publishes
   *  run.updated. The chat harness passes `office.runChanged`. */
  readonly runChanged?: (runId: string) => void
  /** Called when session `sessionId`'s charge found its cap tree at its cap: the chat harness stops the tree's other
   *  live threads at it too (their actors' `checkCap`). */
  readonly capReached?: (sessionId: string) => void
  /** The office's slots: an SOP thread's run call that may advance its run takes one first. None holds no run call
   *  back. */
  readonly slots?: SopSlots
  /** Gets log lines; never an error's message. */
  log(line: string): void
}

/** The tool groups whose calls Esc never answers early: the workspace and the terminal stop their own, and the
 *  harnesses' (`codex`, `claude`) hear Esc through their call's interrupt and reply with what the harness did. */
const SELF_STOPPING: ReadonlySet<string> = new Set(["workspace", "terminal", "codex", "claude"])

/** The fresh-run note of a chat whose run can't move to connection `name`, which holds another kind of login now:
 *  another provider, or another way to sign in. */
export function reboundNote(name: string): string {
  return (
    `This chat continues on a fresh run because connection '${name}' holds another kind of login now (another ` +
    "provider, or another way to sign in)."
  )
}

/** The note of a chat whose run moved to the login connection `name` holds now, saved again in its place. */
export function reloginNote(name: string): string {
  return `The login behind connection '${name}' changed; this chat goes on with the new one.`
}

/** Connection `name`'s configured model; null without one, or if it can't be read. */
export async function ownModel(connections: Connections, name: string): Promise<string | null> {
  try {
    return (await connections.get(name)).model
  } catch (error) {
    // Resolving it at the spawn reports the error.
    if (error instanceof ProviderError || error instanceof BadConnectionName) return null
    throw error
  }
}

/** How a note names connection `name` on `model` (null: its own): `name/model`, or `name` alone. */
export async function named(connections: Connections, name: string, model: string | null): Promise<string> {
  const shown = model || (await ownModel(connections, name))
  return shown ? `${name}/${shown}` : name
}

/** How the work item that asks to raise a session's cost cap is titled. */
const CAP_TITLE = "Raise the cost cap"

/** What the actor uses of a worker; `Worker` fits. */
export type ActorWorker = Pick<
  Worker,
  "job" | "pid" | "deliver" | "stop" | "follow" | "closeChannel" | "wait" | "holdNotes" | "signers"
>

/** How long, in ms, a session's worker stays parked between run calls before it is closed (2 hours): a message
 *  within it replays nothing. */
export const KEEP_MS = 2 * 60 * 60_000

/** How many bytes of deliveries, as JSON, a worker's start frame carries: half the frame limit, the other half left
 *  for the rest of the job. Messages with images run to 27 MiB each, so the ones that wait for a spawn can't all go
 *  in its start frame; the rest go as deliver frames once the worker is live. */
export const START_BYTES = MAX_FRAME / 2

/** How often, in ms, a parked worker's connection is read again: once it is removed, re-keyed or edited, even from
 *  outside the office (`opencorp onboard`), the worker is closed, so its old key doesn't stay in a live process. */
export const CHECK_MS = 2000

/** What a failed reply's notice adds when its provider refused the reasoning summary it asked for. */
export const NO_SUMMARIES = "Its model doesn't give reasoning summaries, so the office no longer asks it for one."

/** How long, in milliseconds, a run's end report waits for the run index; bounded, so a stuck index thread can't
 *  stall the report. */
export const INDEX_WAIT_MS = 3000

/** How many characters of why a run failed a notice or a reason keeps. */
const WHY_CHARS = 500

/** How many characters of why a connection can't be used a log line keeps: yian's reasons list every issue it
 *  found, with no bound of their own. */
const REASON_CAP = 500

/** yian's failure codes for a connection whose key or sign-in the provider refuses, or yian can't read. */
const AUTH_FAILURES: ReadonlySet<unknown> = new Set(["provider.auth", "provider.auth_storage"])

/** A fresh run that replaces the current one: the office end reason written on the old run (none when yian ended
 *  it), the result frame `runFinished` gets for it (key redacted), if any, whether the old run is lost (its log
 *  gone or refused by yian), so the fresh run takes no history and the session is told so, and whether the cost cap
 *  holds it back, so the session fails if it can't start after a raise. */
interface Fresh {
  why: string | null
  finished: Frame | null
  lost?: boolean
  held?: boolean
}

/** A finished session's end, as `#finish` stores it: the session's final status, the work item it marks done (if
 *  any), the office end reason of run `runId` (null when yian ended the run), the result frame `runFinished` gets,
 *  an SOP thread's result (null for any other session), and what an ask thread's end does to its question (null for
 *  any other session). */
interface End {
  final: SessionRecord["status"]
  workItem: string | null
  why: string | null
  runId: string | null
  frame: Frame | null
  result: string | null
  ask: AskEnd | null
}

/** What an ask thread's end does to the question it answers: answers it with `answer`, as the thread; or hands it to
 *  `person`, the thread's person, with `note` saying why. */
type AskEnd =
  | { readonly question: string; readonly answer: string }
  | { readonly question: string; readonly person: string; readonly note: string }

/** The note an ask thread's question comes back to its person with when the thread, employee `handle`'s, ended
 *  unanswered, `how` saying how it ended. */
export function unanswered(handle: string, how: string): string {
  return `@${handle}'s ask thread ended without an answer. ${how}`
}

/** Settles the questions answered on run `runId`'s calls, but those in `given`, once the run is over and no worker can
 *  take them: `consumed` when its log `log`, read only when there are any, says the run took the answer (the office
 *  died before its reply), else `stale`, the answer dropped. A failure is logged by its type through `say`. */
export function settleAnswers(
  store: Store,
  runId: string,
  log: string,
  say: (line: string) => void,
  given: ReadonlySet<string | null> = new Set(),
): void {
  const left = store.listQuestions({ runId, status: "answered" }).filter((q) => q.call_id !== null && !given.has(q.id))
  if (left.length === 0) return
  const taken = takenIn(log, left.map((q) => q.call_id!))
  for (const q of left) {
    try {
      if (taken.includes(q.call_id!)) store.setQuestionStatus(q.id, "consumed")
      else store.loseAnswer(q.id)
    } catch (error) {
      // Consumed or closed meanwhile: it is no longer answered either way.
      if (!(error instanceof InvalidTransition)) say(`an ended run's answer can't be settled (${errorName(error)})`)
    }
  }
}

/** The result of an SOP thread whose run succeeded while the office was stopped, when the output it recorded can't be
 *  read back (`#finishedResult`), and `why`. */
export function unreadOutput(why: string): string {
  return `It succeeded, but its output couldn't be read from its run log (${why}).`
}

/** Why the people's messages `session`'s last run never read, and those that waited for a held fresh run (`held`), were
 *  never sent (`unsent`): its chat ended over its cost cap or while the rules refused its flow, or, when the end isn't
 *  recorded so, ended with messages still recorded or before its fresh run could start; else null, a live chat's or one
 *  that ended another way. */
export function notSentWhy(
  store: Pick<Store, "getRun">,
  session: SessionRecord | undefined,
  held: Held,
): string | null {
  const runId = session?.run_ids.at(-1)
  if (session === undefined || runId === undefined || LIVE.includes(session.status)) return null
  const end = store.getRun(runId)?.endReason
  if (end === ENDED_REFUSED) return "the chat ended while a rule refused its flow"
  if (held.ended || end === ENDED_OVER_CAP) return "the chat ended over its cost cap"
  // The record couldn't be written at the end, or the fresh run couldn't start.
  return held.sends.length + held.left.length > 0 || end === COULDNT_START ? "the chat ended first" : null
}

/** `runIds`, a session's runs, without the fresh run that never got what it was to carry (`Held.seed`) and any before
 *  it that didn't either: the run it is `from` holds that. */
function carried(runIds: string[], { seed }: Held): string[] {
  if (seed === null) return runIds
  const [from, last] = [runIds.indexOf(seed.from), runIds.indexOf(seed.run_id)]
  return runIds.filter((_, n) => n <= from || n > last)
}

/** The runs whose logs, in the folder `runs`, the transcript of `session` shows: all of them, or, once it ended, those
 *  `carried`, but for the newest that never started, since what the run before them never read waits there. */
export function shownRuns(
  store: Pick<Store, "runStarted">,
  runs: string,
  session: SessionRecord,
  held: Held,
): string[] {
  const shown = LIVE.includes(session.status) ? session.run_ids : carried(session.run_ids, held)
  const last = shown.findLastIndex((id) => fs.existsSync(path.join(runs, id, "log.jsonl")) || store.runStarted(id))
  return last < 0 ? shown : shown.slice(0, last + 1)
}

/** The result of an SOP thread whose start failed with `error`: why, as its refusal says it (the folder gone or
 *  unsafe), else by its type. */
function cantStart(error: unknown): string {
  return `Failed: it couldn't start (${error instanceof HarnessError ? error.message : errorKind(error)}).`
}

/** The codes of a refused rebind that a chat's run can't get past by itself when no agent is at work: one that starts
 *  now or may later asks for another provider than the new login's, as the reply to a queued message does by its
 *  pick, or has settings for that provider which the login doesn't take. */
const FLOW_REFUSES: readonly string[] = ["rebind.provider", "rebind.block"]

/** The most fresh runs in a row a chat goes to because its connection holds another kind of login (`#freshLogin`). */
const MAX_FRESH_LOGINS = 3

/** The SOP threads whose results a failed reply's fresh run leaves out, by name, and whether no person's message is left
 *  out with them (`alone`): `left_out_results` of the worker's result (`readSeed`). */
interface LeftOutResults {
  readonly threads: readonly string[]
  readonly alone: boolean
}

/** What the chat says of the results of SOP `threads` left out: alone, or after what else was (`alone` false). */
function saidOfResults({ threads, alone }: LeftOutResults): string {
  const names = threads.map((name) => `'${oneLine(name, 80)}'`).join(", ")
  const [results, were, they] =
    threads.length > 1
      ? [`the results of SOP threads ${names}`, "were", "they ended, and you can read the results on the threads"]
      : [`the result of SOP thread ${names}`, "was", "it ended, and you can read the result on the thread"]
  return `${alone ? `${results} ${were} left out` : `so ${were} ${results}`}: your employee reads only that ${they}.`
}

/** `text` with its first letter a capital. */
function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

/** Why a run ended that only couldn't go on: nothing went wrong with the message its reply was answering. */
const RETRIED: readonly string[] = [COULDNT_RESUME, REBIND_REFUSED]

/** What the session is told when a reply's run log went from under it. */
const LOST_REPLY = "The reply failed (its run log is gone or can't be read). Send your message again."

/** How many crashes of the office in a row, each cutting the run off at the same steps with nothing more finished, it
 *  takes until nothing of it is resumed by itself. One more for an SOP or ask thread, which then fails. A crash that
 *  cut a chat's reply off counts for no thread (`ChatHarness.restore`): the chat rests first, the thread goes on. */
const MAX_CRASHES = { chat: 2, thread: 3 } as const

/** The log length before the office sends Esc. A missing or unreadable log mustn't prevent a stop. */
function beforeEsc(log: string): number | undefined {
  try {
    return fs.statSync(log, { throwIfNoEntry: false })?.size
  } catch {
    return undefined
  }
}

/** Which steer inboxes logged this person's stop after the press. On a thread each inbox counts
 *  separately. A chat needs the stop of the reply itself, not just a stop waiting for an agent. */
function loggedStops(log: string, after: number, person: string | null, thread: boolean): Set<string> {
  const stopped = new Set<string>()
  if (person === null) return stopped
  try {
    for (const entry of iterRunRecordsBackwards(log, { maxLineBytes: LINE_CAP })) {
      if (entry.offset < after) break
      if (entry.kind !== "interrupted") continue
      const stop = entry.envelope.record as {
        inbox: string
        nodes: readonly string[]
        by: { kind: string; name: string } | null
      }
      if (stop.by?.kind === "user" && stop.by.name === person && (thread || stop.nodes.length > 0)) stopped.add(stop.inbox)
    }
  } catch {}
  return stopped
}

/** A turn waiting beside another step when the office stopped. Only a run at rest lists its waits in
 *  the inspection. A worker resuming the other step won't announce the existing wait again. */
function waitingTurn(log: string, chat: ChatFlow, inspection: RunInspection): Wait[] | null {
  if (inspection.inFlight.length === 0 || chat.turnWorks(inspection.inFlight)) return null
  if (inspection.unread.some(({ inbox }) => inbox === chat.inbox || inbox === chat.queue)) return null
  const kinds = ["node_waiting", "node_woken", "node_succeeded"]
  try {
    for (const entry of iterRunRecordsBackwards(log, { kinds, maxLineBytes: LINE_CAP })) {
      const node = entry.nodeId
      if (!node || !chat.isTurn(node)) continue
      if (entry.kind !== "node_waiting") return null
      const { callIds } = entry.envelope.record as { callIds: readonly string[] }
      return callIds.map((call_id) => ({ node, call_id, tool: "take", inbox: null, deadline: null, settled: false }))
    }
  } catch {}
  return null
}

/** The kinds of step that finish a call: a model's reply or a tool's result. */
const FINISHED_STEPS: ReadonlySet<unknown> = new Set(["model_call", "tool_result"])

/** How many calls and nodes of the run the log at `log` shows finished (`FINISHED_STEPS`, and nodes that succeeded);
 *  those it reads up to a line it can't read, if one comes first. */
function finishedSteps(log: string): number {
  let count = 0
  const kinds = ["node_step", "node_succeeded"]
  let from = {}
  for (;;) {
    try {
      for (const entry of iterRunRecords(log, { ...from, kinds, maxLineBytes: LINE_CAP })) {
        const { step } = entry.envelope.record as { step?: { kind?: unknown } }
        if (entry.kind === "node_succeeded" || FINISHED_STEPS.has(step?.kind)) count++
      }
      return count
    } catch (error) {
      if (!(error instanceof RunLogLineTooLongError) || error.seq === null || error.runId === null) return count
      // So long a step is a call's output.
      if (error.kind === "node_step") count++
      from = { afterOffset: error.end, afterSeq: error.seq, runId: error.runId }
    }
  }
}

/** The note of a chat that rests since the office went down with its reply too often (`MAX_CRASHES`). */
export const CRASHED_NOTE =
  "The office went down as it resumed this reply. Your message is kept: send any message, such as \"go on\", to try " +
  "again."

/** What a pause's note begins with, which tells it from any other (`isPauseNote`): its chat or SOP thread goes on once
 *  what it waits for is back, or its thread can't. */
const PAUSE_NOTE = {
  chat: "This chat waits: ",
  thread: "This thread waits: ",
  stuck: "This thread can't go on: ",
} as const

function isPauseNote(note: string | null | undefined): boolean {
  return note === CRASHED_NOTE || Object.values(PAUSE_NOTE).some((start) => note?.startsWith(start))
}

/** The note of a chat whose reply needs connection `name`, which the office doesn't have. Its next message runs on
 *  `next`: null when its flow takes no other connection. */
export function goneNote(name: string, next: string | null): string {
  const why = `connection '${name}', which isn't on this office. Adding it again`
  return next === null
    ? `${PAUSE_NOTE.chat}its flow runs only on ${why} lets the chat go on.`
    : `${PAUSE_NOTE.chat}its reply needs ${why} finishes the reply; Esc ends it, and your next message runs on ${next}.`
}

/** The note of a chat whose reply can't move to the login connection `name` holds now. */
export function stuckNote(name: string): string {
  const why = `its reply can't move to the login connection '${name}' holds now`
  return `${PAUSE_NOTE.chat}${why}. Esc ends the reply, and your next message runs on that login.`
}

/** The note of a chat whose flow writes `provider` itself for an agent on connection `name`, which was `removed` or is
 *  another provider's. With `picks`, a `/model` pick may move that agent. With `only`, it asks for the provider's
 *  default login, and may use none but the chat's own, `name`. A `name` of `env:` alone says that the provider has no
 *  default login; a reply asks for a key from the environment then too, or when the flow names one itself, and Yian
 *  doesn't say which. */
export function providerNote(name: string, provider: string, { picks = false, removed = false, only = false } = {}) {
  const now = removed ? "isn't on this office" : "is another provider's"
  const pick = `You can also try another ${provider} connection with /model: that ends the reply, so send a new message`
  const own = [
    `it may use only this chat's own connection, '${name}'`,
    `The chat goes on once '${name}' is the default login for ${provider}.`,
  ]
  const [why, ...helps] = only ? own : name.startsWith("env:")
    ? [
        "this office has no login it can use",
        name === "env:"
          ? `The chat goes on once there is a default login for ${provider}.`
          : `A default login for ${provider} helps, unless the flow asks for a key from the environment: ` +
            "no run gets one.",
      ]
    : [
        `connection '${name}' ${now}`,
        `The chat goes on once '${name}' is a login for ${provider}.`,
        ...(picks ? [`${pick} after it.`] : []),
      ]
  const change = "To use another provider, change `provider:` in the flow and start a new chat."
  return [`${PAUSE_NOTE.chat}an agent of its flow runs only on ${provider}, and ${why}.`, ...helps, change].join(" ")
}

/** What a chat that failed says once its flow `flow` doesn't load, after yian's words for why: a new chat fails too. */
function unloadedHint(flow: string): string {
  return `Its flow ${path.normalize(flow)} doesn't load: \`opencorp doctor\` says why. Start a new chat once it does.`
}

/** What a chat on connection `own` that failed says when its flow names connection `name` for an agent, which no run of
 *  it may use (`#foreign`), after yian's words for why; `here` is whether the office has that connection. */
function foreignHint(name: string, own: string, here: boolean): string {
  const change = "take that agent's `connection:` out of the flow and start a new chat."
  if (name.startsWith("env:")) return `No run gets a key from the environment: ${change}`
  if (here) return `This chat runs on '${own}': start a new chat on '${name}', or ${change}`
  return `This chat runs on '${own}', and the office has no '${name}': add it and start a new chat on it, or ${change}`
}

/** The note of an SOP thread, or an ask thread (`ask`), whose connection `name` was `removed`, or holds another login
 *  than its run started on. */
export function threadStuckNote(name: string, removed: boolean, ask = false): string {
  const why = `connection '${name}' ${removed ? "was removed" : "holds another login now"}`
  const next = ask ? "its question comes to you" : "start it again"
  return `${PAUSE_NOTE.stuck}${why}, and a thread can't move to another login. Stop it, and ${next}.`
}

/** The note of a chat, or an SOP thread (`thread`), whose connection, or every one of the office's, can't be used. */
export function unusableNote(thread = false): string {
  const why = "its model connection can't be used now (`opencorp doctor` says why)"
  return `${PAUSE_NOTE[thread ? "thread" : "chat"]}${why}. It goes on by itself once it can.`
}

/** The note of a chat, or an SOP thread (`thread`), whose memory input `memory` has no login to embed with, its
 *  provider's default connection `connection`. */
export function memoryNote(memory: string, connection: string, thread = false): string {
  const why = `its memory '${memory}' has no login to embed with (connection '${connection}')`
  return `${PAUSE_NOTE[thread ? "thread" : "chat"]}${why}. It goes on by itself once the office's owner restores it.`
}

/** How long, in ms, a run whose worker found the office's connections busy waits before it is tried again. */
const STORE_RETRY_MS = 1000

/** How many times such a run is tried again before the session pauses. */
const STORE_RETRIES = 2

/** How often, in ms, a session paused on connections that couldn't be read is tried again though they read the same:
 *  they may have been busy, and free again. */
export const REREAD_MS = 60_000

/** The run statuses that end a run, whose report waits for the run index. */
const ENDING: readonly string[] = ["succeeded", "failed", "cancelled"]

/** The first wait before a state or end write that failed is tried again, in ms; each wait after doubles, up to
 *  `SETTLE_RETRY_MAX_MS`. */
const SETTLE_RETRY_MS = 1000
const SETTLE_RETRY_MAX_MS = 60_000

/** The worker events that say its run started or runs again. */
const STARTS: readonly string[] = ["RunStarted", "RunResumed", "NodeStarted", "NodeWoken"]

/** What an office tool call answers when Esc, End, the worker's exit or the office stop cuts it before it returns. */
export const INTERRUPTED_CALL = "interrupted; outcome unknown"

/** What a message became: the turn the run waits for, an answer to the model's open question, a steer of the running
 *  reply, or queued for a later turn. */
export type MessageReply = "turn" | "answer" | "steer" | "queued"

/** A call a waiting run waits on, as a `result` frame lists it. */
export interface Wait {
  node: string
  call_id: string
  tool: string
  /** The inbox a take reads, or the inboxes a take of several reads; null for any other call. */
  inbox: TakeInbox | null
  deadline: string | null
  settled: boolean
  /** A call the office's gate held: it waits on its card, or on Auto's check. */
  held?: boolean
}

/** What the session's pinned commit, and its cap tree's root's, say about it, which never changes. */
interface Pins {
  /** The company's defaults at the cap tree's root's commit: the cap of a root with none of its own. */
  defaults: z.output<typeof CompanyDefaults>
  ceo: string | null
  /** Who raises the cap tree's cost cap: the manager of the root's person, else the CEO, at the root's commit. */
  manager: string | null
}

/** A delivery the actor sent or will send, and the caller waiting for its answer. */
class Pending {
  /** What the run is given; a message that waits for a held fresh run gets the form its record keeps (`#hold`). */
  delivery: Delivery
  /** What the caller gets once the run acknowledges the delivery. */
  readonly acked: unknown
  /** The worker's reply, recorded when its frame arrives. */
  reply: Frame | null = null
  /** Whether the reply came after its worker's `result`. */
  late = false
  /** Whether the caller has its answer. */
  done = false
  /** Whether a held fresh run's message was answered `queued` before any run took it: it is still carried, and
   *  recorded (`#hold`) until a run has it. */
  early = false
  /** Whether a running worker took it, rather than a job's deliveries: a call it names may not be pending yet. */
  live = false
  /** The question a `complete` answers, marked consumed once the run takes it. */
  readonly questionId: string | null
  /** The `send` a message's `complete` falls back on when its call settled first. */
  readonly fallback: Delivery | null
  /** For a person's `/model` action, the run it tells and the session's connection and model it tells it (null: the
   *  connection's own); else null. */
  readonly told: Told | null
  /** When a message the cap's cut took back was sent (`#takenBack`); null for any other delivery, sent as it is made. */
  readonly sentAt: string | null
  /** Whether it sends on a message the run had, taken back to move it between inbox and queue (`#finishMove`). */
  readonly moves: boolean
  /** Settles with the caller's answer: `acked`, or the `HarnessError` the delivery is refused with. */
  readonly answer: Promise<unknown>
  #resolve!: (value: unknown) => void
  #reject!: (error: unknown) => void

  constructor(
    delivery: Delivery,
    acked: unknown = undefined,
    {
      questionId = null,
      fallback = null,
      told = null,
      sentAt = null,
      moves = false,
    }: {
      questionId?: string | null
      fallback?: Delivery | null
      told?: Told | null
      sentAt?: string | null
      moves?: boolean
    } = {},
  ) {
    this.delivery = delivery
    this.acked = acked
    this.questionId = questionId
    this.fallback = fallback
    this.told = told
    this.sentAt = sentAt
    this.moves = moves
    this.answer = new Promise((resolve, reject) => {
      this.#resolve = resolve
      this.#reject = reject
    })
    // Marked handled: an internal delivery has no caller to read its refusal.
    this.answer.catch(() => {})
  }

  resolve(value: unknown): void {
    if (this.done) return
    this.done = true
    this.#resolve(value)
  }

  reject(error: unknown): void {
    if (this.done) return
    this.done = true
    this.#reject(error)
  }
}

/** The id of the connection a `ModelCallFinished` names (`{name, id}`); null when it names none. */
function calledId(connection: unknown): string | null {
  if (typeof connection !== "object" || connection === null) return null
  const { id } = connection as { id?: unknown }
  return typeof id === "string" && id !== "" ? id : null
}

/** What a person's `/model` action tells run `runId`: the session's connection, and its model (null: the connection's
 *  own), whose connection's id is `id`, and the `configHash` of the config it names (null: not kept). */
type Told = { runId: string; connection: string; model: string | null; id: string | null; hash: string | null }

/** One worker: the deliveries it was given, and what its run call has shown so far. */
class WorkerRun {
  /** The run it runs. */
  readonly runId: string
  /** Its job's kind. */
  readonly kind: "chat" | "advance"
  worker: ActorWorker | null = null
  /** The provider it was spawned with, whose key no hook or reason may show. */
  provider: Provider | null = null
  /** The connection and model that resolved to `provider`; null for the connection's own config, on which the run
   *  takes another model of the connection as a person's `/model` action (`#modelChoice`). */
  ranOn: { name: string; model: string | null } | null = null
  /** What its model calls count at toward the cost cap, by the id of the connection each ran on, read once per
   *  connection (`#callPricing`): its start connection's as it was spawned (`#pricing`). */
  readonly prices = new Map<string, CapPrices>()
  /** Whether the cost cap stopped it (a thread's run, or any run while its session ends). */
  capStopped = false
  /** Its job's deliveries, then each one sent to it. */
  readonly given: Pending[]
  /** Its `result` or `error` frame, recorded when it arrives. */
  outcome: Frame | null = null
  /** Whether its run call has sent any node event. */
  nodeEvent = false
  /** The leaf nodes that run now. */
  readonly inFlight = new Set<string>()
  /** The nodes that wait, with the calls each waits on. */
  readonly waiting = new Map<string, string[]>()
  /** The agent of each flow call whose flow still runs, by call id: from the agent's `NodeExpanded` naming the call
   *  until a failure inside the call, an interrupt of the agent or the agent's own end ends it. */
  readonly flowCalls = new Map<string, string>()
  /** Whether a message was given to it since a turn node last started waiting: the take will read it. */
  turnPending: boolean
  /** The deadline the wake-at timer spawned it for, if it did. */
  wakeAt: string | null = null
  /** The seed its `chat` job starts from, which a retry of the job reuses. */
  seed: Seed | null = null
  /** Whether it is still to get some of what it carries from the run it replaces (`seed`). */
  unseeded = false
  /** Whether its worker exited (its handler ran), maybe before the actor's exit job did. */
  exited = false
  /** Whether its worker parked after its run call (its handler ran), maybe before the actor's park job did. */
  parked = false

  /** A `kind` worker of run `runId` given `given`, over a run that waits at `waits`; `sent` says a message reached
   *  the run since its turn last waited. */
  constructor(runId: string, kind: "chat" | "advance", given: Pending[], waits: readonly Wait[], sent: boolean) {
    this.runId = runId
    this.kind = kind
    this.given = given
    for (const wait of waits) this.waiting.set(wait.node, [...(this.waiting.get(wait.node) ?? []), wait.call_id])
    this.turnPending = sent || given.some((p) => p.delivery.op === "send")
  }

  /** The nodes at work: those in flight, and each agent that waits only on flow calls of its own whose flows still
   *  run (yian has an agent wait on its flow call while the called flow's nodes run). */
  working(): string[] {
    const calling = [...this.waiting]
      .filter(([node, calls]) => calls.length > 0 && calls.every((call) => this.flowCalls.get(call) === node))
      .map(([node]) => node)
    return [...this.inFlight, ...calling]
  }

  /** The takes it waits on while it waits only at its turn. */
  takes(): Wait[] {
    const take = { tool: "take", inbox: null, deadline: null, settled: false }
    return [...this.waiting].flatMap(([node, calls]) => calls.map((call_id) => ({ node, call_id, ...take })))
  }

  /** Forgets the nodes in flight or waiting inside the flow call scopes `scopes`, which left the run with them, and
   *  the flow calls their agents made. */
  endScopes(scopes: readonly string[]): void {
    for (const node of [...this.inFlight]) if (inScopes(node, scopes)) this.inFlight.delete(node)
    for (const node of [...this.waiting.keys()]) if (inScopes(node, scopes)) this.waiting.delete(node)
    for (const [call, agent] of this.flowCalls) if (inScopes(agent, scopes)) this.flowCalls.delete(call)
  }

  /** Forgets the flow calls `agents` made: an agent that ended, or one an interrupt stopped with its calls. */
  endFlowCalls(agents: readonly string[]): void {
    for (const [call, agent] of this.flowCalls) if (agents.includes(agent)) this.flowCalls.delete(call)
  }
}

/**
 * One chat session's live state: its run id, its worker, the calls its run last waited on, the nodes in flight and
 * the deliveries not yet answered.
 *
 * A run call that leaves the run waiting parks its worker process (`#parked`) for up to `keepMs`: the next run call
 * of the same run on the same provider goes to it, and replays nothing; any other closes it first. A parked worker
 * is no worker to the rest of the actor, and one that dies is no death.
 *
 * Every command, worker notification and timer runs as a job of one serial queue. Worker requests (`askUser`,
 * `toolCall`, `store_*`) run as their own promises. The actor never calls a yian host function itself (it only reads
 * its run's log at restore): a running worker gets a `deliver` frame, and a run at rest gets a new worker whose job
 * lists the deliveries. A command that sends something resolves once its delivery is answered, which it waits for
 * outside the queue.
 */
export class SessionActor implements LiveCalls {
  readonly sessionId: string
  readonly #ctx: ActorContext
  /** Whether the session is a thread, an SOP thread or an ask thread, whose one run is the thread: it never gets a
   *  fresh run of its flow. */
  readonly #thread: boolean
  /** Whether the rules are weighed on the session's own flow (`#weigh`): a chat with an employee, whose flow is its
   *  company's. An SOP is weighed as it starts; a side chat, an ask thread and the profile manager run the office's own
   *  flows, whose steps call no tool. */
  readonly #weighed: boolean
  /** Whether the session is an ask thread, whose end answers its question or hands it back. */
  readonly #ask: boolean
  /** The session's person, whose slots an SOP thread's run calls take. */
  readonly #person: string
  /** Whether the session's run calls that may advance its run take a slot first (`takesSlot`, and the office has
   *  slots). */
  readonly #slotted: boolean
  /** Whether the SOP thread's start waits to be admitted (`#admit`): it is queued, and no run of it has started. */
  #unadmitted: boolean
  /** Whether restore's advance of the SOP thread resumes a run that was at work when the office went
   *  (`running`, `crashed`): it asks for a slot ahead of woken threads (`resume`). */
  #resuming = false
  /** Whether `restore` runs: a start it queues again asks for its slot before the restore ends. */
  #restoring = false
  /** Why the session is paused, as its `model_note` says (`#pause`): its run stopped on a login it lost, or on
   *  connections that can't be used. A run call that tries again leaves it, until it calls a model (`#event`) or rests
   *  (`#wentOn`). A paused chat still takes messages; a paused SOP thread takes none. */
  #paused: string | null = null
  /** Ends the pause's check (`#watchPause`); null while the session isn't paused. */
  #pauseWatch: AbortController | null = null
  /** The office's connections as the run's last call, or an SOP thread's last check, found them (`#connectionsNow`). */
  #seen = ""
  /** The chat's connection, and the office's, that the last refused start of a fresh run had (`#startRefused`). */
  #refused = ""
  #tail: Promise<unknown> = Promise.resolve()
  #runId: string | null
  #run: WorkerRun | null = null
  /** The worker kept after the last run call, the provider env it was spawned with, and its idle timer. */
  #parked: Parked | null = null
  /** The worker being spawned, holding its job's deliveries. */
  #starting: WorkerRun | null = null
  /** The calls the run waited on at its last `waiting` result, or as restore read them; since a run call was cut off,
   *  its turn's takes, or none when it was at work; null when unknown. */
  #waits: Wait[] | null = null
  /** The deliveries the next spawn's job carries. */
  #next: Pending[] = []
  /** Whether a worker accepted a delivery after its `result`, so the run needs another `advance`. */
  #readvance = false
  /** Whether the run needs an `advance` that the cost cap or the rules (`#denied`) held back (the job then only
   *  delivers). */
  #needsAdvance = false
  /** Why the rules refuse the chat's own flow, as last weighed (`#weigh`); null when they don't. Until a message passes,
   *  what comes from no person goes to the run and waits there, as over the cost cap; a reply at work finishes. */
  #denied: ChatRefusal | null = null
  /** Whether the queue's job at work has weighed the rules (`#weigh`), which holds for the whole job. */
  #weighedNow = false
  /** The refusal the chat was last told of that holds its next reply (`#tellDenied`), so it is told once. */
  #deniedTold: string | null = null
  /** Whether the cap was raised and what that starts hasn't run yet, as the record says (`Held.raised`). */
  #raised = false
  /** Whether recorded messages (`Held.sends`) may still have to join `#next` (`#takeHeld`): the record wasn't or
   *  couldn't be read since the start, a fresh run left some (`#restLeft`), read or not, or Esc holds them back. */
  #heldUnread = false
  /** Whether a worker accepted a message after its `result`, or in a job that only delivers: the next worker's take
   *  will read it. */
  #lateSend = false
  /** The waits the last spawn started from when it was a plain re-advance for a settled wait, else null. */
  #readvancedFrom: Wait[] | null = null
  /** Whether a worker found the run held by another process (`RunBusyError`) and its one retry is under way. */
  #busyRetried = false
  /** The connections the run was tried again on after a fault (`#connectionFault`) since it last rested or paused, each
   *  with whether the run had bound it: yian's `rebind` then moves the name to the login it holds now. */
  readonly #tried = new Map<string, boolean>()
  /** The fresh runs the chat went to for another kind of login (`#freshLogin`) since it last rested or paused. */
  #freshLogins = 0
  /** The tries again of a run whose worker found the office's connections busy (`#storeFault`) since the last
   *  `waiting` or `succeeded` result. */
  #storeTries = 0
  /** The wait before the next of those tries, by identity; null when none is coming. */
  #storeWait: object | null = null
  /** Whether the last worker's run, busy workers aside, came back `waiting`: the timer then waits on `#waits`. One cut
   *  off still has to go on, at its turn too, where other nodes were at work beside it. */
  #rested = false
  /** The wake-at timer's sleep, aborted at finish, close, a new result or a spawn. */
  #timer: AbortController | null = null
  /** The deadline the timer last advanced the run at, which it never arms for again. */
  #spent: string | null = null
  /** Whether `start` has run on this actor. */
  #started = false
  #finished = false
  /** The session's runs when it finished, which the finished actor's lingering worker forgets at its exit: a run
   *  started after (a reopened session's) is a new actor's. */
  #finishedRuns: readonly string[] = []
  #closed = false
  #ending = false
  /** The inboxes closed while ending, by run: End closes the chat's and its queue, and a turn take's others once it
   *  waits on them. */
  #endClosed: { runId: string; inboxes: Set<string> } | null = null
  /** Workers that exited with no outcome, or with a `stopped` or `crashed` run, since the last `waiting` or
   *  `succeeded` result. */
  #deaths = 0
  /** The crashes of the office in a row that cut the run off where it is (`Held.crashes`); null when none did, or once
   *  a run call since came to rest. The next one that may go on records them. */
  #crashes: Crashes | null = null
  /** Whether the crash this office's start follows cut off what the restore found in flight (`#crashedOut`). */
  #cutOff = false
  /** The turn take that succeeded most recently, by run and loop iteration: a failed fold recovers only once its
   *  turn has taken its messages. */
  #took: { runId: string; iteration: number } | null = null
  /** The run of the last reply that failed, when its messages are kept: until the fresh run starts, no log says so. */
  #keptOf: string | null = null
  /** The runs this actor saw start (a start or wake frame of their worker, or restore reading the log); `settle`
   *  marks the current one started in the store, which keeps the fact over a restart (`#ranStarted`). */
  #runsStarted = new Set<string>()
  /** Whether a run's log was lost after it started (`#lost`) since the last `waiting` or `succeeded` result. */
  #lostLog = false
  /** The SQLite code the last state write failed with, until one succeeds; null while writes succeed. */
  #settleFailing: string | null = null
  /** The finished session's end the store couldn't write, tried again until it is stored; null when none waits. */
  #endUnstored: End | null = null
  /** The sleep before the next try of a failed state or end write, aborted at close (and at finish, for a state
   *  write); null when none waits. */
  #settleRetry: AbortController | null = null
  /** How long the next retry of a failed state or end write waits, in ms. */
  #settleDelay = SETTLE_RETRY_MS
  /** The runs whose hard stop waits for the lingering worker's exit. */
  #stopAfterExit: string[] = []
  /** The `cancel` the finish sent through the live worker, by delivery id, and its run; null when none was sent. */
  #stopCancel: { id: string; runId: string } | null = null
  /** Settles once the hard stops this actor started have finished; settled while it has none. */
  #stopped: Promise<void> = Promise.resolve()
  /** Settles `#stopped` when it waits for the lingering worker's exit. */
  #stoppedAfterExit: () => void = () => {}
  /** Settles at `close`. */
  readonly #closing = Promise.withResolvers<void>()
  /** The runs fresh runs replaced, whose open questions go stale once a fresh worker's run starts. */
  #replaced: string[] = []
  /** Stops the background calls of the run the next fresh run replaces, and says so, once that one has started. */
  #stopOld: (() => void) | null = null
  #spec: RunSpec | null = null
  /** The run whose questions restore couldn't reconcile, its spec refused for its folder: the first spec built
   *  reconciles them. */
  #reconcileDue: string | null = null
  #pins: Pins | null = null
  /** Whether `restore` ran. */
  #restored = false
  /** The fresh run that replaces a run that is over, which the next advance starts: one restore found ended in yian (no
   *  office end reason; `finished`, how yian ended it), a lost one (`#markLost`), or any whose fresh run the cost cap
   *  or the rules hold back (`held`); null when none. */
  #unresumable: Fresh | null = null
  /** The office tool calls in flight, each answered `INTERRUPTED_CALL` when called. */
  readonly #calls = new Set<() => void>()
  /** Esc's last `interrupt`; while it isn't answered, the model questions it may close take no answer. */
  #interrupt: Pending | null = null
  /** The answered questions a spawn sent again (`#storedAnswers`) and no reply settled: a waiting result doesn't
   *  spawn for them again. */
  readonly #resent = new Set<string>()
  /** The nodes the current worker's run executes now, from its frames. */
  readonly #nodes = new OpenNodes()
  /** The session's mode, rules, Auto's check and approval cards, as its runs' tools get them. */
  readonly #approvals: ChatApprovals
  /** The hosts its employee's commands ask to reach, as their terminal's proxy asks (`askHost`). */
  readonly #hostCards: HostCards
  /** Whether Esc came and no person's message since was accepted: the run's background notes are held until one is,
   *  over an office restart too (`#recordHold`). */
  #escHolds = false
  /** The people's messages sent since Esc that aren't accepted or refused yet (`#say`). */
  readonly #spoken = new Set<Pending>()
  /** The last Esc's interrupts (`#escTold`); `"logged"` when recovered from the run, null when unknown. */
  #escs: readonly Pending[] | "logged" | null = null
  /** The last Esc while the run may not have heard of it: the next run call takes it along (`#takeEsc`). */
  #untoldEsc: UntoldEsc | null = null
  /** The message that shows each background call's end, by the call's handle (`#showNote`). */
  readonly #endsShown = new Map<string, string>()
  /** The keys of the people's sends the cap's cut took back that went back to the run (`#takenBack`). */
  readonly #rehomed = new Set<string>()
  /** Those of them that wait for a held fresh run and that its folder couldn't record (`#hold`): its run's log still
   *  has each, so an office start finds it there, and the next record written takes them (`#writeHeld`). */
  #unrecorded: HeldSend[] = []
  /** The messages recorded for a held fresh run that a run took off the record, by their held ids (`heldId`): asked
   *  of by a client that still shows them, they are read. */
  readonly #heldTaken = new Map<string, HeldSend>()
  /** The cap's cut's withdraws (`#takeBack`), and what settles once the last one's reply arrives, until End no longer
   *  needs them (`#takeBackSettled`). */
  #takingBack: { readonly withdraws: readonly Pending[]; readonly arrived: PromiseWithResolvers<void> } | null = null
  /** Whether the run's background notes are held, as the workers were last told (`#syncHold`). */
  #holding = false
  /** The names the session's threads sign its inbox with, as the workers were last told (`threadsChanged`), as JSON. */
  #signing = "[]"
  /** The sends a person's withdraw or move takes back now, as `sendKeyOf` names them: no second one may start. */
  readonly #moving = new Set<string>()
  /** The `/model` choice the session's flow takes (`#choiceOf`), once read: undefined until then. */
  #choice: ModelChoice | null | undefined = undefined
  /** Whether that choice names its connection's provider too (`FlowShape.namesProvider`), once read. */
  #namesProvider = false
  /** The last `/model` action given to a worker or a job (`#modelTell`), which the run may not have yet. */
  #telling: Pending | null = null
  /** Whether the run must hear the session's model again though its row says it has it: a `/model` action it was
   *  told was dropped unanswered. */
  #retell = false

  /** The actor of stored session `sessionId`, over its current run. Throws `HarnessError` (`404`) for no such
   *  session. */
  constructor(ctx: ActorContext, sessionId: string) {
    const session = ctx.store.getSession(sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${sessionId}`)
    this.#ctx = ctx
    this.sessionId = sessionId
    this.#thread = session.kind === "sop" || session.kind === "ask"
    this.#ask = session.kind === "ask"
    this.#weighed = session.kind === "main"
    this.#person = session.person
    this.#slotted = takesSlot(session.kind) && ctx.slots !== undefined
    this.#runId = session.run_ids.at(-1) ?? null
    // Queued with no run that started: a start not yet admitted, or one queued again because its run never started.
    this.#unadmitted =
      this.#thread && session.status === "queued" && (this.#runId === null || !ctx.store.runStarted(this.#runId))
    this.#approvals = new ChatApprovals({
      store: ctx.store,
      workers: ctx.workers,
      connections: ctx.connections,
      summaries: ctx.summaries,
      paths: ctx.paths,
      session: () => this.#session(),
      where: () => this.#where(),
      charge: (call) => this.#chargeCheck(call),
      git: ctx.git,
      handle: session.person,
      log: (line) => this.#log(line),
      host: {
        liveRun: () => (this.#finished ? null : this.#runId),
        completeWithAnswer: (card) => this.#deliver(this.#complete(card, undefined)),
        notice: (text) => this.#notice(text),
        post: (label, job) => this.#post(label, job),
        settle: (when) => this.#trySettle(when),
        planCommand: (tool, args) =>
          args === null ? { decide: false } : (this.#spec?.terminal?.plan(tool, { ...args }) ?? { decide: false }),
        describe: (call, signal) => {
          const github = this.#spec?.github
          if (github === undefined || call.arguments === null || !changesGithub(call)) return null
          return github.describe(call.arguments, signal).then(
            (target) => ({ target, everyday: github.everyday(call.arguments!, target) }),
            (error: unknown) => ({ refused: `Not run: ${error instanceof Error ? error.message : "GitHub can't be reached"}.` }),
          )
        },
        asked: (target, everyday) => {
          // In a chat alone: a side chat's messages carry the office's own words, and an SOP's come from its steps.
          const by = this.#approverNow()
          const runId = this.#runId
          if (this.#session().kind !== "main" || by === null || runId === null) return null
          const cards = ctx.store.listQuestions({ runId, source: "approval" }).flatMap((card) => {
            if (card.approval?.tool !== "github" || card.approval.target == null || card.answered_by === null) return []
            const yes = readAnswer(card).answer === "yes"
            return [{ at: card.updated_at, change: yes ? changeLine(card.approval.target) : null }]
          })
          return ownerWords(this.#logOf(runId), by, { change: changeLine(target), risky: !everyday, cards })
        },
        sop: () => {
          const { kind, sop } = this.#session()
          return kind === "sop" ? (sop?.name ?? null) : null
        },
        ran: (group, tool, callId) => {
          const spec = this.#spec
          if (group === "terminal" && tool === "run") return spec?.terminal?.ran(callId) === true
          if (tool !== "start" && tool !== "send") return false
          const harness = group === "codex" ? spec?.codex : group === "claude" ? spec?.claude : undefined
          return harness?.ran(callId) === true
        },
        release: (callId, note, card) => {
          const delivery: Delivery = {
            id: newId(), op: "release", call_id: callId, ...(note === null ? {} : { note }),
            ...byPerson(card?.answered_by),
          }
          return this.#deliver(new Pending(delivery, undefined, card === null ? {} : { questionId: card.id }))
        },
        completeCall: (callId, output) =>
          this.#deliver(new Pending({ id: newId(), op: "complete", call_id: callId, result: { output } })),
        onQuestion: this.#onQuestion,
        approver: () => this.#approverNow(),
        released: (runId, callId) => releasedIn(this.#logOf(runId), callId),
        // By the run that made the call: the actor's current run is cleared once its job ends, as a held call's does.
        secretValues: async (runId) => {
          const live = this.#run?.runId === runId ? this.#run.provider : null
          const provider = live ?? (await this.#ranProvider(runId))
          if (provider === null) throw new Error("the run's connection can't be resolved")
          return [...secretsOf(this.#source(provider)!), ...((await this.#ctx.secretValues?.()) ?? [])]
        },
      },
      ...(ctx.checkTimeoutMs === undefined ? {} : { checkTimeoutMs: ctx.checkTimeoutMs }),
      ...(ctx.runCheck === undefined ? {} : { runCheck: ctx.runCheck }),
    })
    this.#hostCards = new HostCards({
      store: ctx.store,
      git: ctx.git,
      session: () => this.#session(),
      liveRun: () => (this.#finished || this.#ending || this.#closed ? null : this.#runId),
      approver: () => this.#approverNow(),
      raise: (card) => this.#stored(ctx.store.addQuestion(card)),
      tell: (text, signed) => this.takeFromThread(text, signed),
      notice: (text) => this.#notice(text),
      post: (label, job) => this.#post(label, job),
      settle: (when) => this.#trySettle(when),
      log: (line) => this.#log(line),
    })
  }

  /** The session's current run, if it has one. */
  get runId(): string | null {
    return this.#runId
  }

  /** Whether this actor has started the session and not finished it. */
  get active(): boolean {
    return this.#started && !this.#finished
  }

  /**
   * Settles (never rejects) once the hard stops of this actor's finished runs are done: the cancel jobs started at
   * once, or the lingering worker's exit and the cancel jobs queued for it. Settled when it started none. A hard stop
   * spawns under the session's id, as a new run's worker does, so a new actor's start waits for it.
   */
  get stopped(): Promise<void> {
    return this.#stopped
  }

  /** Whether a worker runs the session's run, or is being spawned. */
  get hasWorker(): boolean {
    return this.#run !== null || this.#starting !== null
  }

  /** The session's live run: its status (the stored session's `idle` or `waiting`, else `running`) and its open
   *  nodes while running, else the nodes it waits at. Null unless a worker runs the current run or is being spawned
   *  for it, and the actor is neither finished nor closed. */
  liveRun(): (LiveRun & { runId: string }) | null {
    const run = this.#starting ?? this.#run
    // While a fresh run replaces the current one, the worker being spawned is still the old run's for a moment.
    if (run === null || run.runId !== this.#runId || this.#finished || this.#closed) return null
    const stored = this.#ctx.store.getSession(this.sessionId)?.status
    const status = stored === "idle" || stored === "waiting" ? stored : "running"
    const nodes = status === "running" ? this.#nodes.current() : [...run.waiting.keys()]
    return { runId: run.runId, status, nodes }
  }

  /** The model calls in flight of `runId`, as the live relay shows them (empty while its view is being built) while a
   *  worker runs it; else null. Null too once the worker has exited or parked, before the actor handles it: the
   *  relay has already sent its cut calls as interrupted, as the transcript will show them. */
  calls(runId: string): readonly LiveViewCall[] | null {
    const run = this.#run
    return run !== null && !run.exited && !run.parked && !this.#closed && runId === this.#runId
      ? (this.#ctx.live.calls(runId) ?? [])
      : null
  }

  /**
   * Starts the session's run: stores the run and its row, then spawns its `chat` worker. A session with earlier runs
   * (a side chat that ended or failed, then was set back to `starting`) gets a fresh run, driven by its owner and
   * seeded from its newest logged run, so it continues that run's history, and given what waited for a held fresh run.
   * An SOP thread's start is queued, and admitted once it has a slot and its cap tree is under its cap (`#admit`): it
   * resolves once the thread is admitted or waits. A start that fails fails the session (a run it stored ends
   * `COULDNT_START`) and throws: a `HarnessError` as it is (the run spec couldn't be built), else `500 start_failed`.
   * Refused `409 live` once this actor has started, and for an SOP thread that has a run: its one run is the thread,
   * never seeded from another. The start waits for `after` (the replaced actor's `stopped`) before it builds anything;
   * the office's stop ends that wait.
   */
  start({ after }: { after?: PromiseLike<void> } = {}): Promise<void> {
    const sid = this.sessionId
    if (this.#started) return Promise.reject(new HarnessError(409, "live", `session ${sid} already has a run`))
    const stored = this.#ctx.store.getSession(sid)
    if (this.#thread && stored !== undefined && stored.run_ids.length > 0) {
      return Promise.reject(new HarnessError(409, "live", `thread ${sid} has run; a thread runs once`))
    }
    // Claimed before the job is queued, so `active` holds at once for a caller that checks it.
    this.#started = true
    return this.#command(async () => {
      // An earlier run isn't this start's: a failure here must not end it.
      this.#runId = null
      const runId = newId()
      const { ended } = this.#held()
      try {
        // The replaced actor's hard stop spawns under the session's id: this start's worker would be refused.
        if (after !== undefined) await Promise.race([after, this.#closing.promise])
        if (this.#closed) throw stopping()
        if (this.#thread) {
          this.#unadmitted = true
          await this.#admit({ judged: true })
          this.#trySettle("at its start")
          return
        }
        const session = this.#session()
        // Built first, so a spec that can't be built records no run.
        const spec = await this.#specOf(session)
        const owner = await this.#owner(session)
        const seed = await this.#seed(session)
        this.#ctx.store.transaction(() => this.#addRun(session, spec, owner, runId, null, now()))
        this.#runId = runId
        // What waited as the session ended over its cap, behind what its last run never read (the seed's).
        this.#next.push(...this.#heldAgain())
        await this.#spawn("chat", { seed })
      } catch (error) {
        this.#log(`session ${sid} can't start (${errorKind(error)})`)
        // The office stops: the session stays as it was, for the next office to start.
        if (error instanceof RegistryClosed || this.#closed) throw stopping()
        // What waited shows as not sent again.
        if (ended) this.#recordHeld(() => ({ ended: true }))
        // A run stored ends `COULDNT_START`; with none, only the session fails.
        this.#finish("failed", null, COULDNT_START, this.#run, { result: cantStart(error) })
        if (error instanceof HarnessError) throw error
        throw new HarnessError(500, "start_failed", `session ${sid} failed to start${spawnWhy(error)}`)
      }
    })
  }

  /**
   * Admits the SOP thread's queued start once it has a slot (`#slot`) and its cap tree is under its cap: in one
   * transaction the thread is `starting` and its run is stored (with its link when its spec names the run that started
   * it), then the run starts from the thread's stored inputs. At the cap it waits for a raise, the tree's manager given
   * the item to raise it; without a slot it waits for one (`#slotGranted`). Nothing once admitted, finished or closed.
   * An SOP's start that waited is judged again by the rules as they stand now (`judgeQueued`), unless just `judged`.
   * Throws as a start does: a `HarnessError` when it is refused or the spec can't be built, else what the spawn throws.
   */
  async #admit({ judged = false }: { judged?: boolean } = {}): Promise<void> {
    if (!this.#unadmitted || this.#finished || this.#closed) return
    const session = this.#session()
    await this.#pinsOf(session)
    if (this.#capped()) {
      this.#ensureCapItem()
      return
    }
    if (!(await this.#slot("start"))) return
    if (!judged && session.kind === "sop") {
      const { git } = this.#ctx
      await judgeQueued(session, () => this.#approvals.policyNow(), { git, log: (line) => this.#log(line) })
    }
    // Built first, so a spec that can't be built records no run.
    const spec = await this.#specOf(session)
    const owner = await this.#owner(session)
    if (this.#closed) throw stopping()
    const { store } = this.#ctx
    const runId = newId()
    store.transaction(() => {
      store.updateSession(this.sessionId, notWaiting("starting"))
      this.#addRun(session, spec, owner, runId, null, now())
    })
    this.#unadmitted = false
    this.#runId = runId
    await this.#spawn("chat")
  }

  /** `#admit` for a step no caller waits on (its slot granted, a raise, a run that never started queued again): a
   *  start that fails fails the thread, as `start`'s does, unless the office stops. Then the thread settles. */
  async #admitQuietly(): Promise<void> {
    try {
      await this.#admit()
    } catch (error) {
      this.#log(`session ${this.sessionId} can't start (${errorKind(error)})`)
      if (!(error instanceof RegistryClosed) && !this.#closed) {
        this.#finish("failed", null, COULDNT_START, this.#run, { result: cantStart(error) })
      }
    }
    this.#trySettle("at its start")
  }

  /** Queues the SOP thread's start again: its run never started (no log, or a log cut inside its start), so nothing of
   *  it ran. The run ends `COULDNT_START`, and in the same transaction the thread is `queued`; what waited for the run
   *  is refused `409 queued`, as a message to a queued start is. Its start is admitted in turn (`#admit`). */
  #queueAgain(): void {
    const { store } = this.#ctx
    const runId = this.#runId
    this.#unadmitted = true
    this.#needsAdvance = false
    this.#waits = null
    this.#unresumable = null
    this.#answerRest(this.#next.splice(0), notStarted())
    store.transaction(() => {
      if (runId !== null) store.endRun(runId, COULDNT_START)
      const status = store.getSession(this.sessionId)?.status
      if (status !== undefined && status !== "queued" && SETTLED.includes(status)) {
        store.updateSession(this.sessionId, notWaiting("queued"))
      }
    })
    if (runId !== null) this.#ctx.runChanged?.(runId)
  }

  /**
   * Takes a message from `by` (the owner when null) and resolves once the run has it. The flow's exit command
   * (`/exit`) is End, and gets `turn`: only from one of the chat's people (`checkPeople`, 403 `not_your_chat`), who is
   * kept as who ended it. The notes held since Esc go to the run with the message.
   *
   * While the model asks the thread's person on the run (`ask_question` with no `to`), the person's message answers
   * it (`answer`); anyone else's is only a message, and the question stays open. An answer no run could take now is
   * kept and waits for the run's next call (`queued`), as `#keptAnswer` says; one that can't be kept is refused, and
   * the question is not answered by it. Otherwise it goes
   * to the run's inbox, and the reply is decided when it is queued: `steer` while a reply node runs, `turn` while the
   * run waits only at its turn, else `queued` (always over the cost cap, where the manager gets an item to raise it).
   * An SOP thread's message goes to its `inbox` (null: its message inbox), which must take messages, as `#sopSend`
   * sends it: it never answers a question and runs no `turnContext` hook, and the flow has no exit command. A chat
   * takes no `inbox`. Refused with `409 not_live` (the session finished), `503 stopping` (the office stops), `409
   * ending`, `422 refused` (text that isn't well-formed, a `promptCheck` hook, an SOP inbox that takes values, or a
   * chat whose own flow the rules refuse by now, `#weigh`, while a reply works too; an answer lets the reply finish),
   * `409 no_inbox`, `422 not_supported` (an `inbox` for a chat, or `images`, as `#imageRefusal` says), `422
   * too_large`, or `503 cant_wake` (the run could not take it). `text` is null only for a message of `images` alone.
   */
  async prompt(
    text: string | null,
    {
      by = null,
      inbox = null,
      images = [],
    }: { by?: string | null; inbox?: string | null; images?: readonly Image[] } = {},
  ): Promise<MessageReply> {
    const pending = await this.#command(async () => {
      const session = this.#live()
      if (text === null || images.length > 0) {
        const refused = await this.#imageRefusal(session, text)
        if (refused !== null) throw refused
      }
      if (text !== null) {
        // Yian refuses such text, and a question's answer refused that way would be sent again with every spawn.
        if (!text.isWellFormed()) throw refusalOf("invalid_value")
        for (const refusal of this.#ctx.hooks.fire("promptCheck", session, text)) {
          if (refusal) throw new HarnessError(422, "refused", String(refusal))
        }
      }
      if (this.#thread && text !== null) {
        const author = by ?? (await this.#owner(session))
        const event = { role: "user", parts: [{ type: "text", text }], ...(author ? { author } : {}) }
        return await this.#sopSend(session, inbox, event, by, { text: true })
      }
      if (inbox !== null) throw new HarnessError(422, "not_supported", "a chat takes messages only in its own inbox")
      if (text === (await this.#chatOf(session)).exit) {
        // Only the chat's people end it.
        if (by !== null && by !== session.opened_by) checkPeople(session, await peopleAt(this.#ctx.snapshots, session), by, "end")
        await this.#end(session)
        if (by !== null) this.#ctx.store.endedBy(this.sessionId, by)
        return null
      }
      const refusal = await this.#weigh()
      // A session capped with no charge (a cap of 0, or a side chat reopened at its cap) has no item yet.
      if (this.#capped()) this.#ensureCapItem()
      const { delivery, reply } = await this.#message(session, text, by, { images })
      const answers = text !== null && images.length === 0
      const answered = answers ? await this.#answerAsked(session, text, by, delivery) : null
      // The background notes held since Esc go to the run with the message: after an answer, and before a message, so
      // one turn reads them all.
      if (answered !== null) {
        this.#unhush()
        return answered
      }
      if (refusal !== null) throw notSent(refusal)
      return await this.#say(delivery, reply)
    })
    if (pending === null) return "turn"
    const fallback = pending.fallback
    try {
      return (await pending.answer) as MessageReply
    } catch (error) {
      const refused = pending.reply?.refused
      if (fallback === null) throw error
      if (refused !== "call_settled" && refused !== "unknown_call") {
        const kept = this.#keptAnswer(pending.questionId!)
        if (kept === null) throw error
        return kept
      }
    }
    // The call settled, or isn't pending, before the answer reached it (it timed out or closed, or the reply hasn't
    // asked yet): the text is the next message.
    const sent = await this.#command(async () => {
      const refusal = await this.#weigh()
      if (refusal !== null) throw notSent(refusal)
      return this.#send(fallback, this.#replyNow(this.#live()))
    })
    return (await sent.answer) as MessageReply
  }

  /**
   * Takes `value` from `by` (the owner when null) for the SOP thread's typed inbox `inbox`, and resolves once the run
   * has it, as `#sopSend` sends it; Yian's `send` checks it against the inbox's item type. Only the thread's person
   * (its approver: its opener, else the CEO) sends one, since a typed item often decides something. Refused with `403
   * forbidden` for anyone else, `422 not_supported` for a chat, `409 no_inbox`, `422 refused` (a value its type
   * doesn't take, or an inbox of messages, which takes only text; and, as `sentValue` finds them in it, a message that
   * names its author or that only a run makes, nesting too deep to look for one, and a file outside the thread's
   * folder), and as `prompt` refuses a message.
   */
  async sendValue(inbox: string, value: unknown, { by = null }: { by?: string | null } = {}): Promise<MessageReply> {
    const pending = await this.#command(async () => {
      const session = this.#live()
      if (!this.#thread) throw new HarnessError(422, "not_supported", "a chat takes text, not values")
      const person = await this.#owner(session)
      if (person === null || (by !== null && by !== person)) {
        throw new HarnessError(403, "forbidden", `only ${person ? `@${person}` : "the thread's person"} may send values to this thread`)
      }
      return await this.#sopSend(session, inbox, value, by, { text: false })
    })
    return (await pending.answer) as MessageReply
  }

  /**
   * Takes `text` from the thread's employee, signed `by` (an agent author: the employee, with the run whose call sent
   * it), for the SOP thread's message inbox, under Yian's send key `key`, so the same call sent again appends nothing;
   * resolves once the run has it, as `#sopSend` sends it. It never fills a typed inbox and never answers a question.
   * Refused `422 not_supported` for a chat, and as `prompt` refuses a message to an SOP thread: `409 queued`, `409
   * paused`, `409 not_live`, `409 no_inbox`, `422 refused` (text that isn't well-formed).
   */
  async agentMessage(text: string, { key, by }: { key: string; by: DeliveryBy }): Promise<MessageReply> {
    const pending = await this.#command(async () => {
      const session = this.#live()
      if (!this.#thread) throw new HarnessError(422, "not_supported", "only an SOP thread takes its employee's messages")
      if (!text.isWellFormed()) throw refusalOf("invalid_value")
      const event = { role: "user", parts: [{ type: "text", text }], author: by.name }
      return await this.#sopSend(session, null, event, null, { text: true, signed: { key, by } })
    })
    return (await pending.answer) as MessageReply
  }

  /**
   * Takes `text` from an SOP thread this session started, its end or a question it asks its starter, or from the
   * office, a host its approver allowed after the command gave up (`HostCards`), for the session's message inbox: a
   * chat's inbox, as a note goes there (no turn context), or an SOP thread's message inbox, as `#sopSend` sends it. It
   * goes under Yian's send key `key`, signed `by` (the thread's run, or the office), so the run takes it once however
   * often it is sent. Resolves true once the run has it, and false when the session has no message inbox,
   * which never gets one. Refused as a message is: `409 not_live`, `409 ending`, `409 queued`, `409 paused`, `503
   * stopping`, `503 cant_wake`.
   */
  async takeFromThread(text: string, { key, by }: { key: string; by: DeliveryBy }): Promise<boolean> {
    const pending = await this.#command(async () => {
      const session = this.#live()
      const event = { role: "user", parts: [{ type: "text", text: text.toWellFormed() }], author: by.name }
      const { chat, shape } = await this.#specOf(session)
      if (chat === null) {
        if (shape?.message == null) return null
        return await this.#sopSend(session, null, event, null, { text: true, signed: { key, by } })
      }
      // So a reply at work in a chat the rules refuse by now isn't given it: it would start the next one.
      await this.#weigh()
      // As a person's message: over the cap the manager gets the item to raise it.
      if (this.#capped()) this.#ensureCapItem()
      const delivery: Delivery = { id: newId(), op: "send", inbox: chat.inbox, event, key, by }
      return await this.#send(delivery, this.#replyNow(session))
    })
    if (pending === null) return false
    await pending.answer
    return true
  }

  /** Sends `event` from `by` (the owner when null) to the SOP thread's inbox `inbox` (null: its message inbox), and
   *  answers its caller with the reply decided now (`#replyNow`); with `text`, the inbox must take messages, and
   *  without, it must take values. With `signed`, it goes under that send key, signed by that author instead. The notes
   *  held since a restart go to the run first. Refused `409 no_inbox` when the thread has no such inbox, or no message
   *  inbox when `inbox` is null, and `422 refused` for text to an inbox that takes values, a value to an inbox of
   *  messages, which takes only text the office signs, and a value `sentValue` refuses. */
  async #sopSend(
    session: SessionRecord,
    inbox: string | null,
    event: unknown,
    by: string | null,
    { text, signed = null }: { text: boolean; signed?: { key: string; by: DeliveryBy } | null },
  ): Promise<Pending> {
    const { shape } = await this.#specOf(session)
    const name = inbox ?? shape?.message ?? null
    const items = name === null ? undefined : shape?.inboxes.get(name)
    if (name === null || items === undefined) throw noInbox(inbox)
    if (text && !items.message) throw new HarnessError(422, "refused", `inbox ${name} takes values, not text`)
    // A message is signed by the office as who sent it: a value made to look like one would name its own author.
    if (!text && items.message) throw new HarnessError(422, "refused", `inbox ${name} takes messages: send it text`)
    const sent = text
      ? event
      : sentValue(await this.#ctx.sopFlow(session), name, event, { handle: session.person, folder: session.cwd })
    if (this.#capped()) this.#ensureCapItem()
    const delivery: Delivery =
      signed === null
        ? personSend(name, sent, by ?? (await this.#owner(session)))
        : { id: newId(), op: "send", inbox: name, event: sent, key: signed.key, by: signed.by }
    // Its reply says whether it waits for a slot, under the limit at HEAD.
    await this.#ctx.slots?.refresh()
    return await this.#say(delivery, this.#replyNow(session))
  }

  /** Answers the run's first open `ask_question` asked with no `to` (the thread's person's) with `text`, when `by`
   *  (the approver when null) may answer it (`mayAnswer`), and delivers the answer by `complete`, which falls back on
   *  `fallback`; null when none is open to them, a card answered it first, Esc may be closing it, or no run would take
   *  the answer (`#answerDropped`). A question asked of someone else is answered on its card, taken or not. Refused
   *  `422 too_large` when the answer couldn't reach the run. */
  async #answerAsked(
    session: SessionRecord,
    text: string,
    by: string | null,
    fallback: Delivery,
  ): Promise<Pending | null> {
    const { store } = this.#ctx
    const answerer = by ?? (await this.#owner(session))
    // Typed text answers only the thread's person's own question, and only from them: anyone else's words are a
    // message to the chat.
    const asked = store
      .listQuestions({ runId: this.#runId!, status: "open", source: "ask_question" })
      .find((q) => answerer !== null && q.asked_to === null && mayAnswer(q, { person: answerer }))
    if (asked === undefined || asked.call_id === null || this.#interrupting()) return null
    // No run would take the answer: the text is a message, which the fresh run reads.
    if (await this.#answerDropped(asked)) return null
    this.#checkSize(asked, text, "text", answerer)
    let answered: QuestionRecord
    try {
      // Checked again as it is stored: a take since makes the text a message.
      answered = store.answerQuestion(asked.id, text, "text", { person: answerer! })
    } catch (error) {
      if (error instanceof InvalidTransition || error instanceof NotAddressed) return null
      throw error
    }
    // Store listeners (the cards' discussion copy) may have written to it before `answerQuestion` returned;
    // not when called from a listener or inside a transaction.
    answered = store.getQuestion(asked.id) ?? answered
    const p = this.#complete(answered, "answer", fallback)
    await this.#deliver(p)
    return p
  }

  /** The reply to a typed answer to question `questionId` whose delivery was refused, when the answer counts all the
   *  same: `answer` once the run took it, and `queued` while the store keeps it for a session that goes on, since the
   *  run's next call takes it (`#storedAnswers`), after an office stop too. Null when it doesn't count (it went stale,
   *  or the session ends), so the refusal gives it back. */
  #keptAnswer(questionId: string): MessageReply | null {
    const status = this.#ctx.store.getQuestion(questionId)?.status
    if (status === "consumed") return "answer"
    return status === "answered" && !this.#finished && !this.#ending ? "queued" : null
  }

  /** The `send` of `text` and `images` from `by` to the run's inbox, or with `queued` to its queue, after the
   *  `turnContext` part unless it steers the running reply, and the reply it gets if queued now. The images' label
   *  (`imagesLabel`) goes before the text, and each image as a media part after it, its bytes as base64, which the
   *  worker writes into the run. */
  async #message(
    session: SessionRecord,
    text: string | null,
    by: string | null,
    { queued = false, images = [] }: { queued?: boolean; images?: readonly Image[] } = {},
  ): Promise<{ delivery: Delivery; reply: MessageReply }> {
    const { chat } = await this.#specOf(session)
    const author = by ?? (await this.#owner(session))
    const now = this.#replyNow(session)
    // A queued message never steers: it waits for the next turn.
    const reply = queued && now === "steer" ? "queued" : now
    const parts: Record<string, unknown>[] = images.length === 0 ? [] : [{ type: "text", text: imagesLabel(images) }]
    if (text !== null) parts.push({ type: "text", text })
    for (const { bytes, mime, name } of images) {
      parts.push({ type: "media", mime, data: Buffer.from(bytes).toString("base64"), name })
    }
    // A queued message starts a turn of its own, though a reply runs now.
    if (text !== null && (queued || !this.#replying())) {
      const has = (context: string) => this.#conversationHas(context)
      const results = this.#ctx.hooks.fire("turnContext", session, text, { has })
      const context = results.find((result) => typeof result === "string")
      if (typeof context === "string") parts.unshift({ type: "text", text: context })
    }
    const event = { role: "user", parts, ...(author ? { author } : {}) }
    // Only a chat's message comes here: an SOP thread's goes by `#sopSend`.
    const inbox = queued ? chat!.queue : chat!.inbox
    return { delivery: personSend(inbox, event, author), reply }
  }

  /** Whether a turn of the conversation the chat's next message joins has the text part `context`, or may have, its
   *  oldest turns being a summary. The newest run with a start tells, so until a fresh run has one, the run it
   *  replaces: of one that failed, or whose worker kept stopping, the fresh run may leave out the turns since a model
   *  last replied (`readSeed`), so they count only when its result said they are kept (`#keptOf`). */
  #conversationHas(context: string): boolean {
    for (const runId of this.#session().run_ids.toReversed()) {
      const log = this.#logOf(runId)
      if (!fs.existsSync(log)) continue
      try {
        const told = conversationOf(log)
        if (told === null) continue
        if (told.older || runId === this.#keptOf) return true
        const leaves =
          inspectRun(log).status === "failed" || this.#ctx.store.getRun(runId)?.endReason === WORKER_STOPPED
        const turns = leaves ? told.turns.slice(0, told.turns.findLastIndex((turn) => turn.replied) + 1) : told.turns
        const messages = turns.flatMap((turn) => turn.messages)
        return messages.some(({ parts }) => parts.some((part) => part.type === "text" && part.text === context))
      } catch {
        // A run whose log can't be read passes nothing on.
        return false
      }
    }
    return false
  }

  /** Delivers the `send` `delivery`, answering its caller with `reply` once the run has it. */
  async #send(delivery: Delivery, reply: MessageReply): Promise<Pending> {
    const p = new Pending(delivery, reply)
    await this.#deliver(p)
    return p
  }

  /** Sends a person's message as `#send` does. What Esc holds goes with it (`#hushed`), for good once it is accepted;
   *  refused, it is held again, and nothing it was to take along goes without it. */
  async #say(delivery: Delivery, reply: MessageReply): Promise<Pending> {
    const p = new Pending(delivery, reply)
    if (this.#escHolds) this.#spoken.add(p)
    void p.answer.then(
      () => {
        // A run has it behind that Esc, or it waits for one that will (`#takeEsc`).
        if (this.#spoken.has(p)) this.#unhush({ esc: this.#untoldEsc })
      },
      () => {
        if (!this.#spoken.delete(p) || this.#closed) return
        this.#syncHold()
        this.#heldUnread = true
        this.#takeHeld()
      },
    )
    this.#syncHold({ parked: false })
    await this.#deliver(p)
    return p
  }

  /** The `complete` of the answered `question`'s call, answering its caller with `acked`; a message's falls back on
   *  the `send` `fallback`. */
  #complete(question: QuestionRecord, acked: unknown, fallback: Delivery | null = null): Pending {
    const read = question.source === "approval" ? readAnswer(question).answer : null
    if (question.approval != null && (read === "yes" || read === "session" || read === "always")) {
      // A card's Yes runs the call where yian holds it, at most once.
      const note = question.answered_by ? `approved by @${question.answered_by}` : "approved"
      const delivery: Delivery = {
        id: newId(), op: "release", call_id: question.call_id!, note, ...byPerson(question.answered_by),
      }
      return new Pending(delivery, acked, { questionId: question.id, fallback })
    }
    // An approval card's call gets its action's own output only from its approvals: anything else is what it says.
    const carried = () => this.#ctx.answers.carried(question)
    const output = question.source === "approval" ? approvalResult(question) : formatAnswer(question, carried())
    const delivery: Delivery = {
      id: newId(), op: "complete", call_id: question.call_id!, result: { output }, ...byPerson(question.answered_by),
    }
    return new Pending(delivery, acked, { questionId: question.id, fallback })
  }

  /** Whether an answer to `question` would reach no run: a fresh run replaced its run, or it is the current run's, no
   *  worker that may advance it can take the answer now (over the cost cap none may), and the next run call that would
   *  is a fresh run (`#wouldReplace`), which never makes its call. */
  async #answerDropped(question: QuestionRecord): Promise<boolean> {
    if (question.call_id === null) return false
    if (question.run_id !== this.#runId) return true
    if (this.#finished || this.#ending) return false
    const run = this.#run
    const works = run !== null && run.worker !== null && run.outcome === null
    if (works && run.worker!.job.advance && !this.#capped()) return false
    return this.#wouldReplace()
  }

  /**
   * Why a message with images to `session`, with `text` beside them, is refused, 422 `not_supported`: an SOP or ask
   * thread takes none, nor does the exit command; nor a chat whose next turn's model can't read them, named as the
   * person sees it. Null when the chat takes them.
   */
  async #imageRefusal(session: SessionRecord, text: string | null): Promise<HarnessError | null> {
    const refused = (why: string) => new HarnessError(422, "not_supported", why)
    if (this.#thread) return refused(`an ${session.kind === "ask" ? "ask" : "SOP"} thread takes no images`)
    if (text !== null && text === (await this.#chatOf(session)).exit) return refused("the exit command takes no images")
    const { connections, environ } = this.#ctx
    let next: { name: string; provider: Provider }
    try {
      const [name, model] = await connections.choice(session.connection, session.model)
      next = { name, provider: await connections.resolve(name, model) }
    } catch (error) {
      if (error instanceof ProviderError || error instanceof BadConnectionName) {
        return refused("images can't be sent: the chat's connection can't be used now")
      }
      throw error
    }
    const { llm_config: llm, env } = next.provider
    const model = typeof llm?.model === "string" ? llm.model : next.name
    return imageRefusal(model, next.provider, { ...workerEnv(environ), ...env })
  }

  /** Whether the next run call would be a fresh run: one is held or due, or the record check replaces the run
   *  (`#recordCheck`). Never for an SOP thread, which never moves to a fresh run of its SOP: what its next run call
   *  finds pauses or ends it. */
  async #wouldReplace(): Promise<boolean> {
    if (this.#thread) return false
    return this.#unresumable !== null || this.#recordCheck(this.#runId!) !== null
  }

  /**
   * For an answer to `question`, which no run would take (`#answerDropped`): the fresh run starts now, and the
   * questions of the run it replaced go stale; then the answer is refused `409 not_open`. Refused at once when a fresh
   * run already replaced its run, when a worker still runs (its exit starts the fresh run), or over the cost cap (the
   * question stays open until a raise starts it). A spawn that fails before any fresh run is stored refuses it with the
   * spawn's error. Resolves only when the spawn advanced the run after all, which then takes the answer.
   */
  async #replaceFor(question: QuestionRecord): Promise<void> {
    const old = this.#runId
    const refused = () =>
      new HarnessError(409, "not_open", `question ${question.id} can't be answered: the chat continues on a fresh run`)
    if (question.run_id !== old || this.#run !== null || this.#capped()) throw refused()
    let failure: unknown = null
    try {
      await this.#spawn("advance")
    } catch (error) {
      failure = error
    }
    if (this.#runId !== old) {
      // The run has ended: none of its calls can be answered any more.
      this.#staleQuestions([old!])
      this.#trySettle("after a fresh run")
      throw refused()
    }
    if (failure !== null) throw this.#wakeError(failure)
    if (this.#needsAdvance) throw refused()
  }

  /**
   * Answers the session's open question `questionId` as `by` (the owner when null), after the `answerCheck` hooks,
   * and returns it as stored. Refused first, `403 forbidden`, unless the answerer may answer it (`mayAnswer`). A
   * question of a call of the current run goes back to the run by `complete`, which the answer doesn't wait for; it
   * is marked consumed once the run takes it, and stale (`loseAnswer`) when the run refuses it for good
   * (`#lostAnswer`). Refused, for any answer, with `404 not_found` (no such question of this session), `409
   * not_open` (the question isn't open), `422 invalid_answer` (an `answerCheck` hook refused it) or `503 stopping`
   * (the office is stopping); for a question with a call of the current, unfinished run (a model's question or a flow
   * `ask` node), with `422 too_large` (its result would pass `MAX_ANSWER_BYTES`); for the model's questions
   * (`ask_question`) and approval cards of the current run, with `409 ending` (End will interrupt the call) or `409
   * not_open` while Esc's interrupt, which may close the call, is unanswered; and for a question whose run a fresh run
   * replaces (`#answerDropped`), with `409 not_open`, as stale, since no run would take its answer, or `503 cant_wake`
   * when that fresh run can't start. An approval card's answer goes to its approvals
   * (`ChatApprovals.answered`), which complete the call once: a Yes after its action runs. A Yes to a call the rules
   * refuse by now (`ChatApprovals.denied`) isn't stored: the office answers the card with the refusal.
   */
  answer(
    questionId: string,
    value: unknown,
    kind: AnswerKind,
    { by = null }: { by?: string | null } = {},
  ): Promise<QuestionRecord> {
    return this.#command(async () => {
      const { store, hooks } = this.#ctx
      const question = store.getQuestion(questionId)
      if (question === undefined || question.session_id !== this.sessionId) {
        throw new HarnessError(404, "not_found", `no question ${questionId}`)
      }
      const answerer = by ?? (await this.#owner(this.#session()))
      if (answerer === null || !mayAnswer(question, { person: answerer })) {
        throw new HarnessError(403, "forbidden", `only @${question.addressee} may answer this question`)
      }
      const model = ["ask_question", "approval"].includes(question.source)
      const asked = model && question.run_id === this.#runId
      // End's interrupt closes the call, so the answer would never reach it.
      if (asked && (this.#ending || this.#session().status === "ending")) {
        throw new HarnessError(409, "ending", "the session is ending")
      }
      if (question.status !== "open") {
        throw new HarnessError(409, "not_open", `question ${questionId} is ${question.status}`)
      }
      if (asked && this.#interrupting()) {
        throw new HarnessError(409, "not_open", `question ${questionId} is being interrupted`)
      }
      for (const refusal of hooks.fire("answerCheck", question, value, kind)) {
        if (refusal) throw new HarnessError(422, "invalid_answer", String(refusal))
      }
      if (await this.#answerDropped(question)) await this.#replaceFor(question)
      if (question.call_id !== null && question.run_id === this.#runId && !this.#finished) {
        this.#checkSize(question, value, kind, answerer)
      }
      const given = { ...question, answer: value, answer_kind: kind }
      const denied = question.source === "approval" ? await this.#approvals.denied(given) : null
      let stored: QuestionRecord
      try {
        // Checked again as it is stored: a take may have moved the question since the check above.
        stored = denied === null
          ? store.answerQuestion(questionId, value, kind, { person: answerer })
          : store.answerQuestion(questionId, denied, "text", "office")
      } catch (error) {
        if (error instanceof InvalidTransition) {
          throw new HarnessError(409, "not_open", `question ${questionId} is no longer open`)
        }
        if (error instanceof NotAddressed) throw new HarnessError(403, "forbidden", error.message)
        throw error
      }
      // Store listeners (the cards' discussion copy) may have written to it before `answerQuestion` returned;
      // not when called from a listener or inside a transaction.
      stored = store.getQuestion(questionId) ?? stored
      // Settled once the answer is on its way: before, nothing open and nothing spawning would read idle.
      if (stored.call_id !== null && stored.run_id === this.#runId && !this.#finished) {
        if (stored.source === "approval") await this.#approvals.answered(stored)
        else await this.#deliver(this.#complete(stored, undefined))
        // The agent works again: the background notes held since Esc go with the answer.
        this.#unhush()
      }
      this.#trySettle("after an answer")
      return stored
    })
  }

  /**
   * The session's question `questionId` was answered by the session it is addressed to (its ask thread): its call of
   * the current run takes the answer by `complete`, as an answer through `answer` does, and the notes held since Esc
   * go with it. Nothing when it isn't answered now (consumed, or gone stale), isn't a call of the current run, is on
   * its way already, or the session finished or is ending: a later spawn sends a stored answer again
   * (`#storedAnswers`). Refused `503 stopping` after `close`.
   */
  answered(questionId: string): Promise<void> {
    return this.#command(async () => {
      const question = this.#ctx.store.getQuestion(questionId)
      if (question === undefined || question.session_id !== this.sessionId || question.status !== "answered") return
      if (question.call_id === null || question.run_id !== this.#runId || this.#finished || this.#ending) return
      if (this.#sending(questionId)) return
      await this.#deliver(this.#complete(question, undefined))
      this.#unhush()
      this.#trySettle("after an answer")
    })
  }

  /** Whether an answer to question `questionId` is on its way to the run: a spawn sent it again and no reply settled
   *  it, or a delivery not yet answered carries it. */
  #sending(questionId: string): boolean {
    if (this.#resent.has(questionId)) return true
    const given = [...this.#next, ...(this.#starting?.given ?? []), ...(this.#run?.given ?? [])]
    return given.some((p) => p.questionId === questionId && !p.done)
  }

  /** Throws `422 too_large` when `value`, `question`'s answer of `kind` by `answerer`, makes a result over
   *  `MAX_ANSWER_BYTES`: yian would refuse the `complete`. */
  #checkSize(question: QuestionRecord, value: unknown, kind: AnswerKind, answerer: string | null): void {
    const answered = { ...question, answer: value, answer_kind: kind, answered_by: answerer }
    const output = formatAnswer({ ...answered, status: "answered" }, this.#ctx.answers.carried(question))
    if (Buffer.byteLength(JSON.stringify(output) ?? "") > MAX_ANSWER_BYTES) {
      throw new HarnessError(422, "too_large", "the answer is too large")
    }
  }

  /**
   * The session's mode was switched to `mode`. A switch to `dontAsk`, which never asks, refuses each open approval
   * card of the current run in the office's own words (`nowDontAsk`), and completes each call, so the run goes on
   * rather than wait all night; the connections its host cards hold are refused. Nothing runs. Nothing happens once
   * finished or ending, or while Esc's interrupt, which closes the calls, is unanswered.
   */
  modeChanged(mode: Mode): Promise<void> {
    return this.#command(async () => {
      if (mode !== "dontAsk" || this.#finished || this.#ending || this.#runId === null || this.#interrupting()) return
      await this.#approvals.refuseOpen()
      this.#hostCards.closeOpen("dontAsk")
      this.#trySettle("after a mode switch")
    })
  }

  /** Whether the session's commands may reach `host`, which isn't on its employee's list (`HostCards.ask`). Never
   *  rejects. */
  askHost(host: string, wait: HostWait): Promise<HostAnswer> {
    return this.#hostCards.ask(host, wait)
  }

  /** The session's host card `card` changed, as committed (`HostCards.changed`). */
  hostCardChanged(card: QuestionRecord): void {
    this.#hostCards.changed(card)
  }

  /** The session's rules, the agent's and the company's, each with its source, and the rules files that don't load,
   *  as its commands are decided by now. */
  rules(): Promise<{ rules: Rule[]; errors: RuleFileError[] }> {
    return this.#approvals.list()
  }

  /** The session's own rules as they stand now: what its approver's "don't ask again" added, and an "always" its
   *  agent's file didn't take. A thread started from this one copies them. */
  sessionRules(): readonly PolicyRule[] {
    return this.#approvals.book.list()
  }

  /** Takes `rules` as the session's own, before its start: a copy of its starter's. They live with the actor, as every
   *  session's own rules do, and an office restart drops them. */
  adoptRules(rules: readonly PolicyRule[]): void {
    for (const rule of rules) this.#approvals.book.add(rule)
  }

  /** Removes `rule` as `by`, after the commands before it: a session rule from the session's own, an agent rule from
   *  the agent's file, committed; it applies to the next command. Whether it was there. A company rule is refused
   *  (`RulesRefused` `company_rule`), and `503 stopping` after `close`. */
  removeRule(rule: RemoveRuleRequest, by: string): Promise<boolean> {
    return this.#command(() => this.#approvals.remove(rule, by))
  }

  /**
   * Esc: interrupts the workspace and the terminal (a command the agent waits on stops), answers the office tool
   * calls in flight `INTERRUPTED_CALL`, closes the open host cards, and interrupts the turn at work on each inbox the
   * flow's agents steer from (`#escInboxes`: a chat's inbox, then its fold's): through its worker while one runs the run (over the cost cap,
   * unless ending, only while a reply node runs), else, while the agent waits, was cut short or is about to reply
   * (`#replyDue`), through a worker spawned for it; else nothing runs to stop. A chat's notes that come after it wait
   * for the next person's message.
   * An SOP thread withdraws and holds nothing, and one whose agents read no steer inbox has nothing Esc stops.
   * Each interrupt lasts the turn and is fenced by `seen`, the id of the newest message the view of `by` (who pressed
   * it, the owner when null) shows that isn't unread (`#fence`): a turn that ended before it lands is left alone, and
   * so is the next one, unless `by`'s own message started it.
   * Resolves once the interrupts' replies are handled (the calls they closed are answered) or they were dropped, with
   * whether any was sent. A card's stop names its `question`, which must still be open with no other interrupt
   * unanswered. Refused with `404 not_found`, `409 not_live`, `409 not_open` and `409 ending` (with a `question`), `503
   * stopping` or `503 cant_wake`.
   */
  async interrupt(
    { question = null, seen = null, by = null }: { question?: string | null; seen?: string | null; by?: string | null } = {},
  ): Promise<boolean> {
    // At once: behind a raise at work, the office could stop before its turn, and answer at its next start.
    this.#setRaised(false)
    let esc: UntoldEsc | null = null
    // An Esc before it that the run may not have heard of, which stands unless this one gets there.
    let before: UntoldEsc | null = null
    const given = this.#command(async () => {
      const session = this.#session()
      if (this.#finished || !LIVE.includes(session.status) || this.#runId === null) {
        throw new HarnessError(409, "not_live", `session ${this.sessionId} has no live run`)
      }
      const due = this.#replyDue()
      if (question !== null) {
        if (this.#ending || session.status === "ending") throw new HarnessError(409, "ending", "the session is ending")
        const status = this.#ctx.store.getQuestion(question)?.status
        if (status !== "open") throw new HarnessError(409, "not_open", `question ${question} is ${status ?? "gone"}`)
        if (this.#interrupting()) throw new HarnessError(409, "not_open", `question ${question} is being interrupted`)
      }
      if (this.#thread) {
        // A thread at rest, or whose agents read no steer inbox, has nothing Esc stops: its shells and calls go on.
        const run = this.#run
        const atWork = run !== null && run.worker !== null && (run.outcome === null || this.#cut)
        if (!atWork && !this.#agentWaits() && !this.#cutShort && !due) return []
        if ((await this.#escInboxes(session)).length === 0) return []
      } else {
        // Esc means stop working: the run's background notes wait for the person's next message or answer, held
        // before the interrupt goes, so none unread starts the next turn. A thread's may never get one, so its notes
        // go on.
        this.#escHolds = true
        this.#spoken.clear()
      }
      before = this.#untoldEsc
      // With a previous Esc still on its way, its stop could be mistaken for this one.
      const after = before === null ? beforeEsc(this.#logOf(this.#runId)) : undefined
      this.#untoldEsc = esc = { run_id: this.#runId, by, seen, due, after }
      this.#recordHold()
      this.#escs = null
      if (!this.#thread) {
        // Nor may the run that takes the place of one still to get what it carries answer that by itself. The same goes
        // for recorded messages on their way to a run, which an office stop may keep from it; over the cap none is, and
        // a raise sends them.
        const held = this.#held()
        const stops = held.sends.length > 0 && !this.#capped()
        if (held.seed !== null || stops) {
          this.#recordHeld(({ seed, sends }) => ({
            seed: seed && { ...seed, esc: true },
            sends: stops ? sends.map((send) => ({ ...send, stopped: true })) : sends,
          }))
        }
        if (stops) {
          this.#heldUnread = true
          this.#takeHeld()
        }
        // Nor does what a raise ahead of it in the queue was starting go on at the next office start.
        this.#setRaised(false)
        this.#syncHold()
      }
      this.#interruptShells()
      this.#approvals.stop()
      this.#answerCalls()
      this.#hostCards.closeOpen("interrupted")
      const run = this.#run
      if (this.#unstarted) {
        // No turn is at work, and the start that waits for its login is given up: the next message tries again.
        this.#needsAdvance = false
        this.#wentOn()
        this.#trySettle("after an Esc")
        return []
      }
      const live = run !== null && run.worker !== null && run.outcome === null
      // Over the cap, or in a job that only delivers, no reply is about to start: only a reply node still in flight is
      // stopped.
      const running = live && (this.#ending || !this.#startsNone() || this.#replying())
      if (!running && !this.#agentWaits() && !this.#cutShort && !due) return []
      return await this.#stopTurn(session, by, seen)
    })
    try {
      const pendings = await given
      await Promise.all(pendings.map((p) => p.answer))
      if (pendings.length > 0) before = null
      // Over the cost cap the reply it stopped ends only after a raise, and in a chat the rules refuse only after a
      // message passes, but answers nothing more. A question it hadn't read is the next reply's.
      if (pendings.length > 0 && this.#startsNone() && this.#escTold()) {
        this.#post("an Esc's questions", () => {
          const had = (id: string) => this.#ctx.transcript.hasRead(this.#runId!, askKey(id))
          if (this.#startsNone()) this.#leftUnanswered(this.#pins?.ceo ?? null, had)
        })
      }
      return pendings.length > 0
    } finally {
      // Refused, it is the presser's to press again: the reply goes on.
      this.#escHeard(esc, before)
    }
  }

  /** The run heard of Esc `esc`, it was refused, or no turn was at work: it goes to the run no more, and only `before`,
   *  one before it that still has to, does. An office that stops answers its interrupts too, and leaves it recorded for
   *  the next one. */
  #escHeard(esc: UntoldEsc | null, before: UntoldEsc | null = null): void {
    if (esc === null || this.#untoldEsc !== esc || this.#closed) return
    this.#untoldEsc = before
    this.#recordHold()
  }

  /** Whether an Esc that the run may not have heard of has a turn of `session`'s to stop, at work or not known to have
   *  ended. No worker runs now. */
  #escWaits(session: SessionRecord): boolean {
    if (this.#untoldEsc === null || this.#untoldEsc.run_id !== this.#runId || this.#ending) return false
    if (this.#thread && this.#rested) {
      return this.#agentWaits() || (this.#waits ?? []).some((wait) => wait.settled)
    }
    if (this.#waits === null || this.#midReply(session)) return true
    // Or a turn still to start: the office was killed before the run call that reads its message.
    return this.#untoldEsc.due && this.#messageWaits()
  }

  /** Whether the run has a message in the chat's inbox that no turn has read: the next one will. */
  #messageWaits(): boolean {
    const { unread } = inspectRun(this.#logOf(this.#runId!), { maxLineBytes: LINE_CAP })
    return unread.some(({ inbox }) => inbox === this.#chat?.inbox)
  }

  /** Puts an Esc that waits since the office before was killed (`#escWaits`) ahead of `given`, what a run call of
   *  `session` starts with, unless its interrupts are there. Yian leaves alone a turn already stopped, and
   *  one begun after what the Esc's view showed. With no turn to stop, it goes to no run call. */
  async #takeEsc(session: SessionRecord, given: Pending[]): Promise<void> {
    const esc = this.#untoldEsc
    if (esc === null || given.some((p) => p.delivery.op === "interrupt")) return
    if (!this.#escWaits(session)) return this.#escHeard(esc)
    const escs = await this.#escsOf(session, esc.by, esc.seen, esc.after)
    if (escs.length === 0) return this.#escHeard(esc)
    given.unshift(...escs)
    void Promise.all(escs.map((p) => p.answer)).then(() => this.#escHeard(esc), () => {})
  }

  /** Sends Esc's interrupts of the turn at work (`#escsOf`); returns them. The next turn may start in the run call that
   *  takes them, so a chat whose connection was removed moves to the default first. */
  async #stopTurn(session: SessionRecord, by: string | null, seen: string | null = null): Promise<Pending[]> {
    if (!this.#thread) await this.#leaveRemoved()
    const escs = await this.#escsOf(session, by, seen)
    await this.#deliverAll(escs)
    return escs
  }

  /** Esc's interrupts of the turn at work, on each of `#escInboxes`, as `by` (the owner when null), fenced by `seen`
   *  (`#fence`). */
  async #escsOf(session: SessionRecord, by: string | null, seen: string | null, after?: number): Promise<Pending[]> {
    let inboxes = await this.#escInboxes(session)
    // Who pressed it, the owner when no one is named, as a message is theirs: the turn their own send started counts
    // as seen.
    const person = by ?? (await this.#owner(session))
    if (this.#thread && after !== undefined) {
      const stopped = loggedStops(this.#logOf(this.#runId!), after, person, true)
      inboxes = inboxes.filter((inbox) => !stopped.has(inbox))
      if (inboxes.length === 0) return []
    }
    const presser = byPerson(person)
    const fence = this.#fence(seen)
    const escs = inboxes.map(
      (inbox) => new Pending({ id: newId(), op: "interrupt", inbox, until: "turn", ...fence, ...presser }),
    )
    this.#interrupt = escs.at(-1)!
    this.#escs = escs
    return escs
  }

  /** Moves the chat to the default connection when its own was removed (`#moveTo`), and tells a running worker. */
  async #leaveRemoved(): Promise<void> {
    const session = this.#session()
    try {
      const [name, model, moved] = await this.#ctx.connections.choice(session.connection, session.model)
      if (!moved || (await this.#choiceOf(session)) !== "connection") return
      await this.#moveTo(session, name, model)
      await this.#tellLive()
    } catch (error) {
      // The connections can't be read: the next turn's run call finds out.
      if (!(error instanceof ProviderError)) throw error
    }
  }

  /** The inboxes Esc and End interrupt, each a steer inbox: an SOP thread's, as its flow's agents name them (none when
   *  they read none); a chat's inbox, then, until its reply is seen at work or waiting on a call, the others its flow's
   *  agents steer from (its fold's summarizer's), each read once. The chat's inbox first, so the reply's Stop is in
   *  place before a fold it cuts ends. A flow whose shape can't be read steers only from a chat's inbox. */
  async #escInboxes(session: SessionRecord): Promise<string[]> {
    const { chat, shape } = await this.#specOf(session)
    const steer = shape?.steer ?? []
    if (chat === null) return [...steer]
    // The turn's fold comes before its reply: once this actor has seen the reply at work, the fold is over.
    if (this.#replying() || this.#agentWaits()) return [chat.inbox]
    return [chat.inbox, ...steer.filter((inbox) => inbox !== chat.inbox)]
  }

  /** Sends `pendings` as `#deliver` sends one, in order: each to the worker, or to the next spawn's job, which starts
   *  once they are all given when no worker runs. */
  async #deliverAll(pendings: readonly Pending[]): Promise<void> {
    let spawn = false
    for (const p of pendings) spawn = (await this.#give(p)) || spawn
    if (spawn) await this.#startNext()
  }

  /** The fence of an Esc from a view whose newest message is `seen`: the seq of the last record that view showed of
   *  the current run (`Transcript.shown`), which the worker raises to the pressing person's own send since. A message
   *  of another run, or none, is no fence: the interrupt stops the turn current when it lands. But what a fresh run
   *  answers by itself (`Seed.cut`) shows where the run it replaced read it: a view that showed that turn is fenced at
   *  the fresh run's first take, and one that didn't at its start, so its Esc stops only an answer to the person's
   *  own message. */
  #fence(seen: string | null): { seen?: number } {
    const runId = this.#runId
    if (seen === null || runId === null) return {}
    const { transcript } = this.#ctx
    const seed = this.#run?.seed ?? null
    try {
      const answers = seed?.cut === "answer" || seed?.cut === "again"
      const replaced = answers ? path.basename(path.dirname(seed.log)) : null
      const old = replaced === null ? null : transcript.shown(replaced, seen)
      if (old !== null && old < (transcript.takes(replaced!).at(-1) ?? 0)) return { seen: 0 }
      const shown = old === null ? transcript.shown(runId, seen) : (transcript.takes(runId)[0] ?? null)
      return shown === null ? {} : { seen: shown }
    } catch (error) {
      this.#log(`session ${this.sessionId}: an Esc's fence can't be read (${errorName(error)})`)
      return {}
    }
  }

  /** Whether the chat's fresh run was refused its start: no worker runs, and it has no log, though a run before it may
   *  have one. What it was to carry waits there (`Held.seed`). */
  get #unstarted(): boolean {
    const [runId, ids] = [this.#runId, this.#session().run_ids]
    if (this.#thread || this.#run !== null || this.#starting !== null || runId === null || ids.length < 2) return false
    return !this.#ranStarted(runId) && !fs.existsSync(this.#logOf(runId))
  }

  /** Whether the run call ended short of a rest and of the run's end, as on a login it lost, its worker still to exit:
   *  the run may be tried again. One that only delivered left the run as it was, so a run at rest still is. */
  get #cut(): boolean {
    const run = this.#run
    if (run === null || run.outcome === null) return false
    if (["waiting", ...ENDING].includes(String(run.outcome.status))) return false
    return !this.#rested || run.worker?.job.advance !== false
  }

  /** Whether a reply at work was cut short: its run call just ended (`#cut`), or it waits for its connections, the
   *  session paused or a busy store tried again soon (`#storeFault`), or for a raise of the cost cap, its worker having
   *  died, though one that only delivers may run. */
  get #cutShort(): boolean {
    if (this.#paused !== null || this.#storeWait !== null || this.#cut) return true
    const idle = this.#run === null || this.#run.worker?.job.advance === false
    return idle && !this.#rested && this.#unresumable === null && this.#capped()
  }

  /** Whether a reply to what was sent is about to start: in the run call at work, whose turn is to read it, or in the
   *  next one, as it was sent when the last one ended. It waits in `#next`, the worker takes it once its run call is
   *  over, or took it just before, so a call the run waited on has settled. Not to a message put in the queue, which an
   *  Esc on the reply before it leaves alone, nor to one that waits in the record (`early`), which Esc holds back; and
   *  over the cost cap, or once the rules refuse the chat's flow, to none (`#startsNone`). */
  #replyDue(): boolean {
    if (this.#startsNone()) return false
    // With no free slot the worker only delivered the message. The next advance reads it.
    if (this.#thread && !this.#unadmitted && this.#queued() && this.#needsAdvance) return true
    const run = this.#run
    if (run !== null && run.outcome === null && run.turnPending) return true
    const settled = waitsOf(run?.outcome ?? {}).filter((wait) => wait.settled)
    if (settled.some((wait) => !this.#chat?.isTurn(wait.node)) || (settled.length > 0 && this.#messageWaits())) return true
    const last = run === null || run.outcome === null ? [] : run.given
    const taken = last.filter((p) => p.reply === null || (p.late && runHas(p, p.reply)))
    const queue = this.#chat?.queue
    return [...this.#next, ...taken].some(
      (p) => wakes(p) && !p.early && !(p.delivery.op === "send" && p.delivery.inbox === queue),
    )
  }

  /** Whether no reply starts in the run call at work, or in the next one: over the cost cap, or with the rules refusing
   *  the chat's own flow and no run call at work that began before. */
  #startsNone(): boolean {
    return this.#capped() || (this.#denied !== null && this.#run?.worker?.job.advance !== true)
  }

  /** Whether the run's log is sure to tell a turn the last Esc stopped from one that began after it: its run took each
   *  interrupt, none finding that a turn had begun meanwhile (`turn_over`), which it left alone and unlogged. */
  #escTold(): boolean {
    if (this.#escs === "logged") return true
    return this.#escs?.every(({ reply }) => reply !== null && "seq" in reply && reply.turn_over !== true) ?? false
  }

  /** Whether the interrupt is on its way, including an Esc from before a restart that the worker
   *  can't take yet. An answer mustn't overtake it and let the stopped reply go on. */
  #interrupting(): boolean {
    return this.#untoldEsc?.run_id === this.#runId || (this.#interrupt !== null && !this.#interrupt.done)
  }

  /** Whether the model's question (`ask_question`) or an approval card on a call is open on the current run, or
   *  the run last waited on such a call unsettled (its question answered, the answer not taken, or its approved
   *  action running). */
  #agentWaits(): boolean {
    const { store } = this.#ctx
    const asked = store.listQuestions({ runId: this.#runId!, status: "open" })
    // A host card holds connections, and no call: the agent goes on.
    if (asked.some((q) => q.source === "ask_question" || (q.source === "approval" && q.call_id !== null))) return true
    // A call the gate held waits on its card, or on Auto's check before it has one.
    const held = (w: Wait) => w.held === true || store.getQuestionByCall(w.call_id)?.source === "approval"
    return (this.#waits ?? []).some((w) => !w.settled && (isAskQuestionCall(w.tool) || held(w)))
  }

  /**
   * Ctrl+X Ctrl+K, as `by` (the owner when null): cancels the background calls of the session's run still open that
   * `handles` names, those its first press listed, or every one when null (yian's `cancelBackground`, on each inbox
   * their agents steer from), and resolves with how many it cancelled. A named call that ended meanwhile, or isn't one
   * of the run's, is skipped. Their work stops (a command's process group is killed, a Codex or Claude Code turn the
   * employee started is interrupted), the work of a call its worker let go too, and Yian's quiet note of each, which
   * starts no turn and the chat doesn't show, is all the agent reads of them; the reply and the run go on. Refused with
   * `409 not_live` (no live run), `404 not_found` or `503 stopping`.
   */
  async cancelBackground({
    by = null,
    handles = null,
  }: { by?: string | null; handles?: readonly string[] | null } = {}): Promise<{ cancelled: number }> {
    const { pendings, spec } = await this.#command(async () => {
      const session = this.#session()
      if (this.#finished || !LIVE.includes(session.status) || this.#runId === null) {
        throw new HarnessError(409, "not_live", `session ${this.sessionId} has no live run`)
      }
      const spec = await this.#specOf(session)
      const open = this.#openCalls().filter((call) => handles === null || handles.includes(call.handle))
      const inboxes = Map.groupBy(open, (call) => call.inbox)
      if (inboxes.size === 0) return { pendings: [], spec }
      const presser = byPerson(by ?? (await this.#owner(session)))
      const cancels = [...inboxes].map(([inbox, calls]) => {
        // Only those listed: a call that opened since the press read them isn't one the person saw.
        const named = handles === null ? {} : { handles: calls.map((call) => call.handle) }
        return new Pending({ id: newId(), op: "cancel_background", inbox, ...named, ...presser })
      })
      await this.#deliverAll(cancels)
      return { pendings: cancels, spec }
    })
    const ended: string[] = []
    for (const p of pendings) {
      await p.answer
      const cut = p.reply?.handles
      if (Array.isArray(cut)) ended.push(...cut.filter((handle): handle is string => typeof handle === "string"))
    }
    // A call its worker let go has no call left to stop its work: the office stops it, or once its worker lets it go.
    this.#stopDetached(spec, ended.map((handle) => ({ handle })))
    return { cancelled: ended.length }
  }

  /** The background calls of the session's run still open, as its log says now (yian's `backgroundCalls`): those a
   *  process runs, or that a process the office let go left to be taken up. None when it has no run, or its log can't
   *  be read. */
  backgroundOpen(): { readonly handle: string; readonly label: string; readonly inbox: string }[] {
    return this.#openCalls().map(({ handle, label, inbox }) => ({ handle, label, inbox }))
  }

  /** `backgroundOpen`, as yian lists them. */
  #openCalls(): ReturnType<typeof backgroundCalls>[number][] {
    if (this.#runId === null || this.#finished) return []
    try {
      return backgroundCalls(this.#logOf(this.#runId), { maxLineBytes: LINE_CAP }).filter((call) => call.state === "open")
    } catch {
      return []
    }
  }

  /** Whether the run owes its agent the end of a background call that nothing sends until its next run call: one held
   *  by a worker that is gone. Not while the notes are held still, nor for a cancel or a lost call, whose notes wake no
   *  one. */
  #owesEnd(): boolean {
    if (this.#runId === null || this.#run !== null || this.#parked !== null || this.#holdsNotes()) return false
    try {
      return backgroundCalls(this.#logOf(this.#runId), { maxLineBytes: LINE_CAP }).some(
        ({ state, outcome }) => state === "owed" && outcome !== "cancelled" && outcome !== "lost",
      )
    } catch {
      return false
    }
  }

  /** A steer is a message: the running reply reads it before its next model call, else the next turn does. */
  steer(text: string | null, options: { by?: string | null; images?: readonly Image[] } = {}): Promise<MessageReply> {
    return this.prompt(text, options)
  }

  /**
   * Takes a message from `by` (the owner when null) for the run's next turn and resolves once the run has it: it goes
   * to the run's queue, which only a turn's take reads, so the running reply never reads it as a steer, and it never
   * answers the model's open question. Anyone who may prompt may queue. The notes held since Esc go to the run with
   * it. The reply is decided when it is queued: `turn` while the run waits only at its turn, else `queued`. Refused as
   * `prompt` refuses a message, with `422 refused` for the flow's exit command, which ends the chat only when sent,
   * and `422 not_supported` when the chat's flow keeps no queue, the session is an SOP thread, or for `images`.
   */
  async queue(
    text: string | null,
    { by = null, images = [] }: { by?: string | null; images?: readonly Image[] } = {},
  ): Promise<MessageReply> {
    const pending = await this.#command(async () => {
      const session = this.#live()
      if (text === null || images.length > 0) {
        const refused = await this.#imageRefusal(session, text)
        if (refused !== null) throw refused
      }
      if (text !== null) {
        if (!text.isWellFormed()) throw refusalOf("invalid_value")
        for (const refusal of this.#ctx.hooks.fire("promptCheck", session, text)) {
          if (refusal) throw new HarnessError(422, "refused", String(refusal))
        }
      }
      if (this.#thread) throw noQueue()
      if (text === (await this.#chatOf(session)).exit) {
        throw new HarnessError(422, "refused", "the exit command can't be queued; send it to end the chat")
      }
      if (!(await this.#keepsQueue(session))) throw noQueue()
      const refusal = await this.#weigh()
      if (refusal !== null) throw notSent(refusal)
      if (this.#capped()) this.#ensureCapItem()
      const { delivery, reply } = await this.#message(session, text, by, { queued: true, images })
      return await this.#say(delivery, reply)
    })
    return (await pending.answer) as MessageReply
  }

  /**
   * Takes back the message `messageId` of the current run, one `by` sent that nothing has read yet, from the inbox or
   * the queue it waits in, and tells the clients it is gone. Resolves once the run has taken it back. Refused `404
   * not_found` for a message that is no send of `by`'s to this run (another run's, another person's, an instrument's
   * note, or none), `409 already_read` once a turn or a steer has read it, `409 already_withdrawn` once a withdraw took
   * it back (or one of `by`'s takes it back now), `409 not_live` or `409 ending` for a session that isn't live, `422
   * not_a_chat` for an SOP thread, and `503 stopping`.
   */
  async withdraw(messageId: string, { by }: { by: string }): Promise<void> {
    const asked = await this.#command(async () => {
      this.#live()
      if (this.#thread) throw notAChat()
      if (isHeldId(messageId)) {
        this.#changeHeld(this.#ownHeld(messageId, by), null)
        return null
      }
      const found = this.#ownUnread(messageId, by, { before: true })
      if (found.runId !== this.#runId) {
        this.#leaveOut(found)
        return null
      }
      return { found, p: await this.#withdrawOwn(found, by) }
    })
    if (asked === null) return
    try {
      await this.#taken(asked.p, asked.found)
    } finally {
      this.#moving.delete(sendKeyOf(asked.found))
    }
  }

  /**
   * Moves the unread message `messageId`, one `by` sent, to `delivery`: `queue` takes it back from the inbox the
   * running reply steers from and sends it to the queue, for the next turn; `steer` takes it back from the queue and
   * sends it to the inbox, which the running reply reads before its next model call, else the next turn. A message
   * already there stays as it is (`moved`). Refused as `withdraw` is, and `422 not_supported`, taking nothing back,
   * when the chat's flow keeps no queue.
   *
   * A move is a withdraw, then a send, which yian can't do in one step yet (yian#1831). The move is recorded in the
   * session's folder before the withdraw, so a stop between the two finishes it at the next start (`#resumeMoves`); a
   * send that fails sends the message back where it was, under a new id, and when that fails too the reply gives its
   * text back for the prompt. Either way the reply says why it didn't move. Rejects only when the office stops, the
   * move then kept for the next start.
   */
  async setDelivery(messageId: string, delivery: "steer" | "queue", { by }: { by: string }): Promise<Moved> {
    const asked = await this.#command(async () => {
      const session = this.#live()
      if (this.#thread) throw notAChat()
      const found = isHeldId(messageId) ? this.#ownHeld(messageId, by) : this.#ownUnread(messageId, by)
      const chat = await this.#chatOf(session)
      const to = delivery === "queue" ? chat.queue : chat.inbox
      if (found.inbox === to) return null
      // Checked before anything is taken back: a send to a queue the flow doesn't keep is refused.
      if (!(await this.#keepsQueue(session))) throw noQueue()
      if ("event" in found) {
        this.#changeHeld(found, to)
        return null
      }
      const move: Move = { run_id: found.runId, seq: found.seq, from: found.inbox, to, by, back: false }
      this.#recordMove(move)
      try {
        return { found, move, p: await this.#withdrawOwn(found, by) }
      } catch (error) {
        this.#dropMove(move)
        throw error
      }
    })
    if (asked === null) return { moved: true, why: null, text: null }
    const { found, move, p } = asked
    let event: RunMessage
    try {
      event = await this.#taken(p, found)
    } catch (error) {
      // Dropped only when the withdraw surely took nothing; else, as at an office stop, whose close answers it while
      // the worker may have applied it, the next start reads the log and finishes or drops the move.
      if (!this.#closed && tookNothing(error)) this.#dropMove(move)
      throw error
    } finally {
      this.#moving.delete(sendKeyOf(found))
    }
    return this.#finishMove(move, event)
  }

  /**
   * The send of the current run that `messageId` names, `by`'s and unread, checked before anything is asked of the run:
   * `404 not_found` for an id that names no send of `by`'s to the run (another run's, another person's, an
   * instrument's note, or none), then `409 already_read`, and `409 already_withdrawn` for one taken back or being taken
   * back now. `422 refused` when the run is over, which takes no withdraw: a failed one, or the one before a fresh run
   * that never started, or that doesn't have them all yet, whose messages still show; but not, with `before`, for one
   * that waits there while the fresh run can't start (`#unstarted`). Refused as a message is for a session that isn't
   * live.
   */
  #ownUnread(messageId: string, by: string, { before = false }: { before?: boolean } = {}): Own {
    const session = this.#live()
    const at = messageId.lastIndexOf(":")
    const [runId, digits] = [messageId.slice(0, at), messageId.slice(at + 1)]
    const seq = /^[0-9]{1,15}$/.test(digits) ? Number(digits) : 0
    const { seed, left } = this.#held()
    const shown = [shownRuns(this.#ctx.store, this.#ctx.paths.runs, session, nothingHeld()).at(-1)]
    for (const run of [...left, ...(seed === null ? [] : [seed])]) shown.push(run.from)
    const send = at > 0 && shown.includes(runId) && seq > 0 ? this.#ctx.transcript.send(runId, seq) : null
    if (send === null || send.by !== by) throw noSuchSend()
    if (send.state === "read") throw alreadyRead()
    const found = { messageId, runId, seq, inbox: send.inbox }
    const out = seed?.from === runId && seed.without?.includes(seq) === true
    if (send.state === "withdrawn" || out || this.#moving.has(sendKeyOf(found))) throw alreadyWithdrawn()
    if (before && seed?.from === runId && seed.run_id === this.#runId && this.#unstarted) return found
    if (runId !== this.#runId || this.#unresumable !== null) throw runOver()
    return found
  }

  /** Takes back `found`, unread in the run that a fresh run still has to take over from: no fresh run is given it
   *  (`Held.seed`'s `without`). Refused `503 cant_wake`, nothing changed, when that can't be recorded. */
  #leaveOut(found: Own): void {
    try {
      const { seed, ...rest } = this.#heldToWrite()
      this.#writeHeld({ ...rest, seed: { ...seed!, without: [...(seed!.without ?? []), found.seq] } })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a message that waits can't be taken back (${errorKind(error)})`)
      throw this.#cantWake()
    }
    this.#publishRemoved(found.messageId)
  }

  /** The recorded message (`Held.sends`) that `messageId` names, `by`'s. Refused `404 not_found` when the record has
   *  none of `by`'s by that id, nor had one a run took off it (`#heldTaken`), and `409 already_read` when a run has it,
   *  though the office never heard so, or is being given it. */
  #ownHeld(messageId: string, by: string): HeldSend {
    this.#takeHeld()
    const send = this.#held().sends.find((held) => heldId(held) === messageId) ?? this.#heldTaken.get(messageId)
    if (send?.by?.kind !== "user" || send.by.name !== by) throw noSuchSend()
    const waits = this.#ctx.transcript.waiting(this.sessionId, this.#session().run_ids, [send]).length > 0
    // One that Esc holds back waits in the record alone.
    const back = this.#heldBack(send) && !this.#run?.given.some((p) => isSendOf(p, send))
    if (!waits || !(back || this.#next.some((p) => isSendOf(p, send)))) throw alreadyRead()
    return send
  }

  /** Moves recorded message `send` to `inbox`, or takes it back (null), in the record and where it waits, and shows
   *  clients so. Refused `503 cant_wake`, nothing changed, when that can't be recorded. */
  #changeHeld(send: HeldSend, inbox: string | null): void {
    try {
      const { sends, deleted, ...rest } = this.#heldToWrite()
      const left = inbox === null ? [] : [{ ...send, inbox }]
      const changed = sends.flatMap((held) => (held.key === send.key ? left : [held]))
      // Its run's log still says the cap's cut took it back: nothing may send it again (`#takenBack`).
      if (inbox === null && send.key.startsWith(CAP_HELD)) deleted.push(send.key)
      this.#writeHeld({ ...rest, sends: changed, deleted })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a message that waits can't be changed (${errorKind(error)})`)
      throw this.#cantWake()
    }
    if (inbox === null) {
      this.#next = this.#next.filter((p) => !isSendOf(p, send))
      this.#publishRemoved(heldId(send))
      return
    }
    for (const p of this.#next) if (isSendOf(p, send)) p.delivery = { ...p.delivery, inbox } as Delivery
    this.#publishHeld({ ...send, inbox })
  }

  /** Delivers a withdraw of `found` alone, by `by`, marked in flight until its caller is done with it. */
  async #withdrawOwn(found: Own, by: string): Promise<Pending> {
    const delivery: Delivery = { id: newId(), op: "withdraw", inbox: found.inbox, events: [found.seq], ...byPerson(by) }
    const p = new Pending(delivery)
    this.#moving.add(sendKeyOf(found))
    try {
      await this.#deliver(p)
    } catch (error) {
      this.#moving.delete(sendKeyOf(found))
      throw error
    }
    return p
  }

  /**
   * The message `p`, a withdraw of `found` alone, took back, as the run held it. A worker that went before it answered
   * either never applied it, and the next worker does (answering `already_withdrawn` when the first had), or the
   * withdraw goes no further (`cant_wake`): either way the log says whether it took the message, and no other
   * withdraw of it was in flight. Rejects `409 already_read`, `409 already_withdrawn` when the log shows no withdraw
   * of it that named it, or what refused or failed the withdraw.
   */
  async #taken(p: Pending, found: Own): Promise<RunMessage> {
    let gone: HarnessError | null = null
    try {
      await p.answer
      const reply = p.reply!
      if (Array.isArray(reply.already_read) && reply.already_read.length > 0) throw alreadyRead()
      const taken = Array.isArray(reply.withdrawn) ? (reply.withdrawn as { seq: number; value: unknown }[]) : []
      const value = taken.find((send) => send.seq === found.seq)?.value
      if (value !== undefined) return value as RunMessage
      gone = alreadyWithdrawn()
    } catch (error) {
      if (!(error instanceof HarnessError) || error.code !== "cant_wake") throw error
      gone = error
    }
    const logged = this.#ctx.transcript.withdrawn(found.runId, found.inbox, found.seq)
    if (logged === null) throw gone
    this.#publishRemoved(found.messageId)
    return logged.message
  }

  /**
   * Sends `event`, the message `move` took back, on to `move.to`, else back to `move.from`, each keyed by the move so a
   * send again (at a restart's `#resumeMoves`) appends nothing. Before a send back the move is recorded as going back,
   * and a move so recorded only goes back, so it never lands in both inboxes; nor does one whose send there the current
   * run's log shows though its answer failed. Drops the move's record once either took it or both failed, unless the
   * office stops, which keeps it for the next start and rejects. Resolves with what became of it. Called outside the
   * actor's queue: each send is a command of its own.
   */
  async #finishMove(move: Move, event: RunMessage): Promise<Moved> {
    const send = async (inbox: string, key: string) => {
      const sent = await this.#command(async () => {
        this.#live()
        const from = this.#logOf(move.run_id)
        const delivery: Delivery = { id: newId(), op: "send", inbox, event, key, from, ...byPerson(move.by) }
        const p = new Pending(delivery, "queued", { moves: true })
        await this.#deliver(p)
        return p
      })
      await sent.answer
    }
    const why = (error: unknown) => (error instanceof HarnessError ? error.message : "the run can't take it now")
    const onward = `moved:${move.run_id}:${move.seq}`
    let failure: unknown = null
    if (!move.back) {
      try {
        await send(move.to, onward)
        this.#dropMove(move)
        return { moved: true, why: null, text: null }
      } catch (error) {
        if (this.#closed) throw error
        // Applied, though its answer was lost: it is where it goes.
        if (this.#runId !== null && this.#ctx.transcript.keyed(this.#runId, onward)) {
          this.#dropMove(move)
          return { moved: true, why: null, text: null }
        }
        failure = error
      }
      try {
        this.#recordMove({ ...move, back: true })
      } catch (error) {
        // The record still sends it on at a restart: only a stop in the next moment could land it in both.
        this.#log(`session ${this.sessionId}: a move's way back can't be recorded (${errorName(error)})`)
      }
    }
    try {
      await send(move.from, `back:${move.run_id}:${move.seq}`)
      this.#dropMove(move)
      return { moved: false, why: why(failure), text: null }
    } catch (again) {
      if (this.#closed) throw again
      this.#dropMove(move)
      return { moved: false, why: why(failure ?? again), text: writtenText(event.parts)?.text ?? "" }
    }
  }

  /** At restore: each move a stop cut between its withdraw and its send goes on (`#finishMove`), signed by whoever the
   *  log says withdrew it, when the log of one of this session's runs shows a person's withdraw took the message; any
   *  other is dropped, its message where it was. An ending session takes no message: its moves are dropped. */
  #resumeMoves(): void {
    const folder = this.#ctx.paths.sessionDir(this.sessionId)
    const moves = readMoves(folder)
    if (moves.length === 0) return
    const session = this.#ctx.store.getSession(this.sessionId)
    if (this.#finished || this.#ending || session === undefined || session.status === "ending") {
      this.#writeMoves([])
      return
    }
    for (const move of moves) {
      const taken = session.run_ids.includes(move.run_id)
        ? this.#ctx.transcript.withdrawn(move.run_id, move.from, move.seq)
        : null
      if (taken === null || taken.by === null) {
        this.#dropMove(move)
        continue
      }
      this.#finishMove({ ...move, by: taken.by }, taken.message).catch((error) =>
        this.#log(`session ${this.sessionId}: a moved message waits for the next start (${errorName(error)})`),
      )
    }
  }

  /** Records `move` before its withdraw; a failed write refuses the move. */
  #recordMove(move: Move): void {
    const folder = this.#ctx.paths.sessionDir(this.sessionId)
    this.#writeMoves([...readMoves(folder).filter((m) => !sameMove(m, move)), move])
  }

  /** Drops the record of `move`; a failed write is logged, and the next start finds the message where it is. */
  #dropMove(move: Move): void {
    const folder = this.#ctx.paths.sessionDir(this.sessionId)
    try {
      this.#writeMoves(readMoves(folder).filter((m) => !sameMove(m, move)))
    } catch (error) {
      this.#log(`session ${this.sessionId}: a move's record can't be dropped (${errorName(error)})`)
    }
  }

  #writeMoves(moves: readonly Move[]): void {
    writeMoves(this.#ctx.paths.sessionDir(this.sessionId), moves)
  }

  /** Whether the session's flow keeps a queue: it is a chat whose flow declares the queue as an inbox input, by its
   *  spec's shape. A flow whose shape can't be read keeps none; an SOP thread keeps none. */
  async #keepsQueue(session: SessionRecord): Promise<boolean> {
    const { chat, shape } = await this.#specOf(session)
    return chat !== null && shape?.inboxes.has(chat.queue) === true
  }

  /** The `/model` choice the session's flow takes as a person's action (`ModelChoice`), or null: it declares a
   *  `model` input of that choice, which the office starts it on, and keeps a queue, where the action waits for the
   *  next turn (an SOP's is the chat's `queued`, `perTurnModel`). A chat takes only a connection's choice, since its
   *  run moves between connections. Read once, from the spec's shape. A flow that takes none gets its model in its
   *  run's config, and keeps it: a switch is refused (`409 model_fixed`). */
  async #choiceOf(session: SessionRecord): Promise<ModelChoice | null> {
    if (this.#choice === undefined) {
      const { chat, shape } = await this.#specOf(session)
      const keeps = chat === null ? shape !== null && perTurnModel(shape) : await this.#keepsQueue(session)
      const choice = keeps ? (shape?.choice ?? null) : null
      this.#choice = chat !== null && choice !== "connection" ? null : choice
      this.#namesProvider = shape?.namesProvider === true
    }
    return this.#choice
  }

  /** Whether the session's flow takes a person's `/model` choice (`#choiceOf`). */
  async #takesModel(session: SessionRecord): Promise<boolean> {
    return (await this.#choiceOf(session)) !== null
  }

  /**
   * One of run `runId`'s background notes landed (yian's `onNote`, from the worker that runs the call, parked or not).
   * A call yian settled at a re-attach with its work possibly still running here (`settlesKeptWork`) has that work
   * stopped. An end or a running call's note is shown to clients as it lands, and a note a withdraw took is dropped from
   * their view (`#showNote`). For the session's current run, an end or a loud note wakes the agent as a message does
   * (`#wakeForNote`); a quiet one, a hold's, a refusal or a take waits for the agent's next turn. A note of a run a
   * fresh run replaced wakes nothing. Nothing once the session is ending, finished or closed.
   */
  async #backgroundNote(runId: string, frame: Frame): Promise<void> {
    // The spec is built by then: a worker ran the run.
    if (settlesKeptWork(frame) && typeof frame.handle === "string" && this.#spec !== null) {
      this.#stopDetached(this.#spec, [{ handle: frame.handle }])
    }
    this.#showNote(runId, frame)
    if (runId !== this.#runId) return
    if ((frame.kind !== "end" && frame.kind !== "note") || frame.quiet === true) return
    await this.#wakeForNote()
  }

  /** Shows clients background note `frame` of run `runId`, one of the session's runs, which yian sent into the run
   *  itself: an end, or a note the call sent while it ran, quiet or not, as the transcript shows it (an instrument's
   *  note, named by its label), unread until the run reads it, when the live relay shows it again; a note a withdraw
   *  took (`taken`) is dropped from their view, and so is one that a hold took back, once it is sent again. A cancel's
   *  quiet note is an action the chat doesn't show. */
  #showNote(runId: string, frame: Frame): void {
    if (!Number.isSafeInteger(frame.seq) || !this.#ctx.store.getSession(this.sessionId)?.run_ids.includes(runId)) return
    const seq = frame.seq as number
    if (frame.kind === "taken") {
      this.#publishRemoved(messageId(runId, seq))
      return
    }
    if (frame.kind !== "end" && frame.kind !== "note") return
    try {
      const message = this.#ctx.transcript.sentMessage(this.sessionId, runId, seq)
      if (message === null) return
      if (frame.kind === "end") {
        const before = this.#endsShown.get(String(frame.handle))
        if (before !== undefined && before !== message.id) this.#publishRemoved(before)
        this.#endsShown.set(String(frame.handle), message.id)
      } else {
        const before = this.#ctx.transcript.heldBefore(runId, seq)
        if (before !== null) this.#publishRemoved(before)
      }
      if (message.unread) this.#ctx.live.unreadShown(runId, message.id)
      this.#ctx.bus.publishLive({ type: "message.updated", session_id: this.sessionId, data: message })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a background note can't be shown (${errorName(error)})`)
    }
  }

  /**
   * A background note landed, or a call let go by its worker ended (its instrument's `unattached`): a running worker's
   * reply reads it as a steer, and once its run call ends (now, if it already sent its result) the run is advanced
   * again, in case the note came after its take; a run at rest is advanced now, which takes the note, or re-attaches the call and takes its end, as a message
   * wakes it. While the notes are held (`#holdsNotes`) nothing moves: their release sends them, and wakes it then.
   */
  async #wakeForNote(): Promise<void> {
    if (this.#closed || this.#finished || this.#ending || this.#runId === null || this.#unadmitted) return
    // A note of a reply at work in a chat the rules refuse by now is held at once: unread, it would start the next one.
    await this.#weigh()
    if (this.#holdsNotes()) return
    const session = this.#ctx.store.getSession(this.sessionId)
    if (session === undefined || !LIVE.includes(session.status) || session.status === "ending") return
    // A worker's run call under way, or ended and not yet parked or gone: its end advances the run again.
    if (this.#run !== null && this.#run.worker !== null) {
      this.#readvance = true
      return
    }
    await this.#spawnQuietly("advance")
  }

  /** Whether Esc holds what it stopped now: not while a person's message since is on its way, which takes it along. */
  get #hushed(): boolean {
    return this.#escHolds && this.#spoken.size === 0
  }

  /** Whether the run's background notes are held now: after Esc until a person speaks or answers (`#hushed`), and
   *  while the cap tree is over its cost cap, until a raise, or the rules refuse the chat's own flow, until a message
   *  passes, unless the session is ending. */
  #holdsNotes(): boolean {
    return this.#hushed || (!this.#ending && (this.#capped() || this.#denied !== null))
  }

  /** Tells the worker that runs the run, or the parked one, to hold the run's background notes or let them go
   *  (`Worker.holdNotes`), when that changed; each job a spawn starts holds them as `#holdsNotes` says then. A release
   *  sends the notes it held, which wake the run. Without `parked`, as a message to the run follows, a parked worker
   *  isn't told: the message's job sets its hold, or, when another worker takes the run (on another connection), that
   *  one re-attaches the calls and sends what they owe, which a release under way as the parked one closes would send
   *  out of the chat's view. */
  #syncHold({ parked = true }: { parked?: boolean } = {}): void {
    const hold = this.#holdsNotes()
    if (hold === this.#holding) return
    const running = this.#run?.worker ?? null
    if (!parked && running === null && this.#parked !== null) return
    this.#holding = hold
    const worker = running ?? this.#parked?.worker ?? null
    worker?.holdNotes(hold).catch((error: unknown) => {
      this.#log(`session ${this.sessionId}: its notes' hold can't be sent (${errorName(error)})`)
    })
  }

  /** The names the SOP threads started from this session sign its inbox with that may still send it something
   *  (`Store.threadSigners`), which its run's background calls' labels avoid (yian's `background.signers`). None when
   *  they can't be read. */
  #threadSigners(): string[] {
    try {
      return this.#ctx.store.threadSigners(this.sessionId)
    } catch (error) {
      this.#log(`session ${this.sessionId}: its threads' names can't be read (${errorName(error)})`)
      return []
    }
  }

  /**
   * A thread started from this session was stored or changed: the worker that runs the run, or the parked one, gets
   * the names its threads sign its inbox with now (`#threadSigners`), when they changed, so a background call that
   * moves after reads as none of them. Each job a spawn starts carries them as they are then. Nothing once closed or
   * finished, or with no worker.
   */
  threadsChanged(): void {
    if (this.#closed || this.#finished) return
    const worker = this.#run?.worker ?? this.#parked?.worker ?? null
    if (worker === null) return
    const labels = this.#threadSigners()
    const sent = JSON.stringify(labels)
    if (sent === this.#signing) return
    this.#signing = sent
    worker.signers(labels).catch((error: unknown) => {
      this.#log(`session ${this.sessionId}: its threads' names can't be sent (${errorName(error)})`)
    })
  }

  /** A person spoke or answered: the background notes held since Esc go (`#syncHold`), and the Esc goes to the run no
   *  more, unless it is `esc`. */
  #unhush({ esc = null }: { esc?: UntoldEsc | null } = {}): void {
    this.#escHolds = false
    this.#spoken.clear()
    this.#untoldEsc = esc
    this.#recordHold()
    this.#syncHold()
  }

  /** Records whether Esc holds the chat's notes (`#escHolds`), for the next office start (`readNotesHeld`). A record
   *  that can't be written or removed is logged, and the hold is right until the office restarts. */
  #recordHold(): void {
    try {
      writeNotesHeld(this.#ctx.paths.sessionDir(this.sessionId), this.#escHolds, this.#untoldEsc)
    } catch (error) {
      this.#log(`session ${this.sessionId}: the hold on its notes can't be recorded (${errorName(error)})`)
    }
  }

  /** Gives what waits in `#next` to the run, in order: to a running worker now, else to a job, which starts now when
   *  no worker runs, or at the lingering worker's exit. */
  async #flushNext(): Promise<void> {
    if (this.#next.length === 0) return
    const run = this.#run
    if (run === null) {
      await this.#spawnQuietly("advance")
      return
    }
    if (run.worker === null || run.outcome !== null) return
    for (const p of this.#next.splice(0)) await this.#give(p)
  }

  /**
   * End: the session is `ending` at once, the workspace is interrupted, the terminal closed and the office tool calls
   * in flight are answered `INTERRUPTED_CALL` (as by Esc), and its run gets an `interrupt` (while a reply or its fold
   * runs, or the agent waits on a model question) and a `close` of its inbox, whose turn then reads it closed, so the
   * run succeeds and the session ends. Resolves once they are queued; a second End does nothing. A spawn for them that
   * fails fails the session, and End throws its error. Over the cost cap a waiting run is ended the same way; a reply
   * that runs is stopped, and a run stopped, crashed or unknown, or one a fresh run was to replace, is cancelled,
   * ending the session `ENDED_OVER_CAP`; its transcript then shows what the run never read, what the cap's cut took
   * back and what waited for the fresh run as not sent. While the rules refuse the chat's own flow the run is cancelled
   * too, whatever it does (`ENDED_REFUSED`): reading its inbox closed, the flow would go on to its other steps.
   * An SOP thread has no inbox to close: End is its Stop (`#stopThread`). Refused with `404 not_found` (the session
   * row is gone), `409 not_live` or `503 stopping`.
   */
  end(): Promise<void> {
    return this.#command(async () => {
      const session = this.#session()
      if (this.#endUnstored !== null) throw storeUnwritable()
      // A queued start stops with no run.
      if (this.#finished || !LIVE.includes(session.status) || (this.#runId === null && !this.#unadmitted)) {
        throw new HarnessError(409, "not_live", `session ${this.sessionId} has no live run`)
      }
      if (this.#ending) return
      // Stop needs no spec: a thread whose folder is gone stops all the same.
      if (this.#thread) this.#stopThread()
      else await this.#end(session)
    })
  }

  /** The office stops the SOP thread, not a person: as Stop (`end`), its run's office end reason `why` and its result
   *  `result`. A queued start stops with no run. Refused `422 not_supported` for a chat, and as `end` is. */
  stop(why: string, result: string): Promise<void> {
    return this.#command(async () => {
      if (!this.#thread) throw new HarnessError(422, "not_supported", "only an SOP thread is stopped so")
      const session = this.#session()
      if (this.#endUnstored !== null) throw storeUnwritable()
      if (this.#finished || !LIVE.includes(session.status) || (this.#runId === null && !this.#unadmitted)) {
        throw new HarnessError(409, "not_live", `session ${this.sessionId} has no live run`)
      }
      this.#stopThread(why, result)
    })
  }

  /** Stop: the SOP thread ends now. Its workspace is interrupted, its terminal and instruments closed and its office
   *  tool calls in flight answered, as End does; then the session ends with its run's office end reason `why`
   *  (`STOPPED` by default) and `result` if given, and the run gets the hard stop's `cancel` (`#finish`). */
  #stopThread(why = STOPPED, result: string | null = null): void {
    this.#interruptShells()
    void this.#closeShells()
    this.#approvals.stop()
    this.#answerCalls()
    this.#finish("ended", null, why, this.#run, { result })
  }

  /** Marks the session ending, interrupts the workspace, closes the terminal and answers the office tool calls in
   *  flight (as Esc does), and queues its run's `interrupt` (while a reply or its fold runs, `replying`, a run call
   *  works given a message since its turn last waited, or the agent waits or was cut short) and `close`, spawning when
   *  no worker runs. A run restore found ended in yian ends the session at once, as that run did. */
  async #end(session: SessionRecord, replying = this.#turnWorks()): Promise<void> {
    if (this.#thread) {
      // An SOP thread has no inbox to close: End is its Stop.
      this.#stopThread()
      return
    }
    const refused = (await this.#weigh()) !== null
    if (this.#unresumable?.why === null) {
      // Yian ended the run: nothing is left to close, so the session ends as the run did; but one that failed, over the
      // cap or refused by the rules, ends below, so what it never read shows as not sent.
      const ended = this.#unresumable.finished
      if (ended?.status === "succeeded" || (!refused && !this.#capped())) {
        this.#finish(ended?.status === "succeeded" ? "ended" : "failed", ended, null)
        return
      }
    }
    // Stored first: an End whose write fails leaves the session as it was, so End can be tried again.
    this.#ctx.store.updateSession(this.sessionId, notWaiting("ending"))
    this.#ending = true
    // A reply blocked on a sandboxed call or an office tool call can't read the interrupt until the call returns;
    // and nobody will read what it returns, even when the end below fails. Every command ends with the session.
    this.#interruptShells()
    this.#closeShells()
    this.#approvals.stop()
    this.#answerCalls()
    if (refused) {
      this.#finish("ended", null, ENDED_REFUSED)
      return
    }
    let chat: ChatFlow
    try {
      // Restore may not have built the spec, and a folder gone or unsafe since fails its build.
      chat = await this.#chatOf(session)
    } catch (error) {
      throw this.#cantEnd(error)
    }
    await this.#takeBackSettled()
    const capped = this.#capped()
    const rests = this.#rested && !this.#wakesAgent(this.#waits ?? [])
    if (capped && this.#run === null && (!rests || (await this.#wouldReplace().catch(() => false)))) {
      // The reply was stopped at the cap, crashed or is unknown, or a settled call would wake the agent: an advance
      // would spend, so the run is cancelled and the session ends. A settled turn take doesn't: it reads its
      // messages with the close, and the flow skips the reply once closed. A fresh run that is due never starts now:
      // its first take may wake with what waited for it before it reads the close. What the cap's cut took back, and
      // what waited, stays out of the run, and the transcript shows it as never sent.
      this.#finish("ended", null, ENDED_OVER_CAP)
      return
    }
    // What the cap's cut took back goes back, so the person's messages show, unread and unanswered, as any message
    // the chat never answered: after End's interrupt, so a reply they would start stops before its model call, and
    // ahead of the close below and of any stop.
    const back = this.#runId !== null && capped ? await this.#takenBack(this.#runId, { ending: true }) : []
    const run = this.#run
    // The turn's take reads the queue too, and ends only once both are closed; it reads what it holds with them, so a
    // message it holds is never answered. A flow that keeps no queue refuses its close, and a take of other inboxes
    // gets them closed once it waits on them. No take reads the fold's steer inbox, so it needs no close.
    const inboxes = [chat.inbox, chat.queue]
    this.#endClosed = { runId: this.#runId!, inboxes: new Set(inboxes) }
    const ops: Delivery[] = inboxes.map((name) => ({ id: newId(), op: "close", inbox: name }))
    // A run call at work that was given a message since its turn last waited may be starting that turn's reply, which
    // this actor hasn't heard of yet (the take read it, the reply's frame isn't here): stopped too, as Esc stops one.
    const working = run !== null && run.worker !== null && run.outcome === null && run.turnPending
    // For the turn, with no fence, on each inbox Esc interrupts: the session ends, so a fold at work stops now, and a
    // reply that starts before the close lands is stopped before its model call.
    if (replying || working || this.#agentWaits() || this.#cutShort) {
      const steer = await this.#escInboxes(session)
      ops.unshift(...steer.map((name): Delivery => ({ id: newId(), op: "interrupt", inbox: name, until: "turn" })))
    }
    // End's interrupt goes first, ahead of the messages waiting for the run too, so a reply one of them would start
    // stops before its model call; then what the cap's cut took back, then the messages held since, which End refuses,
    // and the close, whose take reads them all unanswered. A running worker takes each as it is given.
    this.#takeHeld()
    const held = this.#next.splice(0)
    let spawn = false
    for (const op of ops.filter((op) => op.op === "interrupt")) spawn = (await this.#give(new Pending(op))) || spawn
    for (const p of back) spawn = (await this.#give(p)) || spawn
    this.#next.push(...held)
    spawn ||= held.length > 0 && this.#run === null
    for (const op of ops.filter((op) => op.op !== "interrupt")) spawn = (await this.#give(new Pending(op))) || spawn
    // A reply running over the cap is cut; the run then reads its inbox closed, as a stopped reply's does.
    if (capped && run !== null) this.#stopAtCap(run)
    if (!spawn) return
    try {
      // While ending, a waiting run gets a real advance even over the cap: its take reads the inbox closed, so no
      // model call happens.
      await this.#spawn("advance")
    } catch (error) {
      throw this.#cantEnd(error)
    }
  }

  /** Fails the ending session whose end can't start (`#cantStartWhy`), unless the office stops, and returns the
   *  error End throws for `error`. */
  #cantEnd(error: unknown): HarnessError {
    if (error instanceof RegistryClosed || this.#closed) return stopping()
    this.#log(`session ${this.sessionId} can't end (${errorName(error)})`)
    // Left open it could never be ended.
    this.#finish("failed", null, this.#cantStartWhy())
    return this.#wakeError(error)
  }

  /**
   * At office start: picks the session up from where yian's log says its run stands. A run yian ended keeps that end:
   * an ending session ends as the run did; any other sleeps, its questions stale, until a fresh run. An unreadable log
   * (a line over `LINE_CAP` among them), or one that ends inside its run start (`unstarted`: its inputs were never
   * recorded, so nothing can resume it), fails an ending session (`COULDNT_RESUME`); a run that never started has an
   * ending session ended again; a run that started and whose log is gone, unreadable or `unstarted` is lost
   * (`#markLost`), so it ends `COULDNT_RESUME` and the next message starts a fresh run without its history, and an
   * ending session with a missing log is ended again; a fresh run that never started is replaced at once from the run
   * it took over from; any other sleeps until a fresh run, one that never started recorded `COULDNT_START` at once. A
   * fresh run still to get some of what it carries (`Held.seed`) is replaced the same way, or, once it has read some,
   * advanced to get the rest; but when Esc came since the last person's message, all that waits for the next one. A
   * waiting run's questions are reconciled and it sleeps, its timer armed, unless it can wake now. Over the cost cap
   * any run sleeps. Any other run is advanced, and an ending session ended again. An Esc the run may not have heard of
   * goes with its run call (`#takeEsc`), so the turn it was to stop stays stopped. A spec refused for its folder
   * (missing or unsafe) leaves a session that isn't ending asleep, a waiting run's timer armed and its questions
   * reconciled by the first spec built; the next message checks the folder again. Any other failure is logged by its
   * type and fails the session, unless the office stops. Does nothing a second time, or once a worker runs or the
   * session finished; `503 stopping` after `close`. An SOP thread's run is the thread: a run yian ended ends it the
   * same way (succeeded ends it, failed fails it, cancelled stops it); a run that never started (no log and no start,
   * or a log cut inside its run start) is queued again, as is a start never admitted, and admitted in turn (`#admit`);
   * a lost or unreadable log fails it (`COULDNT_RESUME`); a run at rest has its connection checked (`#threadCheck`), so
   * a changed one shows it paused. Every thread whose run must advance asks for a slot first (`#slot`). Resolves to
   * whether it is a chat whose reply the crash this start follows (`crashed`) cut off.
   */
  restore({ crashed = false }: { crashed?: boolean } = {}): Promise<boolean> {
    return this.#command(async () => {
      if (this.#restored || this.hasWorker || this.#finished) return false
      this.#restored = true
      this.#restoring = true
      // An Esc's hold outlasts the office: nothing the restore starts answers a note before a person speaks. A thread,
      // which may never hear from one, has none.
      const folder = this.#ctx.paths.sessionDir(this.sessionId)
      this.#escHolds = !this.#thread && readNotesHeld(folder)
      this.#untoldEsc = readUntoldEsc(folder)
      try {
        // So an end here clears it.
        ;({ raised: this.#raised, crashes: this.#crashes } = this.#held())
        // Ahead of any run call, which takes them along.
        this.#heldUnread = true
        await this.#retryLeft()
        this.#takeHeld()
        await this.#restore(crashed)
        // A start queued, or queued again here, asks for its slot within the restore, so the starts keep their order.
        if (this.#unadmitted) await this.#admit()
        this.#resumeMoves()
        this.#hostCards.resume()
        // What the cap's cut took back just before the office stopped goes back now, shown unread: over the cap, or
        // when the session's folder says some may not have gone back (a raise came first). No other session's log is
        // read for it.
        const cut = this.#takenBackRun() ?? (this.#capped() ? this.#runId : null)
        if (cut !== null && !this.#finished) await this.#takenBack(cut)
        // Under the cap they wait for the raise below, or, after Esc or a start that failed, for the next message.
        if (this.#next.length > 0 && (this.#ending || this.#capped()) && !this.#finished && this.#run === null) {
          await this.#spawnQuietly("advance")
        }
        // The office stopped at a raise before what that starts had run: it starts now, as the raise would have it.
        if (this.#raised && !this.#finished && !this.#ending) {
          if (this.#capped()) this.#setRaised(false)
          else await this.#wakeAfterRaise(this.#session())
        }
      } catch (error) {
        this.#log(`session ${this.sessionId} can't be restored (${errorName(error)})`)
        // The office stops: the session stays as it was, for the next office.
        const stops = error instanceof RegistryClosed || (error instanceof HarnessError && error.code === "stopping")
        // A thread whose start can't be admitted (its folder gone or unsafe) tells its starter why.
        const result = this.#unadmitted ? cantStart(error) : null
        if (!stops && !this.#closed) this.#finish("failed", null, this.#cantStartWhy(), this.#run, { result })
      } finally {
        this.#restoring = false
        this.#trySettle("at restore")
      }
      return this.#cutOff && !this.#thread
    })
  }

  /** Whether nothing of run `runId`, cut off at `steps` with `done` of its calls and nodes finished, is resumed by
   *  itself: the office went down with it there `MAX_CRASHES` times in a row, the crash this office's start follows, if
   *  one did (`crashed`), included. A chat then says so, once, in its `model_note` too: nobody hears a notice of an
   *  office's start. */
  #crashedOut(crashed: boolean, runId: string, steps: readonly string[], done = 0, unread?: number): boolean {
    const max = this.#maxCrashes()
    const at = [...steps].sort()
    const last = this.#crashes
    // A call that finished since the crash before is progress, as a step that ended is.
    const same =
      last?.run_id === runId && last.unread === unread && isDeepStrictEqual(last.steps, at) && done <= last.done
    const before = same ? last.count : 0
    const count = crashed && before < max ? before + 1 : before
    if (count > before) {
      this.#crashes = { run_id: runId, steps: at, done, count, unread }
      this.#cutOff = true
    }
    if (count < max) return false
    // Or a raise before this crash would start it again at each start. One since then starts what waited for it.
    if (count > before) this.#setRaised(false)
    if (count > before && !this.#thread) {
      this.#log(`session ${this.sessionId}: the office went down ${count} times in a row with its reply, which rests`)
      this.#setNote(CRASHED_NOTE)
      this.#notice(CRASHED_NOTE)
      this.#recordHeld(() => ({ crashes: this.#crashes }))
    }
    return true
  }

  #maxCrashes(): number {
    return MAX_CRASHES[this.#thread ? "thread" : "chat"]
  }

  /** What the run was stopped at is behind it: the workers' deaths and the office's crashes count from none. */
  #startOver(): void {
    this.#deaths = 0
    if (this.#crashes === null) return
    this.#crashes = null
    this.#recordHeld(() => ({ crashes: null }))
  }

  /** An admitted thread that lost its worker before the run started gets a new run id on every retry.
   *  Count against its first admission. A thread still in the queue has made no attempt. */
  #startCrashedOut(session: SessionRecord, crashed: boolean): boolean {
    if (!this.#crashedOut(crashed, session.run_ids[0]!, [])) return false
    const result = "Failed: the office went down three times while starting this thread."
    this.#finish("failed", null, OFFICE_CRASHED, this.#run, { result })
    return true
  }

  /** Leave the message and any finished steps for a fresh run when the person next speaks. */
  #restAfterCrashes(runId: string): void {
    this.#unresumable = { why: OFFICE_CRASHED, finished: null }
    this.#ctx.store.endRun(runId, OFFICE_CRASHED)
    this.#staleQuestions([runId])
  }

  async #restore(crashed: boolean): Promise<void> {
    const session = this.#session()
    if (!LIVE.includes(session.status)) return
    const runId = this.#runId
    if (this.#thread && (runId === null || this.#unadmitted)) {
      // A start never admitted, or queued again: it asks for its slot in turn (`restore`).
      this.#queueAgain()
      return
    }
    if (runId === null) {
      // The office stopped before its first run was stored.
      this.#finish("failed", null, COULDNT_START)
      return
    }
    const ending = session.status === "ending"
    if (!fs.existsSync(this.#logOf(runId)) && this.#thread && !ending) {
      // Its start is queued again when its run never started, and the thread fails when its log is gone
      // (`#threadCheck`).
      if (!this.#ranStarted(runId) && this.#startCrashedOut(session, crashed)) return
      await this.#threadAtRestore()
      return
    }
    if (!fs.existsSync(this.#logOf(runId))) {
      const lost = this.#ranStarted(runId)
      if (lost) {
        this.#log(`session ${this.sessionId}: its run's log is gone`)
        this.#markLost(runId)
      }
      const before = session.run_ids.slice(0, -1)
      const replaces = before.length > 0
      // What the run before left open ends once a fresh run has started (`#staleReplaced`).
      const last = before.findLastIndex((id) => fs.existsSync(this.#logOf(id)))
      if (!lost) this.#replaced = before.slice(Math.max(last, 0))
      if (ending) await this.#end(session, false)
      // The office stopped as it replaced the run before: another fresh run takes over what that one left.
      // After an Esc the next message does.
      else if (!lost && replaces && !this.#hushed) {
        const from = this.#held().seed?.from ?? before[Math.max(last, 0)]!
        if (!this.#crashedOut(crashed, from, [])) await this.#spawnQuietly("advance")
      } else if (!lost && replaces) this.#wentOn()
      // Its worker never started it. Recorded now, so the run lists as failed from the start on, not only once the
      // next message's fresh run replaces it (that end then writes nothing).
      else if (!lost) this.#ctx.store.endRun(runId, COULDNT_START)
      return
    }
    const { seed, uncancelled } = this.#held()
    if (uncancelled.length > 0) await this.#cancelReplaced([])
    if (seed?.run_id === runId) {
      // The office may have stopped before it heard that this one started.
      this.#tellStopped(session, this.#endedCalls(seed.from))
      this.#staleQuestions(session.run_ids.slice(session.run_ids.indexOf(seed.from), -1))
    }
    if (seed?.run_id === runId && this.#ctx.transcript.takes(runId).length > 0) {
      // One that has read some of what it was to carry goes on, and is given the rest.
      await this.#cancelReplaced([seed.from])
      await this.#restLeft()
      this.#takeHeld()
    } else if (seed?.run_id === runId) {
      // The fresh run never got all it was to carry: another takes its place (`#seed`) now, or for one begun over the
      // cap once that is raised (`restore`), or, after an Esc too, at the next message.
      this.#unresumable = { why: WORKER_REPLACED, finished: null }
      this.#needsAdvance = true
      this.#runsStarted.add(runId)
      if (ending) await this.#end(session, false)
      else if (!seed.hold && !this.#hushed && !this.#crashedOut(crashed, seed.from, [])) {
        await this.#spawnQuietly("advance")
      }
      return
    }
    let inspection: RunInspection | null = null
    try {
      inspection = inspectRun(this.#logOf(runId), { maxLineBytes: LINE_CAP })
      this.#runsStarted.add(runId)
    } catch (error) {
      this.#log(`session ${this.sessionId}: its run's log can't be read (${errorName(error)})`)
    }
    // A log cut inside its run start never recorded the run's inputs: nothing can resume it, as with no log.
    if (inspection?.status === "unstarted") this.#log(`session ${this.sessionId}: its run's log ends inside its run start`)
    if (inspection === null || inspection.status === "unstarted") {
      if (ending) this.#finish("failed", null, COULDNT_RESUME)
      // Nothing of a run cut inside its start ran, so a thread's start is queued again; one that can't be read is lost.
      else if (this.#thread) {
        if (inspection !== null && this.#startCrashedOut(session, crashed)) return
        await this.#threadAtRestore({ why: inspection === null ? COULDNT_RESUME : COULDNT_START })
      } else this.#markLost(runId)
      return
    }
    const status = inspection.status
    if (this.#thread && (status === "succeeded" || status === "failed" || status === "cancelled")) {
      // A thread's run is the thread: it ends as its run did.
      const finished = endedFrame(runId, inspection, this.#source(await this.#ranProvider(runId)))
      if (status === "failed") this.#finish("failed", finished, null)
      else if (status === "cancelled") this.#finish("ended", finished, STOPPED)
      else {
        // The log's records don't hold the output it succeeded with: yian reads it back.
        const read = await this.#finishedResult(runId)
        if ("frame" in read) this.#finish("ended", read.frame, null)
        else this.#finish("ended", finished, null, this.#run, { result: unreadOutput(read.why) })
      }
      return
    }
    if (status === "succeeded" || status === "failed" || status === "cancelled") {
      // How yian ended the run, kept so no office end reason or hard stop hides it.
      this.#unresumable = { why: null, finished: endedFrame(runId, inspection, this.#source(await this.#ranProvider(runId))) }
      if (ending) {
        await this.#end(session, false)
      } else {
        // Its calls can't be answered any more.
        this.#staleQuestions([runId])
      }
      return
    }
    if (status === "waiting") {
      this.#waits = inspection.waits.map((wait) => ({
        node: wait.node,
        call_id: wait.callId,
        tool: wait.tool,
        inbox: wait.inbox,
        deadline: wait.deadline,
        settled: wait.settled,
        held: wait.held,
      }))
      this.#rested = true
    } else if (!ending && this.#crashedOut(crashed, runId, inspection.inFlight, finishedSteps(this.#logOf(runId)))) {
      if (this.#thread) {
        const source = this.#source(await this.#ranProvider(runId))
        const steps = [...new Set(inspection.inFlight.map((id) => nodePath(id, source)))].join(", ")
        const result = `Failed: the office went down three times at the same step (${steps}).`
        this.#finish("failed", null, OFFICE_CRASHED, this.#run, { result })
        return
      }
      this.#restAfterCrashes(runId)
      return
    }
    let spec: RunSpec
    try {
      spec = await this.#specOf(session)
    } catch (error) {
      // As without a restart: the next message checks the folder again. Left open, an ending session could never
      // be ended, so it still fails.
      if (ending || !folderRefused(error)) throw error
      this.#log(`session ${this.sessionId}: its folder can't be used at restore (${errorName(error)})`)
      if (status === "waiting") {
        this.#reconcileDue = runId
        this.#arm(this.#waits ?? [])
      }
      return
    }
    if (spec.chat && !ending && (status === "crashed" || status === "stopped")) {
      this.#waits = waitingTurn(this.#logOf(runId), spec.chat, inspection)
    }
    // The run can stop one turn and begin the queued one before the office hears back. Don't stop both.
    const pending = this.#untoldEsc
    if (pending?.run_id === runId && pending.after !== undefined && !ending && spec.chat) {
      const person = pending.by ?? (await this.#owner(session))
      if (loggedStops(this.#logOf(runId), pending.after, person, false).has(spec.chat.inbox)) {
        this.#escs = "logged"
        this.#escHeard(pending)
      }
    }
    const capped = this.#capped()
    if (status === "waiting") {
      await this.#reconcile(session, spec, runId)
      const unread = this.#unreadAnswers([]).length > 0
      // A background call the office's stop let go: the advance re-attaches it, or takes its end.
      const loose = inspection.background.some((call) => call.state === "open" && !call.live)
      // A message no run has, as the office stopped with it on its way: it goes to this one now.
      const esc = this.#escWaits(session)
      const waits = esc || (!this.#hushed && this.#next.length > 0)
      if (!ending && (capped || (!inspection.ready && !unread && !loose && !waits))) {
        // Over the cap the answer goes with the advance a raise starts.
        if (unread) this.#needsAdvance = true
        this.#arm(this.#waits ?? [])
        await this.#threadAtRest()
        return
      }
      // A send can wake a waiting run before any node starts. Count only retries of the same unread message.
      if (!ending && inspection.ready && spec.chat && !this.#hushed && !esc) {
        const first = inspection.unread.find(({ inbox }) => inbox === spec.chat?.inbox)
        if (first && this.#crashedOut(crashed, runId, [], 0, first.seq)) {
          this.#restAfterCrashes(runId)
          return
        }
      }
      // So connections that can't be read now pause it.
      this.#needsAdvance = true
    } else if (capped && !ending) {
      // Stopped, crashed or still held by a writer the reaper missed: a raise advances it.
      await this.#threadAtRest()
      return
    }
    if (ending) {
      await this.#end(session, this.#chat?.turnWorks(inspection.inFlight) ?? false)
      return
    }
    // A run at work when the office went, let go by its stop or cut off by a crash, held a slot then: it asks for one
    // first. A run the cap stopped is no different from a woken one.
    this.#resuming = status === "running" || status === "crashed"
    try {
      await this.#spawn("advance")
    } catch (error) {
      this.#log(`session ${this.sessionId}: a worker can't start at restore (${errorKind(error)})`)
      // The office stops: the session stays as it was, for the next office.
      if (error instanceof RegistryClosed || this.#closed || this.#paused !== null) return
      this.#finish("failed", null, this.#cantStartWhy())
    } finally {
      // A wait for a slot keeps the ask it was made with; any later run call is a wake.
      this.#resuming = false
    }
  }

  /** At restore, an SOP thread whose run can't be advanced as it is: its run call decides it (`#threadFresh`), from
   *  `replace` when restore found why, else from the check before it (`#threadCheck`). A run call that can't start
   *  fails the thread, unless the office stops. */
  async #threadAtRestore(replace: { why: string } | null = null): Promise<void> {
    try {
      await this.#spawn("advance", replace === null ? {} : { replace: { why: replace.why, finished: null } })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a worker can't start at restore (${errorKind(error)})`)
      if (!(error instanceof RegistryClosed) && !this.#closed) this.#finish("failed", null, this.#cantStartWhy())
    }
  }

  /** At restore, an SOP thread whose run rests: its connection is checked, so it shows paused while the connection
   *  differs from what its run started on, and a pause the last office noted goes once it is back. A check that fails
   *  is logged by its type; the next run call checks again. */
  async #threadAtRest(): Promise<void> {
    if (!this.#thread) return
    try {
      if ((await this.#threadCheck()) === null) this.#wentOn()
    } catch (error) {
      this.#log(`session ${this.sessionId}: its run's connection can't be checked (${errorName(error)})`)
    }
  }

  /** Settles run `runId`'s questions against yian's open calls, through the handlers a spawn of the run builds from
   *  `spec`; a failure, a log line over `LINE_CAP` among them, is logged by its type. */
  async #reconcile(session: SessionRecord, spec: RunSpec, runId: string): Promise<void> {
    try {
      // The thread's person: the questions it rebuilds are theirs.
      await this.#pinsOf(session)
      const permissions = await this.#approvals.permissions(runId, this.#onQuestion)
      const tools = spec.groups({ session, runId, onQuestion: this.#onQuestion, permissions })
      const ask = tools.company?.ask_question
      const calls = pendingCalls(this.#logOf(runId), { maxLineBytes: LINE_CAP })
      await this.#ctx.answers.reconcile(runId, calls, {
        askUser: this.#askUser(session, runId),
        askQuestion: ask && ((args, callId) => ask.call(args, { callId })),
      })
      // The calls the gate held, which yian keeps holding: each is decided again, as the rules read now.
      this.#approvals.settleHolds(runId, calls)
    } catch (error) {
      this.#log(`session ${this.sessionId}: its run's questions can't be reconciled (${errorName(error)})`)
    }
  }

  /** The handler of yian's ask slot for run `runId` of `session`: its flow's `ask` nodes ask the thread's person; an
   *  ask thread's ask no one, since it only explains. Called once the pinned company is read. */
  #askUser(session: SessionRecord, runId: string): (request: AskRequest, callId: string) => Promise<unknown> {
    return makeAskUser(session, runId, this.#onQuestion, {
      addressee: this.#ask ? null : this.#approverNow(session),
      carried: (question) => this.#ctx.answers.carried(question),
    })
  }

  /** Fails the session: its run, when the run hasn't ended, ends `COULDNT_RESUME` and gets a hard stop; nothing when
   *  the actor already finished or the stored session isn't live. Refused `404 not_found` (the session row is gone)
   *  or `503 stopping` after `close`. */
  fail(): Promise<void> {
    return this.#command(async () => {
      if (this.#finished || !LIVE.includes(this.#session().status)) return
      this.#finish("failed", null, COULDNT_RESUME)
    })
  }

  /**
   * Ends the session with its run's office end reason `why`, as `#finish` ends it (deliveries answered `409
   * not_live`, the run's hard stop); nothing when the actor already finished or the stored session isn't live. A
   * finish queued or in flight before it wins, its run keeping its own end. Refused `404 not_found` (the session row
   * is gone) or `503 stopping` after `close`.
   */
  abandon(why: string): Promise<void> {
    return this.#command(async () => {
      if (this.#finished || !LIVE.includes(this.#session().status)) return
      this.#finish("ended", null, why)
    })
  }

  /**
   * Sets the cost cap of the session's cap tree, its root's, to `usd`, closes the root's "raise the cost cap" item,
   * wakes the session (`#wakeAfterRaise`) and returns the stored session; `raising(true)` runs right before the raise
   * is stored, `raising(false)` if it can't be, and the chat harness then wakes the tree's other threads
   * (`capRaised`). Refused with `422 cap_too_low`
   * (not above the tree's cost so far), `404 not_found` or `503 stopping`.
   */
  setCostCap(usd: number, raising: (raised: boolean) => void = () => {}): Promise<SessionRecord> {
    return this.#command(async () => {
      const { store } = this.#ctx
      const session = this.#session()
      const spent = store.capTreeCost(capRootId(session))
      if (usd <= spent) {
        const why = `the cap must be above the cost so far ($${costFigure(spent)})`
        throw new HarnessError(422, "cap_too_low", why)
      }
      const item = this.#capItem(session)
      this.capRaising(true)
      raising(true)
      try {
        store.updateSession(capRoot(store, session).id, { cost_cap_usd: usd })
      } catch (error) {
        this.capRaising(false)
        raising(false)
        throw error
      }
      if (item !== undefined) store.updateWorkItem(item.id, { status: "done" })
      await this.#wakeAfterRaise(session)
      return this.#session()
    })
  }

  /** Records that its cap tree's cap goes up now (`raised`), which starts what the cap held (`Held.raised`): ahead of
   *  the raise, so an office stopped right after it finds the record, and one stopped before it finds the chat still
   *  capped; or that the raise failed. An SOP thread's restore goes on by itself. */
  capRaising(raised: boolean): void {
    if (!this.#thread && !this.#finished && this.#capped()) this.#setRaised(raised)
  }

  /** Wakes the session after its cap tree's cap was raised on another session of the tree, as `setCostCap` wakes the
   *  session it raised it on (`#wakeAfterRaise`). Nothing once finished. Refused `404 not_found` or `503 stopping`. */
  capRaised(): Promise<void> {
    return this.#command(async () => {
      if (!this.#finished) await this.#wakeAfterRaise(this.#session())
    })
  }

  /** After a raise: with no worker, an `advance` the cap held back starts now, when one was needed, deliveries wait,
   *  a settled call waits, the run's waits are unknown, or it owes its agent an end no parked worker sends
   *  (`#owesEnd`) (with a worker, its exit decides); a queued SOP start is admitted (`#admit`); then the session
   *  settles. What Esc holds starts only when the raise frees a chat its cap held (`#raised`). A spawn that fails
   *  is logged and told the chat (`#raiseFailed`), a settle that fails is logged, and the raise stands. */
  async #wakeAfterRaise(session: SessionRecord): Promise<void> {
    // A raise frees nothing the rules hold.
    await this.#weigh()
    // The background notes the cap held go now, and wake the run.
    this.#syncHold()
    // So does what the cap's cut took back, should a stop have come before it went back.
    if (this.#runId !== null) await this.#takenBack(this.#runId)
    if (this.#unadmitted) {
      await this.#admitQuietly()
      return
    }
    this.#takeHeld()
    const waits = this.#waits
    const held =
      this.#needsAdvance ||
      this.#next.length > 0 ||
      waits === null ||
      waits.some((wait) => wait.settled) ||
      this.#owesEnd()
    const back = this.#hushed && !this.#raised && !this.#ending
    if (held && !back && !this.hasWorker && !this.#finished && this.#runId !== null && LIVE.includes(session.status)) {
      try {
        await this.#spawn("advance")
      } catch (error) {
        // Its deliveries' callers have their answer; the session waits for the next message.
        this.#log(`session ${this.sessionId}: a worker can't start after its cap was raised (${errorKind(error)})`)
        this.#raiseFailed(error)
      }
    }
    if (!this.hasWorker) this.#setRaised(false)
    this.#trySettle("after its cap was raised")
  }

  /** Records whether what a raise starts hasn't run yet (`Held.raised`): from the raise until the run call it starts
   *  ends, can't start (`#raiseFailed`) or isn't needed, or the person presses Esc. A start that waits for its login
   *  after an Esc still has to run. The office's stop, which closes the workers before this actor, leaves it. */
  #setRaised(raised: boolean): void {
    if (this.#raised === raised || this.#closed || this.#ctx.workers.closed) return
    this.#raised = raised
    this.#recordHeld(() => ({ raised }))
  }

  /** What a raise was to start can't start, for `error`: the chat is told so, and waits for its person. Nothing when
   *  the office stops, or the chat finished (which said why). */
  #raiseFailed(error: unknown): void {
    if (!this.#raised || this.#finished || error instanceof RegistryClosed || this.#closed) return
    this.#setRaised(false)
    if (this.#paused !== null) return // its note says why
    this.#notice(`The reply couldn't start${spawnWhy(error)}. Send a message to try again.`)
  }

  /**
   * Switches the session to connection `connection` and `model` (null: the connection's own) as `by` (the owner when
   * null), clears its note and returns the stored session. The run goes on: a reply already running finishes where it
   * is, and `by`'s `/model` action tells the run the new choice ahead of the next message that may start a turn
   * (`#modelTell`); a running worker gets it now, in the queue, which the reply doesn't read. A chat's run may use any
   * connection of the office (`#allowed`), each call counted at its own connection's prices. An SOP thread keeps its
   * connection: it switches only what its run takes as an action (`#takesSwitch`). Refused with `409 not_live`, `409
   * ending`, `409 model_fixed` (a chat's flow takes no connection's `/model` choice, or an SOP thread's run can't take
   * the switch), `409 paused` (a paused thread's run takes nothing until its connection is back) or `503 stopping`.
   * In a paused chat it also ends the reply at work, as Esc does: no connection but the lost one finishes it.
   */
  setModel(connection: string, model: string | null, { by = null }: { by?: string | null } = {}): Promise<SessionRecord> {
    return this.#command(async () => {
      const session = this.#live()
      if (this.#thread) {
        // Its note says why it is paused, and what it waits for.
        if (this.#paused !== null) throw pausedError(this.#paused)
        if (!(await this.#takesSwitch(session, connection, model))) {
          throw new HarnessError(409, "model_fixed", "this thread's run keeps its model: its flow takes no other one")
        }
      } else if (!(await this.#takesModel(session))) {
        throw new HarnessError(
          409,
          "model_fixed",
          "this chat keeps its model: its flow's model input takes no connection, unlike the template's chat.yaml",
        )
      }
      // A pause's note stays until its run goes on, which then says nothing of a login the chat leaves.
      const note = isPauseNote(session.model_note) ? session.model_note : null
      this.#tried.clear()
      this.#ctx.store.updateSession(this.sessionId, { connection, model, model_note: note, model_by: by })
      await this.#tellLive()
      if (this.#paused !== null) await this.#stopTurn(session, by)
      this.#trySettle("after a switch")
      return this.#session()
    })
  }

  /** Whether SOP thread `session`'s run takes a switch to `connection` and `model` (null: the connection's own) as a
   *  person's `/model` action: its flow takes a per-turn model (`#choiceOf`), and the connection is the one it runs
   *  on, whose own config takes the model (`#modelChoice`) when its flow takes a provider's choice. False when the
   *  connection can't be resolved now. */
  async #takesSwitch(session: SessionRecord, connection: string, model: string | null): Promise<boolean> {
    const choice = await this.#choiceOf(session)
    if (choice === null || connection !== (session.connection || OFFICE)) return false
    if (choice === "connection") return true
    try {
      return this.#modelChoice(await this.#ctx.connections.resolve(connection, null), model) !== null
    } catch (error) {
      if (error instanceof ProviderError || error instanceof BadConnectionName) return false
      throw error
    }
  }

  /** Acts on the cost cap, as a charge does: with its cap tree over it, the running reply is stopped, the manager gets
   *  an item to raise it and the session settles; under it (a check that comes after a raise), nothing happens. The
   *  chat harness calls it on a tree's other live threads when a charge brings the tree to its cap. */
  checkCap(): Promise<void> {
    return this.#command(async () => this.#overCap())
  }

  /** Writes the session's run state again (`settle`), after one of its questions moved to another addressee (whom it
   *  waits on follows the question), or its run got a question a thread it started asked it (a turn may have left it
   *  unanswered already). Nothing once finished. */
  resettle(): Promise<void> {
    return this.#command(async () => {
      if (this.#finished) return
      await this.#pinsOf(this.#session())
      this.#trySettle("after a question moved")
    })
  }

  /**
   * Writes the session's run state from what its run waits in: waiting while a question is open on its current run
   * (on each question's addressee), while its cap tree's cost is at or over its cap (`#atCap`, on the open cap item's
   * assignee, else the pinned manager), or while it is paused and no run call works (on its approver, who puts the
   * login back or ends it); else busy while a worker is spawned or is sure to be (a re-advance, an approved call the
   * office runs, or a message or an answer held for the next job), or while a worker runs the run and it isn't at its
   * turn, or was cut short (`#cut`); else idle. A starting session moves to busy only once its reply runs or is
   * cut short: before, a run that starts is busy whether or not a turn comes; an SOP thread, once its run has started.
   * An SOP thread that isn't waiting is queued while it waits for a slot (`#queued`): its start, or what woke it,
   * delivered but not advanced. `writeState` leaves
   * ending and finished sessions alone. The current run is marked started in the same transaction once this actor saw it start. Whether
   * it wrote a state (false for an ending or finished session). Called inside queue jobs. Every command reads the
   * pinned company first, so it throws for missing pins only before any command; tests may call it directly when
   * nothing else runs.
   */
  settle(): boolean {
    const { store } = this.#ctx
    const wrote = store.transaction(() => {
      // In this transaction, so a start the store couldn't take is written by the settle's retry.
      if (this.#runId !== null && this.#runsStarted.has(this.#runId)) store.markRunStarted(this.#runId)
      const session = store.getSession(this.sessionId)
      if (session === undefined || !SETTLED.includes(session.status)) return false
      // Cut off at work as the office stops, the run stays as it was shown: the next office goes on with it.
      const stopping = this.#closed || this.#ctx.workers.closed
      if (stopping && this.#run === null && this.#runId !== null && !this.#rested) return false
      if (this.#pins === null) throw new Error("the pinned company isn't read yet")
      const asks = this.#runId === null ? [] : store.listQuestions({ runId: this.#runId, status: "open" })
      const who: (string | null)[] = asks.map((q) => q.addressee)
      const held = this.#atCap(session)
      if (held) who.push(this.#capItem(session)?.assignee ?? this.#pins.manager)
      // While a run call tries again, the session shows what that does.
      const paused = this.#paused !== null && !this.hasWorker
      if (paused) who.push(approverOf(session, this.#pins.ceo))
      const run = this.#run
      // An approved call the office runs completes its call when it ends.
      const spawning =
        this.#starting !== null ||
        this.#readvance ||
        (this.#storeWait !== null && !this.hasWorker) ||
        this.#approvals.busy ||
        // One answered already that no worker could be given waits for the next run call.
        this.#next.some((p) => wakes(p) && (!p.early || this.#run !== null))
      const running = spawning || this.#cut || (run !== null && run.outcome === null && !this.#runAtTurn(run))
      // An SOP thread has no turn to show: it leaves starting once its run has started, and not before.
      const sopStarted = this.#runId !== null && this.#ranStarted(this.#runId)
      const fromStarting =
        this.#thread
          ? sopStarted
            ? (["idle", "busy", "waiting", "queued"] as const)
            : []
          : this.#replying() || this.#cut
            ? (["idle", "busy", "waiting"] as const)
            : undefined
      const waiting = asks.length > 0 || held || paused
      writeState(store, this.sessionId, runState({ waiting, running, queued: this.#queued() }), who, {
        capped: held,
        fromStarting,
      })
      // Back at its turn, a chat has read what its run had. Its waits unknown (restore hasn't read them), it hasn't.
      if (!running && this.#chat !== null && (run !== null || this.#waits !== null) && this.#atTurn(session)) {
        this.#leftUnanswered(this.#pins.ceo)
      } else if (!running && !paused && this.#hushed && this.#unstarted) {
        // Esc gave up the reply of the run before too. A question it hadn't read is the next reply's.
        const had = (id: string) => session.run_ids.some((run) => this.#ctx.transcript.hasRead(run, askKey(id)))
        this.#leftUnanswered(this.#pins.ceo, had)
      }
      return true
    })
    if (this.#runId !== null) this.#ctx.runChanged?.(this.#runId)
    return wrote
  }

  /** Each question a thread it started asked the chat that its run has (`delivered_at`) and read, as `had` says by its
   *  id, or as a chat that rests at its turn did: one still open went unanswered by the turn that read it, and goes to
   *  that thread's person (its opener, else `ceo`), with a note saying so (`fallBack`). */
  #leftUnanswered(ceo: string | null, had: (id: string) => boolean = () => true): void {
    const { store } = this.#ctx
    for (const question of store.listQuestions({ addresseeSession: this.sessionId, status: "open" })) {
      if (question.delivered_at === null || !had(question.id)) continue
      const asker = store.getSession(question.session_id)
      const person = asker === undefined ? null : approverOf(asker, ceo)
      if (person !== null) fallBack(store, question.id, person, STARTER_TURN)
    }
  }

  /**
   * Office stop: the workspace is interrupted, the terminal closed, the harness instruments' sessions left for the next
   * start to continue (`suspend`), and every delivery not yet answered is answered:
   * with its recorded reply when the worker sent one, else by the closing rule with `503 stopping`. Later commands are
   * refused `503 stopping`, later worker frames are ignored and later `askUser` and `toolCall` requests are refused
   * (store requests still run); the office's registry stops the workers, and the parked worker is closed. Returns a
   * promise that settles once the job running at the close returns and the terminal's shells have ended.
   */
  close(): Promise<void> {
    const tail = this.#tail.then(() => {})
    if (this.#closed) return tail
    this.#closed = true
    this.#closing.resolve()
    this.#disarm()
    this.#endPause()
    this.#stopSettleRetry()
    void this.#releaseParked()
    this.#interruptShells()
    const shells = this.#closeShells({ stopping: true })
    this.#approvals.stop()
    this.#answerCalls()
    const given = [...(this.#starting?.given ?? []), ...(this.#run?.given ?? []), ...this.#next.splice(0)]
    this.#answerRest(given, stopping())
    return Promise.all([tail, shells]).then(() => {})
  }

  // --- the queue ------------------------------------------------------------------------

  /** Runs `job` on the queue after every job posted before it; a job whose turn comes after `close` is skipped, and
   *  one that throws is logged by its error's type. */
  #post(label: string, job: () => unknown): void {
    this.#tail = this.#tail.then(async () => {
      if (this.#closed) return
      this.#weighedNow = false
      try {
        await job()
      } catch (error) {
        this.#log(`session ${this.sessionId}: ${label} failed (${errorName(error)})`)
      }
    })
  }

  /** Runs `job` on the queue, after reading the pinned company, and settles with what it returns or throws; refused
   *  `503 stopping` after `close`. */
  #command<T>(job: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(stopping())
    return new Promise<T>((resolve, reject) => {
      this.#tail = this.#tail.then(async () => {
        if (this.#closed) return reject(stopping())
        this.#weighedNow = false
        try {
          // Read first, so no settle after a command lacks the owner; a failure surfaces where the job reads them.
          await this.#pinsOf(this.#session())
        } catch {}
        try {
          resolve(await job())
        } catch (error) {
          reject(error)
        }
      })
    })
  }

  // --- deliveries -----------------------------------------------------------------------

  /** Sends `p` to the worker while it hasn't sent its `result`; otherwise it goes to the next spawn's job, which
   *  starts now when no worker runs, or at the lingering worker's exit. */
  async #deliver(p: Pending): Promise<void> {
    if (await this.#give(p)) await this.#startNext()
  }

  /** Starts a run call for `#next`, as no worker runs; but while a fresh run's start would only be refused again, or
   *  nobody spoke since an Esc, what waits for one is recorded and waits on. */
  async #startNext(): Promise<void> {
    const same = this.#refused === `${this.#session().connection} ${this.#connectionsNow()}` && !this.#capped()
    const sends = this.#next.every(({ delivery }) => delivery.op === "send")
    const refused = same && this.#paused !== null && (await this.#wouldReplace())
    if (sends && (refused || (this.#hushed && this.#unstarted))) {
      // The note says for what.
      if (refused) this.#notice(this.#paused!)
      this.#next = await this.#undelivered(this.#next)
      return
    }
    try {
      await this.#spawn("advance")
    } catch (error) {
      // Its callers have their answer; the actor stays as it was.
      this.#log(`session ${this.sessionId}: a worker can't start (${errorKind(error)})`)
    }
  }

  /** Sends `p` to the worker while it hasn't sent its `result`, else adds it to `#next`; true when that leaves
   *  `#next` for a spawn now (no worker runs). Over the cost cap, unless ending, a `send` or `complete` for a worker
   *  whose job may call the model waits in `#next` for a job that only delivers; so does a new message while the rules
   *  refuse the chat's own flow (`addsTurn`), but nothing else, so the reply at work finishes; otherwise nothing goes
   *  to the worker ahead of what `#next` holds. Nor does one that wakes the agent go ahead of what a run started over
   *  the cap is given once it rests (`Seed.hold`), raised since. */
  async #give(p: Pending): Promise<boolean> {
    // The office stopped while the command waited: no worker may start for it.
    if (this.#closed) {
      p.reject(stopping())
      return false
    }
    const run = this.#run
    if (run !== null && run.worker !== null && run.outcome === null) {
      // Over the cap what wakes the agent never reaches a run that may reply, nor, while the rules refuse the chat, a
      // new message a run whose reply goes on after a raise would read; under it, nothing overtakes it.
      const { advance } = run.worker.job
      const denied = !this.#ending && this.#denied !== null
      const held =
        !this.#ending && this.#capped()
          ? (wakes(p) && advance) || (denied && addsTurn(p))
          : denied && advance
            ? addsTurn(p)
            : this.#next.length > 0 || (wakes(p) && run.seed?.hold === true)
      if (held) {
        this.#next.push(p)
        return false
      }
      // A turn it may start runs on the session's model.
      if (p.delivery.op === "send") await this.#tellLive()
      run.given.push(p)
      let sent: boolean
      try {
        sent = await run.worker.deliver(p.delivery)
      } catch (error) {
        run.given.splice(run.given.indexOf(p), 1)
        this.#log(`session ${this.sessionId}: a ${p.delivery.op} can't be sent (${errorName(error)})`)
        p.reject(error instanceof FrameTooLarge ? tooLarge() : this.#cantWake(errorName(error)))
        return false
      }
      // A reply means the worker took it, though the channel closed before the frame's write reported back.
      if (sent || p.reply !== null) {
        p.live = true
        if (p.delivery.op === "send") run.turnPending = true
        return false
      }
      // The worker read its last frame meanwhile; its exit decides the next spawn.
      run.given.splice(run.given.indexOf(p), 1)
      // The office stopped meanwhile and `close` answered it: it stays out of the next job.
      if (this.#closed) return false
    }
    this.#next.push(p)
    return this.#run === null
  }

  /**
   * The `/model` choice of a provider's (`ModelChoice` `provider`), as an SOP thread's flow takes it: for `model`
   * (null: the connection's own) on `provider`, the connection's own config, its provider and the model. Null when the
   * session's flow doesn't take one (`#choiceOf`, read at the spawn before), the connection names no provider or own
   * model, or (a chat's only) the office asks one of the two models for a reasoning summary and not the other
   * (`Connections.asksSummary`), which only its own config can say. An SOP thread's choice never reads the summary
   * record: its run keeps the request it recorded whatever the record says later.
   */
  #modelChoice(provider: Provider, model: string | null): { provider: string; model: string } | null {
    if (this.#choice !== "provider") return null
    const llm = provider.llm_config
    const named = llm?.provider
    const chosen = model ?? llm?.model
    if (typeof named !== "string" || typeof chosen !== "string") return null
    const { connections } = this.#ctx
    if (this.#thread) return { provider: named, model: chosen }
    const store = provider.store ?? undefined
    const asks = (config: LlmConfig) => connections.asksSummary(config, store)
    if (chosen !== llm!.model && asks({ ...llm, model: chosen }) !== asks(llm!)) {
      return null
    }
    return { provider: named, model: chosen }
  }

  /** The `/model` choice the session's flow takes (`#choiceOf`, read at the spawn before) for connection `name`
   *  resolved to `provider` on the session's model: a connection's choice names the connection, the provider it is now
   *  when the flow takes that (`#namesProvider`), the model and the reasoning summary the office asks it for (null for
   *  none); a provider's is `#modelChoice`'s, `provider` being the connection's own config. Null when the flow takes
   *  none, or the model can't be named. */
  #choiceFor(name: string, provider: Provider): Record<string, unknown> | null {
    if (this.#choice === "provider") return this.#modelChoice(provider, this.#session().model)
    const model = provider.llm_config?.model
    if (this.#choice !== "connection" || typeof model !== "string") return null
    const summary = summaryOf(provider.llm_config)
    const held = this.#namesProvider ? { provider: provider.llm_config!.provider } : {}
    return { connection: name, ...held, model, reasoning: summary === null ? null : { summary } }
  }

  /**
   * The person's `/model` action that tells run `runId` `choice`, the session's connection and model (`#choiceFor`),
   * when its row holds another: what the run holds is the choice of the last action on its way, else its row's (unless
   * it must hear it again, `#retell`). Null when none is due, or `choice` is null. It goes to the queue, which only the
   * turn's take reads, so a running reply finishes on the model it has; it is signed and sent by who switched
   * (`model_by`: the office, as the host, when it moved the chat off a removed connection), else the owner, under a
   * key of its own. An SOP thread's names its own connection, and only a
   * connection's choice names its reasoning summary; a provider's is its provider and model alone. A connection's
   * choice is told again when the config it names (`hash`) is another than the run was told: the connection's own
   * model or its reasoning summary changed, or its login was added again.
   */
  #modelTell(
    runId: string,
    choice: Record<string, unknown> | null,
    id: string | null,
    hash: string | null = null,
  ): Pending | null {
    const { store } = this.#ctx
    const session = store.getSession(this.sessionId)
    const row = store.getRun(runId)
    if (session === undefined || row === undefined || choice === null) return null
    const connection = session.connection || OFFICE
    if (this.#thread && (row.connection ?? OFFICE) !== connection) return null
    const telling = this.#telling
    const holds = (told: { connection: string | null; model: string | null; hash: string | null }) =>
      (told.connection ?? OFFICE) === connection &&
      told.model === session.model &&
      (hash === null || told.hash === hash)
    const told = telling !== null && !telling.done && telling.told!.runId === runId
      ? holds(telling.told!)
      : !this.#retell && holds({ ...row, hash: row.configSha256 })
    if (told) return null
    const author = session.model_by ?? session.opened_by ?? this.#pins?.ceo ?? null
    if (author === null) return null
    // An SOP thread that takes a per-turn model takes it as the chat does.
    const names = this.#chat ?? MAIN_CHAT
    const action = { type: "action", tool: names.model, arguments: { connection, ...choice } }
    const event = { role: "user", author, parts: [action] }
    const by = author === OFFICE ? { by: { kind: "host", name: OFFICE } as const } : byPerson(author)
    const delivery: Delivery = { id: newId(), op: "send", inbox: names.queue, event, key: `model:${newId()}`, ...by }
    this.#telling = new Pending(delivery, undefined, { told: { runId, connection, model: session.model, id, hash } })
    this.#retell = false
    return this.#telling
  }

  /** `tell`, a `/model` action no run took, is answered and dropped: the run hears the session's model again with
   *  the next delivery or job. */
  #dropTell(tell: Pending): void {
    tell.resolve(undefined)
    this.#retell = true
  }

  /** Gives the running worker the `/model` action due (`#modelTell`) for the session's connection and model as they
   *  resolve now, if any, ahead of what comes after it. One that can't be resolved now waits for the next spawn, which
   *  reports why; one the worker can no longer take is dropped: the next spawn's job tells the run instead. */
  async #tellLive(): Promise<void> {
    const run = this.#run
    if (run === null || run.worker === null || run.outcome !== null || run.runId !== this.#runId) return
    const session = this.#session()
    const name = session.connection || OFFICE
    let choice: Record<string, unknown> | null = null
    let id: string | null = null
    let hash: string | null = null
    try {
      if (this.#choice === "provider") {
        choice = run.provider === null ? null : this.#modelChoice(run.provider, session.model)
        id = run.provider?.id ?? null
      } else if (this.#choice === "connection") {
        const provider = await this.#ctx.connections.resolve(name, session.model)
        choice = this.#choiceFor(name, provider)
        id = provider.id
        hash = configHash(provider)
      }
    } catch (error) {
      if (!(error instanceof ProviderError || error instanceof BadConnectionName)) throw error
      this.#log(`session ${this.sessionId}: a model switch waits for the next run call (${errorName(error)})`)
      return
    }
    const tell = this.#modelTell(run.runId, choice, id, hash)
    if (tell === null || run.worker === null || run.outcome !== null) return
    run.given.push(tell)
    let sent = false
    try {
      sent = await run.worker.deliver(tell.delivery)
    } catch (error) {
      this.#log(`session ${this.sessionId}: a model switch can't be sent (${errorName(error)})`)
    }
    if (sent || tell.reply !== null) {
      tell.live = true
      return
    }
    run.given.splice(run.given.indexOf(tell), 1)
    this.#dropTell(tell)
  }

  /** Run `told.runId` has the session's connection and model `told` names (null: the connection's own): its row says
   *  so, so no action tells it again. A failure is logged by its type. */
  #toldModel(told: Told): void {
    const { store } = this.#ctx
    try {
      const row = store.getRun(told.runId)
      if (row !== undefined) {
        const moved = (row.connection ?? OFFICE) !== told.connection
        // A thread's row keeps the login its run started on, which its check compares (`#threadCheck`).
        const connectionId = this.#thread && !moved ? row.connectionId : (told.id ?? row.connectionId)
        store.setRunConfig(told.runId, {
          connection: told.connection,
          model: told.model,
          configSha256: told.hash ?? row.configSha256,
          connectionId,
        })
      }
    } catch (error) {
      this.#log(`session ${this.sessionId}: its run's model can't be recorded (${errorName(error)})`)
    }
  }

  /** The decided reply of a message queued now: `queued` over the cost cap, where no turn runs until a raise, and while
   *  the rules refuse the chat's own flow. An SOP thread's message is `queued` over the cap or while its run waits for a
   *  slot (`#wouldSlot`), `steer` while a run call that advances its run works, else `turn`. */
  #replyNow(session: SessionRecord): MessageReply {
    if (this.#chat === null) {
      if (this.#capped()) return "queued"
      if (this.#replying() && this.#run!.worker?.job.advance !== false) return "steer"
      return this.#wouldSlot() ? "turn" : "queued"
    }
    if (this.#capped() || this.#denied !== null) return "queued"
    if (this.#replying()) return "steer"
    return this.#atTurn(session) ? "turn" : "queued"
  }

  /** Whether a reply node runs in the current worker, a reply waiting on its own flow call included. An SOP thread,
   *  which has no reply node, is replying while a worker's run call works. */
  #replying(): boolean {
    const run = this.#run
    const chat = this.#chat
    if (run === null || run.outcome !== null) return false
    return chat === null || run.working().some((node) => chat.isReply(node))
  }

  /** Whether a reply or the turn's fold runs in the current worker: a person's turn is being worked; for an SOP
   *  thread, whether it is replying. */
  #turnWorks(): boolean {
    const run = this.#run
    const chat = this.#chat
    if (chat === null) return this.#replying()
    return run !== null && run.outcome === null && chat.turnWorks(run.working())
  }

  /** Whether the run waits only at its turn: a worker's run with no reply in flight, no message pending for the
   *  take and only turn nodes waiting; with no running worker, a last result whose waits are only the turn's
   *  unsettled take (unknown waits: whether the session is idle). A message held for the next job is pending too. An
   *  SOP thread has no turn, so it is never at one. */
  #atTurn(session: SessionRecord): boolean {
    const chat = this.#chat
    if (chat === null) return false
    if (this.#next.some((p) => p.delivery.op === "send")) return false
    const run = this.#run
    if (run !== null && run.outcome === null) return this.#runAtTurn(run)
    const waits = run !== null ? waitsOf(run.outcome!) : this.#waits
    if (waits === null) return session.status === "idle"
    return waits.length > 0 && waits.every((wait) => chat.isTurn(wait.node) && !wait.settled)
  }

  /** Whether worker run `run` waits only at its turn. Other nodes may run beside the waiting take (a flow that
   *  compacts history in parallel with it): the take reads any message sent meanwhile. Never for an SOP thread. */
  #runAtTurn(run: WorkerRun): boolean {
    const chat = this.#chat
    if (chat === null) return false
    const waiting = [...run.waiting.keys()]
    return (
      !run.working().some((node) => chat.isReply(node)) &&
      !run.turnPending &&
      waiting.length > 0 &&
      waiting.every((node) => chat.isTurn(node))
    )
  }

  // --- spawning ---------------------------------------------------------------------------

  /** Takes a slot for the session's run call that may advance its run (`SopSlots.take`), under the limit the company
   *  sets at HEAD (read again first, `SopSlots.refresh`), asking as `ask` (as `resume` while restore's advance waits
   *  for one, `#resuming`): true when it holds one, or takes none (not an SOP thread, or the office has no slots).
   *  Without one it waits, keeping its place as it asks again, and `#slotGranted` runs once a slot is held for it. */
  async #slot(ask: SlotAsk): Promise<boolean> {
    const slots = this.#ctx.slots
    if (!this.#slotted || slots === undefined) return true
    if (slots.holds(this.sessionId)) return true
    await slots.refresh()
    const grant = () => this.#post("its slot", () => this.#slotGranted())
    return slots.take(this.sessionId, this.#person, this.#resuming ? "resume" : ask, grant)
  }

  /** Whether the session's next run call that may advance its run would have a slot now (`#slot`), taking none, under
   *  the limit as last read. */
  #wouldSlot(): boolean {
    const slots = this.#ctx.slots
    if (!this.#slotted || slots === undefined) return true
    return slots.wouldTake(this.sessionId, this.#person, "wake")
  }

  /** Whether the SOP thread waits for a slot: its start, or a run call that may advance its run. */
  #queued(): boolean {
    return this.#unadmitted || (this.#slotted && (this.#ctx.slots?.waits(this.sessionId) ?? false))
  }

  /** Frees the session's slot, if it holds one, once no run call is in flight or being spawned: a rest, the cap, a
   *  pause or a run call that can't start frees it, for the next thread that waits. */
  #restSlot(): void {
    const slots = this.#ctx.slots
    if (slots === undefined || this.hasWorker || !slots.holds(this.sessionId)) return
    slots.release(this.sessionId)
  }

  /**
   * A slot is held for the SOP thread: its queued start is admitted (`#admit`), or a run whose advance waited for one
   * advances now, unless a worker runs (its end advances it), the cap holds it or it is paused. A slot it can't use
   * goes on to the next thread that waits (`#restSlot`); one granted once it finished or closed is freed at once.
   */
  async #slotGranted(): Promise<void> {
    const slots = this.#ctx.slots
    if (slots === undefined || !slots.holds(this.sessionId)) return
    if (this.#finished) {
      slots.release(this.sessionId)
      return
    }
    try {
      await this.#pinsOf(this.#session())
      if (this.#unadmitted) await this.#admitQuietly()
      else if (!this.hasWorker && this.#needsAdvance && this.#paused === null && !this.#capped()) {
        await this.#spawnQuietly("advance")
      }
    } finally {
      this.#restSlot()
      this.#trySettle("with its slot")
    }
  }

  /**
   * Spawns the session's next worker, a `kind` job whose deliveries are `#next`. The connection and model are checked
   * first, before anything is written (a removed connection moves the session to the default). An `advance` whose run
   * never started or lost its log is a fresh run instead (`#recordCheck`), as is any spawn given `replace`, carrying
   * what `#freshCarry` keeps, and each stored answer that never reached the old run loses its answer; otherwise an
   * `advance` job starts with the person's `/model` action that tells the run the session's connection and model, when
   * due (`#modelTell`), and a `complete` for each stored answer that never reached the run, and moves the names
   * `#tried` marks. A chat's job may use every connection of the office (`#allowed`); its run's own config asks for
   * no reasoning summary, which its `/model` choice carries (`#choiceFor`). A `chat` job records what its run starts
   * on, and starts from `seed` (a retry's) unless it is a fresh run's. On failure, the job's deliveries are answered
   * with the error (`#wakeError`) and dropped, and the error is thrown. `plain` marks a re-advance only for a settled
   * wait. Over the cost cap, unless ending, an `advance` only delivers (`advance: false`, no record check), and none
   * starts without deliveries; the advance waits for a raise (`#needsAdvance`), and a message only a fresh run will
   * read waits with it when no worker starts (`#undelivered`). A `chat` job always advances, so over the cap its `send`
   * and `complete` deliveries stay in `#next` for the next job, which only delivers; a chat job that fails answers them
   * too. A fresh run over the cap whose old run is over (`replace`), unless ending, is held instead (`Fresh.held`):
   * every spawn until a raise or End keeps `#next` for it, as the fresh run would carry it, and answers its messages
   * `queued` once they are recorded (`#hold`); the first spawn after starts it, and one that fails fails the session
   * (`COULDNT_START`), as a failed reply's fresh run does. So it goes, until a message passes, for a chat whose own
   * flow the rules at HEAD refuse (`#weigh`), which is told why (`#tellDenied`); but a reply at work (`#replyOpen`)
   * finishes, unless it would need a fresh run; if it was cut off, each new message in `#next` waits until it has.
   * An `advance` after restore found the run ended or unreadable (`#unresumable`), or of a run that never started, is
   * that fresh run. An SOP thread never gets a fresh run of its SOP: its run that would advance is checked first
   * (`#threadCheck`, which pauses it on a connection gone or another login), and every fresh run, whatever path asks
   * for it, is decided by `#threadFresh` (a run that never started is queued again; any other pauses or fails the
   * thread). A run call that may advance an SOP thread's run takes a slot first (`#slot`): without one it only
   * delivers, as over the cap, and none starts without deliveries; the thread is queued until the slot is its
   * (`#slotGranted`). Once no run call is in flight, the slot is freed (`#restSlot`). Whether a worker started.
   * One that can't for the office's connections pauses a session whose run has more to do.
   */
  async #spawn(
    kind: "chat" | "advance",
    options: { plain?: boolean; replace?: Fresh | null; seed?: Seed | null } = {},
  ): Promise<boolean> {
    try {
      return await this.#spawnRun(kind, options)
    } finally {
      this.#restSlot()
    }
  }

  /** `#spawn`'s run call, its slot freed after it by `#spawn`. */
  async #spawnRun(
    kind: "chat" | "advance",
    {
      plain = false,
      replace = null,
      seed = null,
    }: { plain?: boolean; replace?: Fresh | null; seed?: Seed | null } = {},
  ): Promise<boolean> {
    if (this.#heldUnread) await this.#retryLeft()
    this.#takeHeld()
    // A run restore found ended or unreadable, or a chat's that never started, takes nothing: its fresh run goes as a
    // `replace`, held over the cap.
    if (kind === "advance") {
      const started = this.#thread || fs.existsSync(this.#logOf(this.#runId!)) || this.#ranStarted(this.#runId!)
      replace ??= this.#unresumable ?? (started ? null : { why: COULDNT_START, finished: null })
    }
    if (this.#thread) {
      // Decided before anything resolves its connection or is delivered: an SOP thread's run that would advance is
      // checked first (`#threadCheck`), and what would be a chat's fresh run is decided by `#threadFresh`.
      let fresh = replace
      try {
        if (fresh === null && kind === "advance") fresh = await this.#threadCheck()
      } catch (error) {
        // The spawn below fails on it the way it fails any spawn.
        this.#log(`session ${this.sessionId}: its run's connection can't be checked (${errorName(error)})`)
      }
      if (fresh !== null) return this.#threadFresh(fresh)
    }
    const { store } = this.#ctx
    const sid = this.sessionId
    const denied = !this.#ending && (await this.#weigh()) !== null
    const rests = denied && !this.#replyOpen()
    if (denied && (replace !== null || rests)) this.#tellDenied()
    if (replace !== null && !this.#ending && (denied || this.#capped())) return this.#holdFresh(replace)
    const from = this.#runId
    // Read before the worker reads them, so the pause a fault brings sees any change since.
    this.#seen = this.#connectionsNow()
    // A job over the cap, or that may start no reply, never calls the model, so no endpoint is replayed: no record check.
    const over = !this.#ending && (this.#capped() || rests)
    let advance = kind === "chat" || !over
    // Without a slot an SOP thread's run call only delivers, as over the cap. Only its admitted start runs a chat job,
    // with the slot its admission took.
    if (advance && !this.#ending && !(await this.#slot("wake"))) {
      if (kind === "chat") return false
      advance = false
    }
    if (!advance) {
      this.#needsAdvance = true
      if (this.#next.length === 0) return false
    }
    let pendings = this.#next
    // A chat job always advances: over the cap, what would wake the agent waits for the job that only delivers. So does
    // a new message in a chat the rules refuse while a reply that was cut off may go on, now or after a raise: it never
    // came to that reply.
    const holds = kind === "chat" && over ? wakes : denied && !rests && !this.#rested ? addsTurn : () => false
    const held = pendings.filter(holds)
    pendings = pendings.filter((p) => !held.includes(p))
    this.#next = held
    if (!advance && pendings.length === 0) return false
    // This spawn is the re-advance; one that fails leaves nothing to wait for.
    this.#readvance = false
    this.#readvancedFrom = plain ? this.#waits : null
    const waits = kind === "advance" ? (this.#waits ?? []) : []
    let run = new WorkerRun(this.#runId!, kind, pendings, waits, this.#lateSend)
    this.#starting = run
    let later: Pending[] = []
    // No worker runs now: a resumed worker re-emits the starts of the nodes it re-runs, and a fresh run (`#replace`,
    // only ever called below) has run nothing yet.
    this.#nodes.clear()
    const goesOn = kind === "advance" && replace === null
    try {
      if (this.#closed) throw stopping()
      const { session, name, model, provider, given, chosen } = await this.#checkProvider(goesOn)
      const own = session.connection || OFFICE
      const spec = await this.#specOf(session)
      // A fresh run already decided needs no record check.
      const checked = kind === "advance" && advance && replace === null
      const why = checked ? this.#recordCheck(run.runId) : null
      const lost = why === COULDNT_RESUME
      const fresh = replace ?? (why === null ? null : { why, finished: null, lost })
      // Found since the check before, as `#threadFresh` decides it then.
      if (fresh !== null && this.#thread) {
        // Back where they waited, for the pause or the end to answer.
        this.#next = [...pendings, ...this.#next]
        this.#threadFresh(fresh)
        return false
      }
      if (fresh !== null && denied) {
        // The reply at work can't go on, and the fresh run would start one of its own.
        this.#next = [...pendings, ...this.#next]
        this.#tellDenied()
        return this.#holdFresh(fresh)
      }
      if (fresh !== null && this.#ending && this.#capped()) {
        // A run that would be replaced, found only now: the chat ends as one whose run stopped at the cap (`#end`).
        this.#next = [...pendings, ...this.#next]
        this.#finish("ended", null, ENDED_OVER_CAP)
        return false
      }
      if (fresh !== null) {
        // A lost run's own turns are gone, so an older run's history would be stale context. So are those of the run a
        // refused start was to take over from, when its log is gone since.
        const due = this.#held().seed
        const gone = due !== null && !fs.existsSync(this.#logOf(due.from))
        seed = fresh.lost || gone ? null : await this.#seed(session, fresh.why)
        await this.#replace(session, spec, fresh.why, fresh.finished)
        // It starts on the session's model, and needs nothing the old run waited for.
        this.#retell = false
        this.#endPause()
        if (gone) this.#recordHeld(() => ({ seed: null }))
        if (fresh.lost || gone) {
          this.#notice(
            "The model can't see this chat's earlier messages (its run log is gone or damaged); a fresh run answers " +
              "without them. If a message got no reply, send it again.",
          )
        }
        pendings = this.#freshCarry(pendings)
        // `run` is still the old run's.
        this.#loseAnswers(run.runId)
        // Its deliveries, which `close` answers through `#starting`.
        run = new WorkerRun(this.#runId!, "chat", pendings, [], this.#lateSend)
        this.#starting = run
        // A fresh run of an ending session must close too: a close the old run took stays in the old run's log. Both
        // inboxes, as End closes them, so the fresh run's take reads what it holds with them.
        if (this.#ending && spec.chat !== null) {
          const ends = [spec.chat.inbox, spec.chat.queue]
          for (const inbox of ends) {
            const carried = pendings.some((p) => p.delivery.op === "close" && p.delivery.inbox === inbox)
            if (!carried) pendings.push(new Pending({ id: newId(), op: "close", inbox }))
          }
          this.#endClosed = { runId: this.#runId!, inboxes: new Set(ends) }
        }
      } else if (kind === "advance") {
        await this.#takeEsc(session, pendings)
        pendings.unshift(...this.#storedAnswers(pendings))
        await this.#weighYes(pendings)
        // First, so a turn the job's deliveries start runs on the session's connection and model.
        const hash = (await this.#choiceOf(session)) === "connection" ? configHash(chosen) : null
        // A run that stays on a connection that is gone isn't told of the default its worker starts on.
        const tell = name === own ? this.#modelTell(run.runId, this.#choiceFor(name, chosen), provider.id, hash) : null
        if (tell !== null) pendings.unshift(tell)
      }
      const runId = run.runId
      later = pendings.splice(withinBytes(pendings, this.#ctx.startBytes ?? START_BYTES))
      // Read now, so every settle while the worker runs has the owner.
      await this.#pinsOf(session)
      const permissions = await this.#approvals.permissions(runId, this.#onQuestion)
      const tools = spec.groups({ session, runId, onQuestion: this.#onQuestion, permissions })
      const ask = this.#askUser(session, runId)
      const signers = this.#threadSigners()
      const choice = await this.#choiceOf(session)
      // A rebind moves a run that goes on: a fresh run binds each name anew.
      const bound = run.kind === "advance" ? [...this.#tried].filter(([, had]) => had) : []
      const rebind = Object.fromEntries(bound.map(([tried]) => [tried, tried]))
      const job = chatJob(spec, tools, {
        kind: run.kind,
        session,
        runId,
        pin: await runCodeRoot(this.#ctx, session),
        log: this.#logOf(runId),
        // A connection's choice carries the reasoning summary the office asks for, so the run's own config asks for
        // none: a choice that asks for none would read it.
        llmConfig: choice === "connection" && provider.llm_config !== null
          ? withoutSummary(provider.llm_config)
          : provider.llm_config,
        store: provider.store,
        turns: session.turns,
        // The choice it starts on: the session's connection and model, or with a provider's choice, the model when the
        // run's config is the connection's own (null otherwise).
        ...(choice === "connection" ? { model: this.#choiceFor(name, chosen) } : {}),
        ...(choice === "provider"
          ? { model: given === null && model !== null ? this.#modelChoice(provider, model) : null }
          : {}),
        // A flow that takes no connection's choice runs on the session's own, though the office may not have it now.
        ...(this.#thread ? {} : { allow: choice === "connection" ? await this.#allowed() : [own] }),
        rebind,
        seed,
        deliver: pendings.map((p) => p.delivery),
        advance,
        keep: this.#keepMs() > 0,
        holdNotes: this.#holdsNotes(),
        signers,
      })
      this.#holding = this.#holdsNotes()
      if (run.kind === "chat") {
        // A connection's choice keeps the hash of the config it names, which `#modelTell` compares.
        const told = choice === "connection" ? chosen : provider
        store.setRunConfig(runId, { ...runRecord(name, model, told), connectionId: provider.id })
      }
      const pricing = this.#pricing(provider)
      const handlers = this.#handlers(run, ask, tools, spec.memories, spec.writes?.(runId) ?? {})
      // The office may have stopped during the awaits above.
      if (this.#closed) throw stopping()
      run.provider = provider
      // Read before the run starts, so a token its first call refreshes away is still scrubbed from its failure.
      secretsOf(this.#source(provider)!)
      run.ranOn = { name, model: given }
      if (provider.id !== null && pricing !== null) run.prices.set(provider.id, pricing)
      run.seed = seed
      // Until it has what it carries (`#seedGiven`), an office stop must not lose it.
      if (seed !== null) {
        run.unseeded = true
        const { log, cancel: _cancel, ...how } = seed
        const from = path.basename(path.dirname(log))
        this.#recordHeld(() => ({ seed: { run_id: runId, from, ...how, esc: false } }))
      }
      if (advance && this.#crashes !== null) {
        if (this.#crashes.count >= this.#maxCrashes()) {
          // A chat that rested goes on, as a message has it: its tries count from none.
          this.#crashes = null
          if (store.getSession(sid)?.model_note === CRASHED_NOTE) this.#setNote(null)
        }
        this.#recordHeld(() => ({ crashes: this.#crashes }))
      }
      run.worker = await this.#launch(job, handlers, provider.env)
      // Only now: a spawn that fails leaves it for the next worker's take.
      this.#lateSend = false
      if (advance) this.#needsAdvance = false
      this.#run = run
      this.#starting = null
      // The worker holds the job's names, read before it launched: a thread stored since, or a frame the parked worker
      // got that the job then replaced, reaches it now.
      this.#signing = JSON.stringify(signers)
      this.threadsChanged()
      // The rules files were read again for this worker: its run's held calls are decided again by them.
      this.#post("the held calls", () => this.#approvals.recheckHolds(runId))
      // The worker's result arms it again.
      this.#disarm()
      void this.#ctx.hooks.notify("runStarted", session, runId)
      // Busy before any caller hears back: the run isn't at its turn until it shows it.
      if (!this.#closed) this.#trySettle("after a spawn")
      if (later.length > 0) {
        this.#next.unshift(...later)
        await this.#flushNext()
      }
      return true
    } catch (error) {
      // Its text may name a file under office/connections: the log gets it, the caller a fixed reason (`spawnWhy`).
      if (error instanceof ProviderError) {
        this.#log(`session ${sid}: its connection can't be used (${error.message.slice(0, REASON_CAP)})`)
      }
      const dropped = [...pendings, ...later, ...held]
      const stops = error instanceof RegistryClosed || this.#closed
      // A message answered `queued` already has no caller to hear of this: it waits for the next run call.
      const kept =
        run.worker !== null ? [] : stops ? dropped.filter((p) => p.early) : await this.#undelivered(dropped, advance)
      const refusal = this.#wakeError(error)
      for (const p of dropped) p.reject(refusal)
      this.#next = [...kept, ...this.#next.filter((p) => !held.includes(p))]
      if (replace?.held && !stops) {
        // As a failed reply's fresh run that can't start: before the fresh run was stored, the failed result is how
        // the session's run ended; after, the fresh run never started.
        const stored = this.#runId !== from
        this.#finish("failed", stored ? null : replace.finished, COULDNT_START, null)
      }
      if (error instanceof ProviderError && goesOn && this.#runId === from && !this.#ending) {
        // A run at rest pauses for nothing: what it was given is refused.
        if (this.#needsAdvance || this.#midReply(this.#session())) this.#pause("unusable", unusableNote(this.#thread))
      }
      throw error
    } finally {
      if (this.#starting === run) this.#starting = null
    }
  }

  /** Holds the fresh run `replace`: the run it replaces ended, or can't be resumed, so it takes no delivery, and the
   *  fresh run's job can't only deliver, so it waits for a raise, or for the rules to let the chat go on, with what it
   *  will carry (`#hold`). Always false: no worker started. */
  #holdFresh(replace: Fresh): false {
    this.#unresumable = { ...replace, held: true }
    this.#needsAdvance = true
    this.#next = this.#hold(this.#freshCarry(this.#next))
    return false
  }

  /** Weighs the chat's own flow by the rules at HEAD (`chatRefusal`), once for each job of the queue, and returns why
   *  they refuse it, if they do, the run's notes then held (`#syncHold`). What was kept from a reply at work goes to it
   *  once they don't. Null for a session whose flow isn't weighed (`#weighed`). */
  async #weigh(): Promise<ChatRefusal | null> {
    if (!this.#weighed || this.#weighedNow) return this.#denied
    this.#weighedNow = true
    const was = this.#denied
    this.#denied = await chatRefusal(await this.#approvals.policyNow(), () => this.#ctx.chatCalls(this.#session()))
    if (this.#denied !== null) this.#syncHold()
    else {
      this.#deniedTold = null
      if (was !== null && this.#run !== null && !this.#run.exited) await this.#flushNext()
    }
    return this.#denied
  }

  /** Tells the chat's people why its next reply waits, once per reason. */
  #tellDenied(): void {
    if (this.#denied === null || this.#deniedTold === this.#denied.why) return
    this.#deniedTold = this.#denied.why
    const { why, fix } = this.#denied
    this.#notice(`The next reply waits: ${why}. ${fix} and send a message, or change the flow and start a new chat.`)
  }

  /** Whether a reply is at work in the run, which no worker runs now, and goes on: its log shows a turn that hasn't
   *  ended (`turnOpen`), however its last run call ended. Not one Esc stopped. */
  #replyOpen(): boolean {
    return !this.#hushed && turnOpen(this.#logOf(this.#runId!))
  }

  /** Starts `job` with `handlers`: in the parked worker when it ran the same run on the same provider `env`, pin and
   *  model config, else in a new worker spawned with `env` once the parked one, if any, has exited (the registry
   *  keeps one worker per session). */
  async #launch(job: Job, handlers: WorkerHandlers<ActorWorker>, env: Record<string, string>): Promise<ActorWorker> {
    const parked = this.#parked
    if (parked !== null && reusable(parked.worker.job, parked.provider?.env ?? {}, job, env)) {
      this.#parked = null
      parked.timer.abort()
      this.#ctx.workers.unpark(parked.worker)
      let sent = false
      try {
        sent = await this.#ctx.workers.next(parked.worker, job, handlers)
      } finally {
        // Gone meanwhile, or the start frame can't be sent: it must exit before another worker spawns.
        if (!sent) {
          parked.worker.closeChannel()
          await parked.worker.wait()
        }
      }
      if (sent) return parked.worker
    }
    await this.#releaseParked()
    return this.#ctx.workers.spawn(job, this.#ctx.paths.sessionDir(this.sessionId), handlers, { env })
  }

  /** How long a worker stays parked; 0 keeps none. */
  #keepMs(): number {
    return this.#ctx.keepMs ?? KEEP_MS
  }

  /** Keeps `run`'s `worker`, which parked after its run call, until the idle timer, the registry's cap, a change of
   *  its connection or the next spawn ends it. */
  #keep(run: WorkerRun, worker: ActorWorker): void {
    const parked: Parked = { worker, provider: run.provider, ranOn: run.ranOn, timer: new AbortController() }
    this.#parked = parked
    const release = () => this.#post("parked worker release", () => this.#parked === parked && this.#releaseParked())
    this.#ctx.workers.park(worker, release)
    this.#ctx.scheduler.sleep(this.#keepMs(), parked.timer.signal).then(release, () => {})
    void this.#watchConnection(parked)
  }

  /** Checks `parked`'s connection every `checkMs` until it is released or reused. Never rejects. */
  async #watchConnection(parked: Parked): Promise<void> {
    const { signal } = parked.timer
    try {
      while (!signal.aborted) {
        await this.#ctx.scheduler.sleep(this.#ctx.checkMs ?? CHECK_MS, signal)
        await this.#checkConnection(parked)
      }
    } catch {
      // Aborted: the worker was released or reused.
    }
  }

  /**
   * Closes the parked worker if its connection no longer gives the provider it was spawned with: removed, replaced
   * by another, edited or unreadable. A key rotated on the same connection keeps it: its next call reads the key from
   * the store. An SOP thread's run at rest then checks its connection again (`#recheckThread`): a real change pauses
   * the thread, and a paused one goes on once its connection is back as it was. The office calls it when a
   * connection changes; resolves once that worker has exited and the thread's check is done, or at once when the
   * worker is kept. A worker that parks after this call is left to its next check. Never rejects.
   */
  connectionsChanged(): Promise<void> {
    const parked = this.#parked
    const checked = parked === null ? Promise.resolve() : this.#checkConnection(parked)
    if (!this.#thread) return checked
    return checked.then(() => {
      this.#post("its connection's check", () => this.#recheckThread())
      // The job just posted: it never rejects, and is skipped once the actor is closed.
      return this.#tail.then(() => {})
    })
  }

  /** Closes `parked` on the queue, as the idle timer does, if its connection changed; resolves once it has exited. */
  async #checkConnection(parked: Parked): Promise<void> {
    if (!(await this.#connectionChanged(parked))) return
    this.#post("parked worker release", () => this.#parked === parked && this.#releaseParked())
    // The job just posted: it never rejects, and is skipped once the actor is closed.
    await this.#tail
  }

  /** Whether `parked`'s connection and model resolve to another provider than the one it was spawned with, or don't
   *  resolve now. */
  async #connectionChanged(parked: Parked): Promise<boolean> {
    // A worker spawned with no provider holds no key.
    if (parked.provider === null || parked.ranOn === null) return false
    try {
      const current = await this.#ctx.connections.resolve(parked.ranOn.name, parked.ranOn.model)
      return configHash(current) !== configHash(parked.provider)
    } catch (error) {
      // Removed, broken or unreadable: the worker may hold a key that was taken back. Anything else is logged by its
      // type, so a bug that would close every parked worker shows.
      if (!(error instanceof ProviderError || error instanceof BadConnectionName)) {
        this.#log(`session ${this.sessionId}: its parked worker's connection can't be checked (${errorName(error)})`)
      }
      return true
    }
  }

  /** Closes the parked worker, if any; resolves once it has exited. The run's log keeps the background notes it held:
   *  the run's next worker sends them, or a fresh run takes them (`readSeed`). Never rejects. */
  #releaseParked(): Promise<void> {
    const parked = this.#parked
    if (parked === null) return Promise.resolve()
    this.#parked = null
    parked.timer.abort()
    this.#ctx.workers.unpark(parked.worker)
    parked.worker.closeChannel()
    return parked.worker.wait().then(() => {})
  }

  /** What the model calls of a run spawned on `provider` count at toward the cost cap, read by its connection's id
   *  (`Connections.callPrices`); `provider`'s own list over models.dev's when that connection was removed, added
   *  again or broke since it resolved to `provider`, a subscription still one. Null for a provider with no id. */
  #pricing(provider: Provider): CapPrices | null {
    if (provider.id === null) return null
    const own = () => ({
      prices: { ...this.#ctx.connections.catalogPrices(provider.llm_config?.provider), ...provider.prices },
      subscription: runsOnSubscription(provider),
    })
    try {
      return this.#ctx.connections.callPrices(provider.id) ?? own()
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      return own()
    }
  }

  /** The session, the connection, model and provider its next run uses, and the model that provider was resolved on
   *  (`given`): a chat whose connection was removed is moved to the default's own model once that resolves, with a
   *  note, and its run told so (`#modelTell`). An SOP thread keeps its own, since its run can't move (`#threadCheck`).
   *  So does a chat whose run `goesOn` in a reply at work (`#midReply`) or takes no connection's choice: its worker
   *  starts on the default. The provider is as `#hostOf` gives it. Throws when they can't be resolved, having written
   *  nothing. */
  async #checkProvider(goesOn: boolean): Promise<{
    session: SessionRecord
    name: string
    model: string | null
    provider: Provider
    given: string | null
    chosen: Provider
  }> {
    let session = this.#session()
    const [name, model, moved] = this.#thread
      ? [session.connection || OFFICE, session.model, false]
      : await this.#ctx.connections.choice(session.connection, session.model)
    const { provider, given, chosen } = await this.#hostOf(session, name, model)
    const stays = goesOn && ((await this.#choiceOf(session)) !== "connection" || this.#midReply(session))
    if (moved && !stays) session = await this.#moveTo(session, name, model)
    return { session, name, model, provider, given, chosen }
  }

  /** Moves chat `session`, whose connection was removed, to `connection` and `model`, with a note. */
  async #moveTo(session: SessionRecord, connection: string, model: string | null): Promise<SessionRecord> {
    const uses = await named(this.#ctx.connections, connection, model)
    const note = `Connection '${session.connection}' was removed; this chat now uses ${uses}.`
    // The office moved it, so the office signs the run's /model action.
    return this.#ctx.store.updateSession(this.sessionId, { connection, model, model_note: note, model_by: OFFICE })
  }

  /** Whether a reply is at work in the run, which no worker runs now: it was cut off, or a call of its agent's is open
   *  or just answered. While that is unknown, unless `session` is idle. */
  #midReply(session: SessionRecord): boolean {
    if (this.#paused !== null) return true
    if (this.#waits === null) return session.status !== "idle"
    return !this.#rested || this.#waits.some((wait) => !this.#chat?.isTurn(wait.node))
  }

  /** What a run of `session` on connection `name` and `model` is given: the connection's own config (`given` null)
   *  when the run takes `model` as a person's action, by a connection's `/model` choice (`#choiceOf`) or a provider's
   *  that takes it (`#modelChoice`); else its config on `model` (`given`). `chosen` is the config on `model`, from
   *  which a connection's choice names the model and the reasoning summary the office asks it for (`#choiceFor`).
   *  Without `probe`, the model isn't checked for a reasoning summary first, which only the summary in its config
   *  waits on. */
  async #hostOf(
    session: SessionRecord,
    name: string,
    model: string | null,
    { probe = true }: { probe?: boolean } = {},
  ): Promise<{ provider: Provider; given: string | null; chosen: Provider }> {
    const { connections } = this.#ctx
    const choice = await this.#choiceOf(session)
    let own = await connections.resolve(name, null)
    // What the model's check finds decides whether runs on it ask for a reasoning summary, and so their config.
    if (probe && (await this.#ctx.summaries?.probe(own, model))) own = await connections.resolve(name, null)
    if (choice === "connection") {
      return { provider: own, given: null, chosen: model === null ? own : await connections.resolve(name, model) }
    }
    if (model === null || this.#modelChoice(own, model) !== null) return { provider: own, given: null, chosen: own }
    const provider = await connections.resolve(name, model)
    return { provider, given: model, chosen: provider }
  }

  /** Whose secrets text about this session's run on `provider` is scrubbed of (`SecretSource`): a thread's own alone. */
  #source(provider: Provider | null): SecretSource | null {
    return provider === null ? null : { store: provider.store, id: provider.id, own: this.#thread }
  }

  /** The connections a chat's run may use: every one of the office's, which its person may switch to; each call
   *  counts at the prices of the connection it ran on. Rejects as `Connections.names` does. */
  async #allowed(): Promise<string[]> {
    return await this.#ctx.connections.names()
  }

  /**
   * Why run `runId` can't be advanced, so that a fresh run replaces it: `COULDNT_START` when it never started (its row
   * has no config, or it has no log and never started, `#ranStarted`), `COULDNT_RESUME` when it started and its log is
   * gone; null when it can be advanced, and told the session's connection and model then (`#modelTell`). Yian checks
   * the connections its agents bound as they start: one gone or changed stops the run (`#connectionFault`).
   */
  #recordCheck(runId: string): string | null {
    const row = this.#ctx.store.getRun(runId)
    if (row === undefined || row.configSha256 === null) return COULDNT_START
    if (!fs.existsSync(this.#logOf(runId))) {
      // A chat run's config is stored before its worker starts, so only its start tells the two apart.
      if (!this.#ranStarted(runId)) return COULDNT_START
      this.#log(`session ${this.sessionId}: its run's log is gone`)
      return COULDNT_RESUME
    }
    return null
  }

  /** Whether the session's run may go on with another login than the one it ran on, saved under the same connection's
   *  name (yian's `rebind`). A chat's may. An SOP thread's may not, since another account may then pay for it: this is
   *  the one place that says so. */
  get #takesNewLogin(): boolean {
    return !this.#thread
  }

  /**
   * Checks an SOP thread's current run, which a run call would advance, before anything resolves its connection: the
   * fresh run a chat would get when it never started (`COULDNT_START`: its row has no config, or it has no log and
   * never started) or its log is gone (`COULDNT_RESUME`); else whether its connection is still the login it started
   * on. The connection gone, unusable now or another login (`otherLogin`) pauses the thread (`#pause`) and gives
   * `RUN_PAUSED`; else a pause ends (`#endPause`), and it gives null: yian checks the rest as the run's agents start
   * (`#connectionFault`). Throws what building the session's spec throws.
   */
  async #threadCheck(): Promise<Fresh | null> {
    const runId = this.#runId!
    const row = this.#ctx.store.getRun(runId)
    if (row === undefined || row.configSha256 === null) return { why: COULDNT_START, finished: null }
    if (!fs.existsSync(this.#logOf(runId))) {
      if (!this.#ranStarted(runId)) return { why: COULDNT_START, finished: null }
      this.#log(`session ${this.sessionId}: its run's log is gone`)
      return { why: COULDNT_RESUME, finished: null, lost: true }
    }
    const name = row.connection ?? OFFICE
    let change: PauseWhy | null
    // Read before the check reads them, so a pause it brings sees any change since.
    this.#seen = this.#connectionsNow()
    try {
      const session = this.#session()
      const { provider } = await this.#hostOf(session, name, session.model, { probe: false })
      change = !this.#takesNewLogin && otherLogin(row, name, provider) ? "replaced" : null
    } catch (error) {
      if (error instanceof ConnectionGone || error instanceof BadConnectionName) change = "removed"
      else if (error instanceof ProviderError) change = "unusable"
      else throw error
    }
    if (change === null) {
      this.#endPause()
      return null
    }
    this.#pause(change, await this.#pauseNote(name, change))
    return { why: RUN_PAUSED, finished: null }
  }

  /**
   * What an SOP thread does where a chat's run call would move to the fresh run `fresh`, whatever found it (the
   * check before its run call, a lost or unreadable log, a run restore found unstarted): its run is the thread, so it
   * never gets a fresh run of its SOP. A run that never started (`COULDNT_START`) is no run of it: the thread is queued
   * again (`#queueAgain`), and its start admitted in turn from its stored inputs. A run whose connection isn't the
   * login it started on (`RUN_PAUSED`) can't go on, nor move to another: the thread stays paused (`#holdPaused`).
   * Any other reason fails the thread with that reason, a lost log's `COULDNT_RESUME` among them, its deliveries
   * answered `409 not_live`. Always false: no run call goes on.
   */
  #threadFresh(fresh: Fresh): false {
    if (fresh.why === COULDNT_START) {
      this.#queueAgain()
      // At restore its start asks for a slot within the restore; at any other time, once this run call is done.
      if (!this.#restoring) this.#post("its start", () => this.#admitQuietly())
      return false
    }
    if (fresh.why === RUN_PAUSED) {
      this.#holdPaused()
      return false
    }
    this.#log(`session ${this.sessionId}: its run can't go on (${fresh.why ?? "yian ended it"}); the thread fails`)
    this.#finish("failed", fresh.finished, fresh.why)
    return false
  }

  /** The note of a pause on connection `name`, for `why`; a chat's says what its next message runs on. Throws a
   *  `ProviderError` when the connections can't be read. */
  async #pauseNote(name: string, why: Exclude<PauseWhy, "memory">): Promise<string> {
    if (why === "unusable") return unusableNote(this.#thread)
    if (this.#thread) return threadStuckNote(name, why === "removed", this.#ask)
    if (why === "replaced") return stuckNote(name)
    const session = this.#session()
    if ((await this.#choiceOf(session)) !== "connection") return goneNote(name, null)
    const { connections } = this.#ctx
    const [next, model] = await connections.choice(session.connection, session.model)
    return goneNote(name, await named(connections, next, model))
  }

  /** Pauses the session for `why` with `note`, which its `model_note` and a notice say once, however often its run is
   *  tried again (`#watchPause`) or the office restarts. Every count of tries starts over. */
  #pause(why: PauseWhy, note: string): void {
    this.#paused = note
    this.#tried.clear()
    this.#freshLogins = 0
    this.#storeTries = 0
    this.#storeWait = null
    this.#startOver()
    if (this.#setNote(note)) {
      this.#log(`session ${this.sessionId}: paused: ${PAUSED[why]}`)
      this.#notice(note)
    }
    if (this.#pauseWatch !== null || this.#closed) return
    this.#pauseWatch = new AbortController()
    void this.#watchPause(this.#pauseWatch.signal)
  }

  /** Ends the pause, if any; its note stays until the run goes on. */
  #endPause(): void {
    this.#paused = null
    this.#pauseWatch?.abort()
    this.#pauseWatch = null
  }

  /** The run went on past what stopped it, or rests with nothing to stop it: the pause ends and its note goes, one an
   *  office before a restart wrote included. A chat whose run moved to the login its connection holds now says so. */
  #wentOn(): void {
    this.#endPause()
    const moved = [...this.#tried].filter(([, bound]) => bound).at(-1)
    if (moved !== undefined) this.#setNote(reloginNote(moved[0]))
    else if (isPauseNote(this.#ctx.store.getSession(this.sessionId)?.model_note)) this.#setNote(null)
  }

  /** Stores the session's note, and whether it is a new one; a failed write is logged by its type. */
  #setNote(note: string | null): boolean {
    const { store } = this.#ctx
    if (store.getSession(this.sessionId)?.model_note === note) return false
    try {
      store.updateSession(this.sessionId, { model_note: note })
    } catch (error) {
      this.#log(`session ${this.sessionId}: its note can't be stored (${errorName(error)})`)
    }
    return true
  }

  /** Until the pause ends (`signal`), tries the session again each time the office's connections change, by whatever
   *  process, and, while they can't be used, each `REREAD_MS`. A change during a run call waits for its end. */
  async #watchPause(signal: AbortSignal): Promise<void> {
    const every = this.#ctx.checkMs ?? CHECK_MS
    let waited = 0
    try {
      while (true) {
        await this.#ctx.scheduler.sleep(every, signal)
        waited += every
        const now = this.#connectionsNow()
        const due = waited >= REREAD_MS && this.#paused === unusableNote(this.#thread)
        if (this.hasWorker || (now === this.#seen && !due)) continue
        waited = 0
        this.#seen = now
        this.#post("a try again of its paused run", async () => {
          if (signal.aborted || this.hasWorker || this.#ending) return
          if (this.#thread) return await this.#recheckThread()
          await this.#spawnQuietly("advance")
          this.#trySettle("after a try again")
        })
        // The job just posted: it never rejects, and is skipped once the actor is closed.
        await this.#tail
      }
    } catch {
      // Aborted: the pause ended.
    }
  }

  /** The office's connections now, to tell a change by: each one's id and settings, and the defaults, or the type of
   *  the error that keeps them from being read. A new key on the same login is no change. */
  #connectionsNow(): string {
    try {
      return JSON.stringify(this.#ctx.connections.store.read())
    } catch (error) {
      return errorKind(error)
    }
  }

  /** While the SOP thread is paused, nothing goes to its run: each message waiting for its next run call is refused
   *  `409 paused`, saying why, and the answers and notes stay in `#next` for the run call after the pause. */
  #holdPaused(): void {
    this.#needsAdvance = true
    const refused = this.#next.filter((p) => p.delivery.op === "send")
    if (refused.length === 0) return
    this.#next = this.#next.filter((p) => !refused.includes(p))
    const error = pausedError(this.#paused ?? "this thread is paused: its connection changed")
    for (const p of refused) p.reject(error)
  }

  /** An SOP thread whose run is at rest checks its connection again (`#threadCheck`): a change pauses it, and a
   *  paused one whose connection can be used goes on, advanced now. A run that never started, or whose log is
   *  gone, waits for its next run call to decide it. */
  async #recheckThread(): Promise<void> {
    if (this.#finished || this.#closed || this.#ending || this.#runId === null || this.#unadmitted) return
    if (this.#run !== null || this.#starting !== null || !LIVE.includes(this.#session().status)) return
    const was = this.#paused
    const fresh = await this.#threadCheck()
    if (fresh === null && was !== null) await this.#spawnQuietly("advance")
    this.#trySettle("after its connection was checked")
  }

  /** What a fresh run of `session` takes its history from: the newest of its runs that has a log, but none that
   *  stopped before it had what it was to carry (`carried`); cancelled if it hasn't finished. Over the cost cap (a
   *  reopened side chat's) what that run never read is held for the advance after a raise. The fresh run answers the
   *  messages of a turn cut off with that run by itself when the run only couldn't go on (`RETRIED`; `why` is the end
   *  reason of the current one, not stored yet), unless the chat ends or Esc stopped that turn, as the run's log says,
   *  or may have (`#escTold`); those of one whose worker kept stopping, which they may be why of, are dropped; else
   *  they wait in its history, as a failed run's log says. A run that takes the place of one still to get what it
   *  carries does with them as that one was to (`Held.seed`'s `cut`), but keeps them when Esc came since.
   *  Null when no run has a log, and for an SOP thread, which has no history. */
  async #seed(session: SessionRecord, why: string | null = null): Promise<Seed | null> {
    if (this.#thread) return null
    const held = this.#held()
    const runId = carried(session.run_ids, held).findLast((id) => fs.existsSync(this.#logOf(id)))
    if (runId === undefined) return null
    await this.#pinsOf(session)
    const hold = !this.#ending && this.#capped()
    const ended = runId === this.#runId ? why : (this.#ctx.store.getRun(runId)?.endReason ?? null)
    const passed = held.seed?.from === runId ? held.seed : null
    let cut: Seed["cut"] = ended === WORKER_STOPPED ? "drop" : "keep"
    if (passed !== null) cut = passed.cut
    // No reply had started in a run left for another login, and such fresh runs are counted (`MAX_FRESH_LOGINS`).
    else if (ended !== null && RETRIED.includes(ended)) cut = ended === REBIND_REFUSED ? "again" : "answer"
    const stopped = passed === null ? this.#hushed && !this.#escTold() : passed.esc
    if (cut !== "drop" && (this.#ending || stopped)) cut = "keep"
    const without = passed?.without === undefined ? {} : { without: passed.without }
    return { log: this.#logOf(runId), cancel: true, hold, cut, ...without }
  }

  /** The provider run `runId` was given for the connection and model its row records, as its spawn chose it
   *  (`#hostOf`: the connection's own config when it takes the model as an action), or null (logged by its type) when
   *  it can't be resolved now. */
  async #ranProvider(runId: string): Promise<Provider | null> {
    const { store, connections } = this.#ctx
    const row = store.getRun(runId)
    const session = store.getSession(this.sessionId)
    try {
      const name = row?.connection ?? OFFICE
      const model = row?.model ?? null
      if (session !== undefined) return (await this.#hostOf(session, name, model)).provider
      return await connections.resolve(name, model)
    } catch (error) {
      this.#log(`session ${this.sessionId}: its run's connection can't be resolved (${errorName(error)})`)
      return null
    }
  }

  /** Ends the current run with the office end reason `why` (none when null: yian ended it) and makes a new run of
   *  `session` (built from `spec`) its replacement, in one transaction; then notifies `runFinished` for the old run
   *  with `finished`, not awaited. The old run's open questions go stale once the fresh run starts, or is refused its
   *  start. Throws `503 stopping` when the office stopped meanwhile, having written nothing. */
  async #replace(session: SessionRecord, spec: RunSpec, why: string | null, finished: Frame | null): Promise<void> {
    const { store, hooks } = this.#ctx
    const old = this.#runId!
    // A run that never started ended no call.
    const open = this.#endedCalls([...this.#replaced, old].findLast((id) => fs.existsSync(this.#logOf(id))) ?? old)
    const owner = await this.#owner(session)
    // The office may have stopped during the awaits before: no run may be created for it.
    if (this.#closed) throw stopping()
    const runId = newId()
    const at = now()
    store.transaction(() => {
      // The old run's end is the new run's launch: that is how a run page knows one replaced the other.
      if (why !== null) store.endRun(old, why, at)
      this.#addRun(session, spec, owner, runId, old, at)
    })
    this.#log(`session ${this.sessionId} starts a fresh run (${why ?? "its run ended"})`)
    this.#stopOld = () => {
      this.#tellStopped(session, open)
      this.#stopDetached(spec, open)
    }
    this.#runId = runId
    this.#ctx.runChanged?.(old)
    this.#replaced.push(old)
    this.#unresumable = null
    // What the old run waited on, and its deadlines, say nothing about the new one.
    this.#waits = null
    this.#readvancedFrom = null
    this.#disarm()
    void hooks.notify("runFinished", this.#session(), old, finished)
  }

  /** The background calls that the end of run `runId`, which a fresh run replaces, stops, or that its failed reply did.
   *  Yian tells no one: the person is told once the fresh run has started (`#tellStopped`), and its agent by its seed
   *  (`readSeed`). None of a run whose log is gone or can't be read. */
  #endedCalls(runId: string): ReturnType<typeof stoppedCalls> {
    const log = this.#logOf(runId)
    try {
      const cancels = () => iterRunRecords(log, { kinds: ["background_cancelled"], maxLineBytes: LINE_CAP })
      return stoppedCalls(inspectRun(log, { maxLineBytes: LINE_CAP }), cancels)
    } catch {
      return []
    }
  }

  /** Tells `session`'s clients that its fresh run stopped the background calls `open` of the run it replaced. */
  #tellStopped(session: SessionRecord, open: ReturnType<typeof stoppedCalls>): void {
    if (open.length === 0) return
    const labels = open.map((call) => call.label).join(", ")
    this.#notice(`The chat continues on a fresh run, which stops @${session.person}'s background calls (${labels}).`)
  }

  /** Records in the run that `shell.by` closed `shell` from their client, as their own act signed by them (yian's
   *  person's action, `terminal_close`), on the chat's inbox: a reply at work reads it before its next model call, and
   *  a run at rest notes it in its next turn without answering it, so it never causes a model call. Keyed by the shell,
   *  so the run takes it once. Nothing for an SOP thread, which learns it from its next call on the shell, nor once the
   *  session ends. */
  async #tellClosed(shell: ClosedShell): Promise<void> {
    const chat = this.#chat
    if (chat === null || this.#finished || this.#closed || this.#ending || this.#runId === null) return
    const action = { type: "action", tool: "terminal_close", summary: `@${shell.by} closed ${shell.name}` }
    const event = { role: "user", author: shell.by, parts: [action] }
    const key = `terminal_close:${shell.id}`
    const send: Delivery = { id: newId(), op: "send", inbox: chat.inbox, event, key, ...byPerson(shell.by) }
    await this.#deliverAll([new Pending(send)])
  }

  /** Stops the work of background calls `open`, which yian settled with no call left to stop it: cancelled by Ctrl+X
   *  Ctrl+K, ended with a run a fresh run replaced, or lost or refused as a re-attach. A command, or a Codex or Claude
   *  Code turn the employee started, whose call's worker let it go would run on with its end dropped; one whose worker
   *  still has it stops by its own abort, or once that worker lets it go (`stopDetached`). The chat's end needs none of
   *  this: it closes the shells and the harness sessions. Never rejects. */
  #stopDetached(spec: RunSpec, open: readonly { readonly handle: string }[]): void {
    for (const { handle } of open) {
      try {
        spec.terminal?.stopDetached(handle)
      } catch (error) {
        this.#log(`session ${this.sessionId}: a command in the background can't be stopped (${errorName(error)})`)
      }
      for (const harness of [spec.codex, spec.claude]) {
        harness?.stopDetached(handle).catch((error: unknown) => {
          this.#log(`session ${this.sessionId}: a turn in the background can't be stopped (${errorName(error)})`)
        })
      }
    }
  }

  /** Adds run `runId` of `session` (built from `spec`), launched `at`, to the session and stores its row, which
   *  replaces run `old` if given and keeps its driver and flow; else the driver is `owner` (`office` without one)
   *  and the flow the session kind's. With a `spec.parent`, also stores the run's link to it, with its label. Called
   *  inside a transaction. */
  #addRun(
    session: SessionRecord,
    spec: RunSpec,
    owner: string | null,
    runId: string,
    old: string | null,
    at: string,
  ): void {
    const { store } = this.#ctx
    const row = old === null ? undefined : store.getRun(old)
    store.addSessionRun(this.sessionId, runId)
    store.addRun({
      runId,
      sessionId: this.sessionId,
      driver: row?.driver ?? owner ?? OFFICE_DRIVER,
      flow: row?.flow ?? flowLabel(session.kind),
      flowPath: path.posix.normalize(spec.flow),
      connection: null,
      model: null,
      configSha256: null,
      replacesRunId: old,
      createdAt: at,
    })
    const parent = spec.parent
    if (parent) {
      const link = { childRunId: runId, parentRunId: parent.run_id, parentNodeId: parent.node, kind: parent.kind }
      store.addRunLink({ ...link, label: parent.label ?? null, createdAt: at })
    }
  }

  /** What a fresh run carries of `pendings`, none of which its old run applied: the `send`s and `close`s, and a
   *  message's `complete` as the `send` it falls back on, which answers the complete's caller (the fresh run never
   *  asked the question). The rest (a card's `complete`, an `interrupt`, a `cancel`) is answered by the closing
   *  rule. */
  #freshCarry(pendings: readonly Pending[]): Pending[] {
    const carry: Pending[] = []
    for (const p of pendings) {
      const op = p.delivery.op
      if (p.told !== null) {
        // A fresh run starts on the session's model.
        p.resolve(undefined)
      } else if (op === "send" || op === "close") {
        carry.push(p)
      } else if (op === "complete" && p.fallback !== null) {
        const sent = new Pending(p.fallback, "queued")
        sent.answer.then(
          (value) => p.resolve(value),
          (error) => p.reject(error),
        )
        carry.push(sent)
      } else {
        this.#answerRest([p], this.#cantWake())
      }
    }
    return carry
  }

  /** What of `pendings`, which no run call could give the run, waits for the next one: the messages answered already,
   *  what the cap's cut took back, and, unless the call was to `advance` the run, each other one only a fresh run will
   *  read (`#wouldReplace`), recorded for it (`#hold`). */
  async #undelivered(pendings: readonly Pending[], advance = false): Promise<Pending[]> {
    // A check that fails leaves them refused.
    const replaced = !advance && (await this.#wouldReplace().catch(() => false))
    const waits = ({ delivery, done, sentAt }: Pending) =>
      delivery.op === "send" && !done && (replaced || sentAt !== null)
    return this.#hold(pendings.filter((p) => p.early || waits(p)))
  }

  /** Answers each message of `pendings`, which wait for the held fresh run, `queued` once the session's folder records
   *  it, keyed and its images written into the current run, so an office stop loses none (`#heldAgain`), and shows it
   *  unread; returns those that go on waiting. A message that can't be recorded is refused `503 cant_wake`. One the
   *  cap's cut took back goes ahead of those sent since, and waits though it can't be recorded (`#unrecorded`). */
  #hold(pendings: Pending[]): Pending[] {
    const runId = this.#runId!
    const log = this.#logOf(runId)
    const fresh = pendings.filter((p) => p.delivery.op === "send" && !p.done)
    let added: HeldSend[] = []
    try {
      let { sends, ...rest } = this.#heldToWrite()
      const before = new Set(sends.map((held) => held.key))
      for (const p of fresh) {
        const { id, op, ...send } = p.delivery as Extract<Delivery, { op: "send" }>
        const key = send.key ?? sentKey(id)
        const from = send.from ?? log
        let event = send.event
        if (from === log) {
          fs.mkdirSync(path.dirname(log), { recursive: true })
          // Its files are in that run, or written there now: nothing is copied, so nothing is awaited.
          event = JSON.parse(JSON.stringify((new RunMedia(log).store(event, log) as Stored).event))
        }
        p.delivery = { ...send, id, op, event, key, from }
        if (sends.some((held) => held.key === key)) continue
        const held = { ...send, at: p.sentAt ?? now(), event, key, from }
        sends = p.sentAt === null ? [...sends, held] : withCut(sends, [held])
      }
      const kept = apart(sends)
      added = kept.filter((held) => !before.has(held.key))
      if (added.length > 0) this.#writeHeld({ ...rest, sends: kept })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a message for its held fresh run can't be recorded (${errorKind(error)})`)
      const refused = new Set(fresh.filter((p) => p.sentAt === null))
      for (const p of refused) p.reject(this.#cantWake())
      pendings = pendings.filter((p) => !refused.has(p))
      added = fresh.flatMap(({ sentAt, delivery }) => {
        const { id: _id, op: _op, key, from, ...send } = delivery as Extract<Delivery, { op: "send" }>
        return sentAt === null ? [] : [{ ...send, at: sentAt, key: key!, from: from! }]
      })
      this.#unrecorded = apart(withCut(this.#unrecorded, added))
    }
    // As the chat finishes they show as not sent instead (`#showUnsent`).
    if (!this.#finished) for (const send of added) this.#publishHeld(send)
    for (const p of fresh) {
      p.early = true
      p.resolve("queued")
    }
    return pendings
  }

  /** As a chat finishes over its cap, or refused by the rules, for whatever reason: what waits in `#next`, and what
   *  `run`, when its run call is over, never applied, is recorded as for a held fresh run (`#hold`), and, when it was
   *  `ended` for the cap or a message waits over it, that it ended so (`Held.ended`), so its transcript shows each as
   *  not sent. The deliveries so answered; none for an SOP thread, or for a chat that nothing holds. */
  #keepUnsent(run: WorkerRun | null, ended: boolean): Pending[] {
    if (this.#thread || this.#runId === null) return []
    try {
      const capped = ended || this.#capped()
      if (!capped && this.#denied === null) return []
      const given = run !== null && run !== this.#run ? run.given : []
      const waiting = [...given, ...this.#next].filter(unapplied)
      const kept = waiting.filter((p) => p.delivery.op === "send" || p.fallback !== null)
      if (kept.length > 0) this.#hold(this.#freshCarry(kept))
      if (ended || (capped && this.#held().sends.length > 0)) this.#recordHeld(() => ({ ended: true }))
      return kept
    } catch (error) {
      // A store that can't be read: the end goes on.
      this.#log(`session ${this.sessionId}: what it never sent can't be kept (${errorKind(error)})`)
      return []
    }
  }

  /** Whether Esc holds recorded message `send` back: until a person speaks, or the chat ends. */
  #heldBack(send: HeldSend): boolean {
    return send.stopped === true && this.#hushed && !this.#ending
  }

  /** Puts the recorded messages that still have to go to a run (`#heldAgain`) in front of `#next`: they were sent
   *  before what came since. Those Esc holds back (`#heldBack`) leave it, and wait in the record alone. */
  #takeHeld(): void {
    if (!this.#heldUnread) return
    const again = this.#heldAgain()
    const back = this.#held().sends.filter((send) => this.#heldBack(send))
    this.#next = [...again, ...this.#next.filter((p) => !back.some((send) => isSendOf(p, send)))]
  }

  /** The recorded messages (`Held.sends`) that no run of the session has, by their keys in its runs' logs from the one
   *  each waited behind on, as they waited, but those that go to a run already and those Esc holds back (`#heldBack`),
   *  which a later run call takes. Those a run has, read or taken back since, leave the record. One that may be in a
   *  log that can't be read stays: the run it goes to takes a key it has once, so it is read twice only if a run of
   *  such a log had read it. None when the record can't be read now, logged: the next run call tries again. */
  #heldAgain(): Pending[] {
    const session = this.#ctx.store.getSession(this.sessionId)
    if (session === undefined || !LIVE.includes(session.status)) return []
    this.#heldUnread = true
    let held: Held
    try {
      held = this.#heldToWrite()
    } catch (error) {
      this.#log(`session ${this.sessionId}: the messages that wait can't be read now (${errorKind(error)})`)
      return []
    }
    const { sends, left, ended } = held
    if (ended) this.#recordHeld(() => ({ ended: false }))
    const has = this.#taker(session)
    const waiting = sends.filter(({ key, from }) => !has(path.basename(path.dirname(from)), key))
    if (waiting.length < sends.length) this.#recordHeld(() => ({ sends: waiting }))
    for (const send of sends) if (!waiting.includes(send)) this.#heldTaken.set(heldId(send), send)
    // An ended chat that is open again showed each as not sent.
    for (const send of sends) {
      if (waiting.includes(send)) this.#publishHeld(send)
      else this.#publishRemoved(heldId(send))
    }
    this.#heldUnread = left.length > 0 || waiting.some((send) => this.#heldBack(send))
    const going = [...this.#next, ...(this.#run?.given ?? [])]
    const due = waiting.filter((send) => !this.#heldBack(send) && !going.some((p) => isSendOf(p, send)))
    return due.map(({ at: _at, stopped: _stopped, ...send }) => {
      const p = new Pending({ id: newId(), op: "send", ...send })
      p.early = true
      p.resolve("queued")
      return p
    })
  }

  /** Whether `session`'s run `from`, or one after it, has a send under `key`; not one that another fresh run takes, or
   *  took, the place of before it read any, as nothing reads its log again. A log that can't be read has none, logged
   *  once. */
  #taker(session: SessionRecord): (from: string, key: string) => boolean {
    const { store, transcript } = this.#ctx
    const { seed } = this.#held()
    const unreadable = new Set<string>()
    const passedOver = (id: string) =>
      id === this.#runId
        ? seed?.run_id === id && this.#run === null && transcript.takes(id).length === 0
        : store.getRun(id)?.endReason === WORKER_REPLACED
    const has = (id: string, key: string) => {
      if (unreadable.has(id)) return false
      try {
        return transcript.keyed(id, key) && !passedOver(id)
      } catch (error) {
        unreadable.add(id)
        const why = errorName(error)
        this.#log(`session ${this.sessionId}: run ${id} can't be read for whether it has a message that waits (${why})`)
        return false
      }
    }
    return (from, key) => session.run_ids.slice(Math.max(0, session.run_ids.indexOf(from))).some((id) => has(id, key))
  }

  /** What waits for a held fresh run, as the session's folder records it (`readHeld`), or, logged, as this actor and
   *  its runs' logs still tell it (`#heldTold`) when the record can't be read. */
  #held(): Held {
    try {
      return this.#heldToWrite()
    } catch (error) {
      this.#log(`session ${this.sessionId}: its record of the messages that wait can't be read (${errorKind(error)})`)
      return this.#heldTold()
    }
  }

  /** `held`, a chat's record as its folder has it, with what waits that couldn't be recorded (`#unrecorded`). */
  withUnrecorded(held: Held): Held {
    const keys = new Set(held.sends.map((send) => send.key))
    const missing = this.#finished ? [] : this.#unrecorded.filter((send) => !keys.has(send.key))
    return missing.length === 0 ? held : { ...held, sends: withCut(held.sends, missing) }
  }

  /** Writes the session's record of what waits for a held fresh run, `held`, with nothing left unrecorded then. */
  #writeHeld(held: Held): void {
    writeHeld(this.#ctx.paths.sessionDir(this.sessionId), held)
    this.#unrecorded = []
  }

  /** The record a write changes. A damaged one is set aside, logged, and made again from what is still told
   *  (`#heldTold`). Throws when the file can't be read or set aside: nothing may replace it then. */
  #heldToWrite(): Held {
    const folder = this.#ctx.paths.sessionDir(this.sessionId)
    try {
      return this.withUnrecorded(readHeld(folder))
    } catch (error) {
      if (!(error instanceof HeldDamaged)) throw error
      const aside = setHeldAside(folder)
      this.#log(`session ${this.sessionId}: its record of the messages that wait is damaged, and set aside as ${aside}`)
      const held = this.#heldTold()
      this.#writeHeld(held)
      return held
    }
  }

  /** What waits for a held fresh run without its record: the messages this actor holds, and the `seed` the runs' logs
   *  tell, when no message reached the newest run and the newest one before it that had any left one unread. A lost
   *  run seeds none. */
  #heldTold(): Held {
    const { store, transcript } = this.#ctx
    const told = nothingHeld()
    for (const { early, delivery, sentAt } of this.#next) {
      if (!early || delivery.op !== "send") continue
      const { id: _id, op: _op, key, from, ...send } = delivery
      if (key === undefined || from === undefined) continue
      told.sends.push({ ...send, at: sentAt ?? now(), key, from })
    }
    told.sends = apart(told.sends)
    try {
      const runIds = store.getSession(this.sessionId)?.run_ids ?? []
      const logged = this.#thread ? [] : runIds.filter((id) => fs.existsSync(this.#logOf(id)))
      const [from, newest] = [logged.findLast((id) => transcript.sends(id) !== "none"), logged.at(-1)]
      if (from === undefined || newest === undefined || from === newest) return told
      const lost = store.getRun(from)?.endReason === COULDNT_RESUME
      if (!lost && transcript.sends(from) === "unread") {
        told.seed = { run_id: newest, from, hold: true, cut: "keep", esc: false }
      }
    } catch (error) {
      this.#log(`session ${this.sessionId}: its runs can't tell what waits (${errorKind(error)})`)
    }
    return told
  }

  /** Records `change` of what waits for a held fresh run. A record that can't be written is logged: the next start
   *  leaves out what a run has by then. */
  #recordHeld(change: (held: Held) => Partial<Held>): void {
    try {
      const held = this.#heldToWrite()
      this.#writeHeld({ ...held, ...change(held) })
    } catch (error) {
      this.#log(`session ${this.sessionId}: what waits for its held fresh run can't be recorded (${errorKind(error)})`)
    }
  }

  /** A fresh run started, so those it replaced are over: their open questions go stale, their background calls stop
   *  (`#stopOld`), and the live relay forgets them. Its worker cancels the one it was seeded from. */
  #staleReplaced(): void {
    this.#stopOld?.()
    this.#stopOld = null
    const replaced = this.#replaced.splice(0)
    // Their workers exited before this fresh worker spawned: no frame of theirs can show them again.
    this.#ctx.live.forget(replaced)
    this.#staleQuestions(replaced)
  }

  /** Run `runId` is over (ended, replaced, or its session's as that finished), so no run reads an answer to its calls
   *  any more: each it never took goes stale (`settleAnswers`), whatever dropped it (its delivery, a spawn that
   *  failed). While the run can still be advanced nothing is lost: its next run call is given the answer again
   *  (`#storedAnswers`), after an office stop too. An answer the worker that still runs it was given waits for that
   *  worker's exit (`#callEnded`), since the run may take it yet. */
  #loseAnswers(runId: string): void {
    const given = new Set(this.#run?.given.map((p) => p.questionId))
    const say = (line: string) => this.#log(`session ${this.sessionId}: ${line}`)
    settleAnswers(this.#ctx.store, runId, this.#logOf(runId), say, given)
  }

  /** Marks the questions of the runs `runIds`, which are over, stale: the open ones, and those answered whose answer no
   *  run read (`#loseAnswers`); a failure is logged by its type. */
  #staleQuestions(runIds: readonly string[]): void {
    const { store } = this.#ctx
    for (const runId of runIds) {
      this.#loseAnswers(runId)
      for (const question of store.listQuestions({ runId, status: "open" })) {
        try {
          store.setQuestionStatus(question.id, "stale")
        } catch (error) {
          // Answered or closed meanwhile: it is no longer open either way.
          if (!(error instanceof InvalidTransition)) {
            this.#log(`session ${this.sessionId}: a run's question can't go stale (${errorName(error)})`)
          }
        }
      }
    }
  }

  /** A `complete` for each of `#unreadAnswers(next)`, each question marked `#resent`. */
  #storedAnswers(next: readonly Pending[]): Pending[] {
    return this.#unreadAnswers(next).map((q) => {
      this.#resent.add(q.id)
      return this.#complete(q, undefined)
    })
  }

  /** Weighs each approval card's Yes among `pendings` again, as it may have waited (the office stopped, or its worker
   *  was lost): one the run never took, whose call the rules refuse by now (`ChatApprovals.denied`), completes the call
   *  with the refusal instead. */
  async #weighYes(pendings: Pending[]): Promise<void> {
    for (const [i, { delivery, questionId }] of pendings.entries()) {
      const card = delivery.op === "release" && questionId ? this.#ctx.store.getQuestion(questionId) : undefined
      if (card === undefined || releasedIn(this.#logOf(this.#runId!), card.call_id!)) continue
      const denied = await this.#approvals.denied(card)
      const refused = { ...card, answer: denied, answer_kind: "text" as const, answered_by: null }
      if (denied !== null) pendings[i] = this.#complete(refused, undefined)
    }
  }

  /** The questions answered on a call of the current run that no reply marked consumed or stale, and that `next`
   *  doesn't deliver: the answer never reached the run (its spawn failed, or the office stopped first), or the run
   *  took it and the reply was lost (the office died first). Sent again, an answer the call already took is a no-op
   *  that marks it consumed, and one a settled call refuses goes stale (`#lostAnswer`), so none stays answered. An
   *  approved card whose action runs now isn't one: its own output completes its call. */
  #unreadAnswers(next: readonly Pending[]): QuestionRecord[] {
    const delivered = new Set(
      next.flatMap((p) => (p.delivery.op === "complete" || p.delivery.op === "release" ? [p.delivery.call_id] : [])),
    )
    return this.#ctx.store
      .listQuestions({ runId: this.#runId!, status: "answered" })
      .filter((q) => q.call_id !== null && !delivered.has(q.call_id))
  }

  /** Stores a question of the run's calls through `Answers.ask`; a newly stored one fires `questionStored` and
   *  posts a settle. */
  readonly #onQuestion: OnQuestion = (question, options) => {
    const stored = this.#ctx.answers.ask(question, options)
    if (stored.id === question.id) this.#stored(stored)
    return stored
  }

  /** Fires `questionStored` for `question`, a newly stored one of the run's, and posts a settle. */
  #stored(question: QuestionRecord): void {
    void this.#ctx.hooks.notify("questionStored", question)
    this.#post("settle", () => this.#trySettle("after a question"))
  }

  /** Runs the office tool call `call`, which Esc, End, the worker's exit or the office stop answers
   *  `INTERRUPTED_CALL` at once. */
  #cancellable(call: () => Promise<unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const cancel = () => resolve(INTERRUPTED_CALL)
      this.#calls.add(cancel)
      call()
        .then(resolve, reject)
        .finally(() => this.#calls.delete(cancel))
    })
  }

  /** Answers every office tool call in flight `INTERRUPTED_CALL`. */
  #answerCalls(): void {
    for (const cancel of this.#calls) cancel()
    this.#calls.clear()
  }

  /** `#spawn` for a step no command waits on (a worker's exit, the timer), logging its failure, which it already
   *  answered; an ending session whose spawn fails then fails (`#cantStartWhy`): left open it could never be ended.
   *  Whether a worker started. */
  async #spawnQuietly(
    kind: "chat" | "advance",
    options: { plain?: boolean; replace?: Fresh | null; seed?: Seed | null } = {},
  ): Promise<boolean> {
    try {
      return await this.#spawn(kind, options)
    } catch (error) {
      this.#log(`session ${this.sessionId}: a worker can't start (${errorKind(error)})`)
      if (this.#ending && !(error instanceof RegistryClosed) && !this.#closed) {
        this.#finish("failed", null, this.#cantStartWhy())
      }
      this.#raiseFailed(error)
      return false
    }
  }

  /** Whether run `runId` started: this actor saw it start, or the store says it did (before a restart). */
  #ranStarted(runId: string): boolean {
    return this.#runsStarted.has(runId) || this.#ctx.store.runStarted(runId)
  }

  /** Why a session whose worker can't start fails: its run `COULDNT_START` when it has no log (a fresh run that
   *  never started), else `COULDNT_RESUME`. */
  #cantStartWhy(): string {
    return this.#runId !== null && fs.existsSync(this.#logOf(this.#runId)) ? COULDNT_RESUME : COULDNT_START
  }

  /** One worker's handlers: its notifications go to the queue, its requests run at once; it changes the memories
   *  `writes` binds writable, as the binding says. */
  #handlers(
    run: WorkerRun,
    ask: (request: AskRequest, callId: string) => Promise<unknown>,
    tools: Record<string, Record<string, OfficeTool>>,
    memories: RunSpec["memories"],
    writes: Record<string, MemoryWrites>,
  ): WorkerHandlers<ActorWorker> {
    const actor = this
    return new (class extends BaseHandlers {
      override event(_worker: unknown, frame: Frame): void {
        actor.#post("event", () => actor.#event(run, frame))
      }

      override stream(worker: ActorWorker, frame: Frame): void {
        // Not queued: frames must reach the relay in order with each other and before the worker's exit detaches it,
        // and a queue job may wait on a spawn.
        actor.#ctx.live.frame(worker, frame.frame)
      }

      override deliverReply(_worker: unknown, frame: Frame): void {
        actor.#arrived(run, frame)
      }

      override result(_worker: unknown, frame: Frame): void {
        run.outcome = frame
        actor.#post("result", () => actor.#result(run, frame))
      }

      override error(_worker: unknown, frame: Frame): void {
        run.outcome = frame
        actor.#post("error", () => actor.#result(run, frame))
      }

      override background(_worker: unknown, frame: Frame): void {
        actor.#post("a background note", () => actor.#backgroundNote(run.runId, frame))
      }

      override parked(worker: ActorWorker): void {
        run.parked = true
        actor.#ctx.live.detach(worker)
        actor.#post("park", () => actor.#park(run, worker))
        // The finished session's last run call: nothing can show its runs again.
        if (actor.#finished && run === actor.#run) actor.#forgetRuns(actor.#finishedRuns)
      }

      override exited(worker: ActorWorker, returncode: number | null): void {
        super.exited(worker, returncode)
        run.exited = true
        if (actor.#parked?.worker === worker) {
          // A parked worker that dies (killed, crashed) is no death: the next run call spawns a new one.
          actor.#parked.timer.abort()
          actor.#parked = null
        }
        if (run.parked) return
        actor.#ctx.live.detach(worker)
        actor.#post("exit", () => actor.#exited(run))
        // The finished session's last worker: nothing can show its runs again.
        if (actor.#finished && run === actor.#run) actor.#forgetRuns(actor.#finishedRuns)
      }

      override askUser(_worker: unknown, request: AskRequest, callId: string): Promise<unknown> {
        if (actor.#closed) return Promise.reject(new Error("the office is stopping"))
        return ask(request, callId)
      }

      override toolCall(
        worker: unknown,
        group: string,
        name: string,
        args: Record<string, unknown>,
        callId?: string,
        options: CallSignals = {},
      ): Promise<unknown> {
        if (actor.#closed) return Promise.reject(new Error("the office is stopping"))
        const call = () => super.toolCall(worker, group, name, args, callId, options)
        // The workspace kills its own calls when interrupted, and the terminal's stop themselves: a call whose check
        // still runs is never answered early. A harness's call hears Esc through its interrupt and replies with what
        // the harness did so far, which an early answer would lose.
        return SELF_STOPPING.has(group) ? call() : actor.#cancellable(call)
      }

      override async gateCall(_worker: unknown, call: OfficeGatedCall): Promise<unknown> {
        // By the rules at HEAD as the call is made.
        await actor.#approvals.reload()
        if (actor.#closed) throw new Error("the office is stopping")
        // Nothing is kept of a decision no worker reads: the run asks about the call again.
        if (run.exited) throw new Error("the worker is gone")
        return actor.#approvals.gate(run.runId, call)
      }
    })({ tools, memories, writes })
  }

  // --- worker frames ----------------------------------------------------------------------

  /** Tracks the nodes in flight and the turn; a reply node that succeeds counts a turn; a call that closed before
   *  its answer closes its question; a model call is charged, even once the session finished. */
  #event(run: WorkerRun, frame: Frame): void {
    if (run !== this.#run) return
    const data = (typeof frame.data === "object" && frame.data !== null ? frame.data : {}) as Record<string, unknown>
    // Charged even once finished: the call was paid for.
    if (frame.name === "ModelCallFinished") {
      if (typeof data.usage === "object" && data.usage !== null) this.#charge(run, data)
      if (data.error === null && !this.#finished) this.#wentOn()
      return
    }
    if (this.#finished) return
    // The reply is at work again, so /model leaves it. Its note stays until the call is done: the login may be gone.
    if (frame.name === "ModelCallStarted") this.#endPause()
    // A waiting run's advance writes no RunResumed, so its node frames count too.
    if (STARTS.includes(String(frame.name))) this.#runsStarted.add(run.runId)
    if (this.#nodes.apply(String(frame.name), data)) this.#ctx.runChanged?.(run.runId)
    const node = typeof data.node_id === "string" ? data.node_id : null
    switch (frame.name) {
      case "RunStarted":
        this.#staleReplaced()
        this.#trySettle("after a run started")
        return
      case "history_not_seeded":
        this.#log(`session ${this.sessionId}: its fresh run starts without history (${typeName(data.error_type)})`)
        return
      case MESSAGE_MOVED:
        this.#moved(run.runId, data)
        return
      case SEED_GIVEN:
        this.#seedGiven(run, data)
        return
      case "CallClosed":
        if (typeof data.call_id === "string" && typeof data.reason === "string") {
          this.#closedCall(run.runId, data.call_id, data.reason)
          this.#approvals.closed(data.call_id)
        }
        this.#trySettle("after a closed call")
        return
      case "CallHeld":
        // Only now: an agent interrupted while the gate decided writes no hold, and its call gets no card.
        if (typeof data.call_id === "string") this.#approvals.held(run.runId, data.call_id)
        return
      case "NodeStarted":
      case "NodeWoken":
        if (node !== null) {
          run.inFlight.add(node)
          run.waiting.delete(node)
        }
        break
      case "NodeSucceeded":
        if (node !== null) {
          run.inFlight.delete(node)
          run.endFlowCalls([node])
          // An SOP thread has no turns to count.
          const chat = this.#chat
          if (chat?.isReply(node)) this.#countTurn()
          if (chat?.isTurn(node)) {
            const iteration = chat.iterationOf(node)
            if (iteration !== null) this.#took = { runId: run.runId, iteration }
          }
        }
        break
      // A container expands and never succeeds; an agent that calls a flow goes on, waiting on the call while the
      // called flow's nodes run.
      case "NodeSkipped":
      case "NodeExpanded":
        if (node === null) break
        if (!growsFlowCall(String(frame.name), data)) run.inFlight.delete(node)
        else run.flowCalls.set(data.call_id as string, node)
        break
      case "NodeFailed": {
        // A failure inside an agent's flow call ends only that call's scope: its nodes, the failing one if it is one.
        const scopes = endedScopes("NodeFailed", data)
        const failure = data.failure as { node_id?: unknown } | null | undefined
        if (scopes.length > 0) {
          run.endScopes(scopes)
          if (typeof data.call_id === "string") run.flowCalls.delete(data.call_id)
        } else if (typeof failure?.node_id === "string") {
          run.inFlight.delete(failure.node_id)
          run.endFlowCalls([failure.node_id])
        }
        break
      }
      // The interrupted agents end with their own frames; the nodes of their open flow calls end with none.
      case "Interrupted": {
        const scopes = endedScopes("Interrupted", data)
        if (scopes.length === 0) return
        run.endScopes(scopes)
        run.endFlowCalls(Array.isArray(data.nodes) ? data.nodes.map(String) : [])
        break
      }
      case "NodeWaiting":
        if (node !== null) {
          run.inFlight.delete(node)
          run.waiting.set(node, Array.isArray(data.call_ids) ? data.call_ids.map(String) : [])
          if (this.#chat?.isTurn(node)) run.turnPending = false
        }
        break
      default:
        return
    }
    run.nodeEvent = true
    this.#trySettle("after a node event")
  }

  /** Records the price of `run`'s model call (`data`, a `ModelCallFinished` with usage) at the prices of the connection
   *  it ran on (`#callPricing`), and the session's cost, then acts on the cap. A usage without token counts is logged
   *  unpriced; a call that names no connection counts at the connection its run started on, logged, and is unpriced
   *  only when the run has none. */
  #charge(run: WorkerRun, data: Record<string, unknown>): void {
    const usage = data.usage as CallUsage
    if (!Number.isFinite(usage.input_tokens) || !Number.isFinite(usage.output_tokens)) {
      this.#log(`session ${this.sessionId}: a model call is unpriced (its usage has no token counts)`)
      return
    }
    const model = typeof data.model === "string" ? data.model : null
    let connectionId = calledId(data.connection)
    if (connectionId === null) {
      this.#log(`session ${this.sessionId}: a model call names no connection; it counts at its run's own`)
      connectionId = run.provider?.id ?? null
    }
    const provider = data.provider ?? run.provider?.llm_config?.provider
    const pricing = connectionId === null ? null : this.#callPricing(run, connectionId, provider)
    const usd = pricing === null ? null : callUsd(pricing.prices, model, usage)
    this.#recordCall({ runId: run.runId, model, usd, subscription: pricing?.subscription ?? false, connectionId })
    this.#overCap({ charged: true })
  }

  /** What `run`'s model calls on the connection whose id is `id` count at, read once per run while that connection is
   *  here, and once more when it isn't: ids are never reused. Once no connection has that id, models.dev's prices for
   *  `provider`, as a key's, logged; the same for a call whose pricing fails, logged and read again for the next. */
  #callPricing(run: WorkerRun, id: string, provider: unknown): CapPrices {
    const known = run.prices.get(id)
    if (known !== undefined) return known
    const { connections } = this.#ctx
    const catalog = (why: string): CapPrices => {
      this.#log(`session ${this.sessionId}: a model call's connection ${why}; it counts at models.dev's prices`)
      try {
        return { prices: connections.catalogPrices(provider), subscription: false }
      } catch (error) {
        this.#log(`session ${this.sessionId}: models.dev's prices can't be read (${errorName(error)})`)
        return { prices: {}, subscription: false }
      }
    }
    let found: CapPrices | null
    try {
      found = connections.callPrices(id)
    } catch (error) {
      return catalog(error instanceof ProviderError ? "can't be read" : `can't be priced (${errorName(error)})`)
    }
    const pricing = found ?? catalog("is no longer on this office")
    run.prices.set(id, pricing)
    return pricing
  }

  /** Records `call`, what one of Auto's checks spent (`usd` null when unpriced), as the session's, then acts on the cap
   *  as a model call's charge does. */
  #chargeCheck(call: ChargedCall): void {
    this.#recordCall(call)
    this.#post("a check's cost", () => this.#overCap({ charged: true }))
  }

  /** Records one model call at `usd`, or at $0 as unpriced when null, and the session's cost. */
  #recordCall({ runId, model, usd, subscription, connectionId }: ChargedCall): void {
    const { store } = this.#ctx
    const unpriced = usd === null
    store.recordUsage({
      sessionId: this.sessionId,
      runId,
      model: model ?? "",
      usd: usd ?? 0,
      subscription,
      unpriced,
      connectionId,
    })
    store.updateSession(this.sessionId, {
      cost: store.sessionUsageUsd(this.sessionId),
      subscription_cost: store.sessionSubscriptionUsd(this.sessionId),
      unpriced: store.sessionUnpriced(this.sessionId),
    })
  }

  /** With the cap tree over its cost cap: the running reply is stopped, the manager of the root's person gets one item
   *  to raise the cap, and the session settles (waiting on that item's assignee); after a charge (`charged`), the chat
   *  harness then stops the tree's other live threads (`capReached`). Under it, or once finished, nothing happens. */
  #overCap({ charged = false }: { charged?: boolean } = {}): void {
    if (this.#finished || !this.#capped()) return
    this.#syncHold()
    if (this.#run !== null) this.#stopAtCap(this.#run)
    this.#ensureCapItem()
    this.#trySettle("at its cap")
    if (charged) this.#ctx.capReached?.(this.sessionId)
  }

  /** Gives the manager of the cap tree's root's person an item to raise the tree's cost cap, unless one is open. */
  #ensureCapItem(): void {
    const { store } = this.#ctx
    const session = this.#session()
    // Else the manager already has one to act on.
    if (this.#capItem(session) !== undefined) return
    const root = capRoot(store, session)
    const cap = costCap(root, this.#pins!.defaults)
    if (cap === null) return
    const capText = cap.toFixed(cap < 0.01 ? 4 : 2)
    const shared = store.capTree(root.id).length > 1
    const t = now()
    store.createWorkItem(
      WorkItem.parse({
        id: newId(),
        title: `${CAP_TITLE} of @${root.person}'s ${root.kind === "side" ? "side chat" : "session"}`,
        kind: "task",
        status: "open",
        requester: root.person,
        assignee: this.#pins!.manager,
        parent_id: root.work_item_id,
        summary:
          `Session ${root.id}${shared ? " and the threads started from it" : ""} reached its $${capText} cap ` +
          `(cost $${costFigure(store.capTreeCost(root.id))}). ` +
          `${shared ? "Their" : "Its"} turns wait until the cap is raised.${stillRunning(this.#openCalls())}`,
        created_at: t,
        updated_at: t,
      }),
    )
  }

  /** Over the cap, while `run`'s worker runs an advance that may call the model. A chat's reply is cut now (an
   *  `interrupt` of each inbox Esc interrupts, `until: "now"`), at each charge, after the people's messages it hasn't
   *  read are taken back (`#takeBack`), and its background notes are held (`#syncHold`), so neither starts a paid turn
   *  until a raise: the run is never stopped, so its background calls run on. The cut reply stays cut; the turn after
   *  a raise answers what was taken back and held, if anything. A thread's
   *  run is stopped, once: its flow would go on past a cut reply to its next node, and its agents run no background
   *  call the stop could end unless the company's flow lets them. So is a chat's while it ends: its background calls
   *  end with it anyway, and the stop's exit ends it over its cap (`ENDED_OVER_CAP`). */
  #stopAtCap(run: WorkerRun): void {
    this.#syncHold()
    const worker = run.worker
    if (worker === null || run.outcome !== null || !worker.job.advance) return
    if (this.#thread || this.#ending) {
      if (run.capStopped) return
      run.capStopped = true
      worker.stop().catch((error) => this.#log(`session ${this.sessionId}: a stop can't be sent (${errorName(error)})`))
      return
    }
    this.#post("the cap's cut", async () => {
      if (run !== this.#run || run.outcome !== null || this.#finished) return
      // Taken back first: yian's cut stops only the reply at work, and the next turn would answer them over the cap.
      await this.#takeBack(run)
      for (const inbox of await this.#escInboxes(this.#session())) {
        await this.#give(new Pending({ id: newId(), op: "interrupt", inbox, until: "now" }))
      }
    })
  }

  /** Before the cap's cut of `run`'s reply: takes back the people's messages in the chat's inbox and queue that
   *  nothing has read yet (yian's `withdraw` of each sender's sends; never a note, whose sender is its call, nor what
   *  the reply or a turn read), so the turn after the cut has none to answer over the cap. Their senders are those of
   *  the unread sends the log holds, whichever job delivered them (an earlier one, before its worker died, say), and
   *  those `run`'s worker took and may not have written yet; each withdraw goes after their sends. They wait for the
   *  raise (`#takenBack`). */
  async #takeBack(run: WorkerRun): Promise<void> {
    const session = this.#session()
    const chat = this.#chat
    if (chat === null) return
    const inboxes = (await this.#keepsQueue(session)) ? [chat.inbox, chat.queue] : [chat.inbox]
    const senders = new Map<string, DeliveryBy>()
    for (const { delivery } of run.given) {
      if (delivery.op !== "send" || !inboxes.includes(delivery.inbox) || delivery.by?.kind !== "user") continue
      senders.set(delivery.by.name, delivery.by)
    }
    try {
      for (const { inbox, by } of inspectRun(this.#logOf(run.runId), { maxLineBytes: LINE_CAP }).unread) {
        if (inboxes.includes(inbox) && by?.kind === "user") senders.set(by.name, byPerson(by.name).by!)
      }
    } catch (error) {
      // Those this job took are still taken back.
      this.#log(`session ${this.sessionId}: the run's unread messages can't be read (${errorName(error)})`)
    }
    if (senders.size === 0) return
    const withdraws = [...senders.values()].flatMap((by) =>
      inboxes.map((inbox) => new Pending({ id: newId(), op: "withdraw", inbox, by })),
    )
    // The last one's answer comes after the others': what they took back goes back then, or once its worker went.
    const runId = run.runId
    this.#recordTakenBack(runId)
    const back = () => this.#post("the cap's withdraws", () => this.#takenBack(runId))
    withdraws.at(-1)!.answer.then(back, back)
    this.#takingBack = { withdraws, arrived: Promise.withResolvers<void>() }
    for (const p of withdraws) await this.#give(p)
  }

  /** For End: waits until the cap's last withdraw, given to a worker, has its reply or its worker exited (at most
   *  `TAKE_BACK_WAIT_MS`), so its log says what it took back. A withdraw still waiting for a job is dropped: what it
   *  would take back stays in the inbox, which End's close reads unanswered. */
  async #takeBackSettled(): Promise<void> {
    const taking = this.#takingBack
    this.#takingBack = null
    if (taking === null) return
    const waiting = new Set(taking.withdraws)
    const kept = this.#next.filter((p) => !waiting.has(p))
    if (kept.length < this.#next.length) {
      for (const p of this.#next.filter((p) => waiting.has(p))) p.resolve(undefined)
      this.#next.splice(0, this.#next.length, ...kept)
    }
    if (taking.withdraws.at(-1)!.reply !== null) return
    const worker = this.#run?.worker
    if (worker == null) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const bound = new Promise<void>((resolve) => (timer = setTimeout(resolve, TAKE_BACK_WAIT_MS)))
    try {
      await Promise.race([taking.arrived.promise, worker.wait().then(() => {}, () => {}), bound])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * The people's sends the cap's cut took back from run `runId`'s inbox and queue (`#takeBack`), as its log records
   * them (the log keeps them though a worker died before it answered), go back to the inbox each came from, once
   * each, in the order they were sent, unchanged, under keys of their own (the run keeps the old ones), ahead of any
   * message sent since. Over the cap they wait in a job that only delivers, shown unread as a message sent then is,
   * and the turn after a raise reads them with the notes the cap held. A person's `/model` action goes back as the
   * session's model now (`#retell`). Run again at a raise and at a restore over the cap or with a take-back recorded,
   * so an office stop between the withdraw and the send loses none, and by End (`ending`), which is given the sends
   * to give after its interrupt and ahead of its close and of any stop, so they show, unanswered. When a fresh run
   * replaced `runId`, or is to, they go to that one: until a run can be given them, the session's folder records them
   * with any other message that waits (`#hold`). The record of the cut clears once every one is in a run or recorded
   * there. Nothing once the session finished, here or as stored.
   */
  async #takenBack(runId: string, { ending = false }: { ending?: boolean } = {}): Promise<Pending[]> {
    if (this.#finished || (this.#ending && !ending) || this.#thread) return []
    // One that ended shows them as never sent (`Transcript.unsent`).
    const session = this.#session()
    if (!LIVE.includes(session.status)) return []
    let chat: ChatFlow
    try {
      chat = await this.#chatOf(session)
    } catch (error) {
      this.#log(`session ${this.sessionId}: the sends the cap took back can't go back (${errorName(error)})`)
      return []
    }
    let taken: (ReturnType<typeof withdrawnSends>[number] & { inbox: string })[]
    try {
      const log = this.#logOf(runId)
      taken = [chat.inbox, chat.queue]
        .flatMap((inbox) => withdrawnSends(log, inbox).map((send) => ({ ...send, inbox })))
        // A person's send: yian's own withdraw of a held note takes back a send its call made.
        .filter((send) => send.by?.kind === "user")
        .sort((a, b) => a.seq - b.seq)
    } catch (error) {
      this.#log(`session ${this.sessionId}: a withdraw's sends can't be read (${errorName(error)})`)
      return []
    }
    const back: Pending[] = []
    // Whether one is on its way back and not in the run yet.
    let going = false
    const { sends, deleted } = this.#held()
    const recorded = new Set([...sends.map((send) => send.key), ...deleted])
    for (const send of this.#unrecorded) recorded.delete(send.key)
    const has = this.#taker(session)
    for (const { seq, at, message, by, inbox, key: was } of taken) {
      const key = capHeldKey(runId, seq, was)
      if (recorded.has(key) || has(runId, key)) continue
      if (this.#rehomed.has(key)) {
        going ||= !modelAction(message, chat)
        continue
      }
      this.#rehomed.add(key)
      if (modelAction(message, chat)) {
        this.#retell = true
        continue
      }
      // Its worker may have died before it said so: the message shows under its new id alone.
      this.#publishRemoved(messageId(runId, seq))
      const from = this.#logOf(runId)
      const again: Delivery = { id: newId(), op: "send", inbox, event: message, key, from, ...byPerson(by!.name) }
      back.push(new Pending(again, undefined, { sentAt: at }))
    }
    if (back.length === 0) {
      // All back in the run: nothing is left for a restart to send again.
      if (!going && this.#takenBackRun() === runId) this.#recordTakenBack(null)
      return []
    }
    // Once they are answered, a pass finds them in the run and clears the record.
    const answered = () => this.#post("the cap's sends back", async () => void (await this.#takenBack(runId, { ending })))
    Promise.all(back.map((p) => p.answer)).then(answered, answered)
    if (ending) return back
    this.#next.unshift(...back)
    await this.#flushNext()
    return []
  }


  /** The run whose cap's cut took people's messages back that may not all have gone back, as the session's folder
   *  records it (`readTakenBack`). */
  #takenBackRun(): string | null {
    return readTakenBack(this.#ctx.paths.sessionDir(this.sessionId))
  }

  /** Records that the cap's cut of run `runId` takes people's messages back, or that all went back (null). A record
   *  that can't be written is logged: only an office stop before they go back can lose them then. */
  #recordTakenBack(runId: string | null): void {
    try {
      writeTakenBack(this.#ctx.paths.sessionDir(this.sessionId), runId)
    } catch (error) {
      this.#log(`session ${this.sessionId}: the cap's take-back can't be recorded (${errorName(error)})`)
    }
  }

  /** The open "raise the cost cap" work item of the session's cap tree, its root's, if any. */
  #capItem(session: SessionRecord): WorkItemRecord | undefined {
    const { store } = this.#ctx
    const root = capRoot(store, session)
    // The summary names the root, so sessions with no work item don't share one.
    const mine = `Session ${root.id} `
    return store
      .listWorkItems({ status: ["open", "in_progress"] })
      .find(
        (item) =>
          item.parent_id === root.work_item_id &&
          item.title.startsWith(CAP_TITLE) &&
          (item.summary ?? "").startsWith(mine),
      )
  }

  /** Whether the session's cap tree is at or over its cap, as stored now (`#atCap`). */
  #capped(): boolean {
    const session = this.#ctx.store.getSession(this.sessionId)
    return session !== undefined && this.#atCap(session)
  }

  /** Whether `session`'s cap tree has spent its cap: the summed key spend of the root and every thread that spends from
   *  it, against the root's cap, the pinned default if it has none of its own. False with no cap, and until the pinned
   *  company is read. */
  #atCap(session: SessionRecord): boolean {
    if (this.#pins === null) return false
    const { store } = this.#ctx
    const cap = costCap(capRoot(store, session), this.#pins.defaults)
    return cap !== null && store.capTreeCost(capRootId(session)) >= cap
  }

  /** Adds one finished reply to the session's turns. */
  #countTurn(): void {
    const { store } = this.#ctx
    store.transaction(() => {
      const session = store.getSession(this.sessionId)
      if (session !== undefined) store.updateSession(this.sessionId, { turns: session.turns + 1 })
    })
  }

  /** Closes the question of call `callId` of run `runId`, which closed with `reason` before its answer; a failure
   *  is logged by its type, so the step around it goes on. */
  #closedCall(runId: string, callId: string, reason: string): void {
    try {
      this.#ctx.answers.closedCall(runId, callId, reason)
    } catch (error) {
      this.#log(`session ${this.sessionId}: a closed call's question can't be closed (${errorName(error)})`)
    }
  }

  /** Marks the answered question `questionId` consumed: its run took the answer. */
  #consume(questionId: string): void {
    this.#resent.delete(questionId)
    try {
      this.#ctx.store.setQuestionStatus(questionId, "consumed")
    } catch (error) {
      // Consumed or closed meanwhile: the run has its answer either way.
      if (!(error instanceof InvalidTransition)) {
        this.#log(`session ${this.sessionId}: an answer can't be marked consumed (${errorName(error)})`)
      }
    }
  }

  /** Records a `deliver_reply` on its delivery as it arrives, so the answer is known before its job runs. */
  #arrived(run: WorkerRun, frame: Frame): void {
    const stop = this.#stopCancel
    if (stop !== null && frame.id === stop.id) {
      const reply = checkedReply(frame)
      if (Object.hasOwn(reply, "seq")) this.#stopAfterExit = this.#stopAfterExit.filter((id) => id !== stop.runId)
      else this.#log(`session ${this.sessionId}: a cancel didn't take (${String(reply.refused ?? reply.failed)})`)
      return
    }
    const p = run.given.find((given) => given.delivery.id === frame.id && given.reply === null)
    if (p === undefined) return
    p.reply = checkedReply(frame)
    p.late = run.outcome !== null
    if (this.#takingBack?.withdraws.at(-1) === p) this.#takingBack.arrived.resolve()
    this.#post("deliver_reply", () => this.#replied(run, p))
  }

  /** Answers `p`'s caller from its reply: acknowledged (after closing the questions of the calls it closed, and
   *  marking the question a `complete` answered consumed), or refused (after `#lostAnswer` for a question's
   *  `complete`). A refusal the next run call may take back (`heldRefusal`), and a failure before any node event (the
   *  run may not have resumed), are held for the worker's exit. A delivery already answered is acted on only when it is
   *  a message the run took, which is shown, and the session hasn't finished. */
  #replied(run: WorkerRun, p: Pending): void {
    const reply = p.reply!
    const op = p.delivery.op
    // The id of the message recorded for a held fresh run that this one shows in place of.
    let replaces: string | null = null
    // Before the return: the session may have finished with the answer on its way (`#loseAnswers`).
    if (p.questionId !== null && runHas(p, reply)) this.#consume(p.questionId)
    if (p.early && typeof reply.failed === "string") {
      this.#log(`session ${this.sessionId}: a message that waited wasn't given to its run (${reply.failed})`)
    } else if (p.early && !heldRefusal(p)) {
      // A run has the message, or refused it for good: an office restart sends it no more.
      const held = this.#held().sends.find((send) => isSendOf(p, send))
      this.#recordHeld(({ sends }) => ({ sends: sends.filter((send) => !isSendOf(p, send)) }))
      const took = Object.hasOwn(reply, "seq")
      if (held !== undefined && took) this.#heldTaken.set(heldId(held), held)
      // The run's own shows in its place, in one event (below). A finished session showed it as not sent.
      const shows = took && op === "send" && this.#chat !== null && p.told === null
      if (held !== undefined && !this.#finished) {
        if (shows) replaces = heldId(held)
        else this.#publishRemoved(heldId(held))
      }
    }
    // A message a held fresh run carried was answered `queued` at once; it is still shown once taken.
    if (p.done && !(p.early && Object.hasOwn(reply, "seq") && !this.#finished)) return
    // A person's model action, which the run has: it shows nothing.
    if (p.told !== null && runHas(p, reply)) {
      this.#toldModel(p.told)
      p.resolve(p.acked)
      return
    }
    if (runHas(p, reply)) {
      const closed = Array.isArray(reply.closed) ? reply.closed.map(String) : []
      for (const callId of closed) {
        this.#closedCall(run.runId, callId, op === "cancel" ? "cancelled" : "interrupted")
        this.#approvals.closed(callId)
      }
      const wakesRun = op === "send" || op === "complete" || op === "release" || op === "close"
      if (p.late && (wakesRun || closed.length > 0)) this.#readvance = true
      // A job that only delivers leaves the message for the next advance's take too.
      if (op === "send" && (p.late || run.worker?.job.advance === false)) this.#lateSend = true
      // The stored status is busy, and a message shown, before the caller hears back.
      this.#trySettle("after a reply")
      // An SOP thread has no transcript to show it in; one the run had from before is in its log already.
      const chat = this.#chat
      if (op === "send" && chat !== null && Object.hasOwn(reply, "seq")) {
        const { event, key, inbox } = p.delivery
        const sent = withFiles(event, Array.isArray(reply.files) ? reply.files : [])
        this.#publishMessage(run.runId, reply.seq as number, sent, key, inbox === chat.queue, replaces)
      }
      // A person's withdraw of their own message: it shows no more.
      if (op === "withdraw" && Array.isArray(reply.withdrawn)) {
        for (const { seq } of reply.withdrawn as { seq: number }[]) this.#publishRemoved(messageId(run.runId, seq))
      }
      p.resolve(p.acked)
    } else if (typeof reply.refused === "string") {
      // The reason only: a delivery never names the message's text.
      this.#log(`session ${this.sessionId}: a ${op} was refused (${reply.refused})`)
      if (p.questionId !== null) this.#lostAnswer(p, reply.refused)
      // The chat's own inbox is always there; a flow may keep no queue.
      const queue = this.#chat?.queue
      const queued = p.delivery.op === "send" && queue !== undefined && p.delivery.inbox === queue
      if (queued && reply.refused === "unknown_inbox") p.reject(noQueue())
      else if (!heldRefusal(p)) p.reject(refusalOf(reply.refused))
    } else {
      const failed = reply.failed as string
      this.#log(`session ${this.sessionId}: a ${op} failed (${failed})`)
      if (run.nodeEvent) p.reject(this.#cantWake(failed))
    }
  }

  /**
   * The run refused `p`, the `complete` of an answered question, with `reason`: when the answer can never reach the
   * call, the question goes stale (`loseAnswer`), as a Codex answer that didn't reach Codex does. That is a call
   * settled (`call_settled`: answered, timed out or closed), a run that `ended`, an answer yian can't take
   * (`invalid_value`, `too_large`; the call then gets a `complete` with an error, so the run doesn't wait on a call
   * with no card), or an `unknown_call` from a job's deliveries (the node settled). An `unknown_call` a running worker
   * gave may mean the reply hasn't recorded the call yet, so the answer stands and goes with the next spawn; anything
   * else (`not_started`) is held. A question no longer answered is left as it is.
   */
  #lostAnswer(p: Pending, reason: string): void {
    const delivery = p.delivery
    const unusable = reason === "invalid_value" || reason === "too_large"
    const settled = reason === "call_settled" || reason === "ended" || reason === "not_held"
    const lost = unusable || settled || (reason === "unknown_call" && !p.live)
    if (!lost || (delivery.op !== "complete" && delivery.op !== "release")) return
    const questionId = p.questionId!
    this.#resent.delete(questionId)
    try {
      this.#ctx.store.loseAnswer(questionId)
    } catch (error) {
      // Consumed meanwhile: the run took it after all.
      if (!(error instanceof InvalidTransition)) {
        this.#log(`session ${this.sessionId}: a lost answer can't be marked stale (${errorName(error)})`)
      }
      return
    }
    this.#trySettle("after a lost answer")
    if (!unusable || delivery.op !== "complete") return
    // The reason only, never the answer: the model reads this.
    const result = { error: `the answer couldn't be delivered (${reason})` }
    const settle = new Pending({ id: newId(), op: "complete", call_id: delivery.call_id, result })
    this.#post("undeliverable answer", async () => {
      // A finished session, or a fresh run, has no such call to settle.
      if (!this.#finished && delivery.call_id.startsWith(`${this.#runId}/`)) await this.#deliver(settle)
    })
  }

  /** Tells the session's clients that message `id` is no more: a send the run took back. */
  #publishRemoved(id: string): void {
    try {
      const data = { id, session_id: this.sessionId }
      this.#ctx.bus.publishLive({ type: "message.removed", session_id: this.sessionId, data })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a message can't be dropped (${errorName(error)})`)
    }
  }

  /** Shows the session's clients message `send` of its record, unread where it waits. */
  #publishHeld(send: HeldSend): void {
    try {
      const data = heldMessage(this.sessionId, send, this.#ctx.paths.runs)
      if (data !== null) this.#ctx.bus.publishLive({ type: "message.updated", session_id: this.sessionId, data })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a message that waits can't be shown (${errorName(error)})`)
    }
  }

  /** Publishes the user message of the `send` the run took at `seq`, to its queue when `queued`: unread unless the run
   *  has read it already (`sentUnread`), and then the live relay publishes it again once the run has. `sent` is the
   *  message `prompt` or `queue` built, each image's file in the run in place of its bytes, as the log holds it. In
   *  place of the message `replaces` when given, in one event. */
  #publishMessage(
    runId: string,
    seq: number,
    sent: unknown,
    key: string | undefined,
    queued: boolean,
    replaces: string | null = null,
  ): void {
    // A person's action is no message, and one a fresh run answers again shows where the replaced run read it.
    if (shownMessage(sent as RunMessage, key ?? null) === null) {
      if (replaces !== null) this.#publishRemoved(replaces)
      return
    }
    const unread = sentUnread(this.#ctx.transcript, runId, seq, (line) => this.#log(`session ${this.sessionId}: ${line}`))
    try {
      const send = { seq, at: now(), message: sent as RunMessage, key, ...(queued ? { queued } : {}) }
      const message = userMessage(this.sessionId, runId, send, unread, this.#ctx.paths.runs)
      if (unread) this.#ctx.live.unreadShown(runId, message.id)
      if (replaces === null) {
        this.#ctx.bus.publishLive({ type: "message.updated", session_id: this.sessionId, data: message })
      } else {
        const data = { id: replaces, session_id: this.sessionId, message }
        this.#ctx.bus.publishLive({ type: "message.removed", session_id: this.sessionId, data })
      }
    } catch (error) {
      this.#log(`session ${this.sessionId}: a message can't be shown (${errorName(error)})`)
      if (replaces !== null) this.#publishRemoved(replaces)
    }
  }

  /**
   * The fresh run `runId` took over send `from` of the run it replaced, `run_id`, as its send `seq` (null when it
   * couldn't), as a `message_moved` event's `data` says: clients drop the old copy, and that of any fresh run between
   * them, which died before it read it, and get the fresh run's, as its log shows it, unread until the run reads it,
   * when the live relay publishes it again. A `run_id` that isn't one of the session's runs is ignored, so a worker
   * can't hide another run's message.
   */
  #moved(runId: string, data: Record<string, unknown>): void {
    const { run_id: replaced, from, seq } = data
    if (typeof replaced !== "string" || !Number.isSafeInteger(from)) return
    const { run_ids: runIds } = this.#session()
    if (!runIds.includes(replaced)) return
    this.#publishRemoved(messageId(replaced, from as number))
    try {
      const between = runIds.slice(runIds.indexOf(replaced) + 1, runIds.indexOf(runId))
      for (const id of this.#ctx.transcript.copies(between, replaced, from as number)) this.#publishRemoved(id)
      if (!Number.isSafeInteger(seq)) return
      const message = this.#ctx.transcript.sentMessage(this.sessionId, runId, seq as number)
      if (message === null) return
      if (message.unread) this.#ctx.live.unreadShown(runId, message.id)
      this.#ctx.bus.publishLive({ type: "message.updated", session_id: this.sessionId, data: message })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a moved message can't be shown (${errorName(error)})`)
    }
  }

  /** Tells the session's clients `text` as a live assistant message with one error part, which is never stored: the
   *  transcript never returns it. */
  #notice(text: string): void {
    const message: Message = {
      id: newId(),
      session_id: this.sessionId,
      role: "assistant",
      author: null,
      unread: false,
      queued: false,
      parts: [{ id: newId(), type: "error", message: text }],
      created_at: now(),
    }
    try {
      this.#ctx.bus.publishLive({ type: "message.updated", session_id: this.sessionId, data: message })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a notice can't be shown (${errorName(error)})`)
    }
  }

  /** A `result` or `error`: a waiting run's waits become the actor's. Acted on at the worker's exit. An ending result
   *  first brings the run index up to date (bounded by `INDEX_WAIT_MS`), so the run's end, reported at the exit
   *  queued behind this job, never finds the index behind it; an update that outlasts the wait sends the run's
   *  run.updated once it lands. A `waiting` result (a turn's end, after which the worker parks) asks for an update
   *  without waiting for it, so the run's tokens catch up, and sends run.updated once it lands. */
  async #result(run: WorkerRun, frame: Frame): Promise<void> {
    if (run !== this.#run || this.#finished) return
    this.#approvals.jobEnded(run.runId)
    const { runIndex } = this.#ctx
    const changed = (ok: boolean) => {
      if (ok) this.#ctx.runChanged?.(run.runId)
    }
    if (runIndex !== undefined && frame.type === "result" && ENDING.includes(String(frame.status))) {
      const done = new AbortController()
      const update = runIndex.update()
      const sleep = this.#ctx.scheduler.sleep(INDEX_WAIT_MS, done.signal).catch(() => {})
      const inTime = await Promise.race([update.then(() => true), sleep.then(() => false)])
      done.abort()
      if (!inTime) void update.then(changed)
      // A close during the wait ends the job, as `#post` skips the jobs after a close.
      if (this.#closed) return
    } else if (runIndex !== undefined && frame.type === "result" && frame.status === "waiting") {
      // Not awaited: the turn settles now. update never rejects.
      void runIndex.update().then(changed)
    }
    this.#disarm()
    if (frame.type === "result" && frame.status === "waiting") {
      this.#waits = waitsOf(frame)
      run.turnPending = false
    }
    this.#trySettle("after a result")
  }

  /**
   * The worker is gone; its outcome decides what comes next (as after a run call whose worker parked: `#park`).
   * After a `waiting` result, see `#waited`. A succeeded run ends the session; a worker gone with no outcome, or a
   * `stopped` or `crashed` run, is replaced once (`#died`), but a run the cap stopped, a delivering job's, or one
   * stopped or crashed over the cap isn't a death: its deliveries go on, with a real advance once the cap is raised;
   * an ending session over the cap ends `ENDED_OVER_CAP`; a run another process holds is tried once more
   * (`#runBusy`); a run whose reply, or whose fold after its take, failed is replaced by a fresh run (`#replyFailed`),
   * but an SOP thread whose run failed fails (`#threadFailed`), and one whose run was cancelled ends as Stop ends it;
   * a worker error about the log of a run that started, whose log is gone or refused by yian, leaves a fresh run for
   * the next message (`#lost`); any other outcome fails the session, an error frame with an office end reason.
   * Every delivery not carried is answered. A finished actor only starts its run's hard stop that waited for this
   * exit.
   */
  async #exited(run: WorkerRun): Promise<void> {
    if (run !== this.#run) return
    await this.#callEnded(run)
  }

  /** `run`'s worker parked after its run call: it is kept (`#keep`) unless it exited meanwhile, and the call ends as
   *  at an exit. */
  async #park(run: WorkerRun, worker: ActorWorker): Promise<void> {
    if (run !== this.#run) {
      worker.closeChannel()
      return
    }
    if (!run.exited) {
      this.#keep(run, worker)
    }
    await this.#callEnded(run)
  }

  /** `run`'s run call ended, its worker gone or parked: as `#exited` says. */
  async #callEnded(run: WorkerRun): Promise<void> {
    // Before the pause's watch may read them again.
    const seen = this.#seen
    // Read while the run still counts as at work, so the chat never shows at rest between two run calls.
    await this.#weigh().catch(() => null)
    this.#run = null
    // Its first reply may fail before it has all it was to carry. Of a finished session the transcript shows the rest.
    if (run.outcome !== null && run.unseeded && !this.#finished && this.#ranStarted(run.runId)) await this.#restLeft()
    const session = this.#ctx.store.getSession(this.sessionId)
    if (session !== undefined) void this.#ctx.hooks.notify("callEnded", session)
    // Nobody is left to read what these calls return, finished or not: a Codex or Claude Code turn the employee
    // waited on stops, as a cut-off command does.
    this.#interruptShells()
    this.#spec?.codex?.cutCalls()
    this.#spec?.claude?.cutCalls()
    this.#answerCalls()
    if (this.#finished) {
      // Every reply it gave is handled: what it never took, no run will.
      this.#staleQuestions([run.runId])
      // Its hard stop spawns under the session's id, so a parked worker goes first.
      const runIds = this.#stopAfterExit.splice(0)
      void this.#releaseParked()
        .then(() => this.#stopJobs(runIds))
        .then(this.#stoppedAfterExit)
      return
    }
    // Its worker may have died before the office heard that the run started: its log says so.
    if (this.#stopOld !== null && fs.existsSync(this.#logOf(run.runId))) this.#staleReplaced()
    // Read and cleared first: an outcome that spawns nothing leaves no re-advance behind.
    const readvance = this.#readvance
    this.#readvance = false
    const outcome = run.outcome
    let status = outcome === null ? null : outcome.type === "result" ? String(outcome.status) : "error"
    const busy = status === "error" && String(outcome!.message ?? "").startsWith("RunBusyError:")
    // A run the cap's stop cut short throws the stop's reason, which the worker reports as an error; its log says
    // the run stopped.
    if (status === "error" && run.capStopped && String(outcome!.message ?? "").startsWith(`Error: ${STOP_REASON}`)) {
      status = "stopped"
    }
    if (status === "waiting" || status === "succeeded") {
      this.#startOver()
      this.#lostLog = false
      this.#storeTries = 0
      this.#storeWait = null
      // One that only delivered tried nothing.
      if (run.worker?.job.advance !== false) {
        this.#wentOn()
        this.#tried.clear()
        this.#freshLogins = 0
      }
    }
    if (!busy) {
      this.#busyRetried = false
      this.#rested = status === "waiting"
      // Cut off at its turn, other nodes at work beside it, the run still waits there; at work, its last waits are over.
      const cut = !this.#rested && !ENDING.includes(String(status))
      if (cut) this.#waits = this.#runAtTurn(run) ? run.takes() : []
    }
    const refusedNote = status === "error" ? await this.#refusedNote(run, outcome!) : null
    const stopped = status === "stopped" || status === "crashed"
    // Decided by how it stopped, not only by the cap now: a raise before the exit doesn't make a cap stop a death.
    const capStop = stopped && (run.capStopped || run.worker?.job.advance === false || this.#capped())
    if ((status === null || stopped) && this.#ending && this.#capped()) {
      // Over the cap an advance would resume the run and spend: it is cancelled, and the session ends.
      this.#log(`session ${this.sessionId}: ends over its cost cap`)
      this.#finish("ended", null, ENDED_OVER_CAP, run)
    } else if (capStop) {
      // The cap stopped it (or it crashed over the cap): not a death. Only its deliveries go on until a raise; after
      // one, a real advance resumes it.
      this.#log(`session ${this.sessionId}: its run ${status} at its cost cap`)
      // A run that reached the cap made progress, as a new turn did in Python.
      this.#startOver()
      this.#carry(run)
      await this.#spawnQuietly("advance")
    } else if (status === null || stopped) {
      await this.#died(run, status)
    } else if (busy) {
      await this.#runBusy(run)
    } else if (status === "waiting") {
      await this.#waited(run, readvance)
    } else if (status === "succeeded") {
      this.#finish("ended", outcome, null, run)
    } else if (status === "not_resumed") {
      await this.#notResumed(run)
    } else if (status === "failed" && this.#recovers(run, outcome!)) {
      await this.#replyFailed(run, outcome!)
    } else if (status === "failed" && this.#thread) {
      await this.#threadFailed(run, outcome!)
    } else if (status === "cancelled" && this.#thread) {
      // Cancelled from outside the office: a thread ends as its run did, as Stop ends it.
      this.#finish("ended", outcome, STOPPED, run)
    } else if (status === "error" && memoryFault(outcome!) !== null) {
      // No rebind helps: only the office's owner can restore that login.
      const { memory, connection } = memoryFault(outcome!)!
      await this.#pauseRun(run, "memory", memoryNote(String(memory), String(connection), this.#thread))
    } else if (status === "error" && this.#ownFault(run, outcome!)) {
      await this.#connectionFault(run, outcome!)
    } else if (refusedNote !== null) {
      this.#refused = `${this.#ranOn(run.runId)} ${seen}`
      await this.#startRefused(run, refusedNote)
    } else if (status === "error" && isFields(outcome!.storage_fault)) {
      await this.#storeFault(run, outcome!)
    } else if (status === "error" && this.#ranStarted(run.runId) && this.#logLost(run.runId, outcome!)) {
      this.#log(`session ${this.sessionId}: its run's log is gone or can't be read`)
      await this.#lost(run, { notice: LOST_REPLY })
    } else {
      const log = this.#logOf(run.runId)
      const started = this.#ranStarted(run.runId)
      const neverMade = status === "error" && !started && !fs.existsSync(log) ? `; its log ${log} was never made` : ""
      const ended =
        status === "error"
          ? `error: ${errorType(outcome!)}${errnoOf(outcome!)}`
          : status === "failed"
            ? failedAt(outcome!, this.#source(run.provider))
            : status
      this.#log(`session ${this.sessionId}: its run ended (${ended})${neverMade}`)
      // An error frame isn't how yian ended the run, so the office records why.
      const why = status === "error" ? (started ? WORKER_STOPPED : this.#cantStartWhy()) : null
      const unloaded = status === "error" && !started && !this.#thread && this.#spec?.shape === null
      const foreign = status === "error" ? this.#foreign(run, outcome!) : null
      // While the connections can't be read it may be there, and a new chat says what it needs.
      const here = foreign !== null && (await this.#allowed().catch(() => [foreign])).includes(foreign)
      const hint = foreign === null ? null : foreignHint(foreign, this.#ranOn(run.runId), here)
      this.#finish("failed", outcome, why, run, { hint: unloaded ? unloadedHint(this.#spec!.flow) : hint })
    }
    // A run call that goes on in another kept the slot; at a rest it goes to the next thread that waits.
    this.#restSlot()
    // A chat that waits for its login though Esc holds it does so for a raise, which the next office start must know of.
    const waits = this.#hushed && this.#paused !== null && this.#unstarted
    if (!this.hasWorker && !waits) this.#setRaised(false)
    this.#trySettle("after a worker exit")
  }

  /** Whether the worker's `error` frame `outcome` is a `ConnectionFault` (`faultFields`) the session waits out: a
   *  connection gone or changed that the run had bound or runs on, or any a chat's agent asks for when its flow takes a
   *  connection's choice, since the office may add it, or writes that agent's provider. Not another an agent of an SOP
   *  asks for, which its run may not use: that run fails, saying which. */
  #ownFault(run: WorkerRun, outcome: Frame): boolean {
    const fault = outcome.connection_fault
    if (!isFields(fault) || typeof fault.connection !== "string") return false
    if (fault.bound === true || fault.connection === this.#ranOn(run.runId)) return true
    return !this.#thread && (this.#choice === "connection" || typeof fault.written_provider === "string")
  }

  /**
   * `run`'s worker found a connection it needs gone or changed as it took the run, or in a reply (`#ownFault`). When
   * the office has one of that name, the run is tried again on it, once until it rests: its worker's list may have
   * been read before it was added, and a name the run had bound moves to the login it holds now (yian's `rebind`), if
   * the session takes a new one (`#takesNewLogin`). Yian may refuse the move (`#notResumed`). A chat's run that can't
   * use that login (`#cantUse`) isn't tried: the chat goes on in a fresh run. Otherwise it pauses, as does a chat
   * whose flow writes another provider for that connection (`#ownProvider`), which no run of it gets past.
   */
  async #connectionFault(run: WorkerRun, outcome: Frame): Promise<void> {
    const fault = outcome.connection_fault as Frame
    const name = String(fault.connection)
    const bound = fault.bound === true
    // A requested name (Yian checks it): no value of the connection's.
    this.#log(`session ${this.sessionId}: its run's connection ${JSON.stringify(name)} is gone or changed`)
    let why: "replaced" | "removed" | "unusable" = "replaced"
    let note: string
    let cant: "fresh" | "pause" | null = null
    try {
      // Read before the names, so the login back just as it was counts as a change.
      const seen = this.#connectionsNow()
      if (!(await this.#allowed()).includes(name)) {
        why = "removed"
        this.#seen = seen
      } else cant = await this.#cantUse(run, fault)
      const own = await this.#ownProvider(run, fault, why === "removed")
      if (own !== null) cant = "pause"
      note = own ?? (await this.#pauseNote(name, why))
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      why = "unusable"
      note = unusableNote(this.#thread)
    }
    if (cant === "fresh") {
      await this.#freshLogin(run, name)
      return
    }
    const again = why === "replaced" && cant === null && !this.#tried.has(name)
    if (again && (!bound || this.#takesNewLogin)) {
      this.#tried.set(name, bound)
      this.#carry(run, { failed: true, interrupts: true })
      await this.#spawnQuietly("advance")
      return
    }
    await this.#pauseRun(run, why, note)
  }

  /** The note of chat `run`, stopped on `fault`, whose flow writes the provider of the agent that met it, when the
   *  fault's connection was `removed` or isn't that provider's now, or isn't the chat's own though its flow takes no
   *  pick; else null. It offers a pick only for the connection the chat runs on, as the flow writes any other itself.
   *  Rejects as `Connections.get` does. */
  async #ownProvider(run: WorkerRun, fault: Frame, removed: boolean): Promise<string | null> {
    const [name, provider] = [String(fault.connection), fault.written_provider]
    if (this.#thread || typeof provider !== "string") return null
    const own = this.#ranOn(run.runId)
    const takes = (await this.#choiceOf(this.#session())) === "connection"
    if (!takes && name !== own) return providerNote(own, provider, { only: true })
    if (!removed && (await this.#ctx.connections.get(name)).provider === provider) return null
    // A run that was refused its start has no reply for a pick to end.
    const picks = takes && name === own && run.outcome?.start_refused === undefined
    // No fresh run is tried on another login of that provider: an agent on the picked connection would fail there, and
    // its message be left out, where this pause keeps it.
    return providerNote(name, provider, { picks, removed })
  }

  /**
   * What chat `run`, stopped on `fault`, does when trying it again on the login its connection holds now can't help:
   * it goes on in a `fresh` run; with an agent at work, or after `MAX_FRESH_LOGINS` in a row, it `pause`s. That is so
   * when the reply's pick names another provider, and when the login the run just moved to was replaced too. It is so
   * as well when the connection is another provider's now and the run's flow takes no provider with a pick: Yian would
   * move that run, and send what waits in it on a model picked for the provider before. Else null.
   */
  async #cantUse(run: WorkerRun, fault: Frame): Promise<"fresh" | "pause" | null> {
    if (this.#thread) return null
    const name = String(fault.connection)
    if (fault.bound === true && !this.#tried.has(name)) {
      if (typeof fault.provider !== "string" || startNamesProvider(this.#logOf(run.runId))) return null
      if ((await this.#ctx.connections.get(name)).provider === fault.provider) return null
    } else if (fault.code !== "provider.connection_changed") return null
    return this.#freshLogins < MAX_FRESH_LOGINS && !(await this.#atWork(run.runId)) ? "fresh" : "pause"
  }

  /** The note of a chat whose fresh `run` was refused its start for a connection an agent of its flow asks for (its
   *  worker's `outcome`). Null when no login that comes back would let it start (`#foreign`), and for the chat's first
   *  run, which has nothing to wait with. */
  async #refusedNote(run: WorkerRun, outcome: Frame): Promise<string | null> {
    const refused = outcome.start_refused
    if (this.#session().run_ids.length === 1 || !isFields(refused)) return null
    if (this.#foreign(run, outcome) !== null) return null
    const name = String(refused.connection ?? "env:")
    if (typeof refused.written_provider !== "string") return name === "env:" ? null : goneNote(name, null)
    try {
      const removed = !(await this.#allowed()).includes(name)
      return (await this.#ownProvider(run, { ...refused, connection: name }, removed)) ?? unusableNote()
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      return unusableNote()
    }
  }

  /** The connection that chat `run` was refused its start for (its worker's `outcome`) when its flow names it for an
   *  agent and no login helps: a key from the environment, or, in a flow that takes no pick, another than the chat's
   *  own. Else null. */
  #foreign(run: WorkerRun, outcome: Frame): string | null {
    const refused = outcome.start_refused
    // Null is the default of the provider the agent asks for.
    if (this.#thread || !isFields(refused) || typeof refused.connection !== "string") return null
    const name = refused.connection
    const mayUse = this.#choice === "connection" || name === this.#ranOn(run.runId)
    return mayUse && !name.startsWith("env:") ? null : name
  }

  /** Fresh `run` was refused its start, before it had a log: the chat pauses with `note`, and each try again is another
   *  fresh run, seeded as this one was (`#seed`), which the messages this one was given wait for (`#undelivered`). An
   *  ending chat has nothing to wait for, and after an Esc the next message tries again, or a raise. */
  async #startRefused(run: WorkerRun, note: string): Promise<void> {
    if (this.#ending) return this.#finish("ended", null, COULDNT_START, run)
    // An Esc has nothing left to stop.
    for (const p of run.given) if (p.delivery.op === "interrupt") p.resolve(undefined)
    this.#carryFresh(run, { seeded: false })
    // It was never at work, as one cut off is (`#callEnded`): the run before may have what waits, so a raise starts it.
    this.#waits = null
    // No run takes an answer to what the one before asked: refused now, none is taken and then lost.
    this.#staleQuestions(this.#replaced)
    if (this.#hushed && !this.#raised) this.#wentOn()
    else {
      this.#needsAdvance = true
      this.#pause("replaced", note)
    }
    const waiting = this.#next.splice(0)
    this.#next = await this.#undelivered(waiting)
    this.#answerRest(waiting, this.#cantWake())
  }

  /** Replaces chat `run`, which has no agent at work and can't go on with the login connection `name` holds now, with
   *  a fresh run on it, which answers what waits (`REBIND_REFUSED`); its note says why. */
  async #freshLogin(run: WorkerRun, name: string): Promise<void> {
    this.#freshLogins += 1
    this.#setNote(reboundNote(name))
    this.#tried.clear()
    this.#carryFresh(run)
    await this.#spawnQuietly("chat", { replace: { why: REBIND_REFUSED, finished: null } })
  }

  /**
   * `run`'s worker couldn't read the office's connections (a `StorageError`, its `outcome`). One that may pass
   * (`retryable`: their lock was busy) is tried again after `STORE_RETRY_MS`, at most `STORE_RETRIES` times, with what
   * it carried. Any other, or the last try, is logged by the error's type, errno code and whether the store is
   * damaged, and pauses the session.
   */
  async #storeFault(run: WorkerRun, outcome: Frame): Promise<void> {
    const fault = outcome.storage_fault as Frame
    const retryable = fault.retryable === true
    if (retryable && this.#storeTries < STORE_RETRIES) {
      this.#storeTries += 1
      this.#log(`session ${this.sessionId}: the office's connections were busy; trying again (${this.#storeTries})`)
      this.#carry(run, { failed: true, interrupts: true })
      const wait = (this.#storeWait = {})
      void this.#ctx.scheduler.sleep(STORE_RETRY_MS).then(() =>
        this.#post("a try again after busy connections", async () => {
          // An Esc's run call may have got through meanwhile, or found them busy again.
          if (this.#storeWait !== wait) return
          this.#storeWait = null
          if (!this.hasWorker && !this.#finished) await this.#spawnQuietly("advance")
          this.#trySettle("after a try again")
        }),
      )
      return
    }
    const why = `${errorType(outcome)}${errnoOf(outcome)}${fault.damaged === true ? ", damaged" : ""}`
    this.#log(`session ${this.sessionId}: its run can't read the office's connections (${why})`)
    // As the run found them, so a repair counts as a change though it brings back what the call started with.
    this.#seen = this.#connectionsNow()
    await this.#pauseRun(run, "unusable", unusableNote(this.#thread))
  }

  /**
   * Pauses the session for `why` with `note` (`#pause`) after `run` stopped on a login it lost, keeping the run. What
   * came for the run as it stopped, such as an Esc, goes to it first, in one more run call. What it couldn't be given
   * is refused, and an SOP thread's messages `409 paused`. An ending session has nobody to wait for, so it fails.
   */
  async #pauseRun(run: WorkerRun, why: PauseWhy, note: string): Promise<void> {
    // An Esc or End the run took as it stopped ends its reply in the next call. What the call started with had its
    // chance, so this ends once nothing new comes.
    const stops = (p: Pending) => p.delivery.op === "interrupt" || p.delivery.op === "close"
    const came = this.#next.length > 0 || run.given.some((p) => p.live && (!p.done || stops(p)))
    if (this.#ending && !came) {
      this.#finish("failed", null, WORKER_STOPPED, run)
      return
    }
    this.#carry(run, { failed: true, interrupts: true })
    this.#needsAdvance = true
    this.#tried.clear()
    // For an End or a `/model` during the call for what came; the session says so once that stops too.
    this.#paused ??= note
    if (came && ((await this.#spawnQuietly("advance")) || this.#finished)) return
    this.#pause(why, note)
    if (this.#thread) {
      this.#holdPaused()
      return
    }
    const waiting = this.#next.splice(0)
    this.#next = await this.#undelivered(waiting)
    this.#answerRest(waiting, this.#cantWake())
  }

  /** Whether the worker's `error` frame `outcome` is about run `runId`'s log, and the log is lost: an errno
   *  `ENOENT` or `ENOTDIR` with no log there, or a `RangeError` (`RunLogSchemaError`) on a log yian refuses, or one
   *  with a line over `LINE_CAP`. The log is read only then: any other error, `EACCES` among them, is no lost log. */
  #logLost(runId: string, outcome: Frame): boolean {
    const log = this.#logOf(runId)
    const { code } = errnoFields(outcome)
    if (code === "ENOENT" || code === "ENOTDIR") return !fs.existsSync(log)
    const type = errorType(outcome)
    if (type !== "RangeError" && type !== "RunLogSchemaError") return false
    try {
      inspectRun(log, { maxLineBytes: LINE_CAP })
      return false
    } catch {
      return true
    }
  }

  /**
   * `run` started and its log is gone or yian refuses it, so no one can resume it (design 8.4 item 1): the session is
   * told `notice` if given, the run is lost (`#markLost`), what its worker never applied is carried, and a fresh run
   * with no history replaces it, at once when `now`, something waits for it or the session is ending, else at the
   * next message. A second lost run before a `waiting` or `succeeded` result fails the session (`COULDNT_RESUME`). An
   * SOP thread, which gets no fresh run, fails at once (`#threadFresh`).
   */
  async #lost(run: WorkerRun, { now = false, notice }: { now?: boolean; notice?: string } = {}): Promise<void> {
    if (this.#lostLog) {
      this.#finish("failed", null, COULDNT_RESUME, run)
      return
    }
    this.#lostLog = true
    if (notice !== undefined && !this.#thread) this.#notice(notice)
    this.#markLost(run.runId)
    this.#carryFresh(run, { seeded: false })
    if (now || this.#next.length > 0 || this.#ending || this.#thread) await this.#spawnQuietly("advance")
  }

  /** Marks run `runId` lost: it ends `COULDNT_RESUME` now, so no run view finds it with no outcome while the session
   *  sleeps (a failed write is logged; the fresh run's `#replace` writes it again), its questions go stale, as nothing
   *  can answer them, and the next spawn starts a fresh run in its place (`#unresumable`). */
  #markLost(runId: string): void {
    try {
      if (this.#ctx.store.endRun(runId, COULDNT_RESUME)) this.#ctx.runChanged?.(runId)
    } catch (error) {
      this.#log(`session ${this.sessionId}: its lost run's end can't be stored (${errorName(error)})`)
    }
    this.#staleQuestions([runId])
    this.#unresumable = { why: COULDNT_RESUME, finished: null, lost: true }
  }

  /** Whether `run`'s failed result `outcome` failed at a reply node, or inside the turn's context once that turn's
   *  take succeeded in the same run: a fold that runs before any take (a flow that folds first, or a fresh run's)
   *  would fail again in the fresh run. An SOP thread's failed run never recovers: it has no reply to send again. */
  #recovers(run: WorkerRun, outcome: Frame): boolean {
    const id = failureOf(outcome).node_id
    const chat = this.#chat
    if (typeof id !== "string" || chat === null) return false
    if (chat.isReply(id)) return true
    const took = this.#took
    return chat.inContext(id) && took?.runId === run.runId && took.iteration === chat.iterationOf(id)
  }

  /**
   * `run`'s worker ended with a `waiting` result, whose waits are `#waits`. What it never answered (but an
   * `interrupt`) and what it refused `not_started` go to the next worker, which is spawned when there is any, when
   * `#next` holds some, such as what Esc held back until a person spoke (`#takeHeld`), when a stored answer no spawn
   * sent again waits (`#unreadAnswers`, `#resent`), or when a delivery came after the result (`readvance`). A settled
   * wait alone is advanced too, but not again when the last spawn was such a plain re-advance and the run still waits
   * on the same calls, each as settled as before: it made no progress, so it waits for the next command. With no
   * worker started, the timer waits for the earliest deadline. Over the cost cap, unless
   * ending, only deliveries are taken to the run, and the advance waits for a raise; an advance the cap held back is
   * spawned once it is raised. An ending session over the cap with a settled wait other than its turn's ends
   * `ENDED_OVER_CAP`.
   */
  async #waited(run: WorkerRun, readvance: boolean): Promise<void> {
    const waits = this.#waits ?? []
    if (this.#ending && this.#capped() && this.#wakesAgent(waits)) {
      // A settled call would wake the agent and spend, as in End's path with no worker.
      this.#log(`session ${this.sessionId}: ends over its cost cap`)
      this.#finish("ended", null, ENDED_OVER_CAP, run)
      return
    }
    const from = this.#readvancedFrom
    this.#carry(run)
    this.#takeHeld()
    // Armed before the spawn, which disarms it once its worker starts: a spawn that fails leaves the timer.
    this.#arm(waits)
    if (this.#ending) this.#closeTurnInboxes(run.runId, waits)
    // An answer no reply settled yet, sent again once: a reply that failed leaves it for the next spawn.
    const resend = this.#unreadAnswers(this.#next).some((q) => !this.#resent.has(q.id))
    if (!this.#ending && this.#capped()) {
      if (readvance || resend || waits.some((wait) => wait.settled)) this.#needsAdvance = true
      if (this.#next.length > 0) await this.#spawnQuietly("advance")
      return
    }
    if (readvance || resend || this.#needsAdvance || this.#next.length > 0) {
      await this.#spawnQuietly("advance")
      return
    }
    if (!waits.some((wait) => wait.settled)) return
    if (from !== null && sameWaits(from, waits)) {
      const why = "its run made no progress on a settled wait; it waits for the next command"
      this.#log(`session ${this.sessionId}: WARNING: ${why}`)
      return
    }
    await this.#spawnQuietly("advance", { plain: true })
  }

  /** While ending, queues a close of each inbox but the chat's and its queue that a turn take in `waits` still waits
   *  on, once per run: a take of several inboxes waits until each of them is closed, and End closed only those two. */
  #closeTurnInboxes(runId: string, waits: readonly Wait[]): void {
    // Only a chat ends by closing its inboxes.
    const chat = this.#chat
    if (chat === null) return
    if (this.#endClosed?.runId !== runId) {
      this.#endClosed = { runId, inboxes: new Set([chat.inbox, chat.queue]) }
    }
    const closed = this.#endClosed.inboxes
    for (const wait of waits) {
      if (wait.tool !== "take" || wait.settled || wait.inbox === null || !chat.isTurn(wait.node)) continue
      for (const inbox of takeInboxes(wait.inbox)) {
        if (closed.has(inbox)) continue
        closed.add(inbox)
        this.#next.push(new Pending({ id: newId(), op: "close", inbox }))
      }
    }
  }

  /** Whether a call in `waits` other than a turn's take is settled: advancing would wake the agent and spend. */
  #wakesAgent(waits: readonly Wait[]): boolean {
    return waits.some((wait) => wait.settled && !this.#chat?.isTurn(wait.node))
  }

  /** `run`'s worker found the run held by another process (`RunBusyError`): the first time, the same spawn goes
   *  again with what it never applied (but an `interrupt`); the second time, every delivery left, `#next`'s
   *  included, is answered `503 run_busy`, and an ending session fails (`COULDNT_RESUME`). When no retry runs, the
   *  actor stays as it was: a later busy run gets its own retry, and a run that rested `waiting` gets its timer
   *  back. */
  async #runBusy(run: WorkerRun): Promise<void> {
    this.#log(`session ${this.sessionId}: its run is held by another process (RunBusyError)`)
    if (!this.#busyRetried) {
      this.#busyRetried = true
      this.#carry(run, { failed: true })
      // The registry reaps a leftover worker of the session before it spawns.
      if (await this.#spawnQuietly(run.kind, { seed: run.seed })) {
        this.#run!.wakeAt = run.wakeAt
        return
      }
    } else {
      this.#answerRest([...run.given, ...this.#next.splice(0)], runBusy(), runBusy())
      // Left ending it could never be ended.
      if (this.#ending) {
        this.#finish("failed", null, COULDNT_RESUME, run)
        return
      }
    }
    this.#busyRetried = false
    // The timer's advance never ran, so its deadline may wake the run again.
    if (run.wakeAt !== null && run.wakeAt === this.#spent) this.#spent = null
    if (this.#rested) this.#arm(this.#waits ?? [])
  }

  /** Moves the deliveries `run`'s worker never answered (an `interrupt` only with `interrupts`), those it refused
   *  `not_started` and, with `failed`, those that failed (an `interrupt` only with `interrupts`), to the front of
   *  `#next`; answers the rest it was given. A message a held fresh run answered early counts as never answered until
   *  a run takes it. */
  #carry(
    run: WorkerRun,
    { failed = false, interrupts = false }: { failed?: boolean; interrupts?: boolean } = {},
  ): void {
    const carry = run.given.filter((p) => {
      if (p.done && !p.early) return false
      if (p.reply === null || (failed && typeof p.reply.failed === "string")) {
        return interrupts || p.delivery.op !== "interrupt"
      }
      return p.reply.refused === "not_started"
    })
    this.#answerRest(
      run.given.filter((p) => !carry.includes(p)),
      this.#cantWake(),
    )
    this.#requeue(carry)
  }

  /** `run`'s advance was refused before it appended anything (`not_resumed`): a fresh run replaces the run
   *  (`COULDNT_RESUME`) at once, carrying what `#carryFresh` keeps; when its log is gone or can't be read
   *  (`unreadable`), the run is lost (`#lost`). A refused rebind (`rebind_refused`, `#connectionFault`) pauses the
   *  session: a reply at work (`at_work`) can't move to another kind of login, and once it ends the run can. But with
   *  none at work, the run may never move to a login its flow doesn't fit (`FLOW_REFUSES`): the chat goes on in a
   *  fresh run (`#freshLogin`). */
  async #notResumed(run: WorkerRun): Promise<void> {
    const type = typeName(run.outcome!.error_type)
    const { rebind_refused: refused, at_work: atWork } = run.outcome!
    if (typeof refused === "string") {
      const name = [...this.#tried.keys()].at(-1) ?? this.#ranOn(run.runId)
      const why = typeName(refused)
      this.#log(`session ${this.sessionId}: its run can't move to connection ${JSON.stringify(name)} (${why})`)
      const moves = !this.#thread && FLOW_REFUSES.includes(refused) && this.#freshLogins < MAX_FRESH_LOGINS
      if (!moves || (Array.isArray(atWork) && atWork.length > 0)) {
        await this.#pauseRun(run, "replaced", await this.#pauseNote(name, "replaced"))
        return
      }
      await this.#freshLogin(run, name)
      return
    }
    if (run.outcome!.unreadable === true) {
      this.#log(`session ${this.sessionId}: its run's log can't be read (${type}); a fresh run replaces it`)
      await this.#lost(run, { now: true })
      return
    }
    this.#log(`session ${this.sessionId}: its run can't be resumed (${type})`)
    this.#carryFresh(run)
    await this.#spawnQuietly("chat", { replace: { why: COULDNT_RESUME, finished: null } })
  }

  /** Whether an agent of run `runId`, which no worker runs, is in the middle of its work: its log says that it started
   *  on its model and hasn't ended. No agent of a log that can't be read is. */
  async #atWork(runId: string): Promise<boolean> {
    try {
      const { open } = await refresh(this.#logOf(runId), null)
      return [...open.values()].some(({ model }) => model !== null)
    } catch {
      return false
    }
  }

  /**
   * `run`'s reply, or its turn's context after the take, failed (its `failed` result `outcome`): the session is told
   * why ("The reply failed (…).", or "Summarizing the older messages failed (…)." when the summarizer failed), what
   * becomes of its message (`#afterFailure`), and which connection to check when the model refused its key, the death
   * count starts over, and a fresh run replaces it, carrying what `#carryFresh` keeps, with a kept message in its
   * history (`readSeed`), so nothing is tried again until a person speaks; yian recorded the failure, so the old run
   * gets no office end reason, and `runFinished` gets `outcome`, key redacted. A fresh run that can't start fails the
   * session (`COULDNT_START`).
   */
  async #replyFailed(run: WorkerRun, outcome: Frame): Promise<void> {
    const failure = failureOf(outcome)
    const type = typeName(redactKey(failure.cause_type, this.#source(run.provider)))
    const id = String(failure.node_id)
    // Only a chat's reply recovers (`#recovers`).
    const chat = this.#chat!
    const where = chat.isReply(id) ? "its reply failed" : `its context failed at ${nodePath(id, this.#source(run.provider))}`
    this.#log(`session ${this.sessionId}: ${where} (${type})`)
    const reason = whyFailed(outcome, this.#source(run.provider))
    const ranOn = this.#ranOn(run.runId)
    // Only a terminal can sign the office's own subscription in again.
    const fix =
      ranOn === OFFICE && run.provider?.method === "subscription"
        ? "Run `opencorp onboard` in a terminal to sign in again"
        : `Check connection '${ranOn}'`
    let hint = refusedKey(failure) ? ` ${fix}, or pick another model with /model.` : ""
    if (await this.#refusedSummary(run, reason)) hint = ` ${NO_SUMMARIES}`
    const what = staticPathOf(id) === chat.summarizer ? "Summarizing the older messages" : "The reply"
    this.#keptOf = outcome.left_out ? null : run.runId
    this.#carryFresh(run)
    this.#takeHeld()
    this.#notice(`${what} failed (${reason}). ${this.#afterFailure(run, outcome)}${hint}`)
    this.#startOver()
    try {
      await this.#spawn("chat", { replace: { why: null, finished: redactKey(outcome, this.#source(run.provider)) as Frame } })
    } catch (error) {
      this.#log(`session ${this.sessionId}: a worker can't start (${errorKind(error)})`)
      if (error instanceof RegistryClosed || this.#closed) return
      // Before the fresh run was stored, the failed result is how the session's run ended; after, the fresh run
      // never started.
      const stored = this.#runId !== run.runId
      this.#finish("failed", stored ? null : outcome, COULDNT_START, stored ? null : run)
    }
  }

  /** What becomes of the messages of `run`'s failed reply (its result `outcome`), as its worker read it from the log
   *  the fresh run is seeded from (`left_out`); a message that still waits there, or in `#next`, goes to that run, and
   *  one that Esc holds back (`#heldBack`) goes with the next message. */
  #afterFailure(run: WorkerRun, outcome: Frame): string {
    let waits = this.#next.some(({ delivery }) => delivery.op === "send" && !actionOnly(delivery.event as RunMessage))
    const back = this.#held().sends.some((send) => this.#heldBack(send) && !actionOnly(send.event as RunMessage))
    try {
      // A quiet note starts no turn, so the next one doesn't try again for it.
      waits ||= this.#ctx.transcript.sends(run.runId, { quiet: false }) === "unread"
    } catch (error) {
      this.#log(`session ${this.sessionId}: its failed run can't tell what waits (${errorKind(error)})`)
    }
    const then = this.#capped() ? "once the cost cap is raised" : this.#denied !== null ? "once the rules allow it" : "now"
    if (!outcome.left_out) {
      return waits
        ? `Your message is kept, and the next one tries again ${then}.`
        : `Your message is kept: send any message, such as "go on", to try again${then === "now" ? "" : ` ${then}`}.`
    }
    const tried = waits ? then : back ? "with your next message" : null
    const after = outcome.left_out === "tries" ? "after three failed tries, " : ""
    const results = (outcome.left_out_results ?? null) as LeftOutResults | null
    if (results?.alone) {
      const said = sentence(`${after}${saidOfResults(results)}`)
      return tried === null ? said : `${said} What still waited is tried ${tried}.`
    }
    const left = sentence(`${after}what you sent since the last reply was left out`)
    const said = tried === null
      ? `${left}: change it, or send it again.`
      : `${left}, except what still waited: that is tried ${tried}.`
    return results === null ? said : `${said} ${sentence(saidOfResults(results))}`
  }

  /**
   * An SOP thread's `run` failed (its `failed` result `outcome`): its run is the thread, so the thread fails with
   * yian's outcome. A model that refused the reasoning summary the run asked for is recorded (`#refusedSummary`), so
   * new runs ask it for none; this run would replay its recorded request, so the thread fails saying so
   * (`NO_SUMMARIES`).
   */
  async #threadFailed(run: WorkerRun, outcome: Frame): Promise<void> {
    this.#log(`session ${this.sessionId}: its run ended (${failedAt(outcome, this.#source(run.provider))})`)
    const refused = await this.#refusedSummary(run, whyFailed(outcome, this.#source(run.provider)))
    this.#finish("failed", outcome, null, run, { hint: refused ? NO_SUMMARIES : null })
  }

  /**
   * Whether `run` failed, `why`, because its provider refused the reasoning summary it asked for: its config asks for
   * one and the failure names reasoning. If so, the refusal is recorded for the model it ran on (its row's, else its
   * config's), so the fresh run that replaces it asks for none (`Connections.refuseSummaries`); a record that can't be
   * written is logged by its type, and the fresh run asks again.
   */
  async #refusedSummary(run: WorkerRun, why: string): Promise<boolean> {
    const llm = run.provider?.llm_config ?? null
    if (llm === null || summaryOf(llm) === null || !mentionsReasoning(why)) return false
    const model = this.#ctx.store.getRun(run.runId)?.model ?? llm.model
    try {
      await this.#ctx.connections.refuseSummaries({ ...llm, model })
    } catch (error) {
      const why = errorName(error)
      this.#log(`session ${this.sessionId}: its model's refusal of reasoning summaries can't be recorded (${why})`)
      return false
    }
    this.#log(`session ${this.sessionId}: its model refused a reasoning summary; its runs ask for none`)
    return true
  }

  /** The connection run `runId` ran on, by its row; the session's when the row can't tell. */
  #ranOn(runId: string): string {
    const { store } = this.#ctx
    return store.getRun(runId)?.connection ?? store.getSession(this.sessionId)?.connection ?? OFFICE
  }

  /** The fresh run `Held.seed` names, whose worker is gone, has read some of what it was to carry, so no other run
   *  takes its place: what it lacks (`dueSends`) is recorded with the messages no run has, ahead of those sent since,
   *  for a run call to take along (`#takeHeld`), or, since an Esc, for the next message, and shows as one of them. One
   *  write does both, so an office stop neither loses one nor has it sent twice; each waits behind that run, its images
   *  copied there, as the run it came from has its key. While a log keeps it from being read, it is tried again at each
   *  run call and office start (`Held.left`), and the chat says so once. */
  async #restLeft(): Promise<void> {
    const { seed } = this.#held()
    if (seed === null || (await this.#takeRest(seed))) return
    this.#recordHeld(({ left }) => ({ seed: null, left: [...left, seed] }))
    this.#heldUnread = true
    this.#notice(
      "Messages that waited may not have reached the model yet: the run log they are in can't be read now. Your next " +
        "message tries again; if one never shows, send it again.",
    )
  }

  /** Tries what couldn't be read before again (`#restLeft`). */
  async #retryLeft(): Promise<void> {
    for (const seed of this.#held().left) await this.#takeRest(seed)
  }

  /** Records what fresh run `seed` lacks, as `#restLeft` says. False, logged, when a log can't be read. */
  async #takeRest(seed: HeldSeed): Promise<boolean> {
    const [from, log] = [this.#logOf(seed.from), this.#logOf(seed.run_id)]
    const media = new RunMedia(log)
    const [rest, gone]: [HeldSend[], Record<string, unknown>[]] = [[], []]
    try {
      for (const send of dueSends(from, seed, log, { maxLineBytes: LINE_CAP })) {
        if (send.from !== null) gone.push({ run_id: seed.from, from: send.from, seq: send.took })
        if (send.took !== null) continue
        let event: unknown = send.message
        try {
          event = (await media.store(send.message, from)).event
        } catch (error) {
          // The run it goes to then says that the image is gone.
          this.#log(`session ${this.sessionId}: an image of a message that waits can't be copied (${errorName(error)})`)
        }
        const key = send.key ?? sentKey(`${seed.from}:${send.at}`)
        const by = send.by === null ? {} : { by: send.by as DeliveryBy }
        const stopped = this.#hushed ? { stopped: true } : {}
        rest.push({ at: send.sent, inbox: send.inbox, event, key, ...by, from: log, ...stopped })
      }
    } catch (error) {
      this.#log(`session ${this.sessionId}: what its fresh run lacks can't be read (${errorName(error)})`)
      return false
    }
    const keys = new Set(rest.map(({ key }) => key))
    this.#recordHeld(({ sends, left, seed: now }) => ({
      sends: apart(withCut(sends, rest)),
      seed: now?.run_id === seed.run_id ? null : now,
      left: left.filter((run) => run.run_id !== seed.run_id),
    }))
    if (rest.length > 0) this.#heldUnread = true
    for (const data of gone) this.#moved(seed.run_id, data)
    for (const send of this.#held().sends) if (keys.has(send.key)) this.#publishHeld(send)
    return true
  }

  /** `run` has all it was to carry: no other run takes its place for it. A `seed_given` event whose data says the run
   *  it replaced is `uncancelled` has the next office start cancel that. */
  #seedGiven(run: WorkerRun, { uncancelled }: Record<string, unknown>): void {
    run.unseeded = false
    const { seed } = this.#held()
    if (seed?.run_id !== run.runId) return
    this.#recordHeld((held) => ({
      seed: null,
      uncancelled: uncancelled === true ? [...held.uncancelled, seed.from] : held.uncancelled,
    }))
  }

  /** Puts what a fresh run carries (`#freshCarry`) of the deliveries `run` never applied (no reply, refused
   *  `not_started`, or failed; a message answered early included) in front of `#next`; the sends it applied, though no
   *  worker said so (`#tookUnsaid`), go with the seed, unless the fresh run isn't `seeded` from `run`. Every other
   *  delivery it was given is answered by the closing rule. The run is over, so an answer it never read is lost now
   *  (`#loseAnswers`): the fresh run may wait for a raise of the cost cap. */
  #carryFresh(run: WorkerRun, { seeded = true }: { seeded?: boolean } = {}): void {
    if (seeded) this.#tookUnsaid(run)
    const carry = run.given.filter(unapplied)
    this.#answerRest(
      run.given.filter((p) => !carry.includes(p)),
      this.#cantWake(),
    )
    // Filtered now, while the replies the closing rule reads are still there.
    this.#requeue(this.#freshCarry(carry))
    this.#loseAnswers(run.runId)
  }

  /** Answers each send of `run`'s that its log holds though no worker said it took it, as a worker that died first
   *  leaves one: the seed gives the fresh run what that log holds, so carried too it would be read twice. */
  #tookUnsaid(run: WorkerRun): void {
    for (const p of run.given.filter(unapplied)) {
      if (p.delivery.op !== "send" || p.delivery.key === undefined) continue
      try {
        const took = sendUnder(this.#logOf(run.runId), p.delivery.key)
        if (took === null) continue
        p.reply = { ...took }
        p.late = false
        this.#replied(run, p)
      } catch (error) {
        this.#log(`session ${this.sessionId}: its run can't tell what it took (${errorName(error)})`)
        return
      }
    }
  }

  /** Puts `carry` in front of `#next`, each one's reply from the worker that dropped it forgotten, so the next
   *  worker's reply is the one read. */
  #requeue(carry: Pending[]): void {
    // A model action is made again for the next job (`#modelTell`).
    for (const p of carry) if (p.told !== null) this.#dropTell(p)
    carry = carry.filter((p) => p.told === null)
    for (const p of carry) {
      p.reply = null
      p.late = false
      p.live = false
    }
    this.#next = [...carry, ...this.#next]
  }

  /** `run`'s worker is gone with no outcome (`status` null), or its run `stopped` or `crashed`: the first time, a plain
   *  `advance` takes over with what it carried, an `interrupt` it never answered included (a fresh run, the old one
   *  ending `WORKER_REPLACED`, when the run's record no longer gives what it ran on, or when it was still to get what
   *  it carried, `WorkerRun.unseeded`, and had read none of it). After a worker gone with no outcome, one that can't
   *  start fails the session (`#cantStartWhy`); after a `stopped` or `crashed` run, a failed spawn is only logged and
   *  the session waits for the next message (an ending one fails, as `#spawnQuietly` says). Again before a `waiting` or
   *  `succeeded` result, the session fails (`WORKER_STOPPED`). Over the cost cap a worker that only delivers moves
   *  nothing on, so the session never fails for it: what it carried waits (`#undelivered`). */
  async #died(run: WorkerRun, status: string | null): Promise<void> {
    this.#log(`session ${this.sessionId}: ${status === null ? "its worker exited (no outcome)" : `its run ${status}`}`)
    const delivers = run.worker?.job.advance === false && !this.#ending && this.#startsNone()
    if (this.#deaths >= 1 && delivers) {
      this.#deaths = 0
      this.#carry(run)
      const waiting = this.#next.splice(0)
      this.#next = await this.#undelivered(waiting)
      this.#answerRest(waiting, this.#cantWake())
      return
    }
    if (this.#deaths >= 1) {
      // A third try won't do better: a run that stops or crashes on every launch must not respawn forever.
      this.#finish("failed", null, WORKER_STOPPED, run)
      return
    }
    this.#deaths += 1
    // It may have died before it got what it was to carry: another fresh run takes its place, seeded as it was
    // (`#seed`), unless a turn of it took some, which would be answered twice: it gets the rest as it goes on.
    const lacks = status === null && run.unseeded
    const unseeded = lacks && this.#ctx.transcript.takes(run.runId).length === 0
    if (lacks && !unseeded) {
      const from = this.#held().seed?.from
      if (from !== undefined) await this.#cancelReplaced([from])
      await this.#restLeft()
    }
    // The advance resumes the reply the interrupt was meant to cut; yian keeps a Stop that already took, so the
    // interrupt sent again does nothing more.
    if (unseeded) this.#carryFresh(run, { seeded: false })
    else this.#carry(run, { interrupts: true })
    if (status !== null) {
      await this.#spawnQuietly("advance")
      return
    }
    try {
      if (unseeded) await this.#spawn("chat", { replace: { why: WORKER_REPLACED, finished: null } })
      else await this.#spawn("advance")
    } catch (error) {
      this.#log(`session ${this.sessionId}: a worker can't start (${errorKind(error)})`)
      const waits = delivers || (this.#paused !== null && !this.#ending)
      if (waits || error instanceof RegistryClosed || this.#closed) return
      this.#finish("failed", null, this.#cantStartWhy(), run)
    }
  }

  /**
   * Finishes the session with `status` (`ended`: the first `endStatus` result, its work item done; or `failed`) in
   * one transaction with the run's office end reason `why`, written only when no yian outcome ended the run (`outcome`,
   * else the one `run`'s worker recorded, else the end restore found), and an SOP thread's result: `result` when
   * given, else as `threadResult` words its end (the output its run succeeded with, or why it failed or was
   * stopped); its open cost cap item is cancelled first. A
   * failed session is told why ("The session failed (…). Start a new chat."; an SOP thread's "The thread failed (…).",
   * with `hint` in place of the second sentence when given). `runFinished` (the result frame of how
   * the run ended, key redacted, else null) then `sessionEnded` are notified in order, not awaited, once the end is
   * stored (`#storeEnd`, which retries a store that can't be written). Every delivery not answered gets `409
   * not_live`, but over the cap a chat's messages that wait are kept, and shown as not sent (`#keepUnsent`). A run
   * yian may still see unfinished gets a hard stop, as does each replaced run no fresh worker cancelled. The record
   * of what the cap's cut took back is dropped. The terminal closes. An SOP thread's slot, or
   * its wait for one, goes to the next thread. The live relay
   * forgets the session's runs now with no worker alive, else at that worker's exit. Throws `HarnessError` (`404`)
   * when the session row is gone; any other failed store write is logged
   * by its type. While a fresh run is held, the run is reported with the held run's result and end reason, as the
   * fresh run would have reported it; at an End over the cap, `why` stands.
   */
  #finish(
    status: "ended" | "failed",
    outcome: Frame | null,
    why: string | null,
    run = this.#run,
    { hint = null, result = null }: { hint?: string | null; result?: string | null } = {},
  ): void {
    if (this.#finished) return
    this.#finished = true
    this.#reconcileDue = null
    this.#endPause()
    this.#stopSettleRetry()
    // Its slot, or its place in the queue for one, goes to the next thread that waits.
    this.#ctx.slots?.release(this.sessionId)
    // Only a restart reads the record, and none restores a finished session: its transcript shows what the cut took
    // back and never sent back as not sent, read from the run's log alone (`Transcript.unsent`).
    this.#recordTakenBack(null)
    this.#setRaised(false)
    const kept = this.#keepUnsent(run, why === ENDED_OVER_CAP)
    const { store, hooks } = this.#ctx
    this.#disarm()
    const runId = this.#runId
    // A run restore found ended in yian keeps that end.
    const recorded = outcome ?? run?.outcome ?? (this.#unresumable?.why === null ? this.#unresumable.finished : null)
    const ended = recorded?.type === "result" && ENDING.includes(String(recorded.status))
    // `runFinished` gets the result that ended the run: `outcome` when the caller passes one (a `succeeded` run, or
    // a `failed`, `cancelled` or other result the session fails on, as Python's `_finish` passed it), else a
    // `succeeded`, `failed` or `cancelled` result `run`'s worker recorded. A recorded `waiting`, `stopped` or
    // `crashed` result isn't how the run ended (the office ends it here, with a hard stop): null, as Python's death
    // path passed None. An `error` frame isn't a result: null too.
    const reported = outcome ?? (ended ? recorded : null)
    try {
      const session = this.#session()
      this.#finishedRuns = session.run_ids
      try {
        // No cap is left to raise once the tree's last live thread ends; `done` would say someone raised it.
        const cap = this.#capItem(session)
        const others = store.capTree(capRootId(session)).some((s) => s.id !== this.sessionId && LIVE.includes(s.status))
        if (cap !== undefined && !others) store.updateWorkItem(cap.id, { status: "cancelled" })
      } catch (error) {
        this.#log(`session ${this.sessionId}: can't cancel its cap item (${errorName(error)})`)
      }
      const failed = whyFailed(reported, this.#source(run?.provider ?? null))
      if (status === "failed") {
        // A thread is started again, not chatted with.
        const after = hint ?? (this.#thread ? null : "Start a new chat.")
        this.#notice(`The ${this.#thread ? "thread" : "session"} failed (${failed}).${after === null ? "" : ` ${after}`}`)
      }
      let final: SessionRecord["status"] = status
      if (status === "ended") final = hooks.fire("endStatus", session).find((result) => !!result) ?? "ended"
      const frame = reported?.type === "result" ? (redactKey(reported, this.#source(run?.provider ?? null)) as Frame) : null
      // The office's own reason when no yian outcome says why.
      const said = reported === null && why !== null ? why : failed
      const ending = { status, frame, why, failed: said, hint }
      this.#storeEnd({
        final,
        // An ask thread works on its asker's item, which goes on.
        workItem: status === "ended" && !this.#ask ? session.work_item_id : null,
        why: why !== null && !ended ? why : null,
        runId,
        frame,
        result: !this.#thread || this.#ask ? null : result !== null ? cutResult(result) : threadResult(ending),
        ask: this.#ask ? this.#askEnd(session, ending, result) : null,
      })
      // With a worker alive, its last frames would show the runs again: its exit forgets them.
      if (this.#run === null || this.#run.exited || this.#run.parked) this.#forgetRuns(this.#finishedRuns)
    } catch (error) {
      if (error instanceof HarnessError) throw error
      this.#log(`session ${this.sessionId}: can't store the end (${errorName(error)})`)
    } finally {
      const given = [...(run?.given ?? []), ...(this.#run?.given ?? []), ...this.#next.splice(0)]
      const rest = given.filter((p) => !kept.includes(p))
      this.#answerRest(rest, new HarnessError(409, "not_live", `session ${this.sessionId} has no live run`))
      // Those a fresh run that never started replaced, too.
      this.#staleQuestions([...this.#replaced, ...(runId === null ? [] : [runId])])
      const { seed, uncancelled } = this.#thread ? nothingHeld() : this.#held()
      // The run before too, while nobody has said that the fresh run's worker got to cancel it.
      const before = seed !== null && this.#needsCancel(seed.from) ? [seed.from] : []
      const due = [...uncancelled, ...before, ...this.#replaced.splice(0)]
      this.#stopRuns(!ended ? runId : null, [...new Set(due)])
      // Once the run is quiet, its clients see what it never read as never sent.
      if (runId !== null && !this.#thread) void this.#stopped.then(() => this.#showUnsent())
      // Its commands end with the session, and its shells' listings go.
      void this.#closeShells()
      // Its end is stored, or yian's index has it (the ending result's job brought it up to date); a replaced run's
      // end was told when `#replace` stored it.
      if (runId !== null) this.#ctx.runChanged?.(runId)
    }
  }

  /**
   * Stores the finished session's `end` in one transaction (its work item done first, so no client sees an ended
   * session with its work still open), then notifies `runFinished` and `sessionEnded` in order, not awaited. A store
   * that can't be written keeps the end in `#endUnstored`, logged once, and it is tried again after a wait
   * (`SETTLE_RETRY_MS`, doubling up to `SETTLE_RETRY_MAX_MS`) until it is stored or the office stops; the next
   * office's restore ends the session again. Other errors throw.
   */
  #storeEnd(end: End): void {
    const { store, hooks } = this.#ctx
    let finished: SessionRecord
    try {
      finished = store.transaction(() => {
        if (end.workItem) store.updateWorkItem(end.workItem, { status: "done" })
        const result = end.result === null ? {} : { result: end.result }
        const note = isPauseNote(store.getSession(this.sessionId)?.model_note) ? { model_note: null } : {}
        const updated = store.updateSession(this.sessionId, { ...notWaiting(end.final), ...result, ...note })
        if (end.why !== null && end.runId !== null) store.endRun(end.runId, end.why)
        if (end.ask !== null) this.#settleAsked(end.ask)
        return updated
      })
    } catch (error) {
      if (!(error instanceof StoreUnwritable)) {
        this.#endUnstored = null
        throw error
      }
      if (this.#endUnstored === null) {
        this.#log(`session ${this.sessionId}: can't store the end (${error.code}); retrying`)
      }
      this.#endUnstored = end
      if (this.#settleRetry === null && !this.#closed) this.#armSettleRetry()
      return
    }
    if (this.#endUnstored !== null) {
      this.#log(`session ${this.sessionId}: its end is stored`)
      this.#endUnstored = null
      this.#settleDelay = SETTLE_RETRY_MS
      if (end.runId !== null) this.#ctx.runChanged?.(end.runId)
    }
    // In order, outside the queue: a slow hook never holds the session's next step.
    void (async () => {
      if (end.runId !== null) await hooks.notify("runFinished", finished, end.runId, end.frame)
      await hooks.notify("sessionEnded", finished)
    })()
  }

  /** What the ask thread's end, as `ending` says it (and `result`, when its end says why in place of its run), does to
   *  its question: a run that succeeded with an answer (its output as text, cut to `SOP_RESULT_BYTES`) answers it;
   *  anything else, a blank answer included, hands it to the thread's person with a note saying how the thread
   *  ended. */
  #askEnd(
    session: SessionRecord,
    ending: { status: "ended" | "failed"; frame: Frame | null; why: string | null; failed: string; hint: string | null },
    result: string | null,
  ): AskEnd | null {
    const question = session.question_id
    if (question === null) return null
    const { frame } = ending
    const output = frame?.type === "result" && frame.status === "succeeded" ? frame.output : undefined
    if (result === null && typeof output === "string" && output.trim() !== "") {
      return { question, answer: cutResult(outputText(output)) }
    }
    const how = result ?? (output === undefined ? threadResult(ending) : "It gave no answer.")
    const person = this.#approverNow(session)
    return person === null ? null : { question, person, note: unanswered(session.person, how) }
  }

  /** Answers the ask thread's question, or hands it to its person, as `ask` says, inside the end's transaction; only
   *  while the question is open and still this thread's: one the asking call closed, another answered or the person
   *  took is left as it is. */
  #settleAsked(ask: AskEnd): void {
    const { store } = this.#ctx
    const question = store.getQuestion(ask.question)
    if (question === undefined || question.status !== "open" || !mayAnswer(question, { session: this.sessionId })) {
      return
    }
    if ("answer" in ask) store.answerQuestion(question.id, ask.answer, "text", { session: this.sessionId })
    else fallBack(store, question.id, ask.person, ask.note)
  }

  /** Drops what the transcript cache and the live relay hold of runs `runIds`. */
  #forgetRuns(runIds: readonly string[]): void {
    this.#ctx.transcript.forget(runIds)
    this.#ctx.live.forget(runIds)
  }

  /** The hard stop of run `runId` (none when null) and of the `replaced` runs, best effort: a `cancel` of `runId`
   *  through its live worker; one `advance: false` job that only cancels it for every other run, and for `runId`
   *  unless the worker took that cancel, once the parked worker is closed, or after the lingering worker's exit. */
  #stopRuns(runId: string | null, replaced: string[]): void {
    const run = this.#run
    const runIds = runId === null ? replaced : [...replaced, runId]
    if (run === null || run.worker === null) {
      // A stop job spawns under the session's id, so a parked worker goes first.
      this.#stopped = this.#releaseParked().then(() => this.#stopJobs(runIds))
      return
    }
    this.#stopAfterExit = runIds
    this.#stopped = new Promise((resolve) => (this.#stoppedAfterExit = resolve))
    if (runId === null || run.outcome !== null) return
    // The run keeps its stop job until the worker's reply shows the cancel took (`#arrived`): a run that never
    // resumed refuses it.
    const id = newId()
    this.#stopCancel = { id, runId }
    run.worker
      .deliver({ id, op: "cancel" })
      .catch((error) => this.#log(`session ${this.sessionId}: a cancel can't be sent (${errorName(error)})`))
  }

  /**
   * The result run `runId` recorded, which its log says ended: one job that only reads it back, as yian's `advance`
   * returns a finished log's recorded result (its output, or its failure), calling no model, opening no tool and
   * appending nothing. Its result frame, the key of the provider it ran on redacted; or why it couldn't be read (the
   * run's job can't be built, the worker can't start, or yian refuses the log), by the refusal's own words or the
   * error's type. Never rejects.
   */
  async #finishedResult(runId: string): Promise<{ frame: Frame } | { why: string }> {
    try {
      const session = this.#session()
      // It reads, so it calls no model: a connection that can't be resolved now doesn't stop it.
      const provider = await this.#ranProvider(runId)
      const source = this.#source(provider)
      const job = chatJob(await this.#specOf(session), {}, {
        kind: "advance",
        session,
        runId,
        pin: await runCodeRoot(this.#ctx, session),
        log: this.#logOf(runId),
        llmConfig: provider?.llm_config ?? null,
        // It calls no model.
        store: null,
        turns: session.turns,
      })
      let read!: (outcome: { frame: Frame } | { why: string }) => void
      const outcome = new Promise<{ frame: Frame } | { why: string }>((resolve) => (read = resolve))
      const handlers = new (class extends BaseHandlers {
        override result(_worker: unknown, frame: Frame): void {
          if (ENDING.includes(String(frame.status))) read({ frame: redactKey(frame, source) as Frame })
          else read({ why: `its log reads ${typeName(frame.status === "not_resumed" ? frame.error_type : frame.status)}` })
        }

        override error(_worker: unknown, frame: Frame): void {
          read({ why: errorType(frame) })
        }

        override exited(): void {
          read({ why: "its worker stopped" })
        }
      })()
      await this.#ctx.workers.spawn(job, this.#ctx.paths.sessionDir(this.sessionId), handlers, { env: provider?.env ?? {} })
      return await outcome
    } catch (error) {
      this.#log(`session ${this.sessionId}: its run's result can't be read (${errorKind(error)})`)
      return { why: error instanceof HarnessError ? error.message : errorName(error) }
    }
  }

  /** `#stopJob` for each of `runIds`, one after another: a session has one worker at a time. Never rejects. */
  async #stopJobs(runIds: readonly string[]): Promise<void> {
    for (const runId of runIds) await this.#stopJob(runId)
  }

  /** Cancels the runs `runIds`, which a fresh run replaced, and any before them whose cancel failed. One whose cancel
   *  fails now stays recorded (`Held.uncancelled`) for the next office start; nothing resumes it meanwhile. */
  async #cancelReplaced(runIds: readonly string[]): Promise<void> {
    const due = [...new Set([...this.#held().uncancelled, ...runIds])]
    await this.#stopJobs(due)
    const uncancelled = due.filter((id) => this.#needsCancel(id))
    this.#recordHeld(() => ({ uncancelled }))
  }

  /** Whether run `runId` still has to be cancelled, by its log: not without one, and so while it can't be read. */
  #needsCancel(runId: string): boolean {
    const log = this.#logOf(runId)
    try {
      return fs.existsSync(log) && needsCancel(inspectRun(log, { maxLineBytes: LINE_CAP }).status)
    } catch {
      return true
    }
  }

  /** Spawns one `advance: false` job that cancels run `runId`, whose frames nobody reads, and resolves once its
   *  worker exits; skipped when the run has no log (it never started). A failure is logged by its type. */
  async #stopJob(runId: string): Promise<void> {
    const { paths } = this.#ctx
    try {
      const log = this.#logOf(runId)
      if (!fs.existsSync(log)) return
      const session = this.#session()
      // The job only cancels, so it calls no model: a connection that can't be resolved now doesn't stop it.
      const provider = await this.#ranProvider(runId)
      const job = chatJob(await this.#specOf(session), {}, {
        kind: "advance",
        session,
        runId,
        pin: await runCodeRoot(this.#ctx, session),
        log,
        llmConfig: provider?.llm_config ?? null,
        // It calls no model.
        store: null,
        turns: session.turns,
        deliver: [{ id: newId(), op: "cancel" }],
        advance: false,
      })
      const note = (line: string) => this.#log(`session ${this.sessionId}: its run's cancel ${line}`)
      let exited!: () => void
      const gone = new Promise<void>((resolve) => (exited = resolve))
      // Its frames are ignored, but a cancel that didn't take is logged by its reason or error type only.
      const handlers = new (class extends BaseHandlers {
        override deliverReply(_worker: unknown, frame: Frame): void {
          const reply = checkedReply(frame)
          if (typeof reply.refused === "string") note(`was refused (${reply.refused})`)
          else if (typeof reply.failed === "string") note(`failed (${reply.failed})`)
        }

        override result(_worker: unknown, frame: Frame): void {
          if (frame.status !== "not_resumed") return
          note(`wasn't applied: its log can't be read (${typeName(frame.error_type)})`)
        }

        override error(_worker: unknown, frame: Frame): void {
          note(`ended in an error (${errorType(frame)})`)
        }

        override exited(): void {
          exited()
        }
      })()
      await this.#ctx.workers.spawn(job, paths.sessionDir(this.sessionId), handlers, { env: provider?.env ?? {} })
      await gone
    } catch (error) {
      this.#log(`session ${this.sessionId}: its run can't be stopped (${errorName(error)})`)
    }
  }

  /** Shows the session's clients each person's message no run read as never sent, as its transcript shows them
   *  (`Transcript.unsent`), when the chat ended with it held (`notSentWhy`). A log that can't be read is
   *  logged. */
  #showUnsent(): void {
    // The office stopped: its clients load them from the next one.
    if (this.#closed) return
    const { store, transcript, bus } = this.#ctx
    let read: string[] = []
    try {
      const [session, held] = [store.getSession(this.sessionId), this.#held()]
      const why = notSentWhy(store, session, held)
      if (session === undefined || why === null) return
      const runIds = shownRuns(store, this.#ctx.paths.runs, session, held)
      read = session.run_ids
      const messages = transcript.messages(this.sessionId, runIds.slice(-1))
      for (const message of leftIn(transcript.unsent(this.sessionId, runIds, messages, why, { held }), held)) {
        if (message.not_sent) bus.publishLive({ type: "message.updated", session_id: this.sessionId, data: message })
      }
    } catch (error) {
      this.#log(`session ${this.sessionId}: the messages it never sent can't be shown (${errorName(error)})`)
    } finally {
      // Read again only for this; the session ended.
      transcript.forget(read)
    }
  }

  /**
   * The closing rule: answers each of `pendings` that has no answer yet and isn't carried. A held `not_started` is
   * `503 cant_wake`, a held failure `failure` (by default `503 cant_wake` naming its type); a lost `interrupt` or
   * `cancel` (not carried: its worker returned a result, a fresh run replaced the run, or the session finished), or
   * a dropped `complete` of a card's answer (its question stays answered until the run takes it or is over,
   * `#loseAnswers`), is resolved; any other delivery with no reply, a message's `complete` included, gets `fallback`.
   */
  #answerRest(pendings: readonly Pending[], fallback: HarnessError, failure?: HarnessError): void {
    for (const p of pendings) {
      if (p.done) continue
      const reply = p.reply
      const op = p.delivery.op
      if (reply === null) {
        const answers = (op === "complete" || op === "release") && p.fallback === null
        if (op === "interrupt" || op === "cancel" || answers) p.resolve(undefined)
        else p.reject(fallback)
      } else if (runHas(p, reply)) {
        p.resolve(p.acked)
      } else if (typeof reply.failed === "string") {
        p.reject(failure ?? this.#cantWake(reply.failed))
      } else {
        p.reject(reply.refused === "not_started" ? this.#cantWake() : refusalOf(reply.refused as string))
      }
    }
  }

  // --- the wake-at timer -------------------------------------------------------------------

  /** Arms the timer for the earliest deadline of an unsettled call in `waits`, unless it already advanced the run
   *  at that deadline or there is none; does nothing once finished or closed. */
  #arm(waits: readonly Wait[]): void {
    this.#disarm()
    const at = wakeAt(waits)
    if (at === null || at === this.#spent || this.#finished || this.#closed) return
    const timer = new AbortController()
    this.#timer = timer
    sleepUntil(this.#ctx.scheduler, Date.parse(at), timer.signal).then(
      () => this.#post("wake-at timer", () => this.#wake(timer, at)),
      () => {},
    )
  }

  /** Stops the timer's sleep, if one is armed. */
  #disarm(): void {
    this.#timer?.abort()
    this.#timer = null
  }

  /** The deadline `at` of `timer` has come: with no worker and under the cost cap, a plain `advance` times its calls
   *  out. */
  async #wake(timer: AbortController, at: string): Promise<void> {
    if (timer !== this.#timer) return
    this.#timer = null
    if (this.#finished || this.hasWorker) return
    // Over the cap the timed-out calls wait for a raise.
    if (this.#capped()) {
      this.#needsAdvance = true
      this.#log(`session ${this.sessionId}: its wake-at timer waits for its cost cap to be raised`)
      return
    }
    if (await this.#spawnQuietly("advance")) {
      this.#spent = at
      this.#run!.wakeAt = at
    }
  }

  // --- the session --------------------------------------------------------------------------

  /** Where run `runId` logs. */
  #logOf(runId: string): string {
    return path.join(this.#ctx.paths.runs, runId, "log.jsonl")
  }

  /** The stored session; throws `HarnessError` (`404`) when it is gone. */
  #session(): SessionRecord {
    const session = this.#ctx.store.getSession(this.sessionId)
    if (session === undefined) throw new HarnessError(404, "not_found", `no session ${this.sessionId}`)
    return session
  }

  /** The stored session, refused for a command: `503 stopping` after `close`, `409 queued` while an SOP thread's
   *  start is queued, `409 not_live` once it finished (or has no run), `409 ending` once End was asked. */
  #live(): SessionRecord {
    if (this.#closed) throw stopping()
    const session = this.#session()
    if (!this.#finished && LIVE.includes(session.status) && this.#unadmitted) throw notStarted()
    if (this.#finished || !LIVE.includes(session.status) || this.#runId === null) {
      throw new HarnessError(409, "not_live", `session ${this.sessionId} has no live run`)
    }
    if (this.#ending || session.status === "ending") {
      throw new HarnessError(409, "ending", `session ${this.sessionId} is ending`)
    }
    return session
  }

  /** The run spec, built once per actor; the first build also reconciles the questions restore left
   *  (`#reconcileDue`), unless the session finished, the actor closed or another run replaced that one. */
  async #specOf(session: SessionRecord): Promise<RunSpec> {
    if (this.#spec === null) {
      const spec = await this.#ctx.spec(session)
      this.#spec = spec
      // A command or turn whose background call its worker let go ended: the run takes its end.
      const unattached = () => this.#post("a background call's end", () => this.#wakeForNote())
      spec.terminal?.onUnattached(unattached)
      spec.codex?.onUnattached(unattached)
      spec.claude?.onUnattached(unattached)
      spec.terminal?.onOwnerClose((shell) => this.#post("a shell's close", () => this.#tellClosed(shell)))
      const due = this.#reconcileDue
      this.#reconcileDue = null
      if (due !== null && due === this.#runId && !this.#finished && !this.#closed) {
        await this.#reconcile(session, spec, due)
      }
    }
    return this.#spec
  }

  /** The conversation shape of chat `session`'s flow, its spec built if it isn't yet. Only a chat's: an SOP thread's
   *  spec has none. */
  async #chatOf(session: SessionRecord): Promise<ChatFlow> {
    return (await this.#specOf(session)).chat!
  }

  /** The conversation shape of the session's flow: null for an SOP thread, which has none, built or not; for a chat,
   *  `MAIN_CHAT` until the spec is built. */
  get #chat(): ChatFlow | null {
    if (this.#thread) return null
    return this.#spec === null ? MAIN_CHAT : this.#spec.chat
  }

  /** The pinned facts, read once per actor. */
  async #pinsOf(session: SessionRecord): Promise<Pins> {
    if (this.#pins === null) {
      const { git, store } = this.#ctx
      const repo = loadRepo(await git.pin(session.repo_commit))
      // The cap is its tree's root's, as the root's pinned company sets it.
      const root = capRoot(store, session)
      const cap = root.repo_commit === session.repo_commit ? capPolicy(repo, root) : await capPolicyAt(git, root)
      this.#pins = { defaults: cap.defaults, ceo: repo.company?.ceo ?? null, manager: cap.manager }
    }
    return this.#pins
  }

  /** Who answers for the person: the session's opener, else the pinned CEO. */
  async #owner(session: SessionRecord): Promise<string | null> {
    return approverOf(session, (await this.#pinsOf(session)).ceo)
  }

  /** `#owner` of `session` (the stored session by default) as known now, once the pinned company is read: null
   *  before, and when nobody answers for it. */
  #approverNow(session: SessionRecord = this.#session()): string | null {
    return approverOf(session, this.#pins?.ceo ?? null)
  }

  /** Interrupts the workspace's file calls and cuts off the terminal's calls in flight, whose commands then stop:
   *  nobody is left to read what they return. A command the agent was told is running goes on. */
  #interruptShells(): void {
    try {
      this.#spec?.workspace?.interrupt()
    } catch (error) {
      this.#log(`session ${this.sessionId}: the workspace can't be interrupted (${errorName(error)})`)
    }
    try {
      this.#spec?.terminal?.interruptWaits()
    } catch (error) {
      this.#log(`session ${this.sessionId}: the terminal can't be interrupted (${errorName(error)})`)
    }
  }

  /** Closes the terminal and the Codex and Claude Code instruments: every command and harness session ends, and
   *  their listings go. At the office's stop (`stopping`), the harness sessions it has stopped wait for its next start
   *  to continue them. Never rejects. */
  #closeShells({ stopping = false }: { stopping?: boolean } = {}): Promise<void> {
    const { terminal, codex, claude } = this.#spec ?? {}
    const shells = terminal?.close().catch((error: unknown) => {
      this.#log(`session ${this.sessionId}: its terminal didn't close cleanly (${errorName(error)})`)
    })
    const threads = (stopping ? codex?.suspend() : codex?.close())?.catch((error: unknown) => {
      this.#log(`session ${this.sessionId}: its Codex sessions didn't close cleanly (${errorName(error)})`)
    })
    const claudes = (stopping ? claude?.suspend() : claude?.close())?.catch((error: unknown) => {
      this.#log(`session ${this.sessionId}: its Claude Code sessions didn't close cleanly (${errorName(error)})`)
    })
    return Promise.all([shells, threads, claudes]).then(() => {})
  }

  /** Where a new shell of the session's terminal runs, as its sandbox says: what the approvals decide a card again
   *  by. Without a terminal no shell is offered, so the strict SSH-only reading, which writes nothing, stands in. */
  #where(): Where {
    return this.#spec?.terminal?.where() ?? { profile: "ssh", cwd: this.#session().cwd, writable: [] }
  }

  /**
   * `settle`, where the step around it must go on. A store that can't be written (`StoreUnwritable`: a full disk,
   * say) is logged once, by its code, for each streak of failed writes, and the write is tried again after a wait
   * (`SETTLE_RETRY_MS`, doubling up to `SETTLE_RETRY_MAX_MS`) and at every later settle until one writes, so the
   * stored status catches up once the store can write; marking the session failed would be a store write too. Any
   * other failure is logged by its type and not retried. A settle with nothing to write leaves the streak as it is.
   */
  #trySettle(when: string): void {
    let wrote: boolean
    try {
      wrote = this.settle()
    } catch (error) {
      if (!(error instanceof StoreUnwritable)) {
        this.#log(`session ${this.sessionId}: no state ${when} (${errorName(error)})`)
        return
      }
      if (this.#settleFailing === null) {
        this.#log(`session ${this.sessionId}: no state ${when} (${error.code}); retrying`)
      }
      this.#settleFailing = error.code
      if (this.#settleRetry === null && !this.#finished && !this.#closed) this.#armSettleRetry()
      return
    }
    if (wrote && this.#settleFailing !== null) {
      this.#log(`session ${this.sessionId}: its state is written again`)
      this.#settleFailing = null
      this.#stopSettleRetry()
      this.#settleDelay = SETTLE_RETRY_MS
    }
  }

  /** Tries the failed end write (`#endUnstored`), else the failed state write, again after `#settleDelay`, and
   *  doubles the next wait. */
  #armSettleRetry(): void {
    const timer = new AbortController()
    this.#settleRetry = timer
    const delay = this.#settleDelay
    this.#settleDelay = Math.min(delay * 2, SETTLE_RETRY_MAX_MS)
    this.#ctx.scheduler.sleep(delay, timer.signal).then(
      () =>
        this.#post("settle retry", () => {
          if (this.#settleRetry !== timer) return
          this.#settleRetry = null
          const end = this.#endUnstored
          if (end === null) {
            if (!this.#finished && this.#settleFailing !== null) this.#trySettle("on a retry")
            return
          }
          try {
            this.#storeEnd(end)
          } catch (error) {
            this.#log(`session ${this.sessionId}: can't store the end (${errorName(error)})`)
          }
        }),
      () => {},
    )
  }

  /** Stops the wait before the next try of a failed state write, if one waits. */
  #stopSettleRetry(): void {
    this.#settleRetry?.abort()
    this.#settleRetry = null
  }

  /** The error a delivery's caller gets when its spawn failed with `error`. */
  #wakeError(error: unknown): HarnessError {
    if (error instanceof HarnessError) return error
    if (error instanceof RegistryClosed) return stopping()
    if (error instanceof StoreUnwritable) return storeUnwritable()
    return new HarnessError(503, "cant_wake", `session ${this.sessionId} can't wake${spawnWhy(error)}`)
  }

  /** `503 cant_wake`, naming the error type the run failed with, if any. */
  #cantWake(type?: string): HarnessError {
    const why = type === undefined ? "; see the office log" : ` (${type})`
    return new HarnessError(503, "cant_wake", `session ${this.sessionId} can't take it now${why}`)
  }

  #log(line: string): void {
    try {
      this.#ctx.log(line)
    } catch {}
  }
}

/** What a cap's card adds of the background calls `open` (commands, Codex and Claude Code turns) still running as the
 *  cap is reached: they run on to their ends, and the agent starts no new one until a raise. Nothing when none is. */
function stillRunning(open: readonly { readonly label: string }[]): string {
  if (open.length === 0) return ""
  const labels = open.map((call) => call.label).join(", ")
  return ` Still running in the background: ${labels}. They finish; no new turn starts until the cap is raised.`
}

/** Whether background note `frame` (yian's `onNote`) settled its call at a re-attach while work an instrument keeps for
 *  it may still run: the run refused or held the re-attach (`reattach`), or lost the call (an `end` whose outcome is
 *  `lost`). Yian asks the host to stop that work then. */
export function settlesKeptWork(frame: Frame): boolean {
  if (frame.reattach === true && (frame.kind === "refused" || frame.kind === "held")) return true
  return frame.kind === "end" && frame.outcome === "lost"
}

/** How long End waits, in ms, for the cap's withdraws to be answered before it closes the chat (`#takeBackSettled`). */
const TAKE_BACK_WAIT_MS = 5_000

/** `503 store_unwritable`: the office can't write its store, so the session's state can't change now. */
function storeUnwritable(): HarnessError {
  return new HarnessError(503, "store_unwritable", "the office can't write its store; see the office log")
}

/** What a caller is told of a spawn that failed with `error`, after the session's id. Never the error's text: a
 *  provider error's may name a file under office/connections, and anything else may hold anything; `#spawn` logs a
 *  provider error's text. */
function spawnWhy(error: unknown): string {
  return error instanceof ProviderError ? ": its connection can't be used; see the office log" : "; see the office log"
}

/** Whether `error` is the session folder's refusal (`checkFolder`): missing, not a folder, or unsafe. */
function folderRefused(error: unknown): boolean {
  return (
    error instanceof HarnessError &&
    error.status === 422 &&
    (error.code === "invalid_body" || error.code === "unsafe_workspace")
  )
}

/** `usd` to 4 decimals, never below it: a cap above the figure is above the cost. */
function costFigure(usd: number): string {
  let figure = Math.round(usd * 1e4) / 1e4
  if (figure < usd) figure += 1e-4
  return figure.toFixed(4)
}

/** Whether `p` wakes the agent: a message (`send`), a call's answer (`complete`) or a held call let run
 *  (`release`). */
function wakes(p: Pending): boolean {
  return p.delivery.op === "send" || p.delivery.op === "complete" || p.delivery.op === "release"
}

/** Whether `p` may start a reply after the one at work: a message, but for one the run had (`Pending.moves`). */
function addsTurn(p: Pending): boolean {
  return p.delivery.op === "send" && !p.moves
}

/** The error type an `error` frame names (its message reads `<type>: <message>`), never its message. */
function errorType(frame: Frame): string {
  return typeName(String(frame.message ?? "").split(":", 1)[0])
}

/** `, <code> from <syscall>` for an `error` frame's errno fields that read as such (`, EACCES from mkdir`), `,
 *  <code>` without a syscall, else "". */
function errnoOf(frame: Frame): string {
  const { code, syscall } = errnoFields(frame)
  if (code === undefined) return ""
  return syscall === undefined ? `, ${code}` : `, ${code} from ${syscall}`
}

/** `value` when it reads as an error type's name, else `Error`: a log line carries nothing else a worker sent. */
function typeName(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z_][\w.]{0,99}$/.test(value) ? value : "Error"
}

/** The static path of node id `id` when it reads as one, `provider`'s key redacted, else `a node`: a log line
 *  carries nothing else a worker sent. */
function nodePath(id: unknown, provider: SecretSource | null): string {
  const at = redactKey(typeof id === "string" ? staticPathOf(id) : "", provider)
  return typeof at === "string" && /^[A-Za-z_][\w./-]{0,199}$/.test(at) ? at : "a node"
}

/** Where and how the failed result `outcome` failed, for a log line: the node's static path and the error type,
 *  `provider`'s key redacted. */
function failedAt(outcome: Frame, provider: SecretSource | null): string {
  const failure = failureOf(outcome)
  return `failed at ${nodePath(failure.node_id, provider)}: ${typeName(redactKey(failure.cause_type, provider))}`
}

/** `frame` with its `refused` reason kept only when it reads as one (else `refused`) and its `failed` only when it
 *  reads as an error type (else `Error`): both reach logs and client errors, and a worker may write anything. */
function checkedReply(frame: Frame): Frame {
  const reason = frame.refused
  if (typeof reason === "string" && !/^[a-z_]{1,40}$/.test(reason)) return { ...frame, refused: "refused" }
  if (typeof frame.failed === "string") return { ...frame, failed: typeName(frame.failed) }
  return frame
}

/** Whether no run has `p`, as far as its worker's reply tells, and its caller has no answer but `queued` (`early`). */
function unapplied(p: Pending): boolean {
  const answered = p.reply !== null && !heldRefusal(p) && typeof p.reply.failed !== "string"
  return (!p.done || p.early) && !answered
}

/** Whether `p` gives a run recorded message `send` (`Held.sends`). */
function isSendOf({ delivery }: Pending, send: HeldSend): boolean {
  return delivery.op === "send" && delivery.key === send.key
}

/** Whether another run call may take `p`, which its run refused: the run hadn't started, or it has ended and a fresh
 *  one takes its messages. */
function heldRefusal({ delivery, reply }: Pending): boolean {
  return reply?.refused === "not_started" || (reply?.refused === "ended" && delivery.op === "send")
}

/** Whether the run has the delivery that `reply` answers: it took it, or it refused a send `key_reused` whose key is
 *  that one message's alone: a person's model action (`told`), or what the office signs for a run, a thread's end
 *  (`endKey`), its question (`askKey`) or an employee's message to its thread (`sop:<call id>`), what the office says
 *  itself (`host:<card id>`), or a person's message (`sentKey`). The run then has it from before an office stop, in the
 *  words of the office that sent it, or from a worker that died before it answered. A person's other keyed sends are a
 *  move's, whose own record says what became of it. */
function runHas({ delivery, told }: Pending, reply: Frame): boolean {
  if (Object.hasOwn(reply, "seq")) return true
  if (reply.refused !== "key_reused" || delivery.op !== "send") return false
  return told !== null || ["run", "agent", "host"].includes(delivery.by?.kind ?? "")
    || delivery.key?.startsWith(sentKey("")) === true
}

/** The key the send of delivery `id`, a person's message or value, goes under in every run it is given to; with an
 *  empty `id`, what all of them begin with. */
function sentKey(id: string): string {
  return `sent:${id}`
}

/** The send of `event` to the inbox `inbox` by the person `by` (unsigned when null), keyed as it is made: a worker that
 *  dies before it answers may have given it to its run, which then takes it no second time, and the run's log tells
 *  that it has it (`Transcript.keyed`). */
function personSend(inbox: string, event: unknown, by: string | null): Delivery {
  const id = newId()
  return { id, op: "send", inbox, event, key: sentKey(id), ...byPerson(by) }
}

/** The `failure` of a result frame, `{}` when it has none. */
function failureOf(frame: Frame): Record<string, unknown> {
  const failure = frame.failure
  return typeof failure === "object" && failure !== null ? (failure as Record<string, unknown>) : {}
}

/** Why a run failed, by its outcome (a `result` or `error` frame; null when its worker stopped or couldn't start),
 *  without `provider`'s model key or sign-in tokens, and in at most `WHY_CHARS` characters. */
function whyFailed(outcome: Frame | null, provider: SecretSource | null): string {
  if (outcome === null) return "its worker stopped or couldn't start; see the office log"
  const failure = failureOf(outcome)
  const cause = failure.cause_type
  // yian's credential store errors name the auth file, and a recorded failure keeps only their name, AuthError, which
  // its plain auth errors share: none of their text is shown. A worker's error frame already left the store's out.
  const message = cause === "AuthError" ? SIGN_IN_UNUSABLE : failure.message || outcome.message || "no reason given"
  const why = redactKey(cause ? `${cause}: ${message}` : String(message), provider) as string
  const chars = [...why]
  return chars.length <= WHY_CHARS ? why : `${chars.slice(0, WHY_CHARS - 1).join("")}…`
}

/** Whether a run failed (its `failure`) because the model refused the connection's key or sign-in. yian's code says it,
 *  not the message, which may quote anything; a spent budget or a refused message has another code. */
export function refusedKey(failure: Record<string, unknown>): boolean {
  return AUTH_FAILURES.has(failure.code)
}

/** The result frame of run `runId`, which yian ended as `inspection` says, in a worker's result frame's form, the key
 *  of `provider` redacted. */
function endedFrame(runId: string, inspection: RunInspection, provider: SecretSource | null): Frame {
  const failure = inspection.failure?.toJSON() ?? null
  const frame = { type: "result", status: inspection.status, run_id: runId, output: null, failure, waits: [] }
  return redactKey(frame, provider) as Frame
}

/** Whose secrets a text is scrubbed of: a connection of a store, and unless `own`, every other connection of the
 *  store, which a chat's run may call (an SOP or ask thread's runs on its own alone). */
type SecretSource = Pick<Provider, "store" | "id"> & { readonly own: boolean }

/** The secrets of `source` (`runSecrets`, or `storeSecrets` unless `own`), read now with those read before. */
function secretsOf(source: SecretSource): string[] {
  return source.own ? runSecrets(source) : storeSecrets(source)
}

/** `value` with the secrets of `provider` (`secretsOf`), as they are now and were before, replaced by `[redacted]`
 *  wherever they appear. */
function redactKey(value: unknown, provider: SecretSource | null): unknown {
  const secrets = provider === null ? [] : secretsOf(provider)
  return secrets.length > 0 ? redact(value, [], secrets) : value
}

/** The earliest deadline of an unsettled call in `waits`, or null; record times compare as text. Mirrors yian's
 *  `wakeAt` (`ts/src/runtime/waits.ts`). */
function wakeAt(waits: readonly Wait[]): string | null {
  let earliest: string | null = null
  for (const wait of waits) {
    if (!wait.settled && wait.deadline !== null && (earliest === null || wait.deadline < earliest)) {
      earliest = wait.deadline
    }
  }
  return earliest
}

/** Resolves once `scheduler`'s clock reaches `at` (epoch ms), sleeping at most `SLEEP_CHUNK_MS` at a time and
 *  reading the clock again after each, so a machine that slept still wakes on time; rejects once `signal` aborts.
 *  Copied from yian's `sleepUntil` (`ts/src/cli/chat.ts`). */
async function sleepUntil(scheduler: Scheduler, at: number, signal: AbortSignal): Promise<void> {
  for (let left = at - scheduler.now(); left > 0; left = at - scheduler.now()) {
    await scheduler.sleep(Math.min(left, SLEEP_CHUNK_MS), signal)
  }
}

/** A worker kept after its run call, spawned with `provider`, which connection and model `ranOn` resolved to;
 *  `timer` aborts once it is released or reused. */
type Parked = {
  worker: ActorWorker
  provider: Provider | null
  ranOn: { name: string; model: string | null } | null
  timer: AbortController
}

/** Whether a worker parked after `previous`, spawned with `before`, can run `job` with `env`: an `advance` of the same
 *  run, log and pin, with the same model config and provider env (a worker's env is fixed at its spawn). */
function reusable(previous: Job, before: Record<string, string>, job: Job, env: Record<string, string>): boolean {
  const sorted = (record: Record<string, string>) => JSON.stringify(Object.entries(record).sort())
  return (
    job.kind === "advance" &&
    job.run_id === previous.run_id &&
    job.log === previous.log &&
    job.pin === previous.pin &&
    JSON.stringify(job.llm_config) === JSON.stringify(previous.llm_config) &&
    sorted(env) === sorted(before)
  )
}

/** The calls a `result` frame says its run waits on. */
function waitsOf(frame: Frame): Wait[] {
  return Array.isArray(frame.waits) ? (frame.waits as Wait[]) : []
}

/** Whether `a` and `b` wait on the same calls, each settled or not alike. */
function sameWaits(a: readonly Wait[], b: readonly Wait[]): boolean {
  const settled = new Map(a.map((wait) => [wait.call_id, wait.settled]))
  return a.length === b.length && b.every((wait) => settled.get(wait.call_id) === wait.settled)
}

/** The error a refused message gets: `409 ending` once the inbox closed or the run ended, `422 too_large`, or
 *  `422 refused` naming the reason. */
function refusalOf(reason: string): HarnessError {
  if (reason === "inbox_closed" || reason === "ended") return new HarnessError(409, "ending", "the session is ending")
  if (reason === "too_large") return tooLarge()
  if (reason === "unknown_send") return noSuchSend()
  return new HarnessError(422, "refused", `the run refused it (${reason})`)
}

/** A person's unread send of the current run, as `SessionActor`'s `#ownUnread` found it: the message's id, its run
 *  and seq, and the inbox it waits in. */
interface Own {
  readonly messageId: string
  readonly runId: string
  readonly seq: number
  readonly inbox: string
}

/** What a move did, as the route answers it (`DeliveryReply`). */
export interface Moved {
  readonly moved: boolean
  readonly why: string | null
  readonly text: string | null
}

/** Whether `error`, from a person's withdraw of one send, shows the withdraw took nothing: the run refused it, said
 *  the send was read or taken back already, or the log shows no withdraw of it. An office stop or a run another
 *  process holds leaves it unknown. */
function tookNothing(error: unknown): boolean {
  return error instanceof HarnessError && error.code !== "stopping" && error.code !== "run_busy"
}

/** The message `event` with its media parts' files in the run, `files` as the worker's reply lists them in order:
 *  each part's bytes or file elsewhere replaced by its file there. */
function withFiles(event: unknown, files: readonly unknown[]): unknown {
  const parts = (event as { parts?: unknown } | null)?.parts
  if (files.length === 0 || !Array.isArray(parts)) return event
  let k = 0
  const stored = parts.map((part: Record<string, unknown>) => {
    if (part?.type !== "media") return part
    const { data: _data, ...rest } = part
    return { ...rest, file: files[k++] }
  })
  return { ...(event as object), parts: stored }
}

/** How many of `pendings`, from the first, fit in `bytes` as JSON. */
function withinBytes(pendings: readonly Pending[], bytes: number): number {
  let total = 0
  const over = pendings.findIndex((p) => (total += Buffer.byteLength(JSON.stringify(p.delivery))) > bytes)
  return over === -1 ? pendings.length : over
}

/** The send `found` names, as a key of `#moving`. */
function sendKeyOf(found: Pick<Own, "runId" | "seq">): string {
  return `${found.runId}:${found.seq}`
}

/** A message to the queue of a chat whose flow keeps none, or of an SOP thread, which keeps none. */
function noQueue(): HarnessError {
  return new HarnessError(422, "not_supported", "this chat keeps no queue: its flow has no `queued` inbox")
}

/** A message to a chat whose own flow the rules refuse: why, and both ways on. */
function notSent({ why, fix }: ChatRefusal): HarnessError {
  const ways = `${fix}, and the next message goes through; or change the flow and start a new chat.`
  return new HarnessError(422, "refused", `Not sent: ${why}. ${ways}`)
}

/** A message, or a switch of model, to an SOP thread paused for `note`. */
function pausedError(note: string): HarnessError {
  return new HarnessError(409, "paused", note)
}

/** A command, such as a message, to an SOP thread whose start is queued: no run of it has started to take it, and one
 *  held in memory would be lost at a restart. */
function notStarted(): HarnessError {
  return new HarnessError(409, "queued", "this thread hasn't started yet: its start is queued; try again once it runs")
}

/** Why a session pauses, as the office's log says it. */
const PAUSED = {
  removed: "its run's connection is gone",
  replaced: "its run can't move to the login its connection holds now",
  unusable: "its run's connection can't be used",
  memory: "a memory of its run has no login to embed with",
} as const
type PauseWhy = keyof typeof PAUSED

/** What `#threadCheck` gives for an SOP thread it paused, in place of a fresh run's reason: none is recorded. */
const RUN_PAUSED = "paused"

/**
 * Whether run `row`, which started on connection `name`, started on another login than `provider` gives now: yian gives
 * a connection a new id when its endpoint or account changes, and a login added again under a removed name has a new
 * one too. False for a run on another name, and for one recorded before the office kept the id.
 */
function otherLogin(row: RunRow | undefined, name: string, provider: Provider): boolean {
  if (row === undefined || (row.connection ?? OFFICE) !== name || row.connectionId === null) return false
  return row.connectionId !== provider.id
}

/** A message to an SOP thread's inbox `inbox` (null: its message inbox) that its flow doesn't have. */
function noInbox(inbox: string | null): HarnessError {
  const what = inbox === null ? "no message inbox" : `no inbox ${inbox}`
  return new HarnessError(409, "no_inbox", `this thread's flow has ${what}`)
}

/** A take-back or move of a message, which only a chat's transcript has. */
function notAChat(): HarnessError {
  return new HarnessError(422, "not_a_chat", "only a chat's messages are taken back or moved")
}

/** A message that is no unread send of the acting person's to the session's current run. */
function noSuchSend(): HarnessError {
  return new HarnessError(404, "not_found", "no message of yours waits in this chat by that id")
}

function alreadyRead(): HarnessError {
  return new HarnessError(409, "already_read", "the message was already read")
}

/** A message of the acting person's in a run that is over, which takes no withdraw: the next run's seed has it. */
function runOver(): HarnessError {
  const why = "the run that has the message is over, so it can't be taken back or moved: the chat's next run reads it"
  return new HarnessError(422, "refused", `${why}; send another message to correct it`)
}

function alreadyWithdrawn(): HarnessError {
  return new HarnessError(409, "already_withdrawn", "the message was already taken back")
}

function tooLarge(): HarnessError {
  return new HarnessError(422, "too_large", "the message is too large")
}

/** Whether `value` is a frame's object field. */
function isFields(value: unknown): value is Frame {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The `connection_fault` of a worker's `outcome` that a memory met (one naming its `memory`), else null. */
function memoryFault(outcome: Frame): Frame | null {
  const fault = outcome.connection_fault
  return isFields(fault) && typeof fault.memory === "string" ? fault : null
}

function runBusy(): HarnessError {
  return new HarnessError(503, "run_busy", "another process holds the session's run; try again")
}

function stopping(): HarnessError {
  return new HarnessError(503, "stopping", "the office is stopping")
}
