/**
 * The gate's policy for each tool call an agent's model makes (yian's `beforeToolCall`): it runs, is refused, asks the
 * session's approver on a card, or, in `auto`, goes to Auto's check. It needs no office: the host binds the session's
 * mode, its rules and whether a rules file doesn't load, and acts on the decision.
 *
 * A call is named by its words (`toolWords`), which `tool` rules match: deny rules refuse first, in every mode; while
 * a rules file doesn't load, every call but a read asks, as a command does; then ask rules ask, then allow rules run;
 * then the call's row decides. Host tools run in every mode: the workspace's file tools are held to the workspace by
 * its sandbox, the company's and the toolbox's by their own checks, the harness instruments by the employee's
 * permission. Only starting a Codex or Claude Code session asks, and only in `ask` mode. Memory tools run. A tool
 * module's or an MCP server's tool, which no reader can judge, goes to Auto's check in `auto`, asks in `default` and
 * `ask`, and is refused in `dontAsk` unless an allow rule covers it.
 *
 * A granted flow runs with no card or check: granting it approved what it does. The calls its agents' models make are
 * gated on their own, but its own steps' calls (a TOOL, `call`, `map` or `loop` node, in it and in the flows it calls)
 * never reach the gate, so the module tools they call (`ToolCall.wraps`, read from the flow by the worker) are weighed
 * here: a deny rule on one refuses the flow in every mode, and in `dontAsk` each must be covered by an allow rule; an
 * ask rule on one doesn't ask, as granting the flow approved it. A flow whose module tools can't be read counts as
 * calling every one; one that calls none runs in every mode. Rules name a module by its `uses:` alias, which the
 * company's lint keeps to one per module file. A CODE step that calls a module in its own code isn't seen.
 *
 * The terminal's `run` and `type` are decided by the command reader instead (`decideCommand`), on what the
 * terminal's plan reads from its shells: the same mode, rules, reader and Auto's check its own gate used.
 */
import type { ToolSource } from "@ngocbh/yian/tools"
import type { Approval } from "@opencorp/protocol"
import { toolRuleMatches, toolWords } from "../../company/rules.ts"
import { oneLine } from "../../util/lines.ts"
import {
  type Action, type CheckInput, checkInput, decide, dontAskRefusal, type Mode, type Rule, type Verdict, type Where,
} from "./policy.ts"

/** A model's tool call as the gate decides it: the name the model sees, where the tool comes from, the model's
 *  arguments (null when a restored hold recorded none), and 1, or more for a call sent again after a stop or crash
 *  (yian's count, never the model's). */
export interface ToolCall {
  readonly tool: string
  readonly source: ToolSource
  readonly arguments: Readonly<Record<string, unknown>> | null
  readonly attempt: number
  /** For a flow's call: the tool modules' tools its own steps call (`call:`, `map`, `loop`, in it and the flows it
   *  calls), as the worker read them from the flow; null or absent when they couldn't be read, which counts as every
   *  module tool. */
  readonly wraps?: readonly WrappedTool[] | null
  /** What the call acts on, as its tool's gate target says (yian's `GatedCall.target`), for its card; null or absent
   *  when it says nothing. It never decides the call. */
  readonly target?: Readonly<Record<string, unknown>> | null
}

/** A tool module's tool a flow calls itself: its `uses:` alias and its export, as `module <alias> <export>` names
 *  it. */
export interface WrappedTool {
  readonly alias: string
  readonly export: string
}

/** What the gate decides by: the session's mode, its rules (the session's, the agent's and the company's; only `tool`
 *  rules decide a call), and why every call asks now (a rules file that doesn't load), or null. */
export interface CallPolicy {
  readonly mode: Mode
  readonly rules: readonly Rule[]
  readonly blocked: string | null
}

/** Run the call (`note` says why, for the run log), refuse it (the model reads `reason`), hold it on a card (`reason`
 *  says why; `rules` are what "don't ask again" may add), or hold it for Auto's check on `input`. */
export type CallDecision =
  | { readonly verdict: "run"; readonly note: string | null }
  | { readonly verdict: "refuse"; readonly reason: string }
  | { readonly verdict: "ask"; readonly reason: string; readonly rules: readonly string[] }
  | { readonly verdict: "check"; readonly input: CheckInput; readonly rules: readonly string[] }

/** The most UTF-8 bytes of a call Auto's check reads: its words and its arguments as JSON. A longer call asks. */
export const MAX_CHECK_BYTES = 8000

const READ_ONLY = "read-only"
const FILE_OP = "a file operation in the workspace"
const HARNESS = "a harness session in its profile"
const BY_RULE = "an allow rule"
const RELEASED = "released before a stop or crash cut it off"
const UNNAMED = "its name can't be written in a rule, so no rule covers it"
const UNREAD = "its arguments couldn't be read"
const UNREAD_COMMAND = "Not run: the command reader couldn't read what this terminal call would act on."
/** What the model reads for a call sent again that would ask and is known never to have started (`Resent.unstarted`):
 *  a stop or crash cut it off before anyone approved it. */
export const CUT_OFF = "Not run: it was cut off before it was approved."
/** Why a call sent again that may have run isn't sent again when it would ask: yian can't hold it for an answer. */
const NEEDS_APPROVAL = "it now needs approval."
/** The most characters of a refusal that `mayHaveRun` quotes, so its text stays within what yian takes of a gate
 *  (4096 bytes). */
const WHY_CHARS = 500
const TOO_LONG = "its arguments are too long for Auto's check: read all of them before you say Yes"
/** The calls that only read, which ask nothing while a rules file doesn't load, by their words. */
const READS = new Set([
  "host workspace read_file", "host workspace list", "host workspace search", "host terminal read",
  "host codex history", "host claude history", "memory * read", "memory * list", "memory * search",
])

/** What the gate decides for `call` under `policy` (see the module's note). */
export function decideCall(call: ToolCall, policy: CallPolicy): CallDecision {
  const { source } = call
  // The command reader decides these on what the terminal would act on (`decideCommand`): never their source.
  if (source.kind === "host" && source.group === "terminal" && (source.tool === "run" || source.tool === "type")) {
    return { verdict: "refuse", reason: UNREAD_COMMAND }
  }
  const asks = (reason: string, rules: readonly string[] = []): CallDecision =>
    policy.mode === "dontAsk"
      ? { verdict: "refuse", reason: dontAskRefusal(reason) }
      : { verdict: "ask", reason, rules }
  const words = toolWords(source, call.arguments)
  if (words === null) return asks(UNNAMED)
  const own = policy.rules.filter((r) => r.kind === "tool" && toolRuleMatches(r.pattern, words))
  const denied = own.find((r) => r.effect === "deny")
  if (denied) return { verdict: "refuse", reason: `Not run: a deny rule: ${denied.pattern}.` }
  if (source.kind === "flow") {
    const wrapped = refusedWraps(call.wraps ?? null, policy)
    if (wrapped !== null) return wrapped
  }
  if (policy.blocked !== null && !isRead(words)) return asks(policy.blocked)
  // Nothing can judge a call whose arguments are unknown, nor offer a rule for it.
  if (call.arguments === null) return asks(UNREAD)
  const asked = own.find((r) => r.effect === "ask")
  if (asked) return asks(`an ask rule: ${asked.pattern}`)
  if (own.some((r) => r.effect === "allow")) return { verdict: "run", note: BY_RULE }
  return row(call, words, policy.mode, asks)
}

/** The call's row: what its source does in `mode` once no rule decided it. */
function row(
  call: ToolCall,
  words: readonly string[],
  mode: Mode,
  asks: (reason: string, rules?: readonly string[]) => CallDecision,
): CallDecision {
  const { source } = call
  const exact = [words.join(" ")]
  if (source.kind === "host") {
    if (source.group === "workspace") {
      return { verdict: "run", note: ["read_file", "list", "search"].includes(source.tool) ? READ_ONLY : FILE_OP }
    }
    if ((source.group === "codex" || source.group === "claude") && source.tool === "start") {
      return mode === "ask" ? asks("Ask mode", exact) : { verdict: "run", note: HARNESS }
    }
    if (source.group === SOP_START.group && source.tool === SOP_START.tool) {
      return mode === "ask" ? asks("Ask mode", exact) : { verdict: "run", note: null }
    }
    return { verdict: "run", note: null }
  }
  if (source.kind === "memory") return { verdict: "run", note: null }
  if (source.kind === "flow") return { verdict: "run", note: wrapsNote(call.wraps ?? null) }
  const what = source.kind === "mcp" ? "an MCP tool" : "a tool module's tool"
  if (mode === "ask") return asks("Ask mode", exact)
  // dontAsk asks nothing, and no check judges there: only an allow rule lets such a call run.
  if (mode === "dontAsk") return asks(`no allow rule covers ${what}`, exact)
  if (mode !== "auto") return asks(`Default mode asks before ${what}`, exact)
  const command = `${exact[0]} ${jsonText(call.arguments)}`
  if (new TextEncoder().encode(command).length > MAX_CHECK_BYTES) return asks(TOO_LONG, exact)
  return { verdict: "check", input: { kind: "tool", command, profile: "none", cwd: "", host: "" }, rules: exact }
}

const UNREAD_WRAPS = "the module tools this flow calls can't be read"

/** Where an employee's start of an SOP comes from, as a call: its `sop` group's `start`, whose arguments name the SOP. */
const SOP_START = { kind: "host", group: "sop", tool: "start" } as const

/**
 * What a start of SOP `sop`, whose own steps call module tools `wraps` (null: every module tool), is judged to do
 * under `policy`, the new thread's: as granting its flow is, since its steps' calls run ungated. A deny rule on a
 * module tool it calls refuses it in every mode, and in `dontAsk` each must be covered by an allow rule. An
 * `employee`'s start is also its host call, `host sop start <sop>`, decided as `decideCall` decides it: a deny rule
 * refuses it, and an ask rule, `ask` mode or a rules file that doesn't load asks (`dontAsk` refuses). A person's start
 * runs once its modules pass, as the person is the approver whom it would ask; but while a rules file doesn't load it
 * is refused, since that file's deny rules can't be known and it has no card to ask on.
 */
export function decideSopStart(
  { sop, wraps, employee }: { sop: string; wraps: readonly WrappedTool[] | null; employee: boolean },
  policy: CallPolicy,
): CallDecision {
  const wrapped = refusedWraps(wraps, policy)
  if (wrapped !== null) return wrapped
  if (employee) return decideCall({ tool: "sop_start", source: SOP_START, arguments: { sop }, attempt: 1 }, policy)
  // A file's deny rules can't be known while it doesn't load, and a person's start has no card to ask on.
  if (policy.blocked !== null) {
    return { verdict: "refuse", reason: `Not started: ${policy.blocked}, so its rules can't be weighed; fix it first.` }
  }
  return { verdict: "run", note: null }
}

/** A granted flow's note when it calls module tools: granting the flow approved them. */
function wrapsNote(wraps: readonly WrappedTool[] | null): string | null {
  if (wraps === null) return `a granted flow; ${UNREAD_WRAPS}`
  if (wraps.length === 0) return null
  return `a granted flow; it calls ${wraps.map((tool) => wrappedWords(tool).join(" ")).join(", ")}`
}

/** `tool`'s words, as a rule names a model's call of it. */
function wrappedWords(tool: WrappedTool): string[] {
  return ["module", tool.alias, tool.export]
}

/**
 * The refusal of a call of a flow whose own steps call module tools `wraps` (null: every module tool), or null to go
 * on: a deny rule on one of them refuses it in every mode, and in `dontAsk` each must be covered by an allow rule
 * (an allow rule on the flow itself covers none of them). Granting the flow approved them otherwise: no card or check.
 */
function refusedWraps(wraps: readonly WrappedTool[] | null, policy: CallPolicy): CallDecision | null {
  const tools = policy.rules.filter((r) => r.kind === "tool")
  if (wraps === null) {
    // Every module tool: a rule that could name one, or cover them all.
    const denied = tools.find((r) => r.effect === "deny" && (/^module\s/u.test(r.pattern.trim()) || r.pattern.trim() === "*"))
    if (denied) return { verdict: "refuse", reason: `Not run: a deny rule: ${denied.pattern}, and ${UNREAD_WRAPS}.` }
    const all = tools.some((r) => r.effect === "allow" && ["module *", "*"].includes(r.pattern.trim()))
    return policy.mode === "dontAsk" && !all ? { verdict: "refuse", reason: dontAskRefusal(UNREAD_WRAPS) } : null
  }
  for (const tool of wraps) {
    const denied = tools.find((r) => r.effect === "deny" && toolRuleMatches(r.pattern, wrappedWords(tool)))
    if (denied) {
      const named = wrappedWords(tool).join(" ")
      return { verdict: "refuse", reason: `Not run: a deny rule: ${denied.pattern}, on ${named}, which this flow calls.` }
    }
  }
  if (policy.mode !== "dontAsk") return null
  const uncovered = wraps.find((tool) =>
    !tools.some((r) => r.effect === "allow" && toolRuleMatches(r.pattern, wrappedWords(tool))))
  if (uncovered === undefined) return null
  return { verdict: "refuse", reason: dontAskRefusal(`no allow rule covers ${wrappedWords(uncovered).join(" ")}, which this flow calls`) }
}

/** What the gate decides for a terminal command or typed line (`action`, run `where`), by the command reader
 *  (`decide`), as the terminal's own gate did: while a rules file doesn't load, the action is one never automated. A
 *  run notes what allows it; a refusal reads `Not run: <why>.`; one Auto's check judges is told the action and where
 *  it runs. */
export function decideCommand(plan: { action: Action; where: Where }, policy: CallPolicy): CallDecision {
  const { where } = plan
  const action = policy.blocked === null || plan.action.never !== undefined
    ? plan.action
    : { ...plan.action, never: policy.blocked }
  const decision = decide(action, policy.mode, policy.rules, where)
  switch (decision.verdict) {
    case "allow":
      return { verdict: "run", note: decision.by }
    case "deny":
      return { verdict: "refuse", reason: `Not run: ${decision.reason}.` }
    case "ask":
      return { verdict: "ask", reason: decision.reason, rules: decision.rules }
    case "check":
      return { verdict: "check", input: checkInput(plan.action, where), rules: decision.rules }
  }
}

/** What the office knows of a call yian sent again: whether the run released it before (`released`), whether it is
 *  certain that it never started (`unstarted`), and the approver's No to an earlier call of its reply, which settles
 *  the reply's later calls that would ask (`no`, null when there is none). */
export interface Resent {
  readonly released: boolean
  readonly unstarted: boolean
  readonly no: string | null
}

/** What `decision` becomes for a call yian sent again after a stop or crash (`attempt` over 1), which yian can't hold
 *  since it may have run: a run or a refusal stands; one that would ask, or go to Auto's check, runs only when the
 *  run released the call before, else it is refused. A refusal says that the call may have run (`mayHaveRun`), unless
 *  it is certain that it never started. */
export function resent(decision: CallDecision, { released, unstarted, no }: Resent): CallDecision {
  if (decision.verdict === "run") return decision
  if (decision.verdict !== "refuse" && released) return { verdict: "run", note: RELEASED }
  const refusal = decision.verdict === "refuse" ? decision.reason : no
  return { verdict: "refuse", reason: unstarted ? (refusal ?? CUT_OFF) : mayHaveRun(refusal ?? NEEDS_APPROVAL) }
}

/** What the model reads for a call sent again that may have run and isn't sent again because of `refusal`, the gate's
 *  text for a call it never let start, whose "Not run:" would be false here. */
function mayHaveRun(refusal: string): string {
  const why = oneLine(refusal.replace(/^Not run: /u, ""), WHY_CHARS)
  const ended = /[.…]$/u.test(why) ? why : `${why}.`
  return `This call was cut off and may have run; it wasn't sent again: ${ended} Check what it did before you make it again.`
}

/** What Auto's check's `verdict` decides for a call it held, with `rules` for its card, in `mode` now: a run runs,
 *  noting the check's reason; anything else asks, or is refused once the session doesn't ask. Each cites the run
 *  whose log holds the verdict (`(run <id>)`), when it names one. */
export function afterCheck(verdict: Verdict, rules: readonly string[], mode: Mode): CallDecision {
  const run = verdict.run === undefined ? "" : ` (run ${verdict.run})`
  if (verdict.verdict === "run" && !verdict.failed) return { verdict: "run", note: `Auto's check: ${verdict.reason}${run}` }
  const reason = verdict.failed
    ? `Auto asks: its check couldn't judge this: ${verdict.reason}${run}`
    : `Auto's check: ${verdict.reason}${run}`
  return mode === "dontAsk" ? { verdict: "refuse", reason: dontAskRefusal(reason) } : { verdict: "ask", reason, rules }
}

/** The approval card a call is held on: the call as the model made it (its name and its arguments as JSON, or its
 *  name alone when they couldn't be read), what it acts on as its tool's gate target says (null when it says
 *  nothing), why it asks, and the rules "don't ask again" may add. A big integer shows as its digits. */
export function toolCard(call: ToolCall, asked: { reason: string; rules: readonly string[] }): Approval {
  const args = call.arguments
  const target = call.target ?? null
  return {
    kind: "tool",
    tool: call.tool,
    action: args === null ? call.tool : `${call.tool} ${jsonText(args)}`,
    args: args === null ? {} : (JSON.parse(jsonText(args, true)) as Record<string, unknown>),
    why: "",
    reason: asked.reason,
    rules: [...asked.rules],
    partial: false,
    into: null,
    target: target === null ? null : (JSON.parse(jsonText(target, true)) as Record<string, unknown>),
  }
}

/** Whether a call of `words` only reads (`READS`, where `*` stands for any one word). */
function isRead(words: readonly string[]): boolean {
  return [...READS].some((read) => {
    const want = read.split(" ")
    return want.length === words.length && want.every((word, i) => word === "*" || word === words[i])
  })
}

/** `value` as JSON, a big integer as its digits: bare, or as a string when `quoted`. */
function jsonText(value: unknown, quoted = false): string {
  const marks = new Map<string, string>()
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v !== "bigint") return v
    if (quoted) return v.toString()
    const mark = `\u0000bigint${marks.size}\u0000`
    marks.set(mark, v.toString())
    return mark
  })
  let out = text ?? "null"
  for (const [mark, digits] of marks) out = out.replace(JSON.stringify(mark), digits)
  return out
}
