/** The rules files in the company repo: each agent's `people/<handle>/rules.yaml` and the company's `rules.yaml`,
 *  read at HEAD with their source; the office commits an agent's and never the company's. */
import fs from "node:fs"
import path from "node:path"
import { expect, setDefaultTimeout, test } from "bun:test"
import { stringify } from "yaml"
import { CompanyGit, type LockedGit } from "../../src/company/git.ts"
import { lint } from "../../src/company/lint.ts"
import { loadRepo } from "../../src/company/loader.ts"
import {
  addRules, COMPANY_RULES, MAX_RULES_BYTES, readRules, removeRule, ruledAt, ruledFlow, ruledPlaces, RulesRefused, rulesPath,
  toolRuleCouldMatch, toolRuleMatches, toolWords,
} from "../../src/company/rules.ts"
import { tempDir } from "../helpers.ts"
import { git, makeCompany, person } from "./helpers.ts"

setDefaultTimeout(30_000)

const AT = "2026-11-20T10:00:00.000Z"
const MINH = rulesPath("minh")

/** A company with `files` on top of the base ones, and a `CompanyGit` on it. */
function setup(files: Record<string, unknown> = {}) {
  const dir = tempDir()
  const root = makeCompany(files, dir)
  return { root, g: new CompanyGit(root, path.join(dir, "worktrees")) }
}

/** A rules file's YAML holding `rules`. */
const file = (...rules: Record<string, unknown>[]) => stringify({ rules })
const subject = (root: string) => git(root, "log", "-1", "--format=%s")
const body = (root: string) => git(root, "log", "-1", "--format=%b")
const count = (root: string) => Number(git(root, "rev-list", "--count", "HEAD"))
/** `rel` as HEAD holds it. */
const atHead = (root: string, rel: string) => git(root, "show", `HEAD:${rel}`)
const allow = (pattern: string) => ({ effect: "allow", kind: "command", pattern }) as const

test("a person's rules file and the company's read as rules with their source, and a missing one as none", async () => {
  const { g } = setup({
    [COMPANY_RULES]: file({ effect: "deny", kind: "command", pattern: "rm -rf *" }),
    [MINH]: file(
      { effect: "allow", kind: "command", pattern: "git status *", by: "ngocbh", at: AT },
      // A hand-written time may leave out the milliseconds.
      { effect: "ask", kind: "input", pattern: "y", at: "2026-11-20T10:00:00Z" },
    ),
  })
  expect(await readRules(g, "minh")).toEqual({
    rules: [
      { effect: "allow", kind: "command", pattern: "git status *", source: "agent", by: "ngocbh", at: AT, note: null },
      { effect: "ask", kind: "input", pattern: "y", source: "agent", by: null, at: AT, note: null },
      { effect: "deny", kind: "command", pattern: "rm -rf *", source: "company", by: null, at: null, note: null },
    ],
    errors: [],
  })
  // The CEO has no rules file: only the company's rules apply.
  expect(await readRules(g, "ngocbh")).toEqual({
    rules: [{ effect: "deny", kind: "command", pattern: "rm -rf *", source: "company", by: null, at: null, note: null }],
    errors: [],
  })
})

test("a missing rules file reads as no rules and no error", async () => {
  const { g } = setup()
  expect(await readRules(g, "minh")).toEqual({ rules: [], errors: [] })
  // An empty file, or one with only comments or an empty list, holds no rules either.
  const { g: empty } = setup({ [COMPANY_RULES]: "# none yet\n", [MINH]: "rules:\n" })
  expect(await readRules(empty, "minh")).toEqual({ rules: [], errors: [] })
})

test("adding rules commits the agent's file with who added them", async () => {
  const { root, g } = setup()
  const before = count(root)
  await addRules(g, "minh", [allow("git status *")], "ngocbh")
  expect(count(root)).toBe(before + 1)
  expect(subject(root)).toBe('Rules: allow "git status *" for @minh (from @ngocbh\'s approval)')
  expect(body(root)).toBe("Actor: @ngocbh")
  expect(atHead(root, MINH)).toStartWith("# @minh's rules")
  const [saved] = (await readRules(g, "minh")).rules
  expect(saved).toMatchObject({ ...allow("git status *"), source: "agent", by: "ngocbh" })
  expect(saved!.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  // A rule the file has is not added again; a new one joins it, with the ones before kept.
  await addRules(g, "minh", [allow("git status *")], "ngocbh")
  expect(count(root)).toBe(before + 1)
  await addRules(g, "minh", [allow("git status *"), allow("make *"), allow("ls *")], "ngocbh")
  expect(subject(root)).toBe('Rules: allow "make *", "ls *" for @minh (from @ngocbh\'s approval)')
  expect((await readRules(g, "minh")).rules.map((r) => r.pattern)).toEqual(["git status *", "make *", "ls *"])
  expect(git(root, "status", "--porcelain")).toBe("")
})

test("tool rules read from either file, and adding one commits it as a tool rule", async () => {
  const { root, g } = setup({
    [COMPANY_RULES]: file({ effect: "deny", kind: "tool", pattern: "mcp github delete_repo" }),
    [MINH]: file({ effect: "ask", kind: "tool", pattern: "module crm *" }),
  })
  const read = { by: null, at: null, note: null }
  expect((await readRules(g, "minh")).rules).toEqual([
    { effect: "ask", kind: "tool", pattern: "module crm *", source: "agent", ...read },
    { effect: "deny", kind: "tool", pattern: "mcp github delete_repo", source: "company", ...read },
  ])
  await addRules(g, "minh", [{ effect: "allow", kind: "tool", pattern: "host codex start" }], "ngocbh")
  expect(subject(root)).toBe('Rules: allow tool "host codex start" for @minh (from @ngocbh\'s approval)')
  expect(atHead(root, MINH)).toContain("tool calls")
  expect((await readRules(g, "minh")).rules.map((r) => [r.kind, r.pattern])).toEqual([
    ["tool", "module crm *"],
    ["tool", "host codex start"],
    ["tool", "mcp github delete_repo"],
  ])
})

test("a tool call's words for rules are its source's kind, then the names its source gives it", () => {
  expect(toolWords({ kind: "host", group: "codex", tool: "start" })).toEqual(["host", "codex", "start"])
  expect(toolWords({ kind: "host", group: null, tool: "propose_company" })).toEqual(["host", "propose_company"])
  // A host tool named as its group has the same words whether it is its group's lone tool, which the model sees
  // top-level, or one of several.
  expect(toolWords({ kind: "host", group: "lookup", tool: "lookup" })).toEqual(["host", "lookup"])
  expect(toolWords({ kind: "host", group: null, tool: "lookup" })).toEqual(["host", "lookup"])
  expect(toolWords({ kind: "mcp", server: "github", tool: "create_issue" })).toEqual(["mcp", "github", "create_issue"])
  // A module's tool goes by its alias and export; the ref the alias names is the flow's own.
  const quote = { kind: "module", alias: "crm", ref: "./crm.ts", export: "quote" } as const
  expect(toolWords(quote)).toEqual(["module", "crm", "quote"])
  expect(toolWords({ kind: "memory", input: "profile", tool: "read" })).toEqual(["memory", "profile", "read"])
  expect(toolWords({ kind: "flow", flow: "drive_harness", library: null })).toEqual(["flow", "drive_harness"])
  expect(toolWords({ kind: "flow", flow: "quote", library: "billing" })).toEqual(["flow", "billing", "quote"])
  // A name no rule's word can hold has no words: no rule can name its calls.
  expect(toolWords({ kind: "mcp", server: "github", tool: "create issue" })).toBeNull()
  expect(toolWords({ kind: "host", group: "a\tb", tool: "x" })).toBeNull()
  expect(toolWords({ kind: "memory", input: "profile", tool: "" })).toBeNull()
})

test("a tool rule matches a call's words exactly, or with a last * for one or more further words", () => {
  const start = toolWords({ kind: "host", group: "codex", tool: "start" })
  const codex = toolWords({ kind: "host", group: null, tool: "codex" })
  expect(toolRuleMatches("host codex start", start)).toBe(true)
  expect(toolRuleMatches("host codex *", start)).toBe(true)
  expect(toolRuleMatches("host *", start)).toBe(true)
  expect(toolRuleMatches("*", start)).toBe(true)
  // A last * never stands for no word: `host codex *` names the codex group's tools, not a lone tool `codex`.
  expect(toolRuleMatches("host codex *", codex)).toBe(false)
  expect(toolRuleMatches("host codex start *", start)).toBe(false)
  expect(toolRuleMatches("host codex", start)).toBe(false)
  expect(toolRuleMatches("mcp codex start", start)).toBe(false)
  // A * inside a word or before the last is a literal; a pattern no rules file could hold, or a call with no words,
  // matches nothing.
  expect(toolRuleMatches("host * start", start)).toBe(false)
  expect(toolRuleMatches("host  codex start", start)).toBe(false)
  expect(toolRuleMatches("*", toolWords({ kind: "mcp", server: "github", tool: "create issue" }))).toBe(false)
})

test("a word that isn't known is matched by a tool rule's * alone, and could be any word the rule names there", () => {
  const merge = ["mcp", null, "merge"]
  const cases: [string, readonly (string | null)[], boolean, boolean][] = [
    // pattern, words, whether it matches them, whether it could
    ["mcp github merge", merge, false, true],
    ["mcp github *", merge, false, true],
    ["mcp *", merge, true, true],
    ["*", merge, true, true],
    ["mcp github close", merge, false, false],
    ["host github merge", merge, false, false],
    ["mcp github", merge, false, false],
    ["mcp github merge *", merge, false, false],
    ["mcp  github merge", merge, false, false],
    ["flow deploy", ["flow", null], false, true],
    ["flow billing price", ["flow", null], false, false],
    ["flow billing price", ["flow", null, null], false, true],
    ["host codex start", ["host", "codex", "start"], true, true],
    ["host codex stop", ["host", "codex", "start"], false, false],
  ]
  for (const [pattern, words, matches, could] of cases) {
    expect([pattern, words, toolRuleMatches(pattern, words), toolRuleCouldMatch(pattern, words)]).toEqual([pattern, words, matches, could])
  }
})

test("an SOP's start is a host call that names the SOP, so a rule can name one SOP's starts or all of them", () => {
  const start = toolWords({ kind: "host", group: "sop", tool: "start" }, { sop: "review" })
  expect(start).toEqual(["host", "sop", "start", "review"])
  expect(toolRuleMatches("host sop start review", start)).toBe(true)
  expect(toolRuleMatches("host sop start *", start)).toBe(true)
  expect(toolRuleMatches("host sop *", start)).toBe(true)
  expect(toolRuleMatches("host sop start triage", start)).toBe(false)
  // A rule on the start alone names every SOP's start.
  expect(toolRuleMatches("host sop start", start)).toBe(true)
  expect(toolRuleMatches("host sop start review *", start)).toBe(false)
  expect(toolRuleMatches("host sop stop", start)).toBe(false)
  expect(toolRuleMatches("host sop start", ["host", "sop", "stop", "review"])).toBe(false)
  // A name a rule's word can't hold names no SOP: the start's words stop at the tool, and the start refuses it.
  for (const sop of ["two words", "", 12, null, undefined]) {
    expect(toolWords({ kind: "host", group: "sop", tool: "start" }, { sop })).toEqual(["host", "sop", "start"])
  }
  // Only an SOP's start takes a word from its arguments.
  expect(toolWords({ kind: "host", group: "codex", tool: "start" }, { sop: "review" })).toEqual(["host", "codex", "start"])
  expect(toolWords({ kind: "host", group: "sop", tool: "stop" }, { sop: "review" })).toEqual(["host", "sop", "stop"])
})

test("a tool rule on a flow names a file when it holds a / or ends in .yaml or .yml, and a flow's name otherwise", () => {
  const named = (pattern: string, kind: "tool" | "command" = "tool") => ruledFlow({ kind, pattern })
  for (const file of ["shared/flows/deploy.yaml", "deploy.yaml", "deploy.yml", "./a/b", "shared/my flows/deploy.yaml"]) {
    expect(named(`flow ${file}`)).toBe(file)
  }
  for (const pattern of ["flow deploy", "flow billing quote", "flow *", "*", "flow", "host a/b", "mcp files x.yaml", "flows a/b"]) {
    expect([pattern, named(pattern)]).toEqual([pattern, null])
  }
  expect(named("flow shared/flows/deploy.yaml", "command")).toBeNull()
})

/** Changes of a company whose runs started on a commit with the flows deploy, send and old, and alias.yaml, a link to
 *  deploy.yaml; the flow a deny rule names after each; and which of the run's flows it then may name. */
const MOVES: [what: string, change: (flows: string) => void, named: string, hits: string[]][] = [
  ["no change", () => {}, "deploy", ["deploy"]],
  ["no change, and a rule on a link", () => {}, "alias", ["deploy"]],
  ["an edit of its file", (flows) => edit(flows, "deploy"), "deploy", ["deploy"]],
  ["an edit and a removal of others", (flows) => [edit(flows, "send"), remove(flows, "old")], "deploy", ["deploy"]],
  ["an edit of its file and a removal of another", (flows) => [edit(flows, "deploy"), remove(flows, "old")], "deploy", ["deploy", "old"]],
  ["a move of its file", (flows) => move(flows, "deploy", "launch"), "launch", ["deploy"]],
  ["a move of its file to where another was", (flows) => move(flows, "deploy", "send"), "send", ["deploy", "send"]],
  // The same text at another path counts as a move.
  ["a move of its file to where a link to it was", (flows) => [move(flows, "deploy", "alias"), remove(flows, "old")], "alias", ["deploy", "old"]],
  ["a move of its file, a new one left at its path", (flows) => [move(flows, "deploy", "launch"), edit(flows, "deploy")], "launch", ["deploy"]],
  ["an edit of its file and of another", (flows) => [edit(flows, "deploy"), edit(flows, "old")], "deploy", ["deploy", "old"]],
  ["a new link to its file", (flows) => link(flows, "linked", "send"), "linked", ["send"]],
  ["a link to its file where another was", (flows) => link(flows, "send", "deploy"), "send", ["deploy", "send"]],
  ["a link that now leads to another", (flows) => link(flows, "alias", "send"), "alias", ["deploy", "send"]],
  ["a removal of its file", (flows) => remove(flows, "deploy"), "deploy", ["deploy", "send", "old"]],
]
const flowFile = (flows: string, name: string) => path.join(flows, `${name}.yaml`)
const edit = (flows: string, name: string) => fs.appendFileSync(flowFile(flows, name), "name: edited\n")
const remove = (flows: string, name: string) => fs.rmSync(flowFile(flows, name), { force: true })
const move = (flows: string, from: string, to: string) => fs.renameSync(flowFile(flows, from), flowFile(flows, to))
const link = (flows: string, name: string, to: string) => {
  remove(flows, name)
  fs.symlinkSync(`${to}.yaml`, flowFile(flows, name))
}
test.each(MOVES)("after %s a rule on a flow's file names that file of the run's commit, or what may be it", async (_what, change, named, hits) => {
  const names = ["deploy", "send", "old"]
  const { root, g } = setup(Object.fromEntries(names.map((name) => [`shared/flows/${name}.yaml`, `id: ${name}\n`])))
  const flows = path.join(root, "shared/flows")
  const commit = async () => {
    git(root, "add", "-A")
    git(root, "commit", "-q", "--allow-empty", "-m", "moves on")
    return g.head()
  }
  link(flows, "alias", "deploy")
  const before = await commit()
  change(flows)
  const pattern = `flow shared/flows/${named}.yaml`
  const place = (await ruledPlaces(g, [{ effect: "deny", kind: "tool", pattern }], before, await commit())).get(pattern)
  expect(names.filter((name) => ruledAt(place, [`shared/flows/${name}.yaml`]) === 0)).toEqual(hits)
  // A file that isn't known may be any.
  expect([ruledAt(place, []), ruledAt(place, [null])]).toEqual([-1, 0])
})

test("a company with no rule on a flow's file reads no commit for one", async () => {
  const { g } = setup()
  const rules = [{ effect: "deny", kind: "tool", pattern: "flow deploy" }, { effect: "deny", kind: "command", pattern: "rm a/b" }] as const
  const none = new Proxy(g, { get: () => { throw new Error("the repo was read") } })
  expect(await ruledPlaces(none, rules, "HEAD", "HEAD")).toEqual(new Map())
})

test("removing a rule commits the agent's file without it", async () => {
  const { root, g } = setup({
    [MINH]: file({ ...allow("git status *"), by: "ngocbh", at: AT }, { effect: "deny", kind: "command", pattern: "rm *" }),
  })
  const before = count(root)
  expect(await removeRule(g, "minh", { ...allow("git status *"), source: "agent" }, "ngocbh")).toBe(true)
  expect(count(root)).toBe(before + 1)
  expect(subject(root)).toBe('Rules: remove allow "git status *" for @minh (by @ngocbh)')
  expect(body(root)).toBe("Actor: @ngocbh")
  expect((await readRules(g, "minh")).rules).toEqual([
    { effect: "deny", kind: "command", pattern: "rm *", source: "agent", by: null, at: null, note: null },
  ])
  // A rule the file doesn't hold, with another effect or kind too, removes nothing and commits nothing.
  expect(await removeRule(g, "minh", { ...allow("git status *"), source: "agent" }, "ngocbh")).toBe(false)
  expect(await removeRule(g, "minh", { ...allow("rm *"), source: "agent" }, "ngocbh")).toBe(false)
  expect(await removeRule(g, "minh", { effect: "deny", kind: "input", pattern: "rm *", source: "agent" }, "ngocbh"))
    .toBe(false)
  expect(count(root)).toBe(before + 1)
})

/** Lan, a person under the CEO who manages minh, ann beside her, off minh's chain, and kai, an agent beside them. */
const PEOPLE = {
  "people/lan/person.yaml": { handle: "lan", name: "Lan", kind: "human", title: "Lead", manager: "ngocbh" },
  "people/ann/person.yaml": { handle: "ann", name: "Ann", kind: "human", title: "Designer", manager: "ngocbh" },
  "people/kai/person.yaml": person("minh", { handle: "kai", name: "Kai" }),
  "people/minh/person.yaml": person("minh", { manager: "lan" }),
}

/** Why someone who doesn't oversee minh may not change his rules file. */
const NOT_OVERSEER = "only the CEO or someone @minh reports to, directly or up the chain, may change @minh's rules"

test("only the CEO or a person up the agent's chain changes its rules file: anyone else is refused, and nothing is committed", async () => {
  const deny = { effect: "deny", kind: "command", pattern: "rm *" } as const
  const { root, g } = setup({ ...PEOPLE, [MINH]: file(deny, { effect: "deny", kind: "command", pattern: "make *" }) })
  const head = git(root, "rev-parse", "HEAD")
  // A person beside the chain, the agent itself, an agent, and someone the company lacks.
  for (const by of ["ann", "minh", "kai", "ghost"]) {
    for (const change of [
      () => addRules(g, "minh", [allow("ls *")], by),
      () => removeRule(g, "minh", { ...deny, source: "agent" }, by),
    ]) {
      const refused = await change().catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(RulesRefused)
      expect([(refused as RulesRefused).code, (refused as RulesRefused).message]).toEqual(["forbidden", NOT_OVERSEER])
    }
  }
  expect(git(root, "rev-parse", "HEAD")).toBe(head)
  // The manager, and the CEO.
  await addRules(g, "minh", [allow("ls *")], "lan")
  expect(await removeRule(g, "minh", { ...deny, source: "agent" }, "lan")).toBe(true)
  expect(await removeRule(g, "minh", { effect: "deny", kind: "command", pattern: "make *", source: "agent" }, "ngocbh"))
    .toBe(true)
  expect(git(root, "log", "--format=%s", "-3").split("\n")).toEqual([
    'Rules: remove deny "make *" for @minh (by @ngocbh)',
    'Rules: remove deny "rm *" for @minh (by @lan)',
    'Rules: allow "ls *" for @minh (from @lan\'s approval)',
  ])
})

test("a chain change committed after the check but before the repo lock refuses the write", async () => {
  const dir = tempDir()
  const root = makeCompany({ ...PEOPLE, [MINH]: file({ effect: "deny", kind: "command", pattern: "rm *" }) }, dir)
  /** A clone whose next locked section starts only after `race` ran: a commit landing between the check and the lock. */
  class Racing extends CompanyGit {
    race: (() => void) | null = null
    override locked<T>(fn: (git: LockedGit) => Promise<T>): Promise<T> {
      const race = this.race
      this.race = null
      race?.()
      return super.locked(fn)
    }
  }
  const g = new Racing(root, path.join(dir, "worktrees"))
  const before = atHead(root, MINH)
  // HEAD pinned already, so the next locked section is the write's.
  await g.pin(await g.head())
  const demote = () => {
    fs.writeFileSync(path.join(root, "people/minh/person.yaml"), stringify(person("minh")))
    git(root, "commit", "-qam", "minh reports to the CEO")
  }
  for (const change of [
    () => addRules(g, "minh", [allow("ls *")], "lan"),
    () => removeRule(g, "minh", { effect: "deny", kind: "command", pattern: "rm *", source: "agent" }, "lan"),
  ]) {
    g.race = demote
    const refused = await change().catch((error: unknown) => error)
    expect([(refused as RulesRefused).code, (refused as RulesRefused).message]).toEqual(["forbidden", NOT_OVERSEER])
    expect(subject(root)).toBe("minh reports to the CEO")
    // Lan is up minh's chain again for the next change.
    fs.writeFileSync(path.join(root, "people/minh/person.yaml"), stringify(person("minh", { manager: "lan" })))
    git(root, "commit", "-qam", "minh reports to lan")
    await g.pin(await g.head())
  }
  expect(atHead(root, MINH)).toBe(before)
})

test("the office never writes the company's rules file", async () => {
  const { root, g } = setup({ [COMPANY_RULES]: file({ effect: "deny", kind: "command", pattern: "rm *" }) })
  const company = atHead(root, COMPANY_RULES)
  await addRules(g, "minh", [allow("make *")], "ngocbh")
  const removing = removeRule(g, "minh", { effect: "deny", kind: "command", pattern: "rm *", source: "company" }, "ngocbh")
  const refused = await removing.catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(RulesRefused)
  expect([(refused as RulesRefused).code, (refused as RulesRefused).message]).toEqual([
    "company_rule", "company rules change only by editing rules.yaml in the company repo",
  ])
  expect(atHead(root, COMPANY_RULES)).toBe(company)
  expect(git(root, "log", "--format=%s", "--", COMPANY_RULES)).toBe("init")
  expect((await readRules(g, "minh")).rules.map((r) => [r.source, r.pattern])).toEqual([
    ["agent", "make *"],
    ["company", "rm *"],
  ])
})

test("a malformed rules file reads as an error naming the file and lint's message, and the other file still reads", async () => {
  const { root, g } = setup({
    [COMPANY_RULES]: "rules: [\n",
    [MINH]: file({ effect: "allow", kind: "command", pattern: "ls *" }),
    "people/ngocbh/rules.yaml": file({ effect: "maybe", kind: "command", pattern: "ls *" }),
  })
  const lintSays = new Map((await lint(loadRepo(root))).map((issue) => [issue.path, issue.message]))
  expect(await readRules(g, "minh")).toEqual({
    rules: [{ effect: "allow", kind: "command", pattern: "ls *", source: "agent", by: null, at: null, note: null }],
    errors: [{ source: "company", path: COMPANY_RULES, message: lintSays.get(COMPANY_RULES)! }],
  })
  expect(lintSays.get(COMPANY_RULES)).toBe("isn't valid YAML (line 2)")
  expect(await readRules(g, "ngocbh")).toEqual({
    rules: [],
    errors: [
      { source: "agent", path: "people/ngocbh/rules.yaml", message: "rule 1: effect: isn't an allowed value" },
      { source: "company", path: COMPANY_RULES, message: "isn't valid YAML (line 2)" },
    ],
  })
  expect(lintSays.get("people/ngocbh/rules.yaml")).toBe("rule 1: effect: isn't an allowed value")
  // A folder where a file should be can't be read as one.
  fs.rmSync(path.join(root, COMPANY_RULES))
  fs.mkdirSync(path.join(root, COMPANY_RULES))
  fs.writeFileSync(path.join(root, COMPANY_RULES, "x"), "")
  git(root, "add", "-A")
  git(root, "commit", "-qm", "a folder")
  const folder = "is a folder; a rules file must be a regular file"
  expect((await readRules(g, "minh")).errors).toEqual([{ source: "company", path: COMPANY_RULES, message: folder }])
  expect(await linted(root, COMPANY_RULES)).toEqual([folder])
})

/** Lint's messages on `rel` in the repo at `root`. */
async function linted(root: string, rel: string): Promise<string[]> {
  return (await lint(loadRepo(root))).filter((issue) => issue.path === rel).map((issue) => issue.message)
}

test.each(["rm  -rf *", " rm *", "rm * ", "rm\t*", "rm *\n"])(
  "a pattern that isn't words with one space between each doesn't load, as lint says [%j]",
  async (pattern) => {
    const { root, g } = setup({ [COMPANY_RULES]: file({ effect: "deny", kind: "command", pattern }) })
    const why = "rule 1: pattern: must be words with one space between each"
    expect(await readRules(g, "minh")).toEqual({ rules: [], errors: [{ source: "company", path: COMPANY_RULES, message: why }] })
    expect(await linted(root, COMPANY_RULES)).toEqual([why])
  },
)

test("a block scalar's newline in a pattern doesn't load", async () => {
  const { g } = setup({ [COMPANY_RULES]: "rules:\n  - effect: deny\n    kind: command\n    pattern: |\n      rm -rf *\n" })
  expect((await readRules(g, "minh")).errors.map((e) => e.message)).toEqual([
    "rule 1: pattern: must be words with one space between each",
  ])
})

test("a rules file over the size cap doesn't load, as lint says", async () => {
  const padded = `# ${"x".repeat(MAX_RULES_BYTES)}\n${file({ effect: "deny", kind: "command", pattern: "rm *" })}`
  const { root, g } = setup({ [COMPANY_RULES]: padded, [MINH]: file(allow("ls *")) })
  const why = `is over ${MAX_RULES_BYTES} bytes, the most a rules file may hold`
  expect(await readRules(g, "minh")).toEqual({
    rules: [{ ...allow("ls *"), source: "agent", by: null, at: null, note: null }],
    errors: [{ source: "company", path: COMPANY_RULES, message: why }],
  })
  expect(await linted(root, COMPANY_RULES)).toEqual([why])
})

test("a rules file that is a link doesn't load, and one under a linked folder isn't read, as lint says", async () => {
  // ava's folder is a link to one outside people/: the loader follows it, but git keeps only the link, so HEAD has no
  // people/ava/rules.yaml.
  const { root, g } = setup({
    [MINH]: "rules: [\n",
    "elsewhere/ava/person.yaml": person("minh", { handle: "ava", name: "Ava" }),
    "elsewhere/ava/rules.yaml": "rules: [\n",
  })
  fs.symlinkSync("people/minh/rules.yaml", path.join(root, COMPANY_RULES))
  fs.symlinkSync("../elsewhere/ava", path.join(root, "people/ava"))
  git(root, "add", "-A")
  git(root, "commit", "-qm", "links")
  expect(loadRepo(root).people.has("ava")).toBe(true)
  const why = "is a symbolic link; a rules file must be a regular file"
  expect(await readRules(g, "ava")).toEqual({ rules: [], errors: [{ source: "company", path: COMPANY_RULES, message: why }] })
  expect(await linted(root, COMPANY_RULES)).toEqual([why])
  expect(await linted(root, rulesPath("ava"))).toEqual([])
  expect(await linted(root, MINH)).toEqual(["isn't valid YAML (line 2)"])
})

test("adding a rule whose pattern isn't words with one space between each is refused", async () => {
  const { root, g } = setup()
  const refused = await addRules(g, "minh", [allow("ls  *")], "ngocbh").catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(RulesRefused)
  expect((refused as RulesRefused).message).toBe("a rule's pattern must be words with one space between each")
  expect(subject(root)).toBe("init")
})

test("adding a rule to an agent's file that doesn't load is refused", async () => {
  const { root, g } = setup({ [MINH]: "rules:\n  - effect: allow\n    kind: command\n" })
  const before = atHead(root, MINH)
  const refused = await addRules(g, "minh", [allow("ls *")], "ngocbh").catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(RulesRefused)
  expect((refused as RulesRefused).message).toBe("fix people/minh/rules.yaml first")
  expect(atHead(root, MINH)).toBe(before)
  expect(fs.readFileSync(path.join(root, MINH), "utf8")).toBe(`${before}\n`)
})

test("adding rules to an agent's file with changes nobody committed is refused, and the changes stay", async () => {
  const { root, g } = setup({ [MINH]: file(allow("ls *")) })
  const edited = file(allow("ls *"), allow("*"))
  fs.writeFileSync(path.join(root, MINH), edited)
  const refused = await addRules(g, "minh", [allow("make *")], "ngocbh").catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(RulesRefused)
  expect((refused as RulesRefused).message).toBe(
    "people/minh/rules.yaml has changes nobody committed; commit or discard them first",
  )
  expect(fs.readFileSync(path.join(root, MINH), "utf8")).toBe(edited)
  expect(subject(root)).toBe("init")
})

test.each([
  ["the company's", COMPANY_RULES],
  ["an agent's", MINH],
])("a rules file edited in the clone but not committed adds no rule [%s]", async (_which, rel) => {
  // One that HEAD doesn't have, and one HEAD has with a rule more in the clone.
  const { root, g } = setup()
  fs.writeFileSync(path.join(root, rel), file(allow("*")))
  expect(await readRules(g, "minh")).toEqual({ rules: [], errors: [] })
  const committed = setup({ [rel]: file(allow("ls *")) })
  fs.writeFileSync(path.join(committed.root, rel), file(allow("ls *"), allow("*")))
  expect((await readRules(committed.g, "minh")).rules.map((r) => r.pattern)).toEqual(["ls *"])
  // A clone file that doesn't load blocks nothing either: HEAD's loads.
  fs.writeFileSync(path.join(committed.root, rel), "rules: [\n")
  expect((await readRules(committed.g, "minh")).errors).toEqual([])
})
