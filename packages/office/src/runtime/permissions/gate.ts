/**
 * The gate's policy for each tool call an agent's model makes (yian's `beforeToolCall`): it runs, is refused, asks the
 * session's approver on a card, or, in `auto`, goes to Auto's check. It needs no office: the host binds the session's
 * mode, its rules and whether a rules file doesn't load, and acts on the decision.
 *
 * A call is named by its words (`toolWords`), which `tool` rules match: deny rules refuse first, in every mode; while
 * a rules file doesn't load, every call but a read asks, as a command does; then ask rules ask, then allow rules run;
 * then the call's row decides. Host tools run in every mode: the workspace's file tools are held to the workspace by
 * its sandbox, the company's and the toolbox's by their own checks, the harness instruments by the employee's
 * permission. Starting a Codex or Claude Code session asks, only in `ask` mode, and so does the `github` tool in each
 * mode when it names a repository, as it reads with the owner's account. A change or a push of that tool asks in each
 * mode whatever an allow rule says, its card saying what it acts on (`changesGithub`); in `auto`, not one the session's
 * person asked for in their own message, as Auto's check judges it, nor an everyday one in an SOP's thread, whose steps
 * decide it (`unlessAsked`). Memory tools run. A tool
 * module's or an MCP server's tool, which no reader can judge, goes to Auto's check in `auto`, asks in `default` and
 * `ask`, and is refused in `dontAsk` unless an allow rule covers it.
 *
 * A granted flow runs with no card or check: granting it approved what it does. The calls its agents' models make are
 * gated on their own, but its own steps' calls (a TOOL, `call`, `map` or `loop` node, in it and in the flows it calls)
 * never reach the gate, so what they call (`ToolCall.wraps`, read from the flow by the worker) is weighed here: a deny
 * rule on any tool or flow of them refuses the flow in every mode, and in `dontAsk` an allow rule must cover each tool
 * module's and MCP server's tool, as a model's call of one needs there; an ask rule on one doesn't ask, as granting the
 * flow approved it. Where the flow doesn't say which tool or flow a step calls, a deny rule that could name it refuses,
 * and one whose steps can't be read counts as calling everything; one that calls nothing runs in every mode. Rules name
 * a module by its `uses:` alias, which the company's lint keeps to one per module file. A CODE step that calls a module
 * in its own code isn't seen. A step that starts an SOP is also judged at that start, by the SOP it names.
 *
 * A deny rule on a flow's file (`flow shared/flows/deploy.yaml`) is weighed against the files the call runs
 * (`ToolCall.files`, read from the flow by the worker): the flow's, those that fill it, and those of the flows its steps
 * call. It refuses that file, whatever it is called by, and no other flow; where the file isn't known, or the rule names
 * none at HEAD, any flow may be the one it means. An ask rule on a file asks for the flow's own files alone. An allow
 * rule on one changes nothing: a granted flow that nothing refuses or asks for runs.
 *
 * A chat's own flow is weighed the same way before the chat starts and at each message, by deny rules on tools alone
 * (`chatRefusal`).
 *
 * The terminal's `run` and `type` are decided by the command reader instead (`decideCommand`), on what the
 * terminal's plan reads from its shells: the same mode, rules, reader and Auto's check its own gate used. A flow's own
 * step runs none: the terminal refuses a command or typed line the gate didn't decide.
 */
import type { ToolSource } from "@ngocbh/yian/tools"
import type { Approval } from "@opencorp/protocol"
import {
  fitsSomeCall, type FlowFiles, type KnownWords, ruledAt, ruledFlow, type RuledPlaces, type StepCall, toolRuleCouldMatch,
  toolRuleMatches, toolWords,
} from "../../company/rules.ts"
import { oneLine } from "../../util/lines.ts"
import {
  type Action, type CheckInput, checkInput, decide, dontAskRefusal, type Mode, type Rule, type Verdict, type Where,
} from "./policy.ts"

/** A model's tool call as the gate decides it: the name the model sees, where the tool comes from, the model's
 *  arguments (null when a restored hold recorded none), and 1, or more for a call sent again that a stop or crash cut
 *  off after it started, so it may have run (yian's count, never the model's). */
export interface ToolCall {
  readonly tool: string
  readonly source: ToolSource
  readonly arguments: Readonly<Record<string, unknown>> | null
  readonly attempt: number
  /** For a flow's call: the words of what its own steps call (`call:`, `map`, `loop`, in it and the flows it calls),
   *  as the worker read them from the flow; null or absent when they couldn't be read, which counts as calling
   *  everything. */
  readonly wraps?: readonly KnownWords[] | null
  /** For a flow's call: the flow files it runs, as the worker read them from the flow; null or absent when they couldn't
   *  be read, or after a restart, which counts as any file. */
  readonly files?: FlowFiles | null
  /** What the call acts on, as its tool's gate target says (yian's `GatedCall.target`), for its card; null or absent
   *  when it says nothing. It never decides the call. */
  readonly target?: Readonly<Record<string, unknown>> | null
}

/** What the gate decides by: the session's mode, its rules (the session's, the agent's and the company's; only `tool`
 *  rules decide a call), and why every call asks now (a rules file that doesn't load), or null. */
export interface CallPolicy {
  readonly mode: Mode
  readonly rules: readonly Rule[]
  readonly blocked: string | null
  /** Where the rules on flow files point for the session's runs (`ruledPlaces`); one it lacks may mean any file. */
  readonly places?: RuledPlaces
}

/** Run the call (`note` says why, for the run log), refuse it (the model reads `reason`), hold it on a card (`reason`
 *  says why; `rules` are what "don't ask again" may add; `unlessAsked`, that a person's own message asking for the call,
 *  or the SOP whose thread makes it, may stand for their Yes), or hold it for Auto's check on `input`. */
export type CallDecision =
  | { readonly verdict: "run"; readonly note: string | null }
  | { readonly verdict: "refuse"; readonly reason: string }
  | { readonly verdict: "ask"; readonly reason: string; readonly rules: readonly string[]; readonly unlessAsked?: true }
  | { readonly verdict: "check"; readonly input: CheckInput; readonly rules: readonly string[] }

/** The most UTF-8 bytes of a call Auto's check reads: its words and its arguments as JSON. A longer call asks. */
export const MAX_CHECK_BYTES = 8000

const READ_ONLY = "read-only"
const FILE_OP = "a file operation in the workspace"
const HARNESS = "a harness session in its profile"
const BY_RULE = "an allow rule"
const RELEASED = "released before a stop or crash cut it off"
const UNNAMED = "its name can't be written in a rule, so no rule covers it"
/** Why reading a repository the call names asks. Its card offers no rule: one for the tool would cover every
 *  repository. */
const NAMED_REPOSITORY = "it names a repository, which may not be this folder's"
const PUBLISHES = "it changes GitHub with the owner's account"
const UNREAD = "its arguments couldn't be read"
const UNKNOWN_FLOW = "which flow file this is isn't known"
const UNREAD_COMMAND = "Not run: the command reader couldn't read what this terminal call would act on."
/** Why a call sent again that may have run isn't sent again when it would ask: yian can't hold it for an answer. */
const NEEDS_APPROVAL = "it now needs approval."
/** The most characters of a refusal that `notSentAgain` quotes, so its text stays within what yian takes of a gate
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
  const asks = (why: string, rules: readonly string[] = []): CallDecision => {
    // Whatever asks while a rules file doesn't load, its card says that it doesn't (`cardDenied`).
    const reason = policy.blocked ?? why
    return policy.mode === "dontAsk"
      ? { verdict: "refuse", reason: dontAskRefusal(reason) }
      : { verdict: "ask", reason, rules }
  }
  const files = source.kind === "flow" ? (call.files ?? null) : undefined
  const words = toolWords(source, call.arguments)
  const denied = (words && deniedBy(words, policy)) ?? (files === undefined ? null : refusedFiles(files, policy))
  if (denied !== null) return denied
  if (words === null) return asks(UNNAMED)
  if (source.kind === "flow") {
    const wrapped = refusedWraps(call.wraps ?? null, policy)
    if (wrapped !== null) return wrapped
  }
  if (policy.blocked !== null && !isRead(words)) return asks(policy.blocked)
  // Nothing can judge a call whose arguments are unknown, nor offer a rule for it.
  if (call.arguments === null) return asks(UNREAD)
  if (files === null) return asks(UNKNOWN_FLOW)
  const own = policy.rules.filter((r) => r.kind === "tool" && toolRuleMatches(r.pattern, words))
  const asked = own.find((r) => r.effect === "ask") ?? (files && ruleOn("ask", files.own, policy)?.rule)
  if (asked) return asks(`an ask rule: ${asked.pattern}`)
  if (changesGithub(call)) {
    const asked = asks(PUBLISHES)
    return asked.verdict === "ask" && policy.mode === "auto" ? { ...asked, unlessAsked: true } : asked
  }
  if (own.some((r) => r.effect === "allow")) return { verdict: "run", note: BY_RULE }
  return row(call, words, policy.mode, asks)
}

/** Whether `source` is the office's `github` tool. Alone in its group and named as it, yian gives it no group. */
function isGithub(source: ToolSource): boolean {
  return source.kind === "host" && source.tool === "github" && (source.group === null || source.group === "github")
}

/** Whether `call` is a change or a push of the `github` tool, read from its arguments alone: anything but a plain read. */
export function changesGithub({ source, arguments: args }: Pick<ToolCall, "source" | "arguments">): boolean {
  return isGithub(source) && args !== null && githubWrites(args)
}

/** Whether a call of the `github` tool with `args` may change something. The tool itself runs none of these that nobody
 *  approved. */
export function githubWrites(args: Readonly<Record<string, unknown>>): boolean {
  const { method = null, push = null } = args
  return push !== null || (method !== null && method !== "GET")
}

/** The refusal of a call of `words` by a deny rule that names it, or null. */
function deniedBy(words: readonly (string | null)[], { rules }: CallPolicy): CallDecision | null {
  const denied = rules.find((r) => r.kind === "tool" && r.effect === "deny" && toolRuleMatches(r.pattern, words))
  return denied === undefined ? null : { verdict: "refuse", reason: `Not run: a deny rule: ${denied.pattern}.` }
}

/** The first rule of `effect` on a flow's file that names one of `files` (null: any file), or may name it, and where that
 *  file is in `files`; null when there is none. */
function ruleOn(
  effect: Rule["effect"],
  files: readonly (string | null)[] | null,
  { rules, places }: CallPolicy,
): { readonly rule: Rule; readonly at: number } | null {
  for (const rule of rules) {
    if (rule.effect !== effect || ruledFlow(rule) === null) continue
    const at = ruledAt(places?.get(rule.pattern), files ?? [null])
    if (at >= 0) return { rule, at }
  }
  return null
}

/** The refusal of a flow's call that runs the flow files `files` (null: they aren't known) by a deny rule on a file that
 *  names one of them, or may; null to go on. It says when the rule's own path is what has to change. */
function refusedFiles(files: FlowFiles | null, policy: CallPolicy): CallDecision | null {
  const all = files && [...files.own, ...files.steps]
  const denied = ruleOn("deny", all, policy)
  if (denied === null) return null
  const { pattern } = denied.rule
  const called = files !== null && denied.at >= files.own.length
  return { verdict: "refuse", reason: `Not run: a deny rule: ${pattern}${fileText(pattern, all?.[denied.at] ?? null, called, policy)}.` }
}

/** What a refusal by the rule `pattern` on a flow's file says of `file` (null: not known), the flow's own or, when
 *  `called`, one its steps call. */
function fileText(pattern: string, file: string | null, called: boolean, { places }: CallPolicy): string {
  const place = places?.get(pattern)
  if (place === undefined && places !== undefined) {
    return ", which names no file in the company repo now, so it may mean any flow; change its path in the rules.yaml that holds it"
  }
  if (place === undefined || file === null) {
    return called ? ", which may name a flow this flow calls" : ", which may name this flow, as its file isn't known"
  }
  if (file !== place.own && file !== place.now) {
    return `, which may name ${file}: that file was moved, removed or changed since this session's commit`
  }
  // The rule names it by a link, or by another spelling of its path.
  const real = pattern === `flow ${file}` ? "" : ` (${file}${file === place.now ? "" : " at this session's commit"})`
  return `${real}${called ? ", which this flow calls" : ""}`
}

/** Why `policy` refuses the call approval card `card` holds in spite of a Yes, in the gate's words, or null: by a deny
 *  rule, or while a rules file that the card doesn't say so of doesn't load, whose deny rules the Yes didn't know of.
 *  It reads the card alone, so one that outlived an office restart is weighed the same. */
export function cardDenied(card: Approval, policy: CallPolicy): string | null {
  // A host card holds no call, and no rule names a host.
  if (card.kind === "host") return null
  // In `default` mode only a deny rule refuses: everything else that would asks.
  const asking = { ...policy, mode: "default" as const }
  const { kind, action: text, partial = false } = card
  // None, as null: what the call does isn't known.
  const calls = card.calls?.length ? card.calls : null
  const [words = [], ...wraps] = calls ?? []
  // A flow's card that holds no files, such as an older one, may be any file's.
  const ran = calls === null || words[0] === "flow" ? refusedFiles(card.files ?? null, asking) : null
  const decision = kind === "tool"
    ? (deniedBy(words, asking) ?? ran ?? refusedWraps(calls && wraps, asking))
    : decideCommand({ action: { kind, text, partial }, where: { profile: "ssh", cwd: null, writable: [] } }, asking)
  if (decision?.verdict === "refuse") return decision.reason
  if (policy.blocked === null || card.reason.includes(policy.blocked)) return null
  return `Not run: ${policy.blocked}, so its deny rules can't be known. Another try asks again, saying so.`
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
    if (isGithub(source)) {
      const other = call.arguments?.repository
      return other === undefined || other === null ? { verdict: "run", note: READ_ONLY } : asks(NAMED_REPOSITORY)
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

const UNREAD_WRAPS = "what this flow calls can't be read"
/** The kinds of tool whose calls `dontAsk` refuses without an allow rule (`row`), by the first of their words. */
const NEEDS_ALLOW = ["module", "mcp"]

/** Where an employee's start of an SOP comes from, as a call: its `sop` group's `start`, whose arguments name the SOP. */
const SOP_START = { kind: "host", group: "sop", tool: "start" } as const

/**
 * What a start of SOP `sop`, whose own steps call `wraps` (null: everything) and which runs the flow files `files`, its
 * own among them (null: any), is judged to do under `policy`, the new thread's: as granting its flow is, since its
 * steps' calls run ungated (`refusedFiles`, `refusedWraps`). An `employee`'s start is also its host call,
 * `host sop start <sop>`, decided as `decideCall` decides it: a deny rule refuses it, and an ask rule, `ask` mode or a
 * rules file that doesn't load asks (`dontAsk` refuses). A person's start runs once its steps pass, as the person is the
 * approver whom it would ask; but while a rules file doesn't load it is refused, since that file's deny rules can't be
 * known and it has no card to ask on.
 */
export function decideSopStart(
  { sop, wraps, files, employee }: {
    sop: string
    wraps: readonly KnownWords[] | null
    files: FlowFiles | null
    employee: boolean
  },
  policy: CallPolicy,
): CallDecision {
  const wrapped = refusedFiles(files, policy) ?? refusedWraps(wraps, policy)
  if (wrapped !== null) return wrapped
  if (employee) return decideCall({ tool: "sop_start", source: SOP_START, arguments: { sop }, attempt: 1 }, policy)
  // A file's deny rules can't be known while it doesn't load, and a person's start has no card to ask on.
  if (policy.blocked !== null) {
    return { verdict: "refuse", reason: `Not started: ${policy.blocked}, so its rules can't be weighed; fix it first.` }
  }
  return { verdict: "run", note: null }
}

/** A granted flow's note when its steps call tools it names: granting the flow approved them. */
function wrapsNote(wraps: readonly KnownWords[] | null): string | null {
  if (wraps === null) return `a granted flow; ${UNREAD_WRAPS}`
  const named = wraps.filter((words) => !words.includes(null))
  return named.length === 0 ? null : `a granted flow; it calls ${named.map((words) => words.join(" ")).join(", ")}`
}

/** What a refusal says of `words`, which `caller` calls and a rule matches or, where a word isn't known, could. */
function wrapText(words: KnownWords, caller = "this flow"): string {
  if (!words.includes(null)) return `on ${words.join(" ")}, which ${caller} calls`
  const name = words.at(-1)
  if (name != null) return `which may name ${name}, which ${caller} calls without its group`
  return `which may name a ${words[0] === "flow" ? "flow" : "memory's tool"} ${caller} calls`
}

/** The first deny rule of `rules`, but for those on a flow's file (`refusedFiles`), that matches a call of `wraps`, or
 *  could where the flow doesn't say which it is, and where that call is in `wraps`; for calls that can't be read
 *  (null), one that some call could match, nowhere. Null when there is none. */
function denyOn(
  wraps: readonly KnownWords[] | null,
  rules: readonly Rule[],
): { readonly rule: Rule; readonly at: number | null } | null {
  const denies = rules.filter((r) => r.kind === "tool" && r.effect === "deny" && ruledFlow(r) === null)
  if (wraps === null) {
    const rule = denies.find((r) => fitsSomeCall(r.pattern.split(" ")))
    return rule === undefined ? null : { rule, at: null }
  }
  for (const [at, words] of wraps.entries()) {
    const rule = denies.find((r) => toolRuleCouldMatch(r.pattern, words))
    if (rule !== undefined) return { rule, at }
  }
  return null
}

/** Why a chat doesn't start or go on (`chatRefusal`), and what its person can do about the rules. */
export interface ChatRefusal {
  readonly why: string
  readonly fix: string
}

/**
 * Why the rules of `policy` refuse a chat on its own flow, or null to go on. Its steps' calls run ungated, so a deny
 * rule on a tool they call (`calls`; null: they can't be read) refuses it, as it refuses an SOP's start
 * (`refusedWraps`); the mode, allow and ask rules, and a deny rule on flows alone don't count: a chat's flow is made of
 * flows. While a rules file doesn't load its deny rules can't be known, so any tool its steps call refuses it. `calls`
 * is read only while such a rule stands or a file doesn't load.
 */
export async function chatRefusal(
  policy: Pick<CallPolicy, "rules" | "blocked">,
  calls: () => Promise<readonly StepCall[] | null>,
): Promise<ChatRefusal | null> {
  const rules = policy.rules.filter((r) => r.kind === "tool" && r.effect === "deny" && !r.pattern.startsWith("flow "))
  if (rules.length === 0 && policy.blocked === null) return null
  const own = await calls()
  const unread = "what this chat's flow calls can't be read"
  const by = ({ step }: StepCall) => `step ${step} of this chat's flow`
  const denied = denyOn(own?.map(({ words }) => words) ?? null, rules)
  if (denied !== null) {
    const call = denied.at === null ? null : own![denied.at]!
    const on = call === null ? `and ${unread}` : wrapText(call.words, by(call))
    return { why: `a deny rule: ${denied.rule.pattern}, ${on}`, fix: "Change the rule" }
  }
  if (policy.blocked === null || own?.length === 0) return null
  const what = own === null ? unread : `${by(own[0]!)} calls ${own[0]!.words.filter((word) => word !== null).join(" ")}`
  return { why: `${policy.blocked}, so its rules can't be weighed, and ${what}`, fix: "Fix that file" }
}

/**
 * The refusal of a call of a flow whose own steps call `wraps` (null: everything), or null to go on: a deny rule that
 * matches one, or could where the flow doesn't say which it is, refuses it in every mode, and in `dontAsk` an allow rule
 * must cover each tool module's and MCP server's tool (one on the flow itself covers none of them). One whose group the
 * flow doesn't say needs none: the office gives no run an MCP server's tools, so it is the office's own. Granting the
 * flow approved them otherwise: no card or check.
 */
function refusedWraps(wraps: readonly KnownWords[] | null, policy: CallPolicy): CallDecision | null {
  const denied = denyOn(wraps, policy.rules)
  if (denied !== null) {
    const on = denied.at === null ? `and ${UNREAD_WRAPS}` : wrapText(wraps![denied.at]!)
    return { verdict: "refuse", reason: `Not run: a deny rule: ${denied.rule.pattern}, ${on}.` }
  }
  const rules = policy.rules.filter((r) => r.kind === "tool")
  const allowed = (words: KnownWords) => rules.some((r) => r.effect === "allow" && toolRuleMatches(r.pattern, words))
  if (wraps === null) {
    const all = NEEDS_ALLOW.every((kind) => allowed([kind, null, null]))
    return policy.mode === "dontAsk" && !all ? { verdict: "refuse", reason: dontAskRefusal(UNREAD_WRAPS) } : null
  }
  if (policy.mode !== "dontAsk") return null
  const uncovered = wraps.find((words) => NEEDS_ALLOW.includes(words[0]!) && !words.includes(null) && !allowed(words))
  if (uncovered === undefined) return null
  return { verdict: "refuse", reason: dontAskRefusal(`no allow rule covers ${uncovered.join(" ")}, which this flow calls`) }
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
      return { verdict: "ask", reason: policy.blocked ?? decision.reason, rules: decision.rules }
    case "check":
      return { verdict: "check", input: checkInput(plan.action, where), rules: decision.rules }
  }
}

/** What the office knows of a call yian sent again: whether the run released it before (`released`), and the
 *  approver's No to an earlier call of its reply, which settles the reply's later calls that would ask (`no`, null
 *  when there is none). */
export interface Resent {
  readonly released: boolean
  readonly no: string | null
}

/** What `decision` becomes for a call yian sent again (`attempt` over 1): a stop or crash cut it off after it started,
 *  so it may have run, and yian can't hold it. A run or a refusal stands; one that would ask, or go to Auto's check,
 *  runs only when the run released the call before, else it is refused, saying why it isn't sent again
 *  (`notSentAgain`). */
export function resent(decision: CallDecision, { released, no }: Resent): CallDecision {
  if (decision.verdict === "run") return decision
  if (decision.verdict !== "refuse" && released) return { verdict: "run", note: RELEASED }
  const refusal = decision.verdict === "refuse" ? decision.reason : no
  return { verdict: "refuse", reason: notSentAgain(refusal ?? NEEDS_APPROVAL) }
}

/** What the model reads, after yian's words that the call's outcome is unknown, for a call sent again that isn't sent
 *  again because of `refusal`: the gate's text for a call it never let start, whose "Not run:" would be false here. */
function notSentAgain(refusal: string): string {
  const why = oneLine(refusal.replace(/^Not run: /u, ""), WHY_CHARS)
  return `It wasn't sent again: ${/[.…]$/u.test(why) ? why : `${why}.`}`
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
 *  nothing), why it asks, the rules "don't ask again" may add, and what a deny rule is weighed against when its answer
 *  comes (`cardDenied`). A big integer shows as its digits. */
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
    calls: call.source.kind === "flow" && call.wraps == null
      ? null
      : [toolWords(call.source, args) ?? [], ...(call.wraps ?? [])].map((words) => [...words]),
    files: call.files == null ? null : { own: [...call.files.own], steps: [...call.files.steps] },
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
