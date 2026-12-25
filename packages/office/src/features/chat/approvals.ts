/** A chat session's approvals: what its employee's shell may run without asking, what the gate lets each of its other
 *  tool calls do, Auto's check on the office's connection, the cards a held call waits on, what their answers do, and
 *  the rules a "don't ask again" or an "always" adds. */
import path from "node:path"
import type { PendingCall } from "@ngocbh/yian/run"
import type { GateDecision } from "@ngocbh/yian/tools"
import { OFFICE, type RemoveRuleRequest, type RuleFileError } from "@opencorp/protocol"
import { oversees } from "../../company/access.ts"
import { CompanyRepoBusy, type CompanyGit } from "../../company/git.ts"
import { type CompanyRepo, loadRepo } from "../../company/loader.ts"
import {
  addRules, readRules, removeRule, type RuledPlaces, ruledPlaces, type Rule as SavedRule, RulesRefused, unloaded,
  UNREADABLE,
} from "../../company/rules.ts"
import type { SummaryProbe } from "../../models/check.ts"
import { type CapPrices, type Connections, runsOnSubscription } from "../../models/connections.ts"
import { type ChargedCall, callUsd } from "../../models/cost.ts"
import { ProviderError } from "../../models/provider.ts"
import {
  Check, type CheckRecord, type CheckRunner, type CheckWorkers, inWorker,
} from "../../runtime/permissions/classifier.ts"
import { type CallPolicy, cardDenied, type ToolCall } from "../../runtime/permissions/gate.ts"
import { type Asked, type Mode, type Permissions, type Rule, RuleBook, type Where } from "../../runtime/permissions/policy.ts"
import { holdApproval, readAnswer } from "../../runtime/questions/approval.ts"
import type { OnQuestion } from "../../runtime/questions/ask.ts"
import type { AnswerKind } from "../../runtime/sessions/harness.ts"
import {
  InvalidTransition,
  NotAddressed,
  type QuestionRecord,
  type SessionRecord,
  type Store,
} from "../../runtime/store/store.ts"
import type { CommandPlan } from "../../tools/terminal/terminal.ts"
import type { OfficePaths } from "../../util/home.ts"
import { errorName, type OfficeGatedCall } from "../../runtime/worker/rpc.ts"
import { type Asking, CallGate, type Described } from "./gate.ts"
import { startRefusal } from "./sop_start.ts"

/** What a session's approvals need of its actor. Each is called inside the actor's serial queue, as the answer or
 *  the switch that leads to it is. */
export interface ApprovalHost {
  /** The run whose calls can still take an answer: the session's current run, or null once it finished. */
  liveRun(): string | null
  /** Completes `card`'s call with what its answer says (`approvalResult`). */
  completeWithAnswer(card: QuestionRecord): Promise<void>
  /** Shows `text` in the chat as the office's notice to the people watching it. */
  notice(text: string): void
  /** Runs `job` on the actor's serial queue after the jobs before it; skipped once the actor closed. */
  post(label: string, job: () => unknown): void
  /** Writes the session's run state again; `when` names the step for the log. */
  settle(when: string): void
  /** What the session's terminal would act on for its tool `tool` (`run`, `type`) with `args`, read from its shells
   *  now (`Terminal.plan`); nothing to decide when it has no terminal or the arguments weren't recorded. */
  planCommand(tool: string, args: Readonly<Record<string, unknown>> | null): CommandPlan
  /** Whether the session's instrument already ran call `callId` (`GateHost.ran`). */
  ran?(group: string, tool: string, callId: string): boolean
  /** What held call `call` acts on, looked up for its card (`GateHost.describe`). */
  describe?(call: ToolCall, signal: AbortSignal): Promise<Described> | null
  /** What the session's person said that may ask for a change on GitHub (`GateHost.asked`). */
  asked?(target: Readonly<Record<string, unknown>>, everyday: boolean): Asked | null
  /** The SOP the session is a thread of (`GateHost.sop`). */
  sop?(): string | null
  /** Runs held call `callId` once (`release`), `note` kept in the run log; `card`'s answer is consumed once the run
   *  takes it. */
  release(callId: string, note: string | null, card: QuestionRecord | null): Promise<void>
  /** Completes held call `callId` with `output`, which the model reads; its tool never runs. */
  completeCall(callId: string, output: string): Promise<void>
  /** Stores a card of the run's calls (the actor's `onQuestion`). */
  onQuestion: OnQuestion
  /** Who answers the session's cards (`approverOf`), as known now; null when nobody may. */
  approver(): string | null
  /** Whether run `runId`'s log records that call `callId` was released. */
  released(runId: string, callId: string): boolean
  /** The secret values no model may read: run `runId`'s model key, and the company's asset secrets. Rejects when
   *  they can't be known. */
  secretValues(runId: string): Promise<string[]>
}

/**
 * A chat session's approvals as the office binds them: the mode from the store, the session's own rules with the
 * agent's and the company's, where its terminal's shells run (the actor's, which reads the terminal's), Auto's check
 * on the office's connection, cards held through the run's `onQuestion`, and what an answer to a card does.
 *
 * The agent's rules (`people/<handle>/rules.yaml`) and the company's (`rules.yaml`) are read at the company repo's
 * HEAD before each decision (of a call, a held one, or a card's Yes), and kept while HEAD stays, so a committed edit, by
 * hand too, applies from the next call; one that runs already isn't stopped. Deny wins, then ask, then allow, whichever
 * source a rule comes from.
 * While either file exists but doesn't load, every action of the session asks (dontAsk refuses it), its card offering
 * no rule, until a commit fixes it; deny rules from the rest still refuse first. One whose read failed keeps the rules
 * last read of it too, and is read again at the next decision.
 *
 * One check per session, so the same command in the session is judged once. Each check runs as a `classify` worker
 * job on the office's connection, resolved again for each check; its run log, which holds its verdict, goes to the
 * session's `checks/` folder, and the note of the call it lets run cites that run; what it spent goes to the session's
 * cost, priced at the connection's prices. The session's own rules and the check's verdicts live in memory with its actor, so an office restart starts
 * them fresh: the next check asks the model again, and a "don't ask again" from before asks again.
 *
 * A No completes a held call with the approver's words, and answers the run's other open cards the same way, as one
 * No settles the reply's held calls; the reply's later calls, which yian checks only once the card is answered, are
 * refused with the same words where they would ask. A "don't ask again" or an "always" decides the run's other held
 * calls again and releases those the session's mode and rules now allow. A card offers "always" only to an approver
 * who oversees the agent at HEAD (`oversees`: the CEO or a person up its chain), and an "always" commits its rules to
 * the agent's file, as its approver's, only when they still do as it is committed; anyone else's stays in the
 * session. Only they remove a rule from that file.
 *
 * Every tool call goes through the session's gate (`CallGate`), bound to the session's mode and rules, Auto's
 * check, the store's cards and the actor's deliveries. A held call is decided again after a rule is added or
 * removed, when a worker starts on the run (the rules files read again first), and at a restart.
 */
export class ChatApprovals {
  /** The session's own rules: what "don't ask again" added, and an "always" its agent's file didn't take. */
  readonly book = new RuleBook()
  readonly #store: Store
  readonly #session: () => SessionRecord
  readonly #where: () => Where
  readonly #charge: (call: ChargedCall) => void
  readonly #host: ApprovalHost
  readonly #check: Check
  readonly #git: CompanyGit
  readonly #handle: string
  readonly #log: (line: string) => void
  /** The agent's and the company's rules as last read at HEAD, the files that didn't load, and where the rules on flow
   *  files point for the session's runs, unless that couldn't be read; null until read. */
  #files: { rules: SavedRule[]; errors: RuleFileError[]; places?: RuledPlaces } | null = null
  /** The commit `#files` were read at, so they are read again only once HEAD moved; null when a read of it failed. */
  #readAt: string | null = null
  /** How many reads of the files have started, and which one `#files` holds: an older read that ends late never
   *  replaces a newer one, so a call made after a commit is never decided by the rules before it. */
  #reads = 0
  #applied = 0
  /** Why each session rule an "always" couldn't save to the agent's file stays in the session, by `ruleKey`. */
  readonly #unsaved = new Map<string, string>()
  /** What the last check's usage counts at toward the cost cap, the office connection's `capPrices`, and that
   *  connection's id. */
  #pricing: CapPrices & { connectionId: string | null } = { prices: {}, subscription: false, connectionId: null }
  readonly #gate: CallGate

  constructor(o: {
    store: Store
    workers: CheckWorkers
    connections: Connections
    /** The model check made once per model before a run first asks it for a reasoning summary; none checks nothing. */
    summaries?: Pick<SummaryProbe, "probe">
    paths: OfficePaths
    /** The session, as stored now. */
    session: () => SessionRecord
    /** Where a new shell of the session's terminal runs: what a card is decided again by. The terminal's own reading,
     *  through the actor; the terminal never reads it back. */
    where: () => Where
    /** Records a check's usage as the session's: the actor's charge (`recordUsage`, the session's cost, its cap). */
    charge(call: ChargedCall): void
    /** What the cards need of the session's actor. */
    host: ApprovalHost
    /** The company repo the agent's and the company's rules files are read from, and the agent's go to. */
    git: CompanyGit
    /** The session's agent, whose rules file applies. */
    handle: string
    /** Gets log lines: why an "always" stayed in the session. */
    log(line: string): void
    /** How long, in ms, a check may take before it asks (default `CHECK_TIMEOUT_MS`). */
    checkTimeoutMs?: number
    /** Runs Auto's check in place of a `classify` worker job: for tests. */
    runCheck?: CheckRunner
  }) {
    this.#store = o.store
    this.#session = o.session
    this.#where = o.where
    this.#charge = (call) => o.charge(call)
    this.#host = o.host
    this.#git = o.git
    this.#handle = o.handle
    this.#log = (line) => o.log(line)
    const model = async () => {
      let provider = await o.connections.resolve(OFFICE, null)
      // The model's check first, so a model that refuses a reasoning summary is recorded before Auto's check asks.
      if (await o.summaries?.probe(provider)) provider = await o.connections.resolve(OFFICE, null)
      const pricing = await o.connections.capPrices(OFFICE).catch((error: unknown) => {
        // Broken since it resolved: its own list, a subscription still counted as one.
        if (!(error instanceof ProviderError)) throw error
        return { prices: provider.prices, subscription: runsOnSubscription(provider) }
      })
      this.#pricing = { ...pricing, connectionId: provider.id }
      return { llm_config: provider.llm_config ?? {}, env: provider.env, store: provider.store }
    }
    const logDir = path.join(o.paths.sessionDir(o.session().id), "checks")
    this.#check = new Check({
      run: o.runCheck ?? inWorker(o.workers, model, { logDir }),
      record: async (entry) => this.#record(entry),
      ...(o.checkTimeoutMs === undefined ? {} : { timeoutMs: o.checkTimeoutMs }),
    })
    const host = o.host
    this.#gate = new CallGate({
      liveRun: () => host.liveRun(),
      policy: () => this.#policy(),
      reload: () => this.reload(),
      judge: (input, signal) => this.#check.judge(input, signal),
      post: (label, job) => host.post(label, job),
      settle: (when) => host.settle(when),
      planCommand: (tool, args) => host.planCommand(tool, args),
      ran: (group, tool, callId) => host.ran?.(group, tool, callId) ?? false,
      release: (callId, note, card) => host.release(callId, note, card),
      completeCall: (callId, output) => host.completeCall(callId, output),
      completeWithAnswer: (card) => host.completeWithAnswer(card),
      released: (runId, callId) => host.released(runId, callId),
      secretValues: (runId) => host.secretValues(runId),
      remember: (card) => this.remember(card),
      denied: (card) => this.denied(card),
      asking: (call) => this.#asking(call),
      describe: (call, signal) => host.describe?.(call, signal) ?? null,
      asked: (target, everyday) => host.asked?.(target, everyday) ?? null,
      sop: () => host.sop?.() ?? null,
      cards: {
        byCall: (callId) => this.#store.getQuestionByCall(callId),
        answer: (card, value, kind, by) => this.#answer(card, value, kind, by),
        open: (runId) => this.#store.listQuestions({ runId, status: "open", source: "approval" }),
        hold: (card, runId, callId, always) => {
          const addressee = host.approver()
          holdApproval(this.#session(), runId, host.onQuestion, { always, addressee })(card, callId)
        },
      },
      log: (line) => this.#log(`session ${this.#session().id}: ${line}`),
    })
  }

  /** The permissions run `runId`'s tools get, the rules files read again first. Its terminal decides nothing itself:
   *  each of its calls takes what the gate decided for it (`decided`). */
  async permissions(_runId: string, _onQuestion: OnQuestion): Promise<Permissions> {
    await this.reload()
    return {
      mode: () => this.#mode(),
      rules: () => this.#rules(),
      where: () => this.#where(),
      decided: (callId) => this.#gate.take(callId),
      approved: (callId) => this.#gate.approved(callId),
    }
  }

  /** Reads the agent's and the company's rules files at HEAD again, unless they were read at that commit; the
   *  session's permissions decide by them from now. */
  async reload(): Promise<void> {
    const n = ++this.#reads
    const head = await this.#git.readHead().catch(() => null)
    if (head !== null && head === this.#readAt && this.#files !== null) {
      // What a read started before this one would read is no newer.
      this.#applied = Math.max(this.#applied, n)
      return
    }
    const { rules, errors } = await readRules(this.#git, this.#handle, head ?? "HEAD")
    const places = await ruledPlaces(this.#git, rules, this.#session().repo_commit, head ?? "HEAD").catch(() => undefined)
    if (n < this.#applied) return
    const unread = errors.filter((file) => file.message === UNREADABLE)
    const kept = this.#files?.rules.filter((rule) => unread.some((file) => file.source === rule.source)) ?? []
    this.#files = { rules: [...rules, ...kept], errors, places }
    this.#readAt = unread.length === 0 && places !== undefined ? head : null
    this.#applied = n
  }

  /** The session's rules, the agent's and the company's, each with its source, and the rules files that don't load,
   *  as the session decides by them now (read again first). */
  async list(): Promise<{ rules: SavedRule[]; errors: RuleFileError[] }> {
    await this.reload()
    const own = this.book.list().map((r): SavedRule => ({
      ...r, source: "session", by: null, at: null, note: this.#unsaved.get(ruleKey(r)) ?? null,
    }))
    return { rules: [...own, ...this.#files!.rules], errors: [...this.#files!.errors] }
  }

  /** Removes `rule`, as `by`: a session rule from the session's own, an agent rule from the agent's file, committed and
   *  the files read again. Whether it was there. A company rule is refused (`RulesRefused` `company_rule`), and so are
   *  an agent rule by someone who doesn't oversee the agent at HEAD (`forbidden`), and an agent's file that doesn't load
   *  or has changes nobody committed. */
  async remove(rule: RemoveRuleRequest, by: string): Promise<boolean> {
    if (rule.source === "session") {
      this.#unsaved.delete(ruleKey(rule))
      const removed = this.book.remove(rule)
      const runId = this.#host.liveRun()
      if (removed && runId !== null) await this.#gate.recheckHolds(runId, by)
      return removed
    }
    const removed = await removeRule(this.#git, this.#handle, { ...rule, source: rule.source }, by)
    if (removed) await this.reload()
    // A deny or an ask rule gone may let a held call run.
    const runId = this.#host.liveRun()
    if (removed && runId !== null) await this.#gate.recheckHolds(runId, by)
    return removed
  }

  /**
   * What held call `call`, which would ask, gets, by the company at HEAD. The employee's start of an SOP (`host sop
   * start`) is refused without a card when the person it acts for, the session's approver, may not start its SOPs
   * (`startRefusal`), as the start would refuse them, so neither their answer nor a rule it would add may stand; when
   * HEAD can't be read, the gate refuses it. Any other card offers "always" only when its approver oversees the agent
   * (`oversees`); when HEAD can't be read, it doesn't.
   */
  async #asking(call: ToolCall): Promise<Asking> {
    const { source } = call
    const start = source.kind === "host" && source.group === "sop" && source.tool === "start"
    // Nobody answers for the session: the card is never made, and the start refuses that itself.
    const approver = this.#host.approver()
    if (approver === null) return { always: false }
    let repo: CompanyRepo
    try {
      repo = await this.#atHead()
    } catch (error) {
      if (start) throw error
      this.#log(`session ${this.#session().id}: a card offers no "always": HEAD can't be read (${errorName(error)})`)
      return { always: false }
    }
    const refused = start ? startRefusal(repo, approver, this.#handle, { employee: true }) : null
    return refused === null ? { always: oversees(repo, approver, this.#handle) } : { refused }
  }

  /** The company at the repo's HEAD, read from the ref files: every card reads it. */
  async #atHead(): Promise<CompanyRepo> {
    return loadRepo(await this.#git.pin(await this.#git.readHead()))
  }

  /** Every rule the session decides by: its own, the agent's and the company's. */
  #rules(): readonly Rule[] {
    return [...this.book.list(), ...(this.#files?.rules ?? [])]
  }

  /** Why every action of the session asks now: a rules file that doesn't load; null when none. */
  #blocked(): string | null {
    // Never decided before a read; were it, no file's deny rules would be known yet.
    if (this.#files === null) return "the rules files haven't been read yet"
    return unloaded(this.#files.errors)
  }

  /** Whether a check on a held call runs now: the session reads busy. */
  get busy(): boolean {
    return this.#gate.busy
  }

  /** Stops the checks on held calls: Esc, End and the office stop end them. */
  stop(): void {
    this.#gate.stop()
  }

  /** The gate's decision on tool call `call` of run `runId` (`CallGate.gate`), by the rules as last read (`reload`). */
  gate(runId: string, call: OfficeGatedCall): GateDecision {
    return this.#gate.gate(runId, call)
  }

  /** Yian holds call `callId` of run `runId` (`CallGate.held`). */
  held(runId: string, callId: string): void {
    this.#gate.held(runId, callId)
  }

  /** Call `callId` closed (`CallGate.closed`). */
  closed(callId: string): void {
    this.#gate.closed(callId)
  }

  /** Run `runId`'s job ended (`CallGate.jobEnded`). */
  jobEnded(runId: string): void {
    this.#gate.jobEnded(runId)
  }

  /** The holds yian recorded for run `runId`, as at a restart (`CallGate.settleHolds`). */
  settleHolds(runId: string, calls: readonly PendingCall[]): void {
    this.#gate.settleHolds(runId, calls)
  }

  /** Each held call of run `runId` decided again, by the rules as read now: a worker started on the run. */
  recheckHolds(runId: string): Promise<void> {
    return this.#gate.recheckHolds(runId)
  }

  /** Acts on approval card `card`'s answer (`CallGate.answered`). */
  answered(card: QuestionRecord): Promise<void> {
    return this.#gate.answered(card)
  }

  /** A switch to `dontAsk` refuses every open card of the run (`CallGate.refuseOpen`). */
  refuseOpen(): Promise<void> {
    return this.#gate.refuseOpen()
  }

  /** Why the rules refuse the call of approval card `card` by now, whatever Yes it is answered with (`cardDenied`), the
   *  chat told; null when they don't, or for a No. */
  async denied(card: QuestionRecord): Promise<string | null> {
    if (["no", "interrupted"].includes(readAnswer(card).answer)) return null
    const refusal = cardDenied(card.approval!, await this.policyNow())
    if (refusal !== null) this.#host.notice(`A Yes doesn't outrank the rules. ${refusal}`)
    return refusal
  }

  /** What the session decides by as the rules files stand at HEAD now. */
  async policyNow(): Promise<CallPolicy> {
    await this.reload()
    return this.#policy()
  }

  /** What the gate decides by now: the session's mode, its rules and why every call asks, if one does. */
  #policy(): CallPolicy {
    const places = this.#files?.places
    return { mode: this.#mode(), rules: this.#rules(), blocked: this.#blocked(), ...(places && { places }) }
  }

  /** The session's mode as its calls are decided: an ask thread's is `dontAsk` whatever its row says, since it asks
   *  no one. */
  #mode(): Mode {
    const session = this.#session()
    return session.kind === "ask" ? "dontAsk" : session.mode
  }

  /** Stores `value` as open card `card`'s answer, as the approver `by` decided it (a rule, a No, a switch to
   *  `dontAsk`) or as the office's own when null, and returns the card as stored; null when it was answered or closed
   *  meanwhile, or isn't `by`'s. */
  #answer(card: QuestionRecord, value: unknown, kind: AnswerKind, by: string | null): QuestionRecord | null {
    try {
      const answered = this.#store.answerQuestion(card.id, value, kind, by === null ? "office" : { person: by })
      // Store listeners may have written to it before `answerQuestion` returned.
      return this.#store.getQuestion(card.id) ?? answered
    } catch (error) {
      if (error instanceof InvalidTransition || error instanceof NotAddressed) return null
      throw error
    }
  }

  /** Adds the rules an answered card's "don't ask again" chose to the session's own, and an "always" answer's to the
   *  agent's file, committed as its approver's, then reads the files again. An "always" by someone who doesn't oversee
   *  the agent at HEAD as it is pressed (`oversees`), or that the file can't take (it doesn't load, has changes nobody
   *  committed, or the repo is busy), keeps its rules for the session, and says why: in a notice in the chat, on the
   *  rules in `/rules`, and in the log. A card stored with an "always" that names no agent is read the same. Whether
   *  it added any. */
  async remember(question: QuestionRecord): Promise<boolean> {
    const card = question.approval
    const read = readAnswer(question)
    // A host card's answer is a host's, never a rule.
    if (card === null || card.kind === "host" || (read.answer !== "session" && read.answer !== "always")) return false
    if (card.rules.length === 0) return false
    const { kind } = card
    const rules = card.rules.map((pattern): Rule => ({ effect: "allow", kind, pattern }))
    if (read.answer === "always" && question.answered_by !== null) {
      const why = await this.#save(rules, question.answered_by)
      if (why === null) return true
      for (const rule of rules) this.#unsaved.set(ruleKey(rule), why)
      const shown = rules.map((rule) => JSON.stringify(rule.pattern)).join(", ")
      const later = `it isn't saved for @${this.#handle}'s later sessions`
      this.#host.notice(`${shown} applies to this session only; ${later}: ${why}`)
      this.#log(`session ${this.#session().id}: an "always" rule stays in this session only: ${why}`)
    }
    for (const rule of rules) this.book.add(rule)
    return true
  }

  /** Commits `rules` to the agent's file as `by`'s and reads the files again; null once it did, else why not: `by`
   *  doesn't oversee the agent at HEAD as the commit lands (`addRules`), or the file or repo can't take them. */
  async #save(rules: readonly Rule[], by: string): Promise<string | null> {
    try {
      await addRules(this.#git, this.#handle, rules, by)
      await this.reload()
      return null
    } catch (error) {
      // Their messages are fixed text, naming no absolute path; any other error's could quote git's output.
      const known = error instanceof RulesRefused || error instanceof CompanyRepoBusy
      return known ? error.message : `the company repo couldn't take the commit (${errorName(error)})`
    }
  }

  /** Records one check that called the model: its cost, as the session's. Its run log, in the session's `checks/`,
   *  holds what it was asked and its verdict. */
  #record(entry: CheckRecord): void {
    if (entry.usage === null || entry.runId === null) return
    const { prices, subscription, connectionId } = this.#pricing
    const usd = callUsd(prices, entry.model, entry.usage)
    this.#charge({ runId: entry.runId, model: entry.model, usd, subscription, connectionId })
  }
}

/** What tells a rule from another: its effect, kind and pattern. */
function ruleKey(rule: Pick<Rule, "effect" | "kind" | "pattern">): string {
  return `${rule.effect}\0${rule.kind}\0${rule.pattern}`
}
