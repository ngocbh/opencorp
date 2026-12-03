/** The office's side of an employee's SOP tools (`SopHost`): the SOPs it may start, and the threads it started, which
 *  it reaches only below the calling thread. */
import fs from "node:fs"
import path from "node:path"
import { inspectRun } from "@ngocbh/yian/run"
import { sopName } from "@opencorp/protocol"
import type { CompanyGit } from "../../company/git.ts"
import { loadConfined } from "../../company/flows.ts"
import { loadRepo } from "../../company/loader.ts"
import { approverAt } from "../../runtime/sessions/harness.ts"
import { HarnessError } from "../../runtime/sessions/state.ts"
import { LIVE, type SessionRecord, type Store } from "../../runtime/store/store.ts"
import type { DeliveryBy } from "../../runtime/worker/job.ts"
import { personFlow } from "../../runtime/worker/job.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import type { MessageSent, SopCaller, SopHost, SopList, SopListing, Stopped, ThreadView } from "../../tools/sops.ts"
import { checkSopCycle } from "./sop_cycle.ts"
import { callNode, type SopStarter, startRefusal } from "./sop_start.ts"

/** How many threads a status of them all lists, newest first. */
const STATUS_LIMIT = 50

/** What the SOP host uses of the chat harness and the office. */
export interface SopThreads {
  readonly store: Store
  readonly git: CompanyGit
  /** The folder the runs' logs are in, each at `<run id>/log.jsonl`. */
  readonly runs: string
  startSop(sop: string, inputs: Record<string, unknown>, starter: SopStarter): Promise<SessionRecord>
  end(sessionId: string): Promise<void>
  agentMessage(sessionId: string, text: string, signed: { key: string; by: DeliveryBy }): Promise<string>
  log(line: string): void
}

/**
 * The SOP host the chat harness serves. A caller is a live thread and its run (404 `not_found` otherwise), and a call
 * id one of that run's (422 `invalid_body`). `status`, `message` and `stop` reach only the caller's started-from
 * subtree: the SOP threads whose chain of trusted starts (each thread's `started_from`, its run linked so once
 * admitted) leads to one of the caller's runs. Any other id, the caller's own too, answers exactly as an id of no thread does.
 */
export class Sops implements SopHost {
  readonly #office: SopThreads

  constructor(office: SopThreads) {
    this.#office = office
  }

  /** The SOPs the caller's employee lists at HEAD that it may start from the caller: listed at the caller's commit
   *  too, whose flow there loads (its description is read there), and not running up the caller's chain. When the
   *  person a start there acts for, the caller's approver, may not start them at HEAD, they are listed still, with a
   *  note that none starts and who may (`startRefusal`), so none is offered as one that would. */
  async list(caller: SopCaller): Promise<SopList> {
    const from = this.#caller(caller)
    const { git } = this.#office
    await git.commitHandEdits()
    const atHead = loadRepo(await git.pin(await git.head()))
    const head = atHead.people.get(from.person)
    const pin = await git.pin(from.repo_commit)
    const here = loadRepo(pin).people.get(from.person)
    const listed: SopListing[] = []
    for (const entry of here?.sops ?? []) {
      const sop = sopName(entry)
      if (!head?.sops.some((atHead) => sopName(atHead) === sop)) continue
      try {
        checkSopCycle(this.#office.store, sop, from, caller.runId)
      } catch {
        continue
      }
      try {
        const flow = await loadConfined(pin, path.join(pin, personFlow(from.person, entry.flow)))
        listed.push({ sop, description: flow.description })
      } catch (error) {
        this.#office.log(`the SOP ${sop} isn't listed for session ${from.id}: its flow doesn't load (${errorName(error)})`)
      }
    }
    // A session nobody answers for starts nothing, and its start says so.
    const approver = await approverAt(git, from)
    const refusal = approver === null ? null : startRefusal(atHead, approver, from.person, { employee: true })
    return refusal === null ? { sops: listed } : { sops: listed, note: `None of these can start from here: ${refusal}` }
  }

  /** Starts SOP `sop` with `inputs` as the employee's call `callId` of the caller's run (`ChatHarness.startSop`), and
   *  the thread as it then stands; the same call again returns that thread as it stands. Refused, saying who may, unless
   *  the person it acts for there, the caller's approver, is the CEO or up the employee's chain. */
  async start(caller: SopCaller, callId: string, sop: string, inputs: Record<string, unknown>): Promise<ThreadView> {
    this.#call(caller, callId)
    const thread = await this.#office.startSop(sop, inputs, { session: caller.session, runId: caller.runId, callId })
    return this.#view(thread)
  }

  /** Thread `thread` of the caller's subtree as it stands, or with none the subtree's threads, newest first (at most
   *  `STATUS_LIMIT`), read from the session rows and the runs' logs. */
  async status(caller: SopCaller, thread: string | null = null): Promise<ThreadView | ThreadView[]> {
    const from = this.#caller(caller)
    if (thread !== null) return this.#view(this.#below(from, thread))
    const { store } = this.#office
    return store
      .listSessions({ person: from.person, kind: "sop" })
      .filter((each) => below(store, from, each))
      .toSorted((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, STATUS_LIMIT)
      .map((each) => this.#view(each))
  }

  /** Sends `text` to thread `thread`'s message inbox, signed `agent` as the employee with the caller's run, under the
   *  send key `sop:<call id>`, so the same call again appends nothing. A thread that is queued, paused or ended isn't
   *  sent to, and says why; one with no message inbox is refused (409 `no_inbox`). */
  async message(caller: SopCaller, callId: string, thread: string, text: string): Promise<MessageSent> {
    const from = this.#call(caller, callId)
    const target = this.#below(from, thread)
    const by: DeliveryBy = { kind: "agent", name: from.person, run: caller.runId, ...nodeOf(caller.runId, callId) }
    try {
      const as = await this.#office.agentMessage(target.id, text, { key: `sop:${callId}`, by })
      return { thread: target.id, sent: true, as }
    } catch (error) {
      const why = unsent(error, this.#office.store.getSession(target.id) ?? target)
      if (why === null) throw error
      return { thread: target.id, sent: false, why }
    }
  }

  /** Stops thread `thread` (`ChatHarness.end`, an SOP thread's Stop); one that already stopped or ended says so. */
  async stop(caller: SopCaller, thread: string): Promise<Stopped> {
    const target = this.#below(this.#caller(caller), thread)
    if (LIVE.includes(target.status)) {
      try {
        await this.#office.end(target.id)
        return { thread: target.id, stopped: true, why: null }
      } catch (error) {
        // Ended meanwhile: as stopped as it gets.
        if (!(error instanceof HarnessError) || error.code !== "not_live") throw error
      }
    }
    const now = this.#office.store.getSession(target.id) ?? target
    return { thread: target.id, stopped: false, why: `it had already stopped: it is ${now.status}` }
  }

  /** The caller's session, live, with `runId` its run: 404 `not_found` otherwise. */
  #caller(caller: SopCaller): SessionRecord {
    const from = this.#office.store.getSession(caller.session)
    if (from === undefined || !from.run_ids.includes(caller.runId) || !LIVE.includes(from.status)) {
      throw new HarnessError(404, "not_found", "no such calling thread")
    }
    return from
  }

  /** The caller's session, as `#caller`, with `callId` one of its run's calls: 422 `invalid_body` otherwise. */
  #call(caller: SopCaller, callId: string): SessionRecord {
    const from = this.#caller(caller)
    if (callNode(caller.runId, callId) === null) throw new HarnessError(422, "invalid_body", "the call isn't this run's")
    return from
  }

  /** Thread `id` when it is in `from`'s subtree; else 404 `not_found`, as for an id of no thread. */
  #below(from: SessionRecord, id: string): SessionRecord {
    const thread = this.#office.store.getSession(id)
    if (thread === undefined || !below(this.#office.store, from, thread)) throw unknownThread(id)
    return thread
  }

  /** `thread` as the employee reads it, its run's from its log. */
  #view(thread: SessionRecord): ThreadView {
    return {
      thread: thread.id,
      name: thread.name,
      sop: thread.sop?.name ?? "",
      status: thread.status,
      waiting_on: [...thread.waiting_on],
      note: thread.model_note,
      run: this.#run(thread.run_ids.at(-1)),
    }
  }

  /** Run `runId` as its log says: its status, the nodes it is at (in flight, else waiting), and why it failed. */
  #run(runId: string | undefined): ThreadView["run"] {
    if (runId === undefined) return null
    const log = path.join(this.#office.runs, runId, "log.jsonl")
    if (!fs.existsSync(log)) return null
    try {
      const run = inspectRun(log)
      const at = run.inFlight.length > 0 ? [...run.inFlight] : [...new Set(run.waits.map((wait) => wait.node))]
      return { status: run.status, at, failure: run.failure?.message ?? null }
    } catch (error) {
      this.#office.log(`run ${runId}'s log can't be read for its status (${errorName(error)})`)
      return null
    }
  }
}

/** Whether `thread` is in `from`'s started-from subtree: its chain of trusted starts (each its employee's call, or
 *  typed by its starter's approver) leads to one of `from`'s runs. A start anyone else typed answers to them, not to
 *  the thread it was typed in, so the chain stops there. A chain that loops, or that leaves the store, leads nowhere. */
function below(store: Pick<Store, "sessionForRun">, from: SessionRecord, thread: SessionRecord): boolean {
  const runs = new Set(from.run_ids)
  const seen = new Set<string>()
  for (let at: SessionRecord | undefined = thread; at !== undefined && !seen.has(at.id); ) {
    seen.add(at.id)
    if (at.kind !== "sop" || at.started_from === null || !at.started_from.trusted) return false
    if (runs.has(at.started_from.run_id)) return true
    at = store.sessionForRun(at.started_from.run_id)
  }
  return false
}

/** An id of no thread the caller started: the same answer whether a thread has it or not. */
function unknownThread(id: string): HarnessError {
  return new HarnessError(404, "not_found", `no thread ${JSON.stringify(id)} was started from here`)
}

/** `{node}` naming the node of call `callId` of run `runId`, for a signed send; nothing when it names none. */
function nodeOf(runId: string, callId: string): { node?: string } {
  const node = callNode(runId, callId)
  return node === null ? {} : { node }
}

/** Why a message to `thread` refused with `error` wasn't sent, as the model reads it; null for a refusal that is the
 *  call's own error (no message inbox, text it can't take, the office stopping). */
function unsent(error: unknown, thread: SessionRecord): string | null {
  if (!(error instanceof HarnessError)) return null
  if (error.code === "queued") {
    return "it is queued: it waits for a slot to run in, so nothing reads messages yet; send it again once it runs"
  }
  if (error.code === "paused") return `it is paused: ${error.message}`
  if (error.code === "not_live" || error.code === "ending") return `it has ended: it is ${thread.status}`
  return null
}
