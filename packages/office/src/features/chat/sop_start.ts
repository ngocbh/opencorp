/** What an SOP start is made of before its thread is stored: who starts it, what the new thread inherits from its
 *  starter, and the checks of its SOP that refuse it before any row. */
import path from "node:path"
import type { ComposedFlow } from "@ngocbh/yian"
import { type RuleFileError, sopName } from "@opencorp/protocol"
import { mayStartSops, sopStarters } from "../../company/access.ts"
import { loadConfined, writtenFiles } from "../../company/flows.ts"
import type { CompanyGit } from "../../company/git.ts"
import { lintSop } from "../../company/lint.ts"
import { type CompanyRepo, loadRepo } from "../../company/loader.ts"
import { type FlowFiles, type KnownWords, type RuledPlaces, unloaded } from "../../company/rules.ts"
import { type CallPolicy, decideSopStart } from "../../runtime/permissions/gate.ts"
import type { Mode, Rule } from "../../runtime/permissions/policy.ts"
import { readAnswer } from "../../runtime/questions/approval.ts"
import { HarnessError } from "../../runtime/sessions/state.ts"
import type { QuestionRecord, SessionRecord } from "../../runtime/store/store.ts"
import { personFlow } from "../../runtime/worker/job.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import { flowFiles, ownStepCalls, type RunGroups } from "../../runtime/worker/wraps.ts"
import { GROUP_NAMES } from "../../tools/index.ts"

/**
 * Who starts an SOP thread. A person outside a chat (HQ's person panel, the TUI's home screen): `by` starts employee
 * `handle`'s SOP in folder `cwd`, in `mode` (`auto` when not given). Or a thread, `session`, from its run `runId`: its
 * employee, by its tool call `callId` (Yian's call id, which begins with `runId`), or a person typing in it, `typedBy`.
 */
export type SopStarter =
  | { readonly by: string; readonly handle: string; readonly cwd: string; readonly mode?: Mode }
  | { readonly session: string; readonly runId: string; readonly callId: string }
  | { readonly session: string; readonly runId: string; readonly typedBy: string }

/**
 * What a new thread starts with, by who starts it. `trusted` when its employee starts it from a thread, or the
 * thread's approver types it there: it takes the starter's mode, a copy of its session rules, its folder and commit,
 * and its connection and model. Otherwise it starts as a new chat does: `auto` (or, outside a chat, the mode its starter
 * picks), no session rules, the company's HEAD, the folder given (or the thread's, for a start typed there), and the
 * employee's own model. `person` is the thread's person, its approver: the starter's approver for the employee's start,
 * else the person who starts it.
 */
export interface Inherited {
  readonly trusted: boolean
  readonly person: string
  readonly mode: Mode
  readonly rules: readonly Rule[]
}

/**
 * Why `person` may not start employee `handle`'s SOPs, or read their forms, in `repo`, the company at HEAD; null when
 * they may (`mayStartSops`). `person` is who starts it outside a chat or types it in a chat or thread, or, for the
 * employee's own start (`employee`), the one it acts for there, its starter's approver (`Inherited.person`); one that
 * is missing, empty or names nobody may not. The reason says who may; the employee's says whom it acts for and names
 * who may (`sopStarters`), so it can tell them.
 */
export function startRefusal(
  repo: CompanyRepo,
  person: unknown,
  handle: string,
  { employee = false } = {},
): string | null {
  if (typeof person === "string" && mayStartSops(repo, person, handle)) return null
  const who = `only the CEO or someone @${handle} reports to, directly or up the chain`
  if (!employee) return `${who}, may start @${handle}'s SOPs`
  const starters = sopStarters(repo, handle).map((starter) => `@${starter}`)
  const last = starters.pop()
  const names = last === undefined ? "" : ` (${starters.length === 0 ? last : `${starters.join(", ")} or ${last}`})`
  return (
    `you act here for @${person}, who may not start your SOPs: only the CEO or someone you report to, directly or up ` +
    `the chain, may${names}. Tell @${person}${last === undefined ? "" : " to ask one of them"}.`
  )
}

/** Refuses the start or the forms' read `startRefusal` refuses: 403 `not_allowed`, saying why. */
export function checkStarts(repo: CompanyRepo, person: unknown, handle: string, options: { employee?: boolean } = {}) {
  const refusal = startRefusal(repo, person, handle, options)
  if (refusal !== null) throw new HarnessError(403, "not_allowed", refusal)
}

/** The node that made Yian call `callId` of run `runId`: an agent's call is `<run>/<node>/<n>/<index>`, a TOOL node's
 *  `<run>/<node>`; null when `callId` isn't one of `runId`'s. */
export function callNode(runId: string, callId: string): string | null {
  if (!callId.startsWith(`${runId}/`)) return null
  const parts = callId.slice(runId.length + 1).split("/")
  const agents = parts.length >= 3 && parts.slice(-2).every((part) => /^\d+$/u.test(part))
  const node = (agents ? parts.slice(0, -2) : parts).join("/")
  return node === "" ? null : node
}

/** The lint codes whose messages a refused start tells as they are: the office's own, naming repo paths. */
const TOLD: ReadonlySet<string> = new Set([
  "flow.module_aliases", "flow.module_not_at_head", "flow.module_unsafe", "flow.aliases_unknown", "flow.uses_unread",
])

/** An SOP's flow, with what its start is judged by, each null when it can't be read: what its own steps call, and the
 *  flow files it runs, its own and those it fills among them. */
export interface SopFlow {
  readonly flow: ComposedFlow
  readonly wraps: readonly KnownWords[] | null
  readonly files: FlowFiles | null
}

/** The flow of SOP `sop` that `handle` lists in `repo`, the new thread's commit checked out at `pin`, loaded and
 *  linted there (`lintSop`), its modules' aliases checked against the company's at `head` too, whose rules judge the
 *  start. Refused 422 `unknown_sop` when they list none there, and 422 `lint_failed` when it doesn't pass the company's
 *  lint, naming the problems' codes (the log says why it didn't load, by its error's type). */
export async function sopAt(
  repo: CompanyRepo,
  pin: string,
  handle: string,
  sop: string,
  { head, log }: { head: CompanyRepo; log: (line: string) => void },
): Promise<SopFlow> {
  const entry = repo.people.get(handle)?.sops.find((listed) => sopName(listed) === sop)
  if (entry === undefined) throw new HarnessError(422, "unknown_sop", `@${handle} lists no SOP ${JSON.stringify(sop)}`)
  const issues = await lintSop(repo, handle, sop, { head })
  if (issues.length > 0) {
    const codes = [...new Set(issues.map((issue) => issue.code))].join(", ")
    // Only the office's own words about module aliases are told: other lint messages may quote a flow's load error.
    const told = issues.filter((issue) => TOLD.has(issue.code)).map((issue) => issue.message)
    const why = told.length > 0 ? `: ${told.join("; ")}` : "; lint says why"
    throw new HarnessError(422, "lint_failed", `the SOP ${sop} doesn't pass the company's lint (${codes})${why}`)
  }
  try {
    const flow = await loadConfined(pin, path.join(pin, personFlow(handle, entry.flow)))
    return { flow, wraps: ownStepCalls(flow, GROUPS), files: flowFiles(flow, pin, writtenFiles(flow, pin)) }
  } catch (error) {
    log(`the SOP ${sop}'s flow doesn't load (${errorName(error)})`)
    throw new HarnessError(422, "lint_failed", `the SOP ${sop}'s flow doesn't load; the company's lint says why`)
  }
}

/** The groups an SOP's or a chat's run may have, whose tools aren't known before it starts. */
export const GROUPS: RunGroups = Object.fromEntries(GROUP_NAMES.map((name) => [name, null]))

/**
 * Judges the start of SOP `sop`, by what its flow calls and runs (`SopFlow`), for a new thread that starts with
 * `inherited`, under the agent's and the company's rules at HEAD (`files`, with where those on flow files point at the
 * thread's commit) beside the copied session rules (`decideSopStart`): refused 422 `refused` with the gate's reason. The
 * employee's start (`employee`) asks its approver on the card of its call, which the gate held: it goes on only once
 * `card` (the card of the call, if any) was answered Yes by its addressee; a person's start asks nothing.
 */
export function judgeStart(
  sop: string,
  { wraps, files: ran }: SopFlow,
  inherited: Inherited,
  files: { rules: readonly Rule[]; errors: readonly RuleFileError[]; places: RuledPlaces },
  { employee, card }: { employee: boolean; card: QuestionRecord | undefined },
): void {
  const policy: CallPolicy = {
    mode: inherited.mode, rules: [...inherited.rules, ...files.rules], blocked: unloaded(files.errors),
    places: files.places,
  }
  const decided = decideSopStart({ sop, wraps, files: ran, employee }, policy)
  if (decided.verdict === "refuse") throw new HarnessError(422, "refused", decided.reason)
  if (decided.verdict === "run" || approved(card, sop)) return
  const why = decided.verdict === "ask" ? decided.reason : "it asks"
  throw new HarnessError(
    422,
    "refused",
    `Not started: starting ${sop} asks @${inherited.person} first (${why}), and they haven't said Yes to this call`,
  )
}

/** Judges SOP thread `session`'s queued start again as its turn comes, by what `policy` then reads: refused as a fresh
 *  start of its flow is (`sopAt`, `decideSopStart`). Its start was approved, so no ask rule asks, or refuses, again; a
 *  rules file that doesn't load refuses it whoever started it, as no card can ask now. */
export async function judgeQueued(
  session: SessionRecord,
  policy: () => Promise<CallPolicy>,
  { git, log }: { git: CompanyGit; log: (line: string) => void },
): Promise<void> {
  const sop = session.sop!.name
  const pin = await git.pin(session.repo_commit)
  const head = loadRepo(await git.pin(await git.readHead()))
  const { wraps, files } = await sopAt(loadRepo(pin), pin, session.person, sop, { head, log })
  const now = await policy()
  const rules = now.rules.filter((rule) => rule.effect !== "ask")
  // The employee's start is also its own call, which a deny rule may name.
  for (const employee of session.start_key === null ? [false] : [false, true]) {
    const decided = decideSopStart({ sop, wraps, files, employee }, { ...now, rules })
    if (decided.verdict === "refuse") throw new HarnessError(422, "refused", decided.reason)
  }
}

/** The name the model calls an SOP's start by: the `sop` group's `start`. */
const SOP_START_TOOL = "sop_start"

/** Whether `card`, the approval card of a call, holds that call as the start of SOP `sop` (a tool card of
 *  `sop_start` naming `sop`, offering no rule but `host sop start <sop>`) and was answered Yes (once, for the session,
 *  or always) by its addressee. */
function approved(card: QuestionRecord | undefined, sop: string): boolean {
  const held = card?.approval
  if (card === undefined || card.source !== "approval" || held == null) return false
  if (held.kind !== "tool" || held.tool !== SOP_START_TOOL || held.args.sop !== sop) return false
  if (!held.rules.every((rule) => rule === `host sop start ${sop}`)) return false
  if (card.status !== "answered" && card.status !== "consumed") return false
  if (card.answered_by !== card.addressee) return false
  const read = readAnswer(card).answer
  return read === "yes" || read === "session" || read === "always"
}
