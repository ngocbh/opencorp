/** The gate's policy for each tool call an agent's model makes: by its source, the session's mode, its `tool` rules
 *  and whether a rules file doesn't load; what a card for it holds, and what Auto's check's verdict on it decides. */
import { expect, test } from "bun:test"
import type { ToolSource } from "@ngocbh/yian/tools"
import {
  afterCheck, type CallDecision, cardDenied, chatRefusal, decideCall, decideCommand, decideSopStart, MAX_CHECK_BYTES, resent, type Resent,
  type ToolCall, toolCard,
} from "../../../src/runtime/permissions/gate.ts"
import type { KnownWords, RuledPlaces } from "../../../src/company/rules.ts"
import { type Mode, MODES, type Rule } from "../../../src/runtime/permissions/policy.ts"

const host = (group: string | null, tool: string): ToolSource => ({ kind: "host", group, tool })
const MCP: ToolSource = { kind: "mcp", server: "github", tool: "create_issue" }
const MODULE: ToolSource = { kind: "module", alias: "crm", ref: "./crm.ts", export: "quote" }
const MEMORY: ToolSource = { kind: "memory", input: "profile", tool: "append" }
const FLOW: ToolSource = { kind: "flow", flow: "drive_harness", library: null }
/** What a granted flow's own steps call, as the worker reads it from the flow. */
const CRM_QUOTE = ["module", "crm", "quote"]
const BILLING_SEND = ["module", "billing", "send"]
const CODEX_START = ["host", "codex", "start"]
const GITHUB_MERGE = ["mcp", "github", "merge"]
/** A step's bare `call: merge`, which may be any group's or server's tool; a flow a step calls, which the flow doesn't
 *  name; and a memory's tool one does. */
const BARE_MERGE = [["host", null, "merge"], ["mcp", null, "merge"], ["host", "merge"]]
const A_FLOW = [["flow", null], ["flow", null, null]]
const A_MEMORY_TOOL = [["memory", null, null]]

/** The file `FLOW` is written in, which its call runs. */
const DRIVE = "shared/flows/drive_harness.yaml"

/** A first call of `source`, by the name the model sees, with `args`; a flow's names what its own steps call
 *  (`wraps`), nothing by default, and the files it runs, `DRIVE` alone. */
const call = (
  source: ToolSource,
  args: Record<string, unknown> = { title: "Fix" },
  attempt = 1,
  wraps: ToolCall["wraps"] = source.kind === "flow" ? [] : undefined,
): ToolCall => ({
  tool: "the_tool",
  source,
  arguments: args,
  attempt,
  ...(wraps === undefined ? {} : { wraps }),
  ...(source.kind === "flow" ? { files: { own: [DRIVE], steps: [] } } : {}),
})
/** What the gate decides for a call of the granted flow `FLOW` whose steps call `wraps`. */
const flowCall = (wraps: ToolCall["wraps"], mode: Mode, rules: Rule[] = []) =>
  decideCall(call(FLOW, { goal: "x" }, 1, wraps), { mode, rules, blocked: null })
const rule = (effect: Rule["effect"], pattern: string): Rule => ({ effect, kind: "tool", pattern })
const decide = (source: ToolSource, mode: Mode, rules: Rule[] = [], blocked: string | null = null) =>
  decideCall(call(source), { mode, rules, blocked })

const run = (note: string | null = null): CallDecision => ({ verdict: "run", note })
const DONT = (reason: string): CallDecision => ({
  verdict: "refuse",
  reason: `Not run: this session doesn't ask (dontAsk mode): ${reason}.`,
})

test("the github tool reads the session's repository in every mode, and asks before it reads another one", () => {
  // Yian gives the tool no group while it is alone in its own.
  const read = (args: Record<string, unknown>, mode: Mode, rules: Rule[] = []) => {
    const [alone, grouped] = [host(null, "github"), host("github", "github")].map((source) =>
      decideCall(call(source, args), { mode, rules, blocked: null }))
    expect(grouped).toEqual(alone!)
    return alone!
  }
  for (const mode of MODES) {
    expect(read({ path: "issues/7" }, mode)).toEqual(run("read-only"))
    expect(read({ path: "issues/7", repository: null }, mode)).toEqual(run("read-only"))
  }
  const other = { path: "issues/7", repository: "acme/payroll" }
  const why = "it names a repository, which may not be this folder's"
  for (const mode of ["auto", "default", "ask"] as const) {
    // No rule is offered: one for the tool would cover every repository.
    expect(read(other, mode)).toEqual({ verdict: "ask", reason: why, rules: [] })
  }
  expect(read(other, "dontAsk")).toEqual(DONT(why))
  expect(read({ path: "issues" }, "auto", [rule("deny", "host github")]).verdict).toBe("refuse")
  expect(read(other, "auto", [rule("allow", "host github")])).toEqual(run("an allow rule"))
})

test("a change or a push on GitHub asks in every mode, even under an allow rule, and dontAsk refuses it", () => {
  const why = "it changes GitHub with the owner's account"
  const writes = [
    { method: "POST", path: "issues" }, { method: "post", path: "issues" }, { method: 7, path: "issues" },
    { push: { branch: "main" } }, { push: false }, { method: "GET", push: {} },
  ]
  for (const source of [host(null, "github"), host("github", "github")]) {
    for (const args of writes) {
      for (const rules of [[], [rule("allow", "host github")], [rule("allow", "host github github")]]) {
        for (const mode of ["auto", "default", "ask"] as const) {
          // Only in auto may the owner's own message stand for their Yes.
          const asked = mode === "auto" ? { unlessAsked: true as const } : {}
          expect(decideCall(call(source, args), { mode, rules, blocked: null })).toEqual({ verdict: "ask", reason: why, rules: [], ...asked })
        }
        expect(decideCall(call(source, args), { mode: "dontAsk", rules, blocked: null })).toEqual(DONT(why))
      }
    }
    expect(decideCall(call(source, { method: "GET", path: "issues" }), { mode: "auto", rules: [], blocked: null })).toEqual(run("read-only"))
    // An ask rule, or a rules file that doesn't load, asks whatever they said.
    for (const policy of [{ rules: [rule("ask", "host github")], blocked: null }, { rules: [], blocked: "rules.yaml doesn't load" }]) {
      expect(decideCall(call(source, writes[0]), { mode: "auto", ...policy })).not.toHaveProperty("unlessAsked")
    }
  }
})

test("host tools run in every mode, each with its note, but a harness session starts only after a card in ask mode", () => {
  const rows: [ToolSource, string | null][] = [
    [host("workspace", "read_file"), "read-only"],
    [host("workspace", "list"), "read-only"],
    [host("workspace", "search"), "read-only"],
    [host("workspace", "write_file"), "a file operation in the workspace"],
    [host("workspace", "edit_file"), "a file operation in the workspace"],
    [host("terminal", "read"), null],
    [host("terminal", "interrupt"), null],
    [host("terminal", "close"), null],
    [host("codex", "send"), null],
    [host("codex", "history"), null],
    [host("claude", "stop"), null],
    [host("company", "ask_question"), null],
    [host("toolbox", "send_mail"), null],
    [host(null, "propose_company"), null],
  ]
  for (const mode of MODES) {
    for (const [source, note] of rows) expect([source, decide(source, mode)]).toEqual([source, run(note)])
  }
  for (const harness of ["codex", "claude"]) {
    const start = host(harness, "start")
    for (const mode of ["auto", "default", "dontAsk"] as const) {
      expect(decide(start, mode)).toEqual(run("a harness session in its profile"))
    }
    expect(decide(start, "ask")).toEqual({ verdict: "ask", reason: "Ask mode", rules: [`host ${harness} start`] })
  }
})

test("memory and flow tools run in every mode; the calls a flow's agents make are gated on their own", () => {
  for (const mode of MODES) {
    expect(decide(MEMORY, mode)).toEqual(run())
    expect(decide(FLOW, mode)).toEqual(run())
  }
})

test("a granted flow whose steps call module tools runs with no card or check in auto, default and ask: granting it pre-approves them", () => {
  for (const mode of ["auto", "default", "ask"] as const) {
    expect(flowCall([CRM_QUOTE, BILLING_SEND], mode)).toEqual(run("a granted flow; it calls module crm quote, module billing send"))
  }
})

test("a deny rule on a module tool a granted flow calls refuses the flow in every mode, naming the rule and the tool", () => {
  const rules = [rule("deny", "module crm *"), rule("allow", "flow drive_harness"), rule("allow", "module *")]
  for (const mode of MODES) {
    expect(flowCall([BILLING_SEND, CRM_QUOTE], mode, rules)).toEqual({
      verdict: "refuse",
      reason: "Not run: a deny rule: module crm *, on module crm quote, which this flow calls.",
    })
  }
})

test("in dontAsk a granted flow runs only when an allow rule covers each module tool it calls", () => {
  expect(flowCall([CRM_QUOTE, BILLING_SEND], "dontAsk")).toEqual(DONT("no allow rule covers module crm quote, which this flow calls"))
  expect(flowCall([CRM_QUOTE, BILLING_SEND], "dontAsk", [rule("allow", "module crm *")])).toEqual(
    DONT("no allow rule covers module billing send, which this flow calls"),
  )
  // An allow rule on the flow itself doesn't cover what it calls.
  expect(flowCall([CRM_QUOTE], "dontAsk", [rule("allow", "flow drive_harness")])).toEqual(
    DONT("no allow rule covers module crm quote, which this flow calls"),
  )
  const both = [rule("allow", "module crm quote"), rule("allow", "module billing *")]
  expect(flowCall([CRM_QUOTE, BILLING_SEND], "dontAsk", both)).toEqual(
    run("a granted flow; it calls module crm quote, module billing send"),
  )
})

test("a granted flow whose steps call nothing runs in every mode, whatever the deny rules", () => {
  const rules = ["module *", "host *", "mcp *", "memory *", "flow other"].map((pattern) => rule("deny", pattern))
  for (const mode of MODES) expect(flowCall([], mode, rules)).toEqual(run())
})

test("a deny rule on a host tool or an MCP server's tool a granted flow's steps call refuses the flow in every mode", () => {
  const steps = [CRM_QUOTE, CODEX_START, GITHUB_MERGE]
  const cases = [
    ["host codex start", "host codex start"], ["host codex *", "host codex start"], ["host *", "host codex start"],
    ["mcp github merge", "mcp github merge"], ["mcp *", "mcp github merge"],
  ]
  for (const mode of MODES) {
    for (const [pattern, on] of cases) {
      expect(flowCall(steps, mode, [rule("allow", "*"), rule("deny", pattern!)])).toEqual({
        verdict: "refuse", reason: `Not run: a deny rule: ${pattern}, on ${on}, which this flow calls.`,
      })
    }
    // Rules on other tools leave it to run, its tools covered in dontAsk.
    const others = ["host codex stop", "host claude *", "mcp gitlab *", "flow other", "memory *"].map((p) => rule("deny", p))
    expect(flowCall(steps, mode, [rule("allow", "module *"), rule("allow", "mcp *"), ...others]).verdict).toBe("run")
  }
})

test("an ask rule on what a granted flow's steps call doesn't ask: granting the flow approved it", () => {
  for (const mode of ["auto", "default", "ask"] as const) {
    for (const pattern of ["host codex start", "mcp github *", "module crm quote"]) {
      expect(flowCall([CRM_QUOTE, CODEX_START, GITHUB_MERGE], mode, [rule("ask", pattern)])).toEqual(
        run("a granted flow; it calls module crm quote, host codex start, mcp github merge"),
      )
    }
  }
})

test("in dontAsk an allow rule must cover an MCP server's tool a flow's steps call, and a host tool needs none", () => {
  expect(flowCall([CODEX_START], "dontAsk")).toEqual(run("a granted flow; it calls host codex start"))
  expect(flowCall([CODEX_START, GITHUB_MERGE], "dontAsk")).toEqual(DONT("no allow rule covers mcp github merge, which this flow calls"))
  expect(flowCall([CODEX_START, GITHUB_MERGE], "dontAsk", [rule("allow", "mcp github *")]).verdict).toBe("run")
  // What the flow doesn't name in full is the office's own, a flow or a memory's tool, none of which needs one.
  for (const steps of [BARE_MERGE, A_FLOW, A_MEMORY_TOOL]) expect(flowCall(steps, "dontAsk").verdict).toBe("run")
})

test("a deny rule that could name what a step calls refuses the flow where the flow doesn't say which it is", () => {
  const bare = "merge, which this flow calls without its group"
  const cases: [(string | null)[][], string[], string, string[]][] = [
    [BARE_MERGE, ["host github merge", "mcp github merge", "mcp github *", "host *"], bare,
      ["host github close", "mcp github close", "module github merge", "flow merge", "memory *", "host github merge pr"]],
    [A_FLOW, ["flow deploy", "flow billing price", "flow billing *"], "a flow this flow calls",
      ["host *", "module *", "flow a b c"]],
    [A_MEMORY_TOOL, ["memory profile append", "memory profile *", "memory *"], "a memory's tool this flow calls",
      ["host *", "flow other", "memory profile"]],
  ]
  for (const mode of MODES) {
    for (const [steps, naming, what, others] of cases) {
      for (const pattern of naming) {
        expect(flowCall(steps, mode, [rule("allow", "*"), rule("deny", pattern)])).toEqual({
          verdict: "refuse", reason: `Not run: a deny rule: ${pattern}, which may name ${what}.`,
        })
      }
      for (const pattern of others) expect([pattern, flowCall(steps, mode, [rule("deny", pattern)]).verdict]).toEqual([pattern, "run"])
    }
    // A tool with no group is named by its name alone.
    expect(flowCall(BARE_MERGE, mode, [rule("deny", "host merge")])).toEqual({
      verdict: "refuse", reason: "Not run: a deny rule: host merge, on host merge, which this flow calls.",
    })
  }
})

test("a flow whose steps can't be read is taken as calling everything: any deny rule or dontAsk refuses it", () => {
  for (const wraps of [null, undefined]) {
    const unread = (mode: Mode, rules: Rule[] = []) =>
      decideCall(
        { tool: "the_tool", source: FLOW, arguments: {}, attempt: 1, files: { own: [DRIVE], steps: [] }, ...(wraps === null ? { wraps } : {}) },
        { mode, rules, blocked: null },
      )
    const why = "what this flow calls can't be read"
    for (const mode of ["auto", "default", "ask"] as const) {
      expect(unread(mode)).toEqual(run(`a granted flow; ${why}`))
      for (const pattern of ["module crm quote", "host codex start", "mcp github *", "memory notes append", "flow deploy"]) {
        expect(unread(mode, [rule("deny", pattern)])).toEqual({
          verdict: "refuse", reason: `Not run: a deny rule: ${pattern}, and ${why}.`,
        })
      }
      // A pattern no call's words match names nothing it could call.
      expect(unread(mode, [rule("deny", "modul crm quote")]).verdict).toBe("run")
    }
    expect(unread("dontAsk")).toEqual(DONT(why))
    expect(unread("dontAsk", [rule("allow", "module *")])).toEqual(DONT(why))
    expect(unread("dontAsk", [rule("allow", "module *"), rule("allow", "mcp *")])).toEqual(run(`a granted flow; ${why}`))
  }
})

test("an MCP or module tool goes to Auto's check in auto, asks in default and ask, and is refused in dontAsk", () => {
  for (const [source, words, what] of [
    [MCP, "mcp github create_issue", "an MCP tool"],
    [MODULE, "module crm quote", "a tool module's tool"],
  ] as const) {
    expect(decide(source, "auto")).toEqual({
      verdict: "check",
      input: { kind: "tool", command: `${words} {"title":"Fix"}`, profile: "none", cwd: "", host: "" },
      rules: [words],
    })
    const reason = `Default mode asks before ${what}`
    expect(decide(source, "default")).toEqual({ verdict: "ask", reason, rules: [words] })
    expect(decide(source, "ask")).toEqual({ verdict: "ask", reason: "Ask mode", rules: [words] })
    // dontAsk asks nothing: only an allow rule could let such a call run there.
    expect(decide(source, "dontAsk")).toEqual(DONT(`no allow rule covers ${what}`))
  }
})

test("deny rules refuse first, then ask rules ask with no rule to offer, then allow rules run, in every mode", () => {
  for (const mode of MODES) {
    for (const source of [MCP, MODULE, MEMORY, FLOW, host("company", "ask_question"), host("codex", "start")]) {
      const all = [rule("allow", "*"), rule("ask", "*"), rule("deny", "*")]
      expect(decide(source, mode, all)).toEqual({ verdict: "refuse", reason: "Not run: a deny rule: *." })
      const asked = decide(source, mode, [rule("allow", "*"), rule("ask", "*")])
      const ask: CallDecision = { verdict: "ask", reason: "an ask rule: *", rules: [] }
      expect(asked).toEqual(mode === "dontAsk" ? DONT("an ask rule: *") : ask)
      expect(decide(source, mode, [rule("allow", "*")])).toEqual(run("an allow rule"))
    }
  }
  // A rule names a call by its words; one that doesn't match leaves the call to its row.
  expect(decide(MCP, "default", [rule("allow", "mcp github *")])).toEqual(run("an allow rule"))
  expect(decide(MCP, "default", [rule("deny", "mcp gitlab *")]).verdict).toBe("ask")
  expect(decide(host("codex", "start"), "ask", [rule("allow", "host codex start")])).toEqual(run("an allow rule"))
  expect(decide(host("codex", "start"), "auto", [rule("deny", "host codex *")])).toEqual({
    verdict: "refuse",
    reason: "Not run: a deny rule: host codex *.",
  })
  // Rules on commands or typed lines never decide a tool call.
  const command: Rule = { effect: "deny", kind: "command", pattern: "*" }
  expect(decide(MCP, "default", [command, { ...command, kind: "input" }]).verdict).toBe("ask")
})

test("while a rules file doesn't load, every call but a read asks with no rule to offer, and deny rules still refuse", () => {
  const blocked = "rules.yaml doesn't load: isn't valid YAML"
  for (const mode of MODES) {
    const reads: ToolSource[] = [host("workspace", "read_file"), host("terminal", "read"), { ...MEMORY, tool: "read" }]
    for (const source of reads) {
      expect(decide(source, mode, [], blocked).verdict).toBe("run")
    }
    for (const source of [host("workspace", "write_file"), host("company", "ask_question"), MCP, MEMORY, FLOW]) {
      const asked = decide(source, mode, [rule("allow", "*")], blocked)
      expect(asked).toEqual(mode === "dontAsk" ? DONT(blocked) : { verdict: "ask", reason: blocked, rules: [] })
      expect(decide(source, mode, [rule("deny", "*")], blocked).verdict).toBe("refuse")
    }
  }
})

test("a tool whose name no rule can write asks in every mode, offering nothing, and dontAsk refuses it", () => {
  const spaced: ToolSource = { kind: "mcp", server: "github", tool: "create issue" }
  const why = "its name can't be written in a rule, so no rule covers it"
  for (const mode of MODES) {
    expect(decide(spaced, mode, [rule("allow", "*")])).toEqual(
      mode === "dontAsk" ? DONT(why) : { verdict: "ask", reason: why, rules: [] },
    )
  }
})

test("the terminal's run and type never run by their source: the command reader decides them, or they are refused", () => {
  const why = "Not run: the command reader couldn't read what this terminal call would act on."
  for (const mode of MODES) {
    for (const tool of ["run", "type"]) {
      expect(decide(host("terminal", tool), mode, [rule("allow", "*")])).toEqual({ verdict: "refuse", reason: why })
    }
  }
})

test("a call sent again after a stop or crash is decided as any other: its first try may never have been decided", () => {
  const again = (source: ToolSource, mode: Mode, rules: Rule[] = [], blocked: string | null = null) =>
    decideCall(call(source, {}, 2), { mode, rules, blocked })
  for (const mode of MODES) {
    const asked = again(MCP, mode, [rule("ask", "*")])
    const ask: CallDecision = { verdict: "ask", reason: "an ask rule: *", rules: [] }
    expect(asked).toEqual(mode === "dontAsk" ? DONT("an ask rule: *") : ask)
    expect(again(host("company", "ask_question"), mode, [rule("deny", "*")]).verdict).toBe("refuse")
    // While a rules file doesn't load, its deny rules aren't known: the call asks, or dontAsk refuses it.
    expect(again(MEMORY, mode, [], "rules.yaml doesn't load").verdict).toBe(mode === "dontAsk" ? "refuse" : "ask")
  }
})

/** What the office knows of a call sent again: nothing, or `known`. */
const knowing = (known: Partial<Resent> = {}): Resent => ({ released: false, no: null, ...known })

/** What the model reads after yian's words that a call sent again may have run: why it wasn't sent again. */
const UNSENT = (why: string) => `It wasn't sent again: ${why}`

test("a call sent again that would ask runs only when its first try was released; else it is refused", () => {
  const asked: CallDecision = { verdict: "ask", reason: "Ask mode", rules: [] }
  const check = decideCall(call(MCP), { mode: "auto", rules: [], blocked: null })
  const no = 'Not run: @ngocbh said no: "use staging"'
  for (const decision of [asked, check]) {
    expect(resent(decision, knowing())).toEqual({ verdict: "refuse", reason: UNSENT("it now needs approval.") })
    // The approver's No to an earlier call of its reply is why, where there is one.
    expect(resent(decision, knowing({ no }))).toEqual({ verdict: "refuse", reason: UNSENT('@ngocbh said no: "use staging".') })
    for (const each of [null, no]) {
      expect(resent(decision, knowing({ released: true, no: each }))).toEqual(run("released before a stop or crash cut it off"))
    }
  }
  // A run stands, whatever is known of it.
  for (const known of [{}, { released: true }, { no }]) {
    expect(resent(run("read-only"), knowing(known))).toEqual(run("read-only"))
  }
})

test("a refusal of a call sent again stands, saying why it wasn't sent again and never that it didn't run", () => {
  const flow: ToolSource = { kind: "flow", flow: "quote", library: null }
  const wraps = [CRM_QUOTE]
  const asking = "this session doesn't ask (dontAsk mode): "
  const cases: [CallDecision, string][] = [
    [decide(MCP, "auto", [rule("deny", "mcp github *")]), "a deny rule: mcp github *."],
    [decide(MCP, "dontAsk"), `${asking}no allow rule covers an MCP tool.`],
    [
      decideCall({ ...call(flow), wraps }, { mode: "auto", rules: [rule("deny", "module crm *")], blocked: null }),
      "a deny rule: module crm *, on module crm quote, which this flow calls.",
    ],
    [
      decideCall({ ...call(flow), wraps: null }, { mode: "dontAsk", rules: [], blocked: null }),
      `${asking}what this flow calls can't be read.`,
    ],
    [decide(host("terminal", "run"), "auto"), "the command reader couldn't read what this terminal call would act on."],
  ]
  for (const [decision, why] of cases) {
    expect(decision).toEqual({ verdict: "refuse", reason: `Not run: ${why}` })
    // Released or not, and whatever the approver said of the reply's other calls.
    for (const known of [{}, { released: true }, { no: "Not run: @ngocbh said no." }]) {
      expect(resent(decision, knowing(known))).toEqual({ verdict: "refuse", reason: UNSENT(why) })
    }
  }
  // A long reason is cut, so yian takes the text (4096 bytes at most).
  const long = resent({ verdict: "refuse", reason: `Not run: ${"\u{1F600}".repeat(4000)}.` }, knowing())
  const text = (long as { reason: string }).reason
  expect(text).toEndWith("\u{1F600}…")
  expect(Buffer.byteLength(text)).toBeLessThan(4096)
})

test("a held call whose arguments couldn't be read asks in every mode, offering nothing, and a deny rule refuses it", () => {
  const unread = { ...call(MCP), arguments: null }
  const why = "its arguments couldn't be read"
  for (const mode of MODES) {
    expect(decideCall(unread, { mode, rules: [rule("allow", "*")], blocked: null })).toEqual(
      mode === "dontAsk" ? DONT(why) : { verdict: "ask", reason: why, rules: [] },
    )
    expect(decideCall(unread, { mode, rules: [rule("deny", "*")], blocked: null }).verdict).toBe("refuse")
  }
  expect(toolCard(unread, { reason: why, rules: [] })).toMatchObject({ action: "the_tool", args: {} })
})

test("in auto, a call whose arguments are too long for Auto's check asks", () => {
  const long = decideCall(call(MCP, { body: "x".repeat(MAX_CHECK_BYTES) }), { mode: "auto", rules: [], blocked: null })
  expect(long).toEqual({
    verdict: "ask",
    reason: "its arguments are too long for Auto's check: read all of them before you say Yes",
    rules: ["mcp github create_issue"],
  })
  // A big integer the model sent is written out whole.
  const big = decideCall(call(MCP, { n: 2n ** 60n }), { mode: "auto", rules: [], blocked: null })
  expect(big.verdict === "check" && big.input.command).toBe('mcp github create_issue {"n":1152921504606846976}')
})

test("a tool card shows the call as the model made it, why it asks, and the exact words it may allow", () => {
  const card = toolCard(call(MCP, { title: "Fix", n: 3n }), { reason: "Ask mode", rules: ["mcp github create_issue"] })
  expect(card).toEqual({
    kind: "tool",
    tool: "the_tool",
    action: 'the_tool {"title":"Fix","n":3}',
    args: { title: "Fix", n: "3" },
    why: "",
    reason: "Ask mode",
    rules: ["mcp github create_issue"],
    partial: false,
    into: null,
    target: null,
    calls: [["mcp", "github", "create_issue"]],
    files: null,
  })
})

const DEPLOY = "shared/flows/deploy.yaml"
const OTHER = "shared/flows/other.yaml"
/** Where a rule on `DEPLOY` points when the run's commit has the file there. */
const AT_DEPLOY: RuledPlaces = new Map([[`flow ${DEPLOY}`, { own: DEPLOY, now: DEPLOY, kept: null }]])
/** Where it points when its path leads to `own` in the run's commit and to `now` at HEAD. */
const linked = (own: string, now: string): RuledPlaces => new Map([[`flow ${DEPLOY}`, { own, now, kept: null }]])
/** Calls of a flow by the files it runs (undefined: not known), and what a deny rule on `DEPLOY` whose place is in `places`
 *  says of each, or null when it lets it run. */
const FILE_CASES: [files: ToolCall["files"], places: RuledPlaces | undefined, why: string | null][] = [
  [{ own: [DEPLOY], steps: [] }, AT_DEPLOY, ""],
  // A filled flow, of the template or by it.
  [{ own: [OTHER, DEPLOY], steps: [] }, AT_DEPLOY, ""],
  [{ own: [OTHER], steps: [OTHER, DEPLOY] }, AT_DEPLOY, ", which this flow calls"],
  [{ own: [OTHER], steps: [OTHER] }, AT_DEPLOY, null],
  [{ own: [null], steps: [] }, AT_DEPLOY, ", which may name this flow, as its file isn't known"],
  [{ own: [OTHER], steps: [null] }, AT_DEPLOY, ", which may name a flow this flow calls"],
  [undefined, AT_DEPLOY, ", which may name this flow, as its file isn't known"],
  // The run's commit has no file of the rule's path: one that HEAD no longer has may be it.
  [
    { own: [OTHER], steps: [] }, new Map([[`flow ${DEPLOY}`, { own: null, now: null, kept: new Set([DEPLOY]) }]]),
    `, which may name ${OTHER}: that file was moved, removed or changed since this session's commit`,
  ],
  [{ own: [OTHER], steps: [] }, new Map([[`flow ${DEPLOY}`, { own: null, now: null, kept: new Set([DEPLOY, OTHER]) }]]), null],
  // The path is a link: to the same file all along, or to another at HEAD than in the run's commit, which has both.
  [{ own: [DRIVE], steps: [OTHER] }, linked(OTHER, OTHER), ` (${OTHER}), which this flow calls`],
  [{ own: [OTHER], steps: [] }, linked(OTHER, DRIVE), ` (${OTHER} at this session's commit)`],
  [{ own: [DRIVE], steps: [] }, linked(OTHER, DRIVE), ` (${DRIVE})`],
  // A link at HEAD alone, where the run's commit has a file.
  [{ own: [DEPLOY], steps: [] }, linked(DEPLOY, DRIVE), ""],
  // HEAD has none either, or where the rules point couldn't be read.
  [
    { own: [OTHER], steps: [] }, new Map(),
    ", which names no file in the company repo now, so it may mean any flow; change its path in the rules.yaml that holds it",
  ],
  [{ own: [OTHER], steps: [] }, undefined, ", which may name this flow, as its file isn't known"],
]

test("a deny rule on a flow's file refuses each call that runs it, or may, in every mode: the call, its card's Yes and a start", () => {
  const rules = [rule("allow", "*"), rule("deny", `flow ${DEPLOY}`)]
  for (const mode of MODES) {
    for (const [files, places, why] of FILE_CASES) {
      const policy = { mode, rules, blocked: null, ...(places && { places }) }
      const reason = `Not run: a deny rule: flow ${DEPLOY}${why}.`
      const made = { ...call(FLOW), files: files ?? null }
      expect([files, places, decideCall(made, policy)]).toEqual([
        files, places, why === null ? run("an allow rule") : { verdict: "refuse", reason },
      ])
      const card = JSON.parse(JSON.stringify(toolCard(made, { reason: "Ask mode", rules: [] })))
      expect(cardDenied(card, policy)).toBe(why === null ? null : reason)
      for (const employee of [true, false]) {
        const start = { sop: "review", wraps: [], files: files ?? null, employee }
        expect(decideSopStart(start, policy).verdict).toBe(why === null ? "run" : "refuse")
      }
    }
    // No other tool's call runs a flow's file, whatever the rule points to.
    for (const source of [MCP, MODULE, MEMORY, host("workspace", "read_file")]) {
      const policy = { mode, rules, blocked: null, places: new Map() }
      expect(decideCall(call(source), policy).verdict).toBe("run")
      expect(cardDenied(cardOf(source), policy)).toBeNull()
    }
  }
})

test("a step that calls a flow is named by no file rule, whatever else its words may be", () => {
  const policy = (pattern: string) => ({ mode: "auto" as const, rules: [rule("deny", pattern)], blocked: null, places: AT_DEPLOY })
  const made = { ...call(FLOW, {}, 1, A_FLOW), files: { own: [DRIVE], steps: [OTHER] } }
  expect(decideCall(made, policy(`flow ${DEPLOY}`))).toEqual(run())
  expect(decideCall(made, policy("flow deploy"))).toEqual({
    verdict: "refuse", reason: "Not run: a deny rule: flow deploy, which may name a flow this flow calls.",
  })
})

test("an ask rule on a flow's file asks for that flow alone, and an allow rule on one changes nothing", () => {
  const decided = (files: ToolCall["files"], rules: Rule[], mode: Mode = "auto", places = AT_DEPLOY) =>
    decideCall({ ...call(FLOW), files: files ?? null }, { mode, rules, blocked: null, places })
  const ask: CallDecision = { verdict: "ask", reason: `an ask rule: flow ${DEPLOY}`, rules: [] }
  const asks = [rule("ask", `flow ${DEPLOY}`)]
  expect(decided({ own: [DEPLOY], steps: [] }, asks)).toEqual(ask)
  expect(decided({ own: [OTHER, DEPLOY], steps: [] }, asks)).toEqual(ask)
  expect(decided({ own: [OTHER], steps: [] }, asks, "auto", new Map())).toEqual(ask)
  expect(decided({ own: [DEPLOY], steps: [] }, asks, "dontAsk")).toEqual(DONT(`an ask rule: flow ${DEPLOY}`))
  // Granting the flow approved what its steps call.
  expect(decided({ own: [OTHER], steps: [DEPLOY] }, asks)).toEqual(run())
  for (const mode of MODES) {
    const allows = [rule("allow", `flow ${DEPLOY}`), rule("ask", "flow drive_harness")]
    expect(decided({ own: [DEPLOY], steps: [] }, allows.slice(0, 1), mode)).toEqual(run())
    expect(decided({ own: [DEPLOY], steps: [] }, allows, mode).verdict).toBe(mode === "dontAsk" ? "refuse" : "ask")
  }
})

test("a flow's call whose file isn't known, as after a restart, asks when no deny rule may name it", () => {
  const { files: _, ...restored } = call(FLOW)
  const reason = "which flow file this is isn't known"
  for (const mode of MODES) {
    for (const rules of [[], [rule("allow", "flow *")], [rule("deny", "flow other")]]) {
      expect(decideCall(restored, { mode, rules, blocked: null, places: new Map() })).toEqual(
        mode === "dontAsk" ? DONT(reason) : { verdict: "ask", reason, rules: [] },
      )
    }
  }
})

/** The card `source`'s call is held on, a flow's steps calling `wraps`. */
const cardOf = (source: ToolSource, wraps?: ToolCall["wraps"]) =>
  toolCard({ ...call(source), ...(wraps === undefined ? {} : { wraps }) }, { reason: "Ask mode", rules: [] })

test("a Yes outranks no deny rule on the call its card holds, or on what a granted flow's steps call, in every mode", () => {
  const flow = { kind: "flow", flow: "priced", library: null } as const
  const cases: [ReturnType<typeof cardOf>, string, string][] = [
    [cardOf(MCP), "mcp github *", "mcp github *"],
    [cardOf(flow, []), "flow priced", "flow priced"],
    [cardOf(flow, [CODEX_START]), "host codex *", "host codex *, on host codex start, which this flow calls"],
    [cardOf(flow, BARE_MERGE), "mcp github merge", "mcp github merge, which may name merge, which this flow calls without its group"],
    // A flow whose steps couldn't be read counts as calling everything.
    [cardOf(flow, null), "host codex start", "host codex start, and what this flow calls can't be read"],
    // So does a card that holds no words at all.
    [{ ...cardOf(MCP), calls: [] }, "host codex start", "host codex start, and what this flow calls can't be read"],
    [{ ...cardOf(MCP), calls: null }, "host codex start", "host codex start, and what this flow calls can't be read"],
  ]
  for (const mode of MODES) {
    for (const [card, pattern, why] of cases) {
      const rules = [rule("allow", "*"), rule("deny", pattern)]
      expect(cardDenied(card, { mode, rules, blocked: null })).toBe(`Not run: a deny rule: ${why}.`)
      // As stored and read back.
      expect(cardDenied(JSON.parse(JSON.stringify(card)), { mode, rules, blocked: "rules.yaml doesn't load" })).not.toBeNull()
    }
  }
})

test("a Yes outranks no deny rule on a command or typed line, read as the gate reads it", () => {
  const card = (kind: "command" | "input", action: string, partial = false) =>
    ({ kind, tool: "terminal_run", action, reason: "Ask mode", partial })
  const deny = (kind: "command" | "input", pattern: string) => ({ effect: "deny" as const, kind, pattern })
  for (const mode of MODES) {
    const denied = (held: Parameters<typeof cardDenied>[0], by: ReturnType<typeof deny>) =>
      cardDenied(held, { mode, rules: [by], blocked: null })
    expect(denied(card("command", "cd a && rm -rf b"), deny("command", "rm *"))).toBe("Not run: a deny rule: rm *.")
    expect(denied(card("input", "rm b"), deny("input", "rm *"))).toBe("Not run: a deny rule: rm *.")
    // A finished line may run as a command wherever it goes; one typed without Enter doesn't yet.
    expect(denied(card("input", "rm b"), deny("command", "rm *"))).toBe("Not run: a deny rule: rm *.")
    expect(denied(card("input", "rm b", true), deny("command", "rm *"))).toBeNull()
    expect(denied(card("command", "ls"), deny("command", "rm *"))).toBeNull()
  }
})

test("a Yes stands against an ask rule and dontAsk, but not a rules file that doesn't load, unless the card says so", () => {
  const blocked = "rules.yaml doesn't load: isn't valid YAML"
  const module = cardOf({ kind: "module", alias: "crm", ref: "./crm.ts", export: "quote" })
  const flow = cardOf({ kind: "flow", flow: "priced", library: null }, [CRM_QUOTE])
  const command = { kind: "command" as const, tool: "terminal_run", action: "cat .env", reason: "Ask mode" }
  for (const mode of MODES) {
    for (const card of [module, flow, command]) {
      const rules = [rule("ask", "*"), { effect: "ask" as const, kind: "command" as const, pattern: "cat *" }, rule("deny", "host codex *")]
      expect(cardDenied(card, { mode, rules, blocked: null })).toBeNull()
      const why = `Not run: ${blocked}, so its deny rules can't be known. Another try asks again, saying so.`
      expect(cardDenied(card, { mode, rules, blocked })).toBe(why)
      expect(cardDenied({ ...card, reason: blocked }, { mode, rules, blocked })).toBeNull()
    }
  }
})

test("a tool card holds what the call acts on, as its tool's gate target says, a big integer as its digits", () => {
  const target = { run: "r1", call: "r1/agent/3/0", n: 2n ** 60n }
  const card = toolCard({ ...call(MCP), target }, { reason: "Ask mode", rules: [] })
  expect(card.target).toEqual({ run: "r1", call: "r1/agent/3/0", n: "1152921504606846976" })
  // The action is the call as the model made it, whatever the target says.
  expect(card.action).toBe('the_tool {"title":"Fix"}')
  expect(toolCard({ ...call(MCP), target: null }, { reason: "Ask mode", rules: [] }).target).toBeNull()
})

test("each verdict of Auto's check that names its run cites it: a run's note, an ask's card and a refusal", () => {
  const rules = ["mcp github create_issue"]
  const run1 = "0f8e2a7c-1111-4222-8333-944455556666"
  expect(afterCheck({ verdict: "run", reason: "harmless", run: run1 }, rules, "auto")).toEqual(
    run(`Auto's check: harmless (run ${run1})`),
  )
  expect(afterCheck({ verdict: "ask", reason: "posts data", run: run1 }, rules, "auto")).toEqual({
    verdict: "ask", reason: `Auto's check: posts data (run ${run1})`, rules,
  })
  expect(afterCheck({ verdict: "ask", reason: "it timed out", failed: true, run: run1 }, rules, "auto")).toEqual({
    verdict: "ask", reason: `Auto asks: its check couldn't judge this: it timed out (run ${run1})`, rules,
  })
  expect(afterCheck({ verdict: "ask", reason: "posts data", run: run1 }, rules, "dontAsk")).toEqual(
    DONT(`Auto's check: posts data (run ${run1})`),
  )
})

test("Auto's check's verdict runs the call with its reason, or asks, or is refused once the session doesn't ask", () => {
  const rules = ["mcp github create_issue"]
  expect(afterCheck({ verdict: "run", reason: "harmless" }, rules, "auto")).toEqual(run("Auto's check: harmless"))
  expect(afterCheck({ verdict: "ask", reason: "posts data" }, rules, "auto")).toEqual({
    verdict: "ask",
    reason: "Auto's check: posts data",
    rules,
  })
  expect(afterCheck({ verdict: "ask", reason: "it failed", failed: true }, rules, "auto")).toEqual({
    verdict: "ask",
    reason: "Auto asks: its check couldn't judge this: it failed",
    rules,
  })
  // A run that failed is no run.
  expect(afterCheck({ verdict: "run", reason: "x", failed: true }, rules, "auto").verdict).toBe("ask")
  const refused = afterCheck({ verdict: "ask", reason: "posts data" }, rules, "dontAsk")
  expect(refused).toEqual(DONT("Auto's check: posts data"))
  expect(afterCheck({ verdict: "run", reason: "harmless" }, rules, "dontAsk")).toEqual(run("Auto's check: harmless"))
})

const SOP_START = host("sop", "start")

test("an employee's SOP start is a host call named by its SOP: it runs, but asks in ask mode, as a harness's start does", () => {
  const start = (mode: Mode, rules: Rule[] = [], sop: unknown = "review") =>
    decideCall(call(SOP_START, { sop, inputs: {} }), { mode, rules, blocked: null })
  for (const mode of ["auto", "default", "dontAsk"] as const) expect(start(mode)).toEqual(run())
  expect(start("ask")).toEqual({ verdict: "ask", reason: "Ask mode", rules: ["host sop start review"] })
  for (const mode of MODES) {
    // A rule names one SOP's starts, or every SOP's.
    for (const pattern of ["host sop start review", "host sop start *", "host sop start", "host sop *"]) {
      expect(start(mode, [rule("deny", pattern)])).toEqual({ verdict: "refuse", reason: `Not run: a deny rule: ${pattern}.` })
      const ask: CallDecision = { verdict: "ask", reason: `an ask rule: ${pattern}`, rules: [] }
      expect(start(mode, [rule("ask", pattern)])).toEqual(mode === "dontAsk" ? DONT(`an ask rule: ${pattern}`) : ask)
    }
    // A rule on another SOP's starts leaves this one to its row.
    expect(start(mode, [rule("deny", "host sop start triage")])).toEqual(start(mode))
    expect(start(mode, [rule("allow", "host sop start review")])).toEqual(run("an allow rule"))
  }
  // A start whose SOP isn't one word names no SOP; a rule on every start still covers it, and the start refuses it.
  expect(start("auto", [rule("deny", "host sop start")], "two words").verdict).toBe("refuse")
})

/** What the start of SOP `review`, whose own steps call `wraps`, is judged to do in `mode` under `rules`: by its
 *  employee's call when `employee`. */
const judged = (mode: Mode, rules: Rule[] = [], { wraps = [] as ToolCall["wraps"], employee = true, blocked = null as string | null } = {}) =>
  decideSopStart({ sop: "review", wraps: wraps ?? null, files: { own: ["sops/review.yaml"], steps: [] }, employee }, { mode, rules, blocked })

test("a start is judged as granting its flow: a deny rule on what its steps call refuses it in every mode, by anyone", () => {
  for (const mode of MODES) {
    for (const employee of [true, false]) {
      expect(judged(mode, [rule("deny", "module crm *"), rule("allow", "*")], { wraps: [CRM_QUOTE], employee })).toEqual({
        verdict: "refuse",
        reason: "Not run: a deny rule: module crm *, on module crm quote, which this flow calls.",
      })
      for (const [pattern, steps, why] of [
        ["host codex start", [CODEX_START], "on host codex start, which this flow calls"],
        ["mcp github *", [GITHUB_MERGE], "on mcp github merge, which this flow calls"],
        ["mcp github merge", BARE_MERGE, "which may name merge, which this flow calls without its group"],
        ["flow deploy", A_FLOW, "which may name a flow this flow calls"],
        ["*", A_FLOW, "which may name a flow this flow calls"],
      ] as const) {
        expect(judged(mode, [rule("deny", pattern)], { wraps: steps, employee })).toEqual({
          verdict: "refuse", reason: `Not run: a deny rule: ${pattern}, ${why}.`,
        })
      }
      // Steps it can't read are taken as calling everything.
      for (const pattern of ["module *", "host codex start"]) {
        expect(judged(mode, [rule("deny", pattern)], { wraps: null, employee }).verdict).toBe("refuse")
      }
    }
  }
})

/** Why a chat whose own steps call `calls` is refused under `rules`, and how many times its calls were read. */
async function chatJudged(calls: KnownWords[] | null, rules: Rule[], blocked: string | null = null) {
  let reads = 0
  const refusal = await chatRefusal({ rules, blocked }, async () => {
    reads++
    return calls?.map((words, n) => ({ step: `chat/s${n}`, words })) ?? null
  })
  return { why: refusal?.why ?? null, fix: refusal?.fix ?? null, reads }
}

test("a chat is refused by a deny rule on a tool its flow calls itself, naming the rule, the step and the tool", async () => {
  for (const [pattern, calls, why] of [
    ["module crm *", [CODEX_START, CRM_QUOTE], "on module crm quote, which step chat/s1 of this chat's flow calls"],
    ["*", [CODEX_START], "on host codex start, which step chat/s0 of this chat's flow calls"],
    ["mcp github merge", BARE_MERGE, "which may name merge, which step chat/s1 of this chat's flow calls without its group"],
    ["memory notes write", A_MEMORY_TOOL, "which may name a memory's tool step chat/s0 of this chat's flow calls"],
    ["host codex start", null, "and what this chat's flow calls can't be read"],
  ] as const) {
    const said = await chatJudged(calls as KnownWords[] | null, [rule("allow", "*"), rule("deny", pattern)])
    expect(said).toEqual({ why: `a deny rule: ${pattern}, ${why}`, fix: "Change the rule", reads: 1 })
  }
})

test("a chat's flow is read only while a deny rule covers tools or a file doesn't load, and other rules never refuse it", async () => {
  const passes = (reads: number) => ({ why: null, fix: null, reads })
  const others = [rule("deny", "flow *"), rule("ask", "*"), rule("allow", "*"), { ...rule("deny", "*"), kind: "command" } as Rule]
  for (const calls of [[CODEX_START], null]) {
    expect(await chatJudged(calls, [])).toEqual(passes(0))
    expect(await chatJudged(calls, others)).toEqual(passes(0))
  }
  expect(await chatJudged([CODEX_START], [rule("deny", "module *")])).toEqual(passes(1))
  expect(await chatJudged([], [rule("deny", "*")])).toEqual(passes(1))
})

test("while a rules file doesn't load, a chat whose flow calls a tool itself, or can't be read, is refused by the file", async () => {
  const blocked = "rules.yaml doesn't load: not YAML"
  const unknown = `${blocked}, so its rules can't be weighed, and`
  expect(await chatJudged([], [], blocked)).toEqual({ why: null, fix: null, reads: 1 })
  expect(await chatJudged([CRM_QUOTE], [], blocked)).toEqual({
    why: `${unknown} step chat/s0 of this chat's flow calls module crm quote`, fix: "Fix that file", reads: 1,
  })
  expect(await chatJudged(null, [], blocked)).toEqual({
    why: `${unknown} what this chat's flow calls can't be read`, fix: "Fix that file", reads: 1,
  })
  // A deny rule that did load is named first.
  expect((await chatJudged([CRM_QUOTE], [rule("deny", "module *")], blocked)).fix).toBe("Change the rule")
})

test("in dontAsk a start goes on only when allow rules cover each module tool its steps call", () => {
  for (const employee of [true, false]) {
    expect(judged("dontAsk", [], { wraps: [CRM_QUOTE, BILLING_SEND], employee })).toEqual(
      DONT("no allow rule covers module crm quote, which this flow calls"),
    )
    const both = [rule("allow", "module crm quote"), rule("allow", "module billing *")]
    expect(judged("dontAsk", both, { wraps: [CRM_QUOTE, BILLING_SEND], employee })).toEqual(run())
    // An ask rule on a module it calls doesn't ask: starting it approves its steps.
    expect(judged("auto", [rule("ask", "module crm *")], { wraps: [CRM_QUOTE], employee })).toEqual(run())
  }
})

test("an employee's start is also its host call: a deny rule refuses it, an ask rule or ask mode asks; a person's start doesn't ask", () => {
  expect(judged("auto", [rule("deny", "host sop start review")])).toEqual({
    verdict: "refuse", reason: "Not run: a deny rule: host sop start review.",
  })
  expect(judged("auto", [rule("ask", "host sop start")])).toEqual({ verdict: "ask", reason: "an ask rule: host sop start", rules: [] })
  expect(judged("ask")).toEqual({ verdict: "ask", reason: "Ask mode", rules: ["host sop start review"] })
  expect(judged("dontAsk", [rule("ask", "host sop *")])).toEqual(DONT("an ask rule: host sop *"))
  const blocked = "rules.yaml doesn't load: isn't valid YAML"
  expect(judged("auto", [], { blocked })).toEqual({ verdict: "ask", reason: blocked, rules: [] })
  expect(judged("auto")).toEqual(run())
  // A person starts it as its approver: no rule on the host call is theirs, and nothing asks them.
  for (const mode of MODES) {
    expect(judged(mode, [rule("deny", "host sop *"), rule("ask", "host sop *")], { employee: false })).toEqual(run())
  }
  // While a rules file doesn't load, its deny rules can't be known, and a person's start has no card to ask on.
  for (const mode of MODES) {
    expect(judged(mode, [], { employee: false, blocked })).toEqual({
      verdict: "refuse",
      reason: `Not started: ${blocked}, so its rules can't be weighed; fix it first.`,
    })
  }
})

test("whatever asks while a rules file doesn't load, its card says so, so a Yes on it stands", () => {
  const blocked = "rules.yaml doesn't load: isn't valid YAML"
  const policy = { mode: "default" as const, rules: [rule("ask", "host workspace read_file")], blocked }
  const unnamed = call({ kind: "mcp", server: "a b", tool: "c" })
  const tools = [call(MCP), { ...call(MODULE), arguments: null }, call(host("workspace", "read_file")), unnamed]
  for (const each of tools) {
    const decision = decideCall(each, policy)
    if (decision.verdict !== "ask") throw new Error(`${each.source.kind} ${decision.verdict}`)
    expect(decision.reason).toBe(blocked)
    expect(cardDenied(toolCard(each, decision), policy)).toBeNull()
  }
  for (const text of ["ls", "cat ~/.ssh/id_rsa", `ls ${"a".repeat(200_000)}`]) {
    const plan = { action: { kind: "command" as const, text }, where: { profile: "ssh" as const, cwd: null, writable: [] } }
    expect(decideCommand(plan, policy)).toMatchObject({ verdict: "ask", reason: blocked })
  }
})
