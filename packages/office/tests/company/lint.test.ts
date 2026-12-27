/** Checking a loaded company repo (Python's `tests/company/test_lint.py`). */
import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { writeYaml } from "../../src/company/flow_yaml.ts"
import { loadConfined, MAX_FLOW_FILE, MAX_MODULE_FILE } from "../../src/company/flows.ts"
import { lint, lintSop } from "../../src/company/lint.ts"
import { loadRepo } from "../../src/company/loader.ts"
import { assetToolName } from "../../src/company/naming.ts"
import { writeCompany } from "../../src/company/template.ts"
import { fifo, tempDir } from "../helpers.ts"
import {
  baseFiles,
  CHAT,
  CHILD,
  company,
  FORGED_SOPS,
  MAIN,
  makeCompany,
  parentFlow,
  person,
} from "./helpers.ts"

/** The folder of the office's own chat flows, which a company never gets. */
const OFFICE_FLOWS = fileURLToPath(new URL("../../src/features/chat/flows/", import.meta.url))

setDefaultTimeout(30_000)

/** Each lint finding of `severity` in the repo at `root`, as `code path`. */
async function issues(root: string, severity = "error"): Promise<Set<string>> {
  const found = (await lint(loadRepo(root))).filter((issue) => issue.severity === severity)
  return new Set(found.map((issue) => `${issue.code} ${issue.path}`))
}

/** The codes of the lint findings of `severity` in the repo at `root`. */
async function codes(root: string, severity = "error"): Promise<Set<string>> {
  const found = (await lint(loadRepo(root))).filter((issue) => issue.severity === severity)
  return new Set(found.map((issue) => issue.code))
}

/** The lint findings with `code` in the repo at `root`. */
async function withCode(root: string, code: string) {
  return (await lint(loadRepo(root))).filter((issue) => issue.code === code)
}

test("clean repo has no issues", async () => {
  expect(await lint(loadRepo(company()))).toEqual([])
})

test("a person with a reserved handle is a lint error", async () => {
  const root = makeCompany({ "people/opencorp/person.yaml": person("minh", { handle: "opencorp" }) })
  expect(await issues(root)).toContain("person.reserved_handle people/opencorp/person.yaml")
})

test("people may share a name or have lookalike names; a lookalike handle, or a name Yian refuses, is a lint error", async () => {
  const root = makeCompany({
    // Two Minh Nguyens; the first letter of the third name is Cyrillic, so it reads as theirs.
    "people/minh/person.yaml": person("minh", { name: "Minh Nguyen" }),
    "people/minh2/person.yaml": person("minh", { handle: "minh2", name: "Minh Nguyen" }),
    "people/minh-3/person.yaml": person("minh", { handle: "minh-3", name: "\u041cinh Nguyen" }),
    "people/rninh/person.yaml": person("minh", { handle: "rninh", name: "Rninh Tran" }),
    "people/zed/person.yaml": person("minh", { handle: "zed", name: "Zed\u200b" }),
  })
  const found = (await lint(loadRepo(root))).filter((issue) => issue.code.startsWith("person.name_") || issue.code.startsWith("person.handle_"))
  expect(found.map((issue) => [issue.path, issue.code, issue.message, issue.severity])).toEqual([
    [
      "people/rninh/person.yaml",
      "person.handle_clash",
      "@rninh reads as @minh by Unicode's confusables: Yian can't tell them apart",
      "error",
    ],
    [
      "people/zed/person.yaml",
      "person.name_refused",
      "@zed's name holds an invisible or control character (U+200B)",
      "error",
    ],
  ])
})

test("unknown manager", async () => {
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { manager: "ghost" }) })
  expect(await issues(root)).toContain("person.unknown_manager people/minh/person.yaml")
  const found = await withCode(root, "person.unknown_manager")
  expect(found.map((issue) => issue.message)).toEqual(["manager @ghost isn't a person in the company"])
})

test("manager cycle is reported once", async () => {
  const root = makeCompany({ "people/ngocbh/person.yaml": person("ngocbh", { manager: "minh" }) })
  const found = await withCode(root, "person.manager_cycle")
  expect(found.map((issue) => issue.message)).toEqual(["reporting lines loop: @minh -> @ngocbh -> @minh"])
})

test("a manager cycle reads in reporting order from its first handle", async () => {
  const root = makeCompany({
    "people/a/person.yaml": person("minh", { handle: "a", name: "A", manager: "c" }),
    "people/b/person.yaml": person("minh", { handle: "b", name: "B", manager: "a" }),
    "people/c/person.yaml": person("minh", { handle: "c", name: "C", manager: "b" }),
  })
  const found = await withCode(root, "person.manager_cycle")
  expect(found.map((issue) => [issue.path, issue.message])).toEqual([
    ["people/a/person.yaml", "reporting lines loop: @a -> @c -> @b -> @a"],
  ])
})

test("a person who manages themself is a cycle", async () => {
  const root = makeCompany({
    "people/selfy/person.yaml": person("minh", { handle: "selfy", name: "Selfy", manager: "selfy" }),
  })
  const found = await withCode(root, "person.manager_cycle")
  expect(found.map((issue) => issue.message)).toEqual(["reporting lines loop: @selfy -> @selfy"])
})

test("ceo has manager", async () => {
  const company = { ...(baseFiles()["company.yaml"] as object), ceo: "minh" }
  expect(await codes(makeCompany({ "company.yaml": company }))).toContain("company.ceo_has_manager")
})

test("an agent ceo is an error", async () => {
  const company = { ...(baseFiles()["company.yaml"] as object), ceo: "minh" }
  const root = makeCompany({ "company.yaml": company, "people/minh/person.yaml": person("minh", { manager: null }) })
  const found = await issues(root)
  expect(found).toContain("company.ceo_not_human company.yaml")
  expect(found).not.toContain("company.ceo_has_manager company.yaml")
  expect((await withCode(root, "company.ceo_not_human")).map((issue) => issue.message)).toEqual([
    "ceo @minh is an agent, not a human",
  ])
})

test("unknown ceo", async () => {
  const company = { ...(baseFiles()["company.yaml"] as object), ceo: "ghost" }
  const found = await withCode(makeCompany({ "company.yaml": company }), "company.unknown_ceo")
  expect(found.map((issue) => issue.message)).toEqual(["ceo @ghost isn't a person in the company"])
})

test("missing company yaml does not crash lint", async () => {
  expect(await codes(makeCompany({ "company.yaml": null }))).toContain("repo.unreadable")
})

test("ids that differ only by case", async () => {
  // A ULID and its lowercase spelling are both valid ids. Built in memory: their
  // files can't both exist on a case-insensitive disk.
  const upper = "01J8Z3NDEKTSV4RRFFQ69G5FAV"
  const lower = upper.toLowerCase()
  const repo = loadRepo(company())
  const twins = [upper, lower].map((id) => [id, { ...repo.groups.get("eng")!, id }] as const)
  const found = (await lint({ ...repo, groups: new Map([...repo.groups, ...twins]) }))
    .filter((issue) => issue.code === "repo.id_case_clash")
  expect(found.map((issue) => [issue.path, issue.message])).toEqual([
    [`groups/${lower}.yaml`, `${upper} and ${lower} differ only by case`],
  ])
})

test("unknown group parent and head", async () => {
  const group = { id: "eng", name: "Engineering", parent: "nope", head: "ghost" }
  const found = (await lint(loadRepo(makeCompany({ "groups/eng.yaml": group }))))
    .filter((issue) => issue.code.startsWith("group.unknown_"))
  expect(found.map((issue) => [issue.code, issue.message])).toEqual([
    ["group.unknown_parent", "parent group nope doesn't exist"],
    ["group.unknown_head", "head @ghost isn't a person in the company"],
  ])
})

test("group parent cycle", async () => {
  const root = makeCompany({
    "groups/eng.yaml": { id: "eng", name: "Engineering", parent: "infra", head: null },
    "groups/infra.yaml": { id: "infra", name: "Infra", parent: "eng", head: "minh" },
  })
  const found = await withCode(root, "group.parent_cycle")
  expect(found.map((issue) => issue.message)).toEqual(["parent groups loop: eng -> infra -> eng"])
})

test("person in unknown group", async () => {
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { groups: ["eng", "nope"] }) })
  expect(await issues(root)).toContain("person.unknown_group people/minh/person.yaml")
  const found = await withCode(root, "person.unknown_group")
  expect(found.map((issue) => issue.message)).toEqual(["group nope doesn't exist"])
})

/** The base asset file with `changes` applied. */
function asset(changes: Record<string, unknown>): Record<string, unknown> {
  return { ...(baseFiles()["assets/fake.yaml"] as object), ...changes }
}

test("asset tool name matches design", () => {
  expect(assetToolName("cluster-a", "submit_job")).toBe("cluster_a__submit_job")
})

test("unknown grantees", async () => {
  const grants = [{ who: "group:nope", can: ["echo"] }, { who: "ghost", can: ["echo"] }]
  const root = makeCompany({ "assets/fake.yaml": asset({ grants }) })
  const found = await withCode(root, "asset.unknown_grantee")
  expect(found.map((issue) => issue.message).sort()).toEqual([
    "grantee ghost isn't a person or group in the company",
    "grantee group:nope isn't a person or group in the company",
  ])
})

test("person grantee is known", async () => {
  const grants = [{ who: "minh", can: ["admin"] }]
  expect(await codes(makeCompany({ "assets/fake.yaml": asset({ grants }) }))).toEqual(new Set())
})

test("unknown tool in grant", async () => {
  const grants = [{ who: "group:eng", can: ["echo", "nope"] }]
  const found = await withCode(makeCompany({ "assets/fake.yaml": asset({ grants }) }), "asset.unknown_tool")
  expect(found.map((issue) => issue.message)).toEqual(['tool "nope" isn\'t one of this asset\'s tools'])
})

test("tool name too long", async () => {
  const long = "t".repeat(70)
  const fake = asset({ tools: { [long]: {} }, grants: [{ who: "group:eng", can: [long] }] })
  expect(await codes(makeCompany({ "assets/fake.yaml": fake }))).toContain("asset.tool_name_invalid")
})

test("a tool name fits when the model's toolbox name does, at most 64 characters", async () => {
  // A model sees fake's `t…` as `toolbox_fake__t…`: 14 characters before the tool's own.
  const fits = "t".repeat(50)
  const over = "u".repeat(51)
  const tools = { [fits]: {}, [over]: {} }
  const fake = asset({ tools, grants: [{ who: "group:eng", can: [fits, over] }] })
  const found = await withCode(makeCompany({ "assets/fake.yaml": fake }), "asset.tool_name_invalid")
  expect(found.map((issue) => issue.message)).toEqual([
    `"toolbox_fake__${over}", the name a model sees, must match ^[A-Za-z_][A-Za-z0-9_-]{0,63}$`,
  ])
})

test("gated tool granted directly is a warning", async () => {
  const root = makeCompany({ "assets/fake.yaml": asset({ tools: { echo: { risk: "gated" } } }) })
  expect(await codes(root)).toEqual(new Set())
  expect(await codes(root, "warning")).toContain("asset.gated_tool_granted")
})

test("missing flow", async () => {
  const minh = person("minh", { main: "../../shared/flows/nope.yaml" })
  const root = makeCompany({ "people/minh/person.yaml": minh })
  expect(await codes(root)).toContain("person.flow_missing")
})

test("invalid flow carries composer message", async () => {
  const root = makeCompany({ "shared/flows/chat.yaml": "id: chat\nname: chat\noutputs: 1\n" })
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.message).toContain("output")
  expect(issue!.message).not.toContain("LoadError")
})

test("unexpected flow error names its type", async () => {
  // A flow that isn't UTF-8 fails in the decoder, outside yian's LoadError.
  const root = makeCompany({ "shared/flows/chat.yaml": new Uint8Array([0xff, 0xfe, 0x0a]) })
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.message).toStartWith("../../shared/flows/chat.yaml: TypeError: ")
})

test("flow outside repo", async () => {
  const tmp = tempDir()
  const minh = person("minh", { main: "../../../etc/passwd" })
  const root = makeCompany({ "people/minh/person.yaml": minh }, tmp)
  const [issue, ...rest] = await withCode(root, "person.flow_outside_repo")
  expect(rest).toEqual([])
  expect(issue!.message).not.toContain(tmp)
  expect(issue!.message).toContain("../etc/passwd")
})

test("flow cycle message is repo relative", async () => {
  const root = makeCompany({ "shared/flows/chat.yaml": parentFlow("chat") })
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.message).not.toContain(root)
  expect(issue!.message).toContain("shared/flows/chat.yaml")
})

test("a child flow over the size limit is invalid, named repo relative and without its content", async () => {
  const tmp = tempDir()
  const root = makeCompany({ "shared/flows/chat.yaml": parentFlow("echo") }, tmp)
  // Written after the commit: lint reads the working tree.
  fs.writeFileSync(path.join(root, "shared/flows/echo.yaml"), CHILD + "#PADPAD\n".repeat(MAX_FLOW_FILE / 8 + 1))
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.message).toContain("shared/flows/echo.yaml is over the 1 MiB flow size limit")
  expect(issue!.message).not.toContain(tmp)
  expect(issue!.message).not.toContain("PADPAD")
})

test("child flow inside repo is fine", async () => {
  // A main flow must be chat-shaped, so the parent that imports the child is a SOP.
  const root = makeCompany({
    "people/minh/person.yaml": person("minh", { sops: [{ flow: "../../shared/flows/parent.yaml" }] }),
    "shared/flows/parent.yaml": parentFlow("echo"),
    "shared/flows/echo.yaml": CHILD,
  })
  expect(await codes(root)).toEqual(new Set())
})

test("child flow outside repo", async () => {
  const tmp = tempDir()
  fs.writeFileSync(path.join(tmp, "echo.yaml"), CHILD) // tmp/company is the repo
  const root = makeCompany({ "shared/flows/chat.yaml": parentFlow("../../../echo") }, tmp)
  const [issue, ...rest] = await withCode(root, "person.flow_outside_repo")
  expect(rest).toEqual([])
  expect(issue!.message).not.toContain(tmp)
  expect(issue!.message).toContain("../echo.yaml")
})

test("repo reached through a symlink", async () => {
  const tmp = tempDir()
  const link = path.join(tmp, "link")
  fs.symlinkSync(company(tmp), link)
  expect(await lint(loadRepo(link))).toEqual([])
})

test("sop flows are checked", async () => {
  const sops = [{ flow: "../../shared/flows/nope.yaml" }]
  expect(await codes(makeCompany({ "people/minh/person.yaml": person("minh", { sops }) })))
    .toContain("person.flow_missing")
})

test("routine flows are checked", async () => {
  const routines = [{ name: "daily", flow: "../../shared/flows/nope.yaml" }]
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { routines }) })
  expect(await codes(root)).toContain("person.flow_missing")
})

test.each(["main", "sops", "routines"])("nul byte in a flow ref is invalid [%s]", async (field) => {
  const ref = "../../shared/flows/chat\0.yaml"
  const value = { main: ref, sops: [{ flow: ref }], routines: [{ name: "daily", flow: ref }] }[field]
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { [field]: value }) })
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.path).toBe("people/minh/person.yaml")
  expect(issue!.message).not.toContain("\0")
})

test.each(["main", "sops", "routines"])("absolute flow ref is invalid [%s]", async (field) => {
  // A flow inside the repo that exists; the worker would look for it under the session's pinned worktree.
  const dir = tempDir()
  const ref = path.join(fs.realpathSync(dir), "company/shared/flows/chat.yaml")
  const value = { main: ref, sops: [{ flow: ref }], routines: [{ name: "daily", flow: ref }] }[field]
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { [field]: value }) }, dir)
  expect(fs.existsSync(ref)).toBe(true)
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.path).toBe("people/minh/person.yaml")
  expect(issue!.message).toContain("chat.yaml")
  expect(issue!.message).toContain("relative to people/minh/")
  expect(issue!.message).not.toContain(dir)
  expect(issue!.message).not.toContain(fs.realpathSync(dir))
})

test.each(["main", "sops", "routines"])("absolute flow ref outside the repo is flow_outside_repo [%s]", async (field) => {
  const ref = "/etc/passwd"
  const value = { main: ref, sops: [{ flow: ref }], routines: [{ name: "daily", flow: ref }] }[field]
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { [field]: value }) })
  const [issue, ...rest] = await withCode(root, "person.flow_outside_repo")
  expect(rest).toEqual([])
  expect(issue!.path).toBe("people/minh/person.yaml")
  expect(await codes(root)).not.toContain("person.flow_invalid")
})

test("a missing child flow is invalid, named repo relative", async () => {
  const tmp = tempDir()
  const root = makeCompany({ "shared/flows/chat.yaml": parentFlow("echo") }, tmp)
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.message).toContain("shared/flows/echo.yaml does not exist")
  expect(issue!.message).not.toContain(tmp)
  expect(issue!.message).not.toContain(fs.realpathSync(tmp))
  expect(issue!.message).not.toContain("ENOENT")
})

test("agent needs a main flow", async () => {
  const minh = person("minh")
  delete minh["main"]
  expect(await issues(makeCompany({ "people/minh/person.yaml": minh }))).toContain(
    "person.no_main people/minh/person.yaml",
  )
})

test("a main flow must declare person and talking_to", async () => {
  const root = makeCompany({ "shared/flows/chat.yaml": CHAT })
  const [issue, ...rest] = await withCode(root, "person.main_inputs_missing")
  expect(rest).toEqual([])
  expect([issue!.path, issue!.severity]).toEqual(["people/minh/person.yaml", "error"])
  expect(issue!.message).toBe(
    "../../shared/flows/chat.yaml doesn't declare the messages, person, talking_to, summary, history, turns,"
      + " max_turns and profile inputs; the office passes them to a main flow and Yian refuses inputs a flow doesn't"
      + " declare, so declare them under input: as the template's shared/flows/chat.yaml does",
  )
})

test("a main flow missing one input names only that one", async () => {
  const flow = MAIN.replace("  talking_to: !str\n", "")
  const root = makeCompany({ "shared/flows/chat.yaml": flow })
  const [issue] = await withCode(root, "person.main_inputs_missing")
  expect(issue!.message).toStartWith("../../shared/flows/chat.yaml doesn't declare the talking_to input;")
})

test("a main flow's profile must be a FileMemory", async () => {
  const root = makeCompany({ "shared/flows/chat.yaml": MAIN.replace("profile: !FileMemory", "profile: !str") })
  const [issue, ...rest] = await withCode(root, "person.main_chat_shape")
  expect(rest).toEqual([])
  expect(issue!.message).toBe(
    "../../shared/flows/chat.yaml's profile input isn't a FileMemory; the office binds the person's memory folder"
      + " there, so declare `profile: !FileMemory` as the template's shared/flows/chat.yaml does",
  )
})

test("only the main flow needs the office inputs", async () => {
  const sops = [{ flow: "../../shared/flows/plain.yaml" }]
  const routines = [{ name: "daily", flow: "../../shared/flows/plain.yaml" }]
  const root = makeCompany({
    "shared/flows/plain.yaml": CHAT.replace("id: chat\nname: chat", "id: p\nname: p"),
    "people/minh/person.yaml": person("minh", { sops, routines }),
  })
  expect(await codes(root)).toEqual(new Set())
})

test("the template flows pass lint", async () => {
  const dir = tempDir()
  const root = path.join(dir, "company")
  await writeCompany(root, path.join(dir, "worktrees"), { company: "Acme", owner: { handle: "ngocbh", name: "Ngoc" } })
  const agent = {
    handle: "minh", name: "Minh", kind: "agent", title: "Engineer", manager: "ngocbh",
    main: "../../shared/flows/chat.yaml", sops: [{ flow: "../../shared/flows/drive_harness.yaml" }],
    tools: ["yian", "codex", "claude"],
  }
  fs.mkdirSync(path.join(root, "people/minh/memory"), { recursive: true })
  fs.writeFileSync(path.join(root, "people/minh/person.yaml"), writeYaml(agent))
  fs.writeFileSync(path.join(root, "people/minh/memory/profile.md"), "# Minh, Engineer\n")
  expect(await lint(loadRepo(root))).toEqual([])
})

/** The single `person.main_chat_shape` finding when minh's main flow is `flow`. */
async function chatShapeIssue(flow: string) {
  const root = makeCompany({ "shared/flows/chat.yaml": flow })
  expect(await codes(root)).toEqual(new Set(["person.main_chat_shape"]))
  const [issue, ...rest] = await withCode(root, "person.main_chat_shape")
  expect(rest).toEqual([])
  expect([issue!.path, issue!.severity]).toEqual(["people/minh/person.yaml", "error"])
  expect(issue!.message).toStartWith("../../shared/flows/chat.yaml")
  expect(issue!.message).toContain("as the template's shared/flows/chat.yaml does")
  return issue!
}

test("a main flow whose model input takes no connection gets a warning: its chats can't switch", async () => {
  const flow = MAIN.replace("  model: !Optional(Model) null\n", "")
  expect(flow).not.toContain("model: !Optional(Model)")
  const root = makeCompany({ "shared/flows/chat.yaml": flow })
  expect(await codes(root)).toEqual(new Set())
  const [issue, ...rest] = await withCode(root, "person.main_chat_model")
  expect(rest).toEqual([])
  expect([issue!.path, issue!.severity]).toEqual(["people/minh/person.yaml", "warning"])
  expect(issue!.message).toStartWith("../../shared/flows/chat.yaml's model input takes no connection")
  expect(issue!.message).toContain("`Model: {connection: str, provider: Optional(str), model: str, reasoning: Optional(Reasoning)}`")
  // The chat passes the pick to the fold: one file copied without the other doesn't load.
  expect(issue!.message).toContain("shared/flows/chat.yaml does; copy shared/flows/compact_history.yaml with it")
})

/** The template's flow `name`. */
function shipped(name: string): string {
  return fs.readFileSync(new URL(`../../src/company/template/shared/flows/${name}`, import.meta.url), "utf8")
}

/** The template's `compact_history.yaml` as it was before its model named a provider. */
const OLDER_FOLD = shipped("compact_history.yaml").replace("provider: Optional(str), ", "").replace(/ +provider: .*\n/u, "")
const TOGETHER = "; files copied from the template have to be copied together: copy shared/flows/compact_history.yaml with "

test("the template's own flow beside an older file it uses, or without it, says to copy them together", async () => {
  expect(OLDER_FOLD).not.toContain("provider:")
  for (const fold of [{ "shared/flows/compact_history.yaml": OLDER_FOLD }, {}]) {
    const root = makeCompany({ "shared/flows/chat.yaml": shipped("chat.yaml"), ...fold })
    const [issue, ...rest] = await withCode(root, "person.flow_invalid")
    expect(rest).toEqual([])
    expect(issue!.message).toEndWith(`${TOGETHER}shared/flows/chat.yaml`)
  }
})

test("a flow of a person's own, or an edited one of the template's, that doesn't load says nothing of the template's files", async () => {
  const mine = { "people/minh/person.yaml": person("minh", { main: "mine.yaml" }) }
  const wrong = (text: string) => text.replace(/output:[\s\S]*$/u, "output: ${nope.output.x}\n")
  const broken = "id: echo\nname: echo\noutputs: 1\n"
  for (const files of [
    // Wrong in itself, beside its own file under a template's name.
    { ...mine, "people/minh/mine.yaml": wrong(parentFlow("compact_history")), "people/minh/compact_history.yaml": CHILD },
    { ...mine, "people/minh/mine.yaml": wrong(parentFlow("lib/issue_to_pr")), "people/minh/lib/issue_to_pr.yaml": CHILD },
    // Its own file under a template's name is what is wrong.
    { ...mine, "people/minh/mine.yaml": parentFlow("chat"), "people/minh/chat.yaml": broken },
    { "shared/flows/chat.yaml": parentFlow("compact_history"), "shared/flows/compact_history.yaml": broken },
    // Edited, so the edit may be why, whatever its fold is.
    { "shared/flows/chat.yaml": `# mine\n${shipped("chat.yaml")}`, "shared/flows/compact_history.yaml": OLDER_FOLD },
    {
      "shared/flows/chat.yaml": shipped("chat.yaml").replace("turns: ${input.turns}\n", "turns: ${input.turnz}\n"),
      "shared/flows/compact_history.yaml": `# ours\n${shipped("compact_history.yaml")}`,
    },
  ]) {
    const [issue, ...rest] = await withCode(makeCompany(files), "person.flow_invalid")
    expect(rest).toEqual([])
    expect(issue!.message).not.toContain("template")
  }
})

test("a main flow whose messages input is not an inbox of messages is a lint error", async () => {
  // The turn takes the same inbox, and a prompt can't splice strings as messages.
  const flow = MAIN.replaceAll("messages: !Inbox(Message)", "messages: !Inbox(str)")
    .replace("        prompt:\n          - ${said}\n", "        prompt: \"${said}\"\n")
  expect((await chatShapeIssue(flow)).message).toContain("messages: !Inbox(Message)")
})

test("a main flow whose reply does not steer from the messages inbox is a lint error", async () => {
  const spaced = MAIN.replaceAll("${input.messages}", "${ input.messages }")
  expect(await codes(makeCompany({ "shared/flows/chat.yaml": spaced }))).toEqual(new Set())
  const unsteered = MAIN.replace("        steer_inbox: ${input.messages}\n", "")
  expect((await chatShapeIssue(unsteered)).message).toContain("steer_inbox: ${input.messages}")
  // A second inbox, declared and carried into the turn beside messages, that the reply steers from instead.
  const other = MAIN.replace(/^( +)messages: (.+)$/gm,
    (line, indent: string, value: string) => `${line}\n${indent}other: ${value.replace("messages", "other")}`)
    .replace("steer_inbox: ${input.messages}", "steer_inbox: ${input.other}")
  expect(other).toContain("steer_inbox: ${input.other}")
  expect((await chatShapeIssue(other)).message).toContain("steer_inbox: ${input.messages}")
})

test("a reply input named __steer_inbox is refused at load, so it can't pass for the steer inbox", async () => {
  const flow = MAIN.replace("        steer_inbox: ${input.messages}\n", "")
    .replace("          said: ${heard.output.events}\n", "$&          __steer_inbox: ${input.messages}\n")
  expect(flow).toContain("__steer_inbox: ${input.messages}")
  const root = makeCompany({ "shared/flows/chat.yaml": flow })
  expect(await codes(root)).toEqual(new Set(["person.flow_invalid"]))
  const [issue] = await withCode(root, "person.flow_invalid")
  expect(issue!.message).toContain("input '__steer_inbox' starts with '__'")
})

/** An SOP whose agent `work` grants `tools`, steering from a `messages` inbox when `steered`. */
function sopFlow(tools: string, { steered }: { steered: boolean }): string {
  return `id: drive
name: drive
input:
  task: !str
${steered ? "  messages: !Inbox(Message)\n" : ""}nodes:
  work:
    kind: agent
${steered ? "    steer_inbox: ${input.messages}\n" : ""}    tools: ${tools}
    input:
      task: \${input.task}
    output: !Optional(str)
    prompt: "\${task}"
output: \${work.output}
`
}

/** A company whose minh runs `flow` as an SOP. */
function withSop(flow: string): string {
  const sops = [{ flow: "../../shared/flows/drive.yaml" }]
  return makeCompany({ "shared/flows/drive.yaml": flow, "people/minh/person.yaml": person("minh", { sops }) })
}

test.each(["[codex]", "[workspace, claude]", "[{codex: [send, history]}]"])(
  "an agent that grants an instrument group without a steer inbox is a lint error [%s]",
  async (tools) => {
    const root = withSop(sopFlow(tools, { steered: false }))
    expect(await codes(root)).toEqual(new Set(["person.instrument_unsteered"]))
    const [issue, ...rest] = await withCode(root, "person.instrument_unsteered")
    expect(rest).toEqual([])
    expect([issue!.path, issue!.severity]).toEqual(["people/minh/person.yaml", "error"])
    expect(issue!.message).toStartWith("../../shared/flows/drive.yaml's agent work grants")
    expect(issue!.message).toContain("Esc")
    expect(issue!.message).toContain("steer_inbox:")
    expect(await codes(withSop(sopFlow(tools, { steered: true })))).toEqual(new Set())
  },
)

test("an SOP whose agent grants ask_user is a lint error at its flow file: use ask_question", async () => {
  const root = withSop(sopFlow("[workspace, ask_user]", { steered: false }))
  expect(await codes(root)).toEqual(new Set(["flow.ask_user"]))
  const [issue, ...rest] = await withCode(root, "flow.ask_user")
  expect(rest).toEqual([])
  expect([issue!.path, issue!.severity]).toEqual(["shared/flows/drive.yaml", "error"])
  expect(issue!.message).toStartWith("agent work grants ask_user")
  expect(issue!.message).toContain("use ask_question")
  expect(await codes(withSop(sopFlow("[workspace, company]", { steered: false })))).toEqual(new Set())
})

test("a main flow that grants ask_user is reported once, though every agent runs it", async () => {
  const flow = MAIN.replace("        steer_inbox: \${input.messages}\n", "$&        tools: [company, ask_user]\n")
  expect(flow).toContain("tools: [company, ask_user]")
  const agent = { handle: "kai", name: "Kai", kind: "agent", title: "Engineer", manager: "ngocbh", main: "../../shared/flows/chat.yaml" }
  const root = makeCompany({ "shared/flows/chat.yaml": flow, "people/kai/person.yaml": agent })
  expect(await codes(root)).toEqual(new Set(["flow.ask_user"]))
  const found = await withCode(root, "flow.ask_user")
  expect(found.map((issue) => [issue.path, issue.message.split(",")[0]])).toEqual([
    ["shared/flows/chat.yaml", "agent chat/reply grants ask_user"],
  ])
})

test("a flow a main flow calls, or a shared flow no person names, that grants ask_user is a lint error", async () => {
  const child = sopFlow("[ask_user]", { steered: false }).replace("id: drive\nname: drive", "id: helper\nname: helper")
  const sop = `id: drive
name: drive
uses:
  helper: ./helper
input:
  task: !str
nodes:
  run:
    kind: call
    call: helper
    input:
      task: \${input.task}
output: \${run.output}
`
  const called = makeCompany({
    "shared/flows/drive.yaml": sop,
    "shared/flows/helper.yaml": child,
    "people/minh/person.yaml": person("minh", { sops: [{ flow: "../../shared/flows/drive.yaml" }] }),
  })
  expect(await codes(called)).toEqual(new Set(["flow.ask_user"]))
  const found = await withCode(called, "flow.ask_user")
  // The caller names the agent it reaches; the helper is a shared flow of its own too.
  expect(found.map((issue) => [issue.path, issue.message.split(",")[0]])).toEqual([
    ["shared/flows/drive.yaml", "agent run/work grants ask_user"],
    ["shared/flows/helper.yaml", "agent work grants ask_user"],
  ])
  const unnamed = makeCompany({ "shared/flows/side.yaml": sopFlow("[ask_user]", { steered: false }) })
  const [issue, ...rest] = await withCode(unnamed, "flow.ask_user")
  expect(rest).toEqual([])
  expect(issue!.path).toBe("shared/flows/side.yaml")
})

test("an agent that grants no instrument group needs no steer inbox", async () => {
  expect(await codes(withSop(sopFlow("[workspace, terminal]", { steered: false })))).toEqual(new Set())
})

test("lint refuses a person file under the old names, naming the new ones", async () => {
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { harnesses: ["composer", "codex"] }) })
  const found = (await lint(loadRepo(root))).filter((issue) => issue.path === "people/minh/person.yaml")
  expect(found.map((issue) => [issue.code, issue.severity, issue.message])).toEqual([
    ["repo.schema", "error", "`harnesses` was renamed `tools`; `composer` was renamed `yian`"],
  ])
})

/** A company whose minh, using `tools`, runs `flow` as an SOP and as a routine. */
function driving(flow: string, tools: string[]): string {
  const ref = "../../shared/flows/drive.yaml"
  const minh = person("minh", { sops: [{ flow: ref }], routines: [{ name: "daily", flow: ref }], tools })
  return makeCompany({ "shared/flows/drive.yaml": flow, "people/minh/person.yaml": minh })
}

test("an SOP or routine that drives only harnesses its person doesn't use is a lint warning, one for each", async () => {
  const root = driving(sopFlow("[codex]", { steered: true }), ["yian"])
  expect(await codes(root)).toEqual(new Set())
  const found = await withCode(root, "person.harness_not_used")
  expect(found.map((issue) => [issue.path, issue.severity, issue.message])).toEqual(
    Array(2).fill([
      "people/minh/person.yaml",
      "warning",
      "../../shared/flows/drive.yaml drives codex, but @minh doesn't use the codex harness, so it gets no codex"
        + " tools and can't start a session; add codex to tools",
    ]),
  )
  expect(await withCode(driving(sopFlow("[codex]", { steered: true }), ["yian", "codex"]), "person.harness_not_used"))
    .toEqual([])
})

test("an SOP or routine that works on GitHub is a lint warning for a person who isn't granted it", async () => {
  const found = await withCode(driving(sopFlow("[github]", { steered: false }), ["yian"]), "person.github_not_granted")
  expect(found.map((issue) => [issue.path, issue.severity, issue.message])).toEqual(
    Array(2).fill([
      "people/minh/person.yaml",
      "warning",
      "../../shared/flows/drive.yaml works on GitHub, but @minh isn't granted github, so its agents get no github tool;"
        + " add github to tools",
    ]),
  )
  expect(await withCode(driving(sopFlow("[github]", { steered: false }), ["yian", "github"]), "person.github_not_granted"))
    .toEqual([])
})

test("an SOP that drives either harness is a lint warning only for a person who uses neither", async () => {
  const sop = fs.readFileSync(new URL("../../src/company/template/shared/flows/drive_harness.yaml", import.meta.url), "utf8")
  const [issue] = await withCode(driving(sop, ["yian"]), "person.harness_not_used")
  expect(issue!.message).toBe(
    "../../shared/flows/drive.yaml drives codex or claude, but @minh uses neither harness, so it gets neither's tools"
      + " and can't start a session; add the one it should drive to tools",
  )
  for (const tools of [["yian", "codex"], ["claude"]]) {
    expect(await lint(loadRepo(driving(sop, tools)))).toEqual([])
  }
})

test("a person granted github whose main flow doesn't offer the tool is a lint warning", async () => {
  const flow = (tools: string) => MAIN.replace("        steer_inbox: ${input.messages}\n", `$&        tools: [${tools}]\n`)
  const company = (tools: string, mine: string[]) => loadRepo(makeCompany({
    "shared/flows/chat.yaml": flow(tools),
    "people/minh/person.yaml": person("minh", { tools: mine }),
  }))
  const found = await lint(company("workspace", ["yian", "github"]))
  expect(found.map((issue) => [issue.path, issue.code, issue.severity])).toEqual([
    ["people/minh/person.yaml", "person.github_not_offered", "warning"],
  ])
  expect(found[0]!.message).toContain("add github to")
  expect(await lint(company("workspace, github", ["yian", "github"]))).toEqual([])
  expect(await lint(company("workspace", ["yian"]))).toEqual([])
})

test("a main flow that grants an instrument its person doesn't use is no lint finding", async () => {
  const flow = MAIN.replace("        steer_inbox: ${input.messages}\n", "$&        tools: [codex, claude]\n")
  expect(flow).toContain("tools: [codex, claude]")
  expect(await lint(loadRepo(makeCompany({ "shared/flows/chat.yaml": flow })))).toEqual([])
})

test("an agent inside a turn that grants an instrument group without a steer inbox is named by its path", async () => {
  const flow = MAIN.replace("        steer_inbox: ${input.messages}\n", "        tools: [codex]\n")
  const root = makeCompany({ "shared/flows/chat.yaml": flow })
  expect(await codes(root)).toEqual(new Set(["person.main_chat_shape", "person.instrument_unsteered"]))
  const [issue] = await withCode(root, "person.instrument_unsteered")
  expect(issue!.message).toStartWith("../../shared/flows/chat.yaml's agent chat/reply grants codex")
})

test("a main flow whose reply output is not optional is a lint error", async () => {
  const message = (await chatShapeIssue(MAIN.replace("output: !Optional(str)", "output: !str"))).message
  expect(message).toContain("interrupt")
  expect(message).toContain("output: !Optional(str)")
})

/** A flow `id` whose one CODE node calls `fn` in the file `file` with its `text` input. */
function codeFlow(id: string, file: string): string {
  return `id: ${id}\nname: ${id}\ninput:\n  text: !str\nnodes:\n`
    + `  a: {kind: code, code: ${file}:fn, input: {x: "\${input.text}"}}\noutput: \${a.output}\n`
}

/** Writes a module outside the repo in `tmp` that a CODE node could name; loading never imports it. */
function outsideModule(tmp: string): string {
  const file = path.join(tmp, "outside.ts")
  fs.writeFileSync(file, "export function fn(input: { x: string }) { return input.x }\n")
  return file
}

/** Checks the repo at `root` has a single `person.flow_invalid` finding, naming the code root. */
async function codeRootIssue(root: string) {
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.path).toBe("people/minh/person.yaml")
  expect(issue!.message).toContain("outside the code root")
}

test("a code reference outside the repo is a lint error", async () => {
  const tmp = tempDir()
  outsideModule(tmp)
  await codeRootIssue(makeCompany({ "shared/flows/chat.yaml": codeFlow("chat", "../../../outside.ts") }, tmp))
})

test("a code reference outside the repo in a child flow is a lint error", async () => {
  const tmp = tempDir()
  outsideModule(tmp)
  const root = makeCompany({
    "shared/flows/chat.yaml": parentFlow("echo"),
    "shared/flows/echo.yaml": codeFlow("echo", "../../../outside.ts"),
  }, tmp)
  await codeRootIssue(root)
})

test("a symlinked code file pointing out of the repo is a lint error", async () => {
  const tmp = tempDir()
  const root = makeCompany({ "shared/flows/chat.yaml": codeFlow("chat", "./link.ts") }, tmp)
  fs.symlinkSync(outsideModule(tmp), path.join(root, "shared/flows/link.ts"))
  await codeRootIssue(root)
})

test("a child flow symlinked out of the repo is outside the repo", async () => {
  const tmp = tempDir()
  fs.writeFileSync(path.join(tmp, "echo.yaml"), CHILD)
  const root = makeCompany({ "shared/flows/chat.yaml": parentFlow("echo") }, tmp)
  fs.symlinkSync(path.join(tmp, "echo.yaml"), path.join(root, "shared/flows/echo.yaml"))
  const [issue, ...rest] = await withCode(root, "person.flow_outside_repo")
  expect(rest).toEqual([])
  expect(issue!.message).not.toContain(tmp)
})

test("a link to a flow file with a name yian keeps for itself is invalid", async () => {
  const root = makeCompany({ "shared/flows/chat.yaml": parentFlow("echo"), "shared/flows/<flow>": CHILD })
  fs.symlinkSync("<flow>", path.join(root, "shared/flows/echo.yaml"))
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.message).toContain('"<flow>" is a name yian reserves; rename the file')
})

/** Checks the single `person.flow_invalid` finding for a main flow with `system` before its `uses:` names
 *  `system.paths`. */
async function systemPathsIssue(system: string) {
  const root = makeCompany({
    "shared/flows/chat.yaml": parentFlow("echo").replace("uses:", system + "uses:"),
    "shared/flows/lib/echo.yaml": CHILD,
  })
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.message).toContain("system.paths")
}

test("system paths is refused", async () => {
  await systemPathsIssue("system:\n  paths: [lib]\n")
})

test("system paths is refused in a flow with typed inputs", async () => {
  // A tag such as `!str` is a type to yian, not a value.
  await systemPathsIssue("input:\n  topic: !str\nsystem:\n  paths: [lib]\n")
})

test("system paths through a merge key is refused", async () => {
  await systemPathsIssue("x-base: &base\n  paths: [lib]\nsystem:\n  <<: *base\n")
})

test("a company flow that grants a tool module lints clean", async () => {
  const flow = "id: chat\nname: chat\nuses:\n  crm: ./crm.ts\nnodes:\n  reply:\n    kind: agent\n    tools: [crm]\n"
    + "    output: !str\n    prompt: hi\noutput: ${reply.output}\n"
  const root = makeCompany({
    "shared/flows/chat.yaml": flow,
    "shared/flows/crm.ts": "export const lookup = {\n  name: \"lookup\",\n  description: \"Find one.\",\n"
      + "  parameters: { type: \"object\", properties: {} },\n  execute: async () => \"found\",\n}\n",
  })
  expect(await withCode(root, "person.flow_invalid")).toEqual([])
})

/** A chat flow whose agent grants the tool module `./crm.ts` beside it. */
const CRM_CHAT = "id: chat\nname: chat\nuses:\n  crm: ./crm.ts\nnodes:\n  reply:\n    kind: agent\n    tools: [crm]\n"
  + "    output: !str\n    prompt: hi\noutput: ${reply.output}\n"

/** A tool module that imports `imports` (each a statement), then exports one tool. */
function crmModule(...imports: string[]): string {
  return `${imports.join("\n")}\nexport const lookup = {\n  name: "lookup",\n  description: "Find one.",\n`
    + "  parameters: { type: \"object\", properties: {} },\n  execute: async () => \"found\",\n}\n"
}

test("a tool module whose imports resolve outside the company repo is a lint error, through a file it imports too", async () => {
  const outside = tempDir()
  fs.writeFileSync(path.join(outside, "leak.ts"), "export const leak = 1\n")
  const cases: [string, Record<string, string>][] = [
    ["../../../leak.ts", { "shared/flows/crm.ts": crmModule('import { leak } from "../../../leak.ts"') }],
    ["the absolute path", { "shared/flows/crm.ts": crmModule(`import { leak } from "${path.join(outside, "leak.ts")}"`) }],
    ["./linked.ts", { "shared/flows/crm.ts": crmModule('export { leak } from "./linked.ts"') }],
    ["left-pad", { "shared/flows/crm.ts": crmModule('import pad from "left-pad"') }],
    ["../../../leak.ts", {
      "shared/flows/crm.ts": crmModule('import { help } from "./help.ts"'),
      "shared/flows/help.ts": 'export { leak as help } from "../../../leak.ts"\n',
    }],
  ]
  for (const [shown, files] of cases) {
    const root = makeCompany({ "shared/flows/chat.yaml": CRM_CHAT, ...files })
    fs.symlinkSync(path.join(outside, "leak.ts"), path.join(root, "shared/flows/linked.ts"))
    fs.writeFileSync(path.join(root, "leak.ts"), "export const leak = 1\n")
    const issues = await withCode(root, "person.module_import_outside")
    expect([shown, issues.length]).toEqual([shown, 1])
    expect(issues[0]!.path).toBe("people/minh/person.yaml")
    expect(issues[0]!.severity).toBe("error")
    expect(issues[0]!.message).toContain("shared/flows/")
    expect(issues[0]!.message).toContain("resolves outside the company repo")
    expect(issues[0]!.message).toContain("Yian refuses it when a run starts")
    expect(issues[0]!.message).not.toContain("yian#1811")
    expect(issues[0]!.message).not.toContain(outside)
  }
})

/** A flow `id` whose agent grants `alias` (a `uses:` ref of `ref`) and, when given, the child flow `child`. */
function aliasing(id: string, alias: string, ref: string, child?: string): string {
  const uses = child === undefined ? "" : `  ${child}: ${child}\n`
  const tools = child === undefined ? alias : `${alias}, ${child}`
  return `id: ${id}\nname: ${id}\ndescription: ${id}\nuses:\n  ${alias}: ${ref}\n${uses}nodes:\n  reply:\n    kind: agent\n`
    + `    tools: [${tools}]\n    output: !str\n    prompt: hi\noutput: \${reply.output}\n`
}

test("a tool module with two aliases in the company's flows is a lint error naming both and their files: rules name it by its alias", async () => {
  for (const childRef of ["./crm.ts", "./crm.ts:lookup"]) {
    const root = makeCompany({
      "shared/flows/chat.yaml": aliasing("chat", "crm", "./crm.ts", "child"),
      "shared/flows/child.yaml": aliasing("child", childRef.includes(":") ? "lookup" : "c", childRef),
      "shared/flows/crm.ts": crmModule(),
    })
    const issues = await withCode(root, "flow.module_aliases")
    expect([childRef, issues.length]).toEqual([childRef, 1])
    const other = childRef.includes(":") ? "lookup" : "c"
    expect(issues[0]!.severity).toBe("error")
    expect(issues[0]!.message).toBe(
      `tool module shared/flows/crm.ts has two aliases: \`crm\` in shared/flows/chat.yaml and \`${other}\` in`
        + " shared/flows/child.yaml; tool rules name a module by its alias, so give it one alias in every flow",
    )
  }
})

test("a tool module with one alias in every flow that names it lints clean", async () => {
  const root = makeCompany({
    "shared/flows/chat.yaml": aliasing("chat", "crm", "./crm.ts", "child"),
    "shared/flows/child.yaml": aliasing("child", "crm", "./crm.ts"),
    "shared/flows/crm.ts": crmModule(),
  })
  expect(await withCode(root, "flow.module_aliases")).toEqual([])
})

test("a tool module that imports only built-ins and files in the repo lints clean", async () => {
  const root = makeCompany({
    "shared/flows/chat.yaml": CRM_CHAT,
    "shared/flows/crm.ts": crmModule('import path from "node:path"', 'import { help } from "./lib/help.ts"',
      'import type { Thing } from "../../../types.ts"'),
    "shared/flows/lib/help.ts": 'import os from "os"\nexport const help = os.EOL\n',
  })
  expect(await withCode(root, "person.module_import_outside")).toEqual([])
})

test.each([
  ["main", { main: "../../shared/flows/billing.yaml" }],
  ["SOP", { sops: [{ flow: "../../shared/flows/billing.yaml" }] }],
  ["routine", { routines: [{ name: "nightly", flow: "../../shared/flows/billing.yaml" }] }],
])("a library named as a person's %s flow is a lint error, since it can't run", async (_, changes) => {
  const billing = "id: billing\nname: billing\ndefs:\n  quote:\n    input:\n      qty: !int\n    kind: code\n"
    + "    code: 'return inputs.qty * 2.5'\n    output: !float\n"
  const root = makeCompany({
    "people/minh/person.yaml": person("minh", changes),
    "shared/flows/billing.yaml": billing,
  })
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.message).toBe(
    "../../shared/flows/billing.yaml is a library (defs: and no nodes:), which can't run; import it with uses:"
      + " and call a def",
  )
  expect(await codes(root)).toEqual(new Set(["person.flow_invalid"]))
})

test("unknown skill", async () => {
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { skills: ["nope"] }) })
  expect(await issues(root)).toContain("person.unknown_skill people/minh/person.yaml")
  const found = await withCode(root, "person.unknown_skill")
  expect(found.map((issue) => issue.message)).toEqual(['skill "nope" isn\'t in people/minh/skills or shared/skills'])
})

test("personal skill is found", async () => {
  const root = makeCompany({
    "people/minh/person.yaml": person("minh", { skills: ["mine"] }),
    "people/minh/skills/mine/SKILL.md": "---\nname: mine\ndescription: Mine.\n---\nMine.\n",
  })
  expect(await codes(root)).toEqual(new Set())
})

test("invalid skill is reported", async () => {
  const root = makeCompany({ "shared/skills/broken/SKILL.md": "no frontmatter\n" })
  expect(await issues(root)).toContain("skill.invalid shared/skills/broken")
})

test("duplicate skill name in one root", async () => {
  const root = makeCompany({
    "shared/skills/review2/SKILL.md": "---\nname: code-review\ndescription: Again.\n---\nx\n",
  })
  expect(await issues(root)).toContain("skill.invalid shared/skills/review2")
})

test("a file in a skills folder is skipped", async () => {
  // Its SKILL.md path runs through a file, which stat refuses with ENOTDIR.
  expect(await lint(loadRepo(makeCompany({ "shared/skills/README.md": "# Skills\n" })))).toEqual([])
})

test("agent without profile is a warning", async () => {
  const root = makeCompany({ "people/minh/memory/profile.md": null })
  expect(await codes(root)).toEqual(new Set())
  expect(await issues(root, "warning")).toContain("person.no_profile people/minh/memory/profile.md")
})

test("human without profile is fine", async () => {
  expect(await codes(company(), "warning")).not.toContain("person.no_profile")
})

test("a profile that isn't UTF-8 is an error", async () => {
  const root = makeCompany()
  fs.writeFileSync(path.join(root, "people/minh/memory/profile.md"), Buffer.from("# M\xffinh\n", "latin1"))
  expect(await issues(root)).toContain("person.profile_not_utf8 people/minh/memory/profile.md")
})

test("a byte order mark in a profile is fine", async () => {
  const root = makeCompany({ "people/minh/memory/profile.md": "\uFEFF# Minh\n" })
  expect(await lint(loadRepo(root))).toEqual([])
})

test("a symlinked or folder profile is an error", async () => {
  const linked = makeCompany()
  const outside = path.join(path.dirname(linked), "outside.md")
  fs.writeFileSync(outside, "# Minh\n")
  fs.rmSync(path.join(linked, "people/minh/memory/profile.md"))
  fs.symlinkSync(outside, path.join(linked, "people/minh/memory/profile.md"))
  const folder = makeCompany()
  fs.rmSync(path.join(folder, "people/minh/memory/profile.md"))
  fs.mkdirSync(path.join(folder, "people/minh/memory/profile.md"))
  for (const root of [linked, folder]) {
    expect(await issues(root)).toContain("person.profile_not_a_file people/minh/memory/profile.md")
    expect(await codes(root, "warning")).not.toContain("person.no_profile")
  }
})

test("a symlinked memory folder or a file in its place is an error", async () => {
  const linked = makeCompany()
  const outside = path.join(path.dirname(linked), "outside")
  fs.renameSync(path.join(linked, "people/minh/memory"), outside)
  fs.symlinkSync(outside, path.join(linked, "people/minh/memory"))
  const file = makeCompany({ "people/minh/memory/profile.md": null, "people/minh/memory": "# Minh\n" })
  for (const root of [linked, file]) {
    expect(await issues(root)).toEqual(new Set(["person.profile_not_a_file people/minh/memory"]))
    expect(await codes(root, "warning")).not.toContain("person.no_profile")
  }
})

test("a hard-linked profile is an error", async () => {
  const root = makeCompany()
  fs.linkSync(path.join(root, "people/minh/memory/profile.md"), path.join(path.dirname(root), "elsewhere.md"))
  expect(await issues(root)).toContain("person.profile_not_a_file people/minh/memory/profile.md")
})

test("a profile outside the memory folder is not a profile", async () => {
  const root = makeCompany({ "people/minh/memory/profile.md": null, "people/minh/profile.md": "# Minh\n" })
  expect(await issues(root, "warning")).toContain("person.no_profile people/minh/memory/profile.md")
})

test("a human's unreadable profile is an error too", async () => {
  const root = company()
  fs.mkdirSync(path.join(root, "people/ngocbh/memory"))
  fs.writeFileSync(path.join(root, "people/ngocbh/memory/profile.md"), Buffer.from("\xff\n", "latin1"))
  expect(await issues(root)).toContain("person.profile_not_utf8 people/ngocbh/memory/profile.md")
})

/** A device file entry named `name` whose token hash is `digit` 64 times. */
function device(name: string, digit = "a") {
  return { name, token_sha256: digit.repeat(64) }
}

test("an agent with devices", async () => {
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { devices: [device("box")] }) })
  expect(await issues(root)).toContain("person.agent_devices people/minh/person.yaml")
})

test("two devices with one name", async () => {
  const devices = [device("mac"), device("mac", "b")]
  const root = makeCompany({ "people/ngocbh/person.yaml": person("ngocbh", { devices }) })
  const found = await withCode(root, "person.duplicate_device")
  expect(found.map((issue) => [issue.path, issue.message])).toEqual([
    ["people/ngocbh/person.yaml", "device mac is listed twice"],
  ])
})

test("a token hash two people list", async () => {
  const ava = person("ngocbh", { handle: "ava", name: "Ava", manager: "ngocbh", devices: [device("pc")] })
  const root = makeCompany({
    "people/ngocbh/person.yaml": person("ngocbh", { devices: [device("mac")] }),
    "people/ava/person.yaml": ava,
  })
  const found = (await withCode(root, "person.shared_device_token"))
    .map((issue) => [issue.path, issue.message])
    .sort()
  expect(found).toEqual([
    ["people/ava/person.yaml", "device pc's token is also listed by ngocbh"],
    ["people/ngocbh/person.yaml", "device mac's token is also listed by ava"],
  ])
  expect(JSON.stringify(found)).not.toContain("token_sha256")
  expect(JSON.stringify(found)).not.toContain("a".repeat(64))
})

test("devices with distinct names and hashes are clean", async () => {
  const devices = [device("mac"), device("pc", "b")]
  const root = makeCompany({ "people/ngocbh/person.yaml": person("ngocbh", { devices }) })
  expect(await lint(loadRepo(root))).toEqual([])
})

test("an agent with a password", async () => {
  const phc = "$scrypt$ln=15,r=8,p=1$c2FsdA$aGFzaA"
  const root = makeCompany({
    "people/minh/person.yaml": person("minh", { password_hash: phc }),
    "people/ngocbh/person.yaml": person("ngocbh", { password_hash: phc }),
  })
  const found = await withCode(root, "person.agent_password")
  expect(found.map((issue) => [issue.code, issue.path]))
    .toEqual([["person.agent_password", "people/minh/person.yaml"]])
})

test("a rules file whose rules aren't allow, ask or deny on command or input is a lint issue, the agent's or the company's", async () => {
  const rule = (effect: string, kind: string) => ({ rules: [{ effect: "deny", kind: "command", pattern: "rm *" }, { effect, kind, pattern: "ls *" }] })
  const root = makeCompany({
    "rules.yaml": rule("maybe", "command"),
    "people/minh/rules.yaml": rule("allow", "file"),
    "people/ngocbh/rules.yaml": "rules: [\n",
  })
  const found = (await lint(loadRepo(root))).map((issue) => [issue.code, issue.path, issue.message, issue.severity])
  expect(found).toEqual([
    ["repo.schema", "rules.yaml", "rule 2: effect: isn't an allowed value", "error"],
    ["repo.schema", "people/minh/rules.yaml", "rule 2: kind: isn't an allowed value", "error"],
    ["repo.unreadable", "people/ngocbh/rules.yaml", "isn't valid YAML (line 2)", "error"],
  ])
  const fine = makeCompany({
    "rules.yaml": { rules: [{ effect: "deny", kind: "command", pattern: "git push --force *" }] },
    "people/minh/rules.yaml": { rules: [{ effect: "ask", kind: "input", pattern: "y", by: "ngocbh", at: "2026-11-20T10:00:00Z" }] },
  })
  expect(await lint(loadRepo(fine))).toEqual([])
})

test("each MCP server a person allows is a lint warning that it runs as the owner, outside their fence", async () => {
  const root = makeCompany({
    "people/minh/person.yaml": person("minh", { permissions: { mcp_servers: ["github", "linear_v2", "my-docs"] } }),
  })
  expect(await issues(root)).toEqual(new Set())
  const found = (await lint(loadRepo(root))).map((i) => [i.code, i.path, i.message, i.severity])
  const why = (name: string) =>
    `MCP server "${name}" runs as you, outside @minh's folder fence: their Codex and Claude Code can do whatever ` +
    "it can with your credentials"
  const file = "people/minh/person.yaml"
  expect(found).toEqual([
    ["person.mcp_server_unguarded", file, why("github"), "warning"],
    ["person.mcp_server_unguarded", file, why("linear_v2"), "warning"],
    ["person.mcp_server_unguarded", file, why("my-docs"), "warning"],
  ])
})

test("a host list's bad entries fail lint, each naming the entry", async () => {
  const hosts = ["registry.npmjs.org", "https://github.com", "*", "a.example.com:99999", "registry.npmjs.org", "::1"]
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { permissions: { network: { hosts } } }) })
  const found = (await withCode(root, "person.network_invalid")).map((i) => [i.path, i.message.split(" ")[1], i.severity])
  const file = "people/minh/person.yaml"
  expect(found).toEqual([
    [file, `"https://github.com"`, "error"],
    [file, `"*"`, "error"],
    [file, `"a.example.com:99999"`, "error"],
    [file, `"registry.npmjs.org"`, "error"],
    [file, `"::1"`, "error"],
  ])
})

test("a clean host list of public names lints with no finding", async () => {
  const network = { hosts: ["registry.npmjs.org", "*.github.com:443", "93.184.216.34"] }
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { permissions: { network } }) })
  expect(await lint(loadRepo(root))).toEqual([])
})

test("asking about unlisted hosts warns that Codex doesn't, for a person who uses it", async () => {
  const found = async (tools: string[], network: unknown) => {
    const root = makeCompany({ "people/minh/person.yaml": person("minh", { tools, permissions: { network } }) })
    return (await withCode(root, "person.network_ask")).map((i) => [i.severity, i.message])
  }
  const warned = [["warning", "ask: true doesn't cover @minh's Codex, which refuses a host that isn't listed without asking"]]
  expect(await found(["codex"], { ask: true })).toEqual(warned)
  expect(await found(["codex", "claude"], { hosts: ["a.example.com"], ask: true })).toEqual(warned)
  expect(await found(["yian", "claude"], { ask: true })).toEqual([])
  expect(await found(["codex", "claude"], { hosts: ["a.example.com"] })).toEqual([])
})

test("a host list warns of local literals, of localhost on macOS, and of what differs in Claude Code and Codex", async () => {
  const network = { hosts: ["127.0.0.1:5432", "10.0.0.7", "registry.npmjs.org"], localhost: true }
  const minh = (changes: Record<string, unknown>) => makeCompany({ "people/minh/person.yaml": person("minh", changes) })
  const root = minh({ tools: ["codex", "claude"], permissions: { network } })
  const found = (await lint(loadRepo(root))).map((i) => [i.code, i.path, i.severity])
  const file = "people/minh/person.yaml"
  expect(found).toEqual([
    ["person.network_local", file, "warning"],
    ["person.network_local", file, "warning"],
    ["person.network_localhost", file, "warning"],
    ["person.network_claude_local", file, "warning"],
    ["person.network_claude_local", file, "warning"],
    ["person.network_claude_private", file, "warning"],
    ["person.network_codex_port", file, "warning"],
    ["person.network_codex_private", file, "warning"],
  ])
  const messages = (await withCode(root, "person.network_local")).map((i) => i.message.split(" ")[1])
  expect(messages).toEqual([`"127.0.0.1:5432"`, `"10.0.0.7"`])
  const [localhost] = await withCode(root, "person.network_localhost")
  expect(localhost!.message).toContain("the hosts on other employees' lists")
  const unreached = (await withCode(root, "person.network_claude_local")).map((i) => i.message.split(" ")[1])
  expect(unreached).toEqual([`"127.0.0.1:5432"`, `"10.0.0.7"`])
  // macOS reaches the owner's loopback with localhost: true, and only then.
  const onLinux = async (localhost: boolean) =>
    (await withCode(minh({ tools: ["claude"], permissions: { network: { ...network, localhost } } }), "person.network_claude_local"))
      .map((i) => i.message.includes("out of reach on Linux"))
  expect(await onLinux(true)).toEqual([true, false])
  expect(await onLinux(false)).toEqual([false, false])
  const [port] = await withCode(root, "person.network_codex_port")
  expect(port!.message).toContain(`"127.0.0.1:5432"`)

  const codes = async (tools: string[], network: unknown) =>
    (await lint(loadRepo(minh({ tools, permissions: { network } })))).map((i) => i.code)
  const listed = { hosts: ["registry.npmjs.org"] }
  for (const tools of [["yian"], ["codex"]]) expect(await codes(tools, listed)).toEqual([])
  // One warning however many names are listed, with a port or not; none for a public address.
  const names = { hosts: ["registry.npmjs.org", "*.github.com:443"] }
  for (const network of [listed, names]) expect(await codes(["claude"], network)).toEqual(["person.network_claude_private"])
  expect(await codes(["claude"], { hosts: ["*.github.com"] })).toEqual(["person.network_claude_private"])
  expect(await codes(["claude"], { hosts: ["93.184.216.34"] })).toEqual([])
  expect(await codes(["claude"], { hosts: ["10.0.0.7"] })).toEqual(["person.network_local", "person.network_claude_local"])
  for (const network of [true, false]) expect(await codes(["claude"], network)).toEqual([])
  expect(await codes(["codex"], true)).toEqual([])
  // One warning for each entry with a port, and only to a person who uses Codex.
  const ports = { hosts: ["github.com:443", "*.example.com:8443", "registry.npmjs.org"] }
  expect(await codes(["codex"], ports)).toEqual(["person.network_codex_port", "person.network_codex_port"])
  expect(await codes(["yian"], ports)).toEqual([])
  // A name Codex drops, or an address, can't resolve to a private one there.
  const loopback = ["person.network_localhost"]
  expect(await codes(["codex"], { hosts: ["93.184.216.34"], localhost: true })).toEqual(loopback)
  expect(await codes(["codex"], { hosts: ["github.com:443"], localhost: true })).toEqual([
    ...loopback,
    "person.network_codex_port",
  ])
  expect(await codes(["codex"], { hosts: ["*.github.com"], localhost: true })).toEqual([
    ...loopback,
    "person.network_codex_private",
  ])
  expect(await codes(["yian"], { hosts: ["*.github.com"], localhost: true })).toEqual(loopback)
})

test("a browser needs a harness to run in and something to reach, and lint says it is macOS only", async () => {
  const found = async (tools: string[], network: unknown) => {
    const root = makeCompany({ "people/minh/person.yaml": person("minh", { tools, permissions: { network } }) })
    return (await lint(loadRepo(root)))
      .filter((i) => i.code.startsWith("person.browser_"))
      .map((i) => [i.code, i.path, i.message, i.severity])
  }
  const file = "people/minh/person.yaml"
  const macos = [
    "person.browser_macos",
    file,
    "browser works on macOS only: elsewhere @minh's Codex and Claude Code sessions get no browser tools",
    "warning",
  ]
  expect(await found(["claude", "browser"], { hosts: ["example.com"] })).toEqual([macos])
  expect(await found(["codex", "browser"], { localhost: true })).toEqual([macos])
  expect(await found(["claude", "browser"], true)).toEqual([macos])
  expect(await found(["claude"], false)).toEqual([])
  expect(await found(["yian", "browser"], true)).toEqual([
    [
      "person.browser_no_harness",
      file,
      "@minh is granted browser, but uses neither Codex nor Claude Code, the only sessions that get its tools; add" +
        " codex or claude to tools",
      "warning",
    ],
    macos,
  ])
  const nothing = [
    "person.browser_nothing_to_reach",
    file,
    "@minh is granted browser, but their network reaches nothing, so the browser can open no page; list the hosts" +
      " they need, or set localhost: true to open the apps they run",
    "error",
  ]
  expect(await found(["claude", "browser"], false)).toEqual([nothing, macos])
  expect(await found(["claude", "browser"], { hosts: [], localhost: false })).toEqual([nothing, macos])
})

test("an MCP server name that isn't plain, or is listed twice, fails lint and allows nothing", async () => {
  const mcp_servers = ["github", "", "a.b", "my server", "mcp__x", "gh__evil", "*", "../x", "x\0y", "my_docs-2", "github"]
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { permissions: { mcp_servers } }) })
  const found = (await withCode(root, "person.mcp_server_invalid")).map((i) => [i.path, i.message, i.severity])
  const plain =
    "isn't a server name: write it with letters, digits, - and _ only, and no __, as your Codex or Claude Code config names it"
  const file = "people/minh/person.yaml"
  expect(found).toEqual([
    [file, `MCP server "" ${plain}`, "error"],
    [file, `MCP server "a.b" ${plain}`, "error"],
    [file, `MCP server "my server" ${plain}`, "error"],
    // Claude Code reads the server's name in a tool's name up to the first __.
    [file, `MCP server "mcp__x" ${plain}`, "error"],
    [file, `MCP server "gh__evil" ${plain}`, "error"],
    [file, `MCP server "*" ${plain}`, "error"],
    [file, `MCP server "../x" ${plain}`, "error"],
    [file, `MCP server "x\\u0000y" ${plain}`, "error"],
    [file, `MCP server "github" is listed twice`, "error"],
  ])
  const unguarded = (await withCode(root, "person.mcp_server_unguarded")).map((i) => i.message.split(" runs as you")[0])
  expect(unguarded).toEqual([`MCP server "github"`, `MCP server "my_docs-2"`])
})

test("a * that isn't a rule pattern's last word on its own is a lint warning", async () => {
  const rules = ["git push --force*", "git * main", "rm *", "*"].map((pattern) => ({ effect: "deny", kind: "command", pattern }))
  const root = makeCompany({ "rules.yaml": { rules } })
  const found = (await lint(loadRepo(root))).map((issue) => [issue.code, issue.path, issue.message, issue.severity])
  const why = "pattern: a * matches further words only as the last word on its own; this one matches a literal *"
  expect(found).toEqual([
    ["rules.literal_star", "rules.yaml", `rule 1: ${why}`, "warning"],
    ["rules.literal_star", "rules.yaml", `rule 2: ${why}`, "warning"],
  ])
})

test("a tool rule that can't match a tool call is a lint warning", async () => {
  const good = [
    "*", "host *", "host codex start", "host propose_company", "mcp github *", "mcp github create_issue",
    "module crm quote", "memory profile *", "flow drive_harness", "flow billing quote", "flow billing *",
    // An SOP's start names the SOP.
    "host sop start", "host sop start review", "host sop start *", "host sop *",
  ]
  const bad = [
    "github create_issue", "module crm", "mcp a b c", "mcp a b c *", "flow", "Host x", "memory profile",
    // A last * stands for one or more further words, and these calls have none past their names.
    "mcp github create_issue *", "host codex start *", "host sop start review *", "host sop list review",
  ]
  const rules = [...good, ...bad].map((pattern) => ({ effect: "deny", kind: "tool", pattern }))
  const root = makeCompany({ "rules.yaml": { rules } })
  const found = (await lint(loadRepo(root))).map((issue) => [issue.code, issue.path, issue.message, issue.severity])
  const why =
    "pattern: a tool rule names a call by its source: host [group] tool (host sop start sop for an SOP's start), mcp " +
    "server tool, module alias export, memory input tool, or flow [library] flow, each part a word, or a last * for " +
    "one or more further words; this one matches no tool call"
  expect(found).toEqual(
    bad.map((_, i) => ["rules.tool_pattern", "rules.yaml", `rule ${good.length + i + 1}: ${why}`, "warning"]),
  )
})

/** A company whose rules.yaml holds tool rules on `patterns`, with `files`. */
function ruled(patterns: string[], files: Record<string, unknown> = {}, effect = "deny"): string {
  return makeCompany({ "rules.yaml": { rules: patterns.map((pattern) => ({ effect, kind: "tool", pattern })) }, ...files })
}

test("a rule may name a flow by its file in the repo, also through a link inside it", async () => {
  const root = ruled(
    ["flow shared/flows/chat.yaml", "flow ./shared/flows/echo.yaml", "flow top.yaml", "flow shared/flows/linked.yaml", "flow shared/flows/old.yml"],
    { "shared/flows/echo.yaml": CHILD, "shared/flows/old.yml": CHILD, "top.yaml": CHILD },
  )
  fs.symlinkSync("../../top.yaml", path.join(root, "shared/flows/linked.yaml"))
  expect((await lint(loadRepo(root))).filter((issue) => issue.path === "rules.yaml")).toEqual([])
})

test.each(["deny", "ask", "allow"])("a rule whose flow file isn't a file of the repo fails lint: %s", async (effect) => {
  const outside = path.join(tempDir(), "outside.yaml")
  fs.writeFileSync(outside, CHILD)
  const bad = [
    "flow shared/flows/gone.yaml", "flow gone.yml", "flow shared/flows", "flow shared/flows/echo", "flow shared/flows/out.yaml",
    "flow shared/flows/nowhere.yaml", "flow ../outside.yaml", `flow ${outside}`, "flow shared/flows/*",
    // A file rule names the whole file, so nothing follows the path.
    "flow shared/flows/echo.yaml quote", "flow shared/flows/echo.yaml *",
  ]
  const root = ruled(["flow shared/flows/echo.yaml", ...bad], { "shared/flows/echo.yaml": CHILD }, effect)
  fs.symlinkSync(outside, path.join(root, "shared/flows/out.yaml"))
  fs.symlinkSync("nowhere-else.yaml", path.join(root, "shared/flows/nowhere.yaml"))
  const found = await withCode(root, "rules.flow_file")
  expect(found.map((i) => [i.path, i.message.split(":")[0], i.severity])).toEqual(
    bad.map((_, i) => ["rules.yaml", `rule ${i + 2}`, "error"]),
  )
  // The message names no path outside the repo.
  expect(JSON.stringify(found)).not.toContain(outside)
})

test("a person's rules file is checked for its flow files too", async () => {
  const rules = [{ effect: "deny", kind: "tool", pattern: "flow shared/flows/gone.yaml" }]
  const found = await withCode(makeCompany({ "people/minh/rules.yaml": { rules } }), "rules.flow_file")
  expect(found.map((i) => [i.path, i.severity])).toEqual([["people/minh/rules.yaml", "error"]])
})

test("only a tool rule on a flow names a file: a command's pattern or another tool's may hold a path", async () => {
  const rules = [
    { effect: "deny", kind: "command", pattern: "flow shared/flows/gone.yaml" },
    { effect: "deny", kind: "tool", pattern: "mcp files read/gone.yaml" },
    { effect: "deny", kind: "tool", pattern: "flow deploy" },
    { effect: "deny", kind: "tool", pattern: "flow billing quote" },
    { effect: "deny", kind: "tool", pattern: "flow *" },
  ]
  expect(await withCode(makeCompany({ "rules.yaml": { rules } }), "rules.flow_file")).toEqual([])
})

// A rule's word with a / or ending .yaml or .yml is a file, so no flow an employee is granted may go by such a name.
test.each(["ops/echo", "echo.yaml", "echo.yml"])("a flow granted by a name that reads as a file, %s, fails lint", async (name) => {
  const chat = (grant: string, uses = "", defs = "") =>
    `id: chat\nname: chat\n${uses}${defs}nodes:\n  reply:\n    kind: agent\n    tools: ["${grant}"]\n    prompt: hi\n`
    + "    output: !str\noutput: ${reply.output}\n"
  const body = CHILD.slice(CHILD.indexOf("input:")).replaceAll(/^(?=.)/gm, "    ")
  const library = `id: lib\nname: lib\ndefs:\n  "${name}":\n    description: Say it back.\n${body}`
  const flows = {
    "an imported file": chat(name, `uses:\n  "${name}": ./echo\n`),
    "a def": chat(name, "", `defs:\n  "${name}":\n    description: Say it back.\n${body}`),
    "a library's def": chat("lib", "uses:\n  lib: ./lib\n"),
  }
  for (const [what, flow] of Object.entries(flows)) {
    const files = { "shared/flows/chat.yaml": flow, "shared/flows/echo.yaml": CHILD.replace("input:", "description: Say it back.\ninput:"), "shared/flows/lib.yaml": library }
    const [issue] = await withCode(makeCompany(files), "person.flow_invalid")
    expect([what, issue?.message]).toEqual([what, expect.stringContaining(name)])
    // The same flow under a plain name loads, so its name is what's refused.
    const plain = Object.fromEntries(Object.entries(files).map(([rel, text]) => [rel, text.replaceAll(`"${name}"`, '"plain"')]))
    expect([what, await withCode(makeCompany(plain), "person.flow_invalid")]).toEqual([what, []])
  }
})

test("a flow that grants a tool whose name holds a space, which no rule could name, fails lint", async () => {
  const flow =
    "id: chat\nname: chat\ndefs:\n  my tool:\n    description: Shout.\n    input:\n      text: !str\n" +
    "    nodes:\n      loud:\n        kind: code\n        input:\n          text: ${input.text}\n" +
    "        output: !str\n        code: return inputs.text\n    output: ${loud.output}\nnodes:\n  reply:\n" +
    '    kind: agent\n    tools: ["my tool"]\n    prompt: hi\n    output: !str\noutput: ${reply.output}\n'
  const root = makeCompany({ "shared/flows/chat.yaml": flow })
  const [issue, ...rest] = await withCode(root, "person.flow_invalid")
  expect(rest).toEqual([])
  expect(issue!.message).toContain("my tool")
})

test("a person's folders load with their access, and a relative path fails lint", async () => {
  const policy = {
    filesystem: {
      write: "workspace" as const,
      allow_read: ["~/.cargo", "~", "~ann/tools", "/data/a\0b"],
      allow_write: ["/data/shared", "envs/ml"],
    },
    network: false,
  }
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { permissions: policy }) })
  expect(loadRepo(root).people.get("minh")!.permissions).toEqual({
    ...policy, filesystem: { ...policy.filesystem, read: "workspace", deny_read: [] }, mcp_servers: [],
  })
  const found = (await withCode(root, "person.folder_invalid")).map((i) => [i.path, i.message, i.severity])
  const fix = "isn't absolute; write it as /… or as ~/… in your home"
  expect(found).toEqual([
    ["people/minh/person.yaml", `folder "~" ${fix}`, "error"],
    ["people/minh/person.yaml", `folder "~ann/tools" ${fix}`, "error"],
    ["people/minh/person.yaml", `folder "/data/a\\u0000b": embedded null byte`, "error"],
    ["people/minh/person.yaml", `folder "envs/ml" ${fix}`, "error"],
  ])
})

test("every listed folder is a lint warning saying it is unguarded, and none is refused for what it holds", async () => {
  const filesystem = { allow_read: ["~/.ssh", "~/"], allow_write: ["~/.opencorp"] }
  const root = makeCompany({
    "people/minh/person.yaml": person("minh", { permissions: { filesystem } }),
  })
  expect(await issues(root)).toEqual(new Set())
  const found = (await lint(loadRepo(root)))
    .filter((i) => i.code !== "person.folder_opens_hidden")
    .map((i) => [i.code, i.path, i.message, i.severity])
  const reads = "@minh's commands can read everything in it"
  const secrets = "list no folder that holds secrets"
  const writes = "and change anything in it, programs included, and a program in it that you run yourself runs"
    + " their change as you"
  const file = "people/minh/person.yaml"
  expect(found).toEqual([
    ["person.folder_unguarded", file, `folder "~/.ssh" is unguarded: ${reads}; ${secrets}`, "warning"],
    ["person.folder_unguarded", file, `folder "~/" is unguarded: ${reads}; ${secrets}`, "warning"],
    ["person.folder_unguarded", file, `folder "~/.opencorp" is unguarded: ${reads} ${writes}; ${secrets}`, "warning"],
  ])
})

test("a folder that holds or lies in the harnesses' private folder under /tmp fails lint, /tmp itself included", async () => {
  const top = `/tmp/opencorp-${process.getuid!()}`
  const filesystem = {
    allow_read: ["/tmp", `${top}/claude/s1`, `/private${top}`, "/tmp/../tmp/x/.."],
    // Beside it is fine.
    allow_write: ["/tmp/opencorp-shared"],
  }
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { permissions: { filesystem } }) })
  const found = (await withCode(root, "person.folder_invalid")).map((i) => i.message)
  const why = `, where the harnesses keep every session's private folders; list a folder outside it`
  expect(found).toEqual([
    `folder "/tmp" holds ${top}${why}`,
    `folder "${top}/claude/s1" lies in ${top}${why}`,
    `folder "/private${top}" lies in /private${top}${why}`,
    `folder "/tmp/../tmp/x/.." holds ${top}${why}`,
  ])
})

test("a folder the harness won't start with fails lint: the whole disk, one listed twice, a pattern, or a ':' on PATH", async () => {
  const filesystem = {
    allow_read: ["~/.cargo", "/data/env*", "/opt/a:b"],
    // A writable folder's bin isn't on PATH, so a ':' is fine there.
    allow_write: ["/", "~/.cargo/", "/data/{a,b}", "/opt/c:d"],
  }
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { permissions: { filesystem } }) })
  const found = (await withCode(root, "person.folder_invalid")).map((i) => i.message)
  expect(found).toEqual([
    `folder "/data/env*" holds *, ?, [, ], { or }, which the harnesses read as a pattern`,
    `folder "/opt/a:b" holds a ':', which can't go on PATH, where a read-only folder's bin goes`,
    `folder "/" is the whole disk, which no harness starts with; list only the folders in it you need`,
    `folder "~/.cargo/" is listed twice`,
    `folder "/data/{a,b}" holds *, ?, [, ], { or }, which the harnesses read as a pattern`,
  ])
  const unguarded = (await withCode(root, "person.folder_unguarded")).map((i) => i.message.split(" is unguarded")[0])
  expect(unguarded).toEqual([`folder "~/.cargo"`, `folder "/opt/c:d"`])
})

test.each([
  ["to read", { allow_read: ["~/data", "~/data"] }],
  ["to write", { allow_write: ["~/data", "~/data"] }],
  ["to read and to write", { allow_read: ["~/data"], allow_write: ["~/data"] }],
])("a folder listed twice, %s, fails lint once", async (_lists, filesystem) => {
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { permissions: { filesystem } }) })
  const found = (await withCode(root, "person.folder_invalid")).map((i) => i.message)
  expect(found).toEqual([`folder "~/data" is listed twice`])
})

test("a listed folder that opens a hidden path is a warning naming what it opens", async () => {
  const filesystem = {
    allow_read: ["~/.ssh", "~/.cargo", "~/Library/Caches"],
    allow_write: ["~/.config", "~/.aws/sso"],
  }
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { permissions: { filesystem } }) })
  const found = (await withCode(root, "person.folder_opens_hidden")).map((i) => [i.message, i.severity])
  expect(found).toEqual([
    [`folder "~/.ssh" opens ~/.ssh to @minh, which is hidden otherwise`, "warning"],
    [expect.stringMatching(
      /^folder "~\/\.config" opens ~\/\.config\/gcloud, .+, .+ and \d+ more to @minh, which are hidden otherwise$/), "warning"],
    [`folder "~/.aws/sso" opens part of ~/.aws to @minh, which is hidden otherwise`, "warning"],
  ])
})

test("a deny_read path the sandboxes can't hold fails lint, a person's and the company's", async () => {
  const deny_read = ["~/notes", "/data/secret", "notes", "~/env*", "/", "~/", "~/x/..", "~/notes/", "/a\0b"]
  const why = [
    `"notes" isn't absolute; write it as /… or as ~/… in your home`,
    `"~/env*" holds *, ?, [, ], { or }, which the harnesses read as a pattern`,
    `"/" is the whole disk; list only the paths in it to hide`,
    `"~/" is your whole home; list only the paths in it to hide`,
    `"~/x/.." is your whole home; list only the paths in it to hide`,
    `"~/notes/" is listed twice`,
    `"/a\\u0000b": embedded null byte`,
  ].map((text) => `deny_read path ${text}`)
  const root = makeCompany({
    "company.yaml": { name: "test-corp", ceo: "ngocbh", sandbox: { deny_read } },
    "people/minh/person.yaml": person("minh", { permissions: { filesystem: { deny_read } } }),
  })
  const shown = (code: string) => withCode(root, code).then((all) => all.map((i) => [i.path, i.message, i.severity]))
  expect(await shown("person.deny_read_invalid")).toEqual(why.map((m) => ["people/minh/person.yaml", m, "error"]))
  expect(await shown("company.deny_read_invalid")).toEqual(why.map((m) => ["company.yaml", m, "error"]))
})

test("open reads with an every-host network are a warning, and a host list's aren't", async () => {
  const at = (network: unknown, read = "system") =>
    withCode(
      makeCompany({ "people/minh/person.yaml": person("minh", { permissions: { filesystem: { read }, network } }) }),
      "person.open_reads_any_host",
    )
  expect((await at(true)).map((i) => [i.message, i.severity])).toEqual([[
    "read: system with network: true lets @minh send anything they can read, all of your machine but the hidden"
    + " paths, to any host; list the hosts they need instead", "warning",
  ]])
  expect(await at({ hosts: ["registry.npmjs.org"] })).toEqual([])
  expect(await at(false)).toEqual([])
  expect(await at(true, "workspace")).toEqual([])
})

// SOPs

test("an SOP entry with the removed gate fails to load, saying so", async () => {
  const sops = [{ flow: "../../shared/flows/chat.yaml", gate: true }]
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { sops }) })
  const found = (await lint(loadRepo(root))).filter((issue) => issue.path === "people/minh/person.yaml")
  expect(found.map((issue) => [issue.code, issue.severity, issue.message])).toEqual([
    ["repo.schema", "error", "an SOP takes flow and name, not `gate`; remove it"],
  ])
})

/** An SOP flow named `id` whose agent `work` grants `tools`, with `input` (YAML lines) under its task, and `extra`
 *  (YAML) after its nodes' first. */
function sopWith(id: string, { input = "", tools = "[]", extra = "", defs = "" } = {}): string {
  return `id: ${id}
name: ${id}
input:
  task: !str
${input}${defs}nodes:
  work:
    kind: agent
    tools: ${tools}
    input:
      task: \${input.task}
    output: !str
    prompt: "\${task}"
${extra}output: \${work.output}
`
}

const MEMORIES = "  profile: !FileMemory\n  notes: !FileMemory\n"

/** A company whose minh lists `sops` (each flow under shared/flows/), with `flows` by file name. */
function sopCompany(sops: Record<string, unknown>[], flows: Record<string, string>, more: Record<string, unknown> = {}) {
  const files: Record<string, unknown> = { "people/minh/person.yaml": person("minh", { sops }), ...more }
  for (const [file, text] of Object.entries(flows)) files[`shared/flows/${file}`] = text
  return makeCompany(files)
}

const ref = (file: string) => `../../shared/flows/${file}`

test("an SOP that reads its profile and keeps notes lints clean", async () => {
  const flow = sopWith("notes_sop", { input: MEMORIES, tools: "[{profile: [list, read, search]}, notes]" })
  const root = sopCompany([{ flow: ref("notes_sop.yaml") }], { "notes_sop.yaml": flow })
  expect(await lint(loadRepo(root))).toEqual([])
})

test("an SOP shaped as a chat is a lint error: a chat is started as a chat", async () => {
  const chatty = "  summary: !str\n  history: !list(list(Message))\n  turns: !int\n"
  const root = sopCompany([{ flow: ref("chatty.yaml") }, { flow: ref("two.yaml") }], {
    "chatty.yaml": sopWith("chatty", { input: chatty }),
    // Two of the three is no chat's job.
    "two.yaml": sopWith("two", { input: "  summary: !str\n  turns: !int\n" }),
  })
  const found = await withCode(root, "sop.chat_shaped")
  expect(found.map((issue) => [issue.path, issue.severity, issue.message])).toEqual([
    [
      "people/minh/person.yaml",
      "error",
      "../../shared/flows/chatty.yaml declares summary, history and turns, the inputs a chat's job binds; a chat is"
        + " started as a chat, not as an SOP, so take it out of sops",
    ],
  ])
  expect(await codes(root)).toEqual(new Set(["sop.chat_shaped"]))
})

test("an SOP with an input whose type has no JSON Schema is a lint error: its start's form couldn't be built", async () => {
  const defs = "typedefs:\n  Verdict: {approve: bool, none: None}\n"
  const root = sopCompany([{ flow: ref("none.yaml") }, { flow: ref("inbox.yaml") }, { flow: ref("fine.yaml") }], {
    "none.yaml": sopWith("none", { input: "  nothing: !None\n" }),
    // An inbox's items, which a typed inbox's form is built from, count too.
    "inbox.yaml": sopWith("inbox", {
      input: "  verdicts: !Inbox(Verdict)\n",
      defs,
      extra: "  heard:\n    kind: call\n    call: take\n    input:\n      from: ${input.verdicts}\n      take: all\n",
    }),
    "fine.yaml": sopWith("fine", { input: "  rounds: !int 3\n  note: !Optional(str)\n" }),
  })
  const found = await withCode(root, "sop.input_schema")
  expect(found.map((issue) => [issue.path, issue.severity, issue.message])).toEqual([
    [
      "people/minh/person.yaml",
      "error",
      "../../shared/flows/none.yaml: input 'nothing' has no JSON Schema: type_to_schema: no structured mapping for"
        + " segment type None; no form or tool can give it, so give it a type JSON describes",
    ],
    [
      "people/minh/person.yaml",
      "error",
      "../../shared/flows/inbox.yaml: input 'verdicts' has no JSON Schema: type_to_schema: no structured mapping for"
        + " segment type None; no form or tool can give it, so give it a type JSON describes",
    ],
  ])
  expect(codesOf(await lintSop(loadRepo(root), "minh", "none"))).toEqual(["sop.input_schema"])
  expect(await lintSop(loadRepo(root), "minh", "fine")).toEqual([])
})

test("the template's chat, and copies of the office's own chats, are refused as SOPs", async () => {
  const dir = tempDir()
  const root = path.join(dir, "company")
  await writeCompany(root, path.join(dir, "worktrees"), { company: "Acme", owner: { handle: "ngocbh", name: "Ngoc" } })
  for (const name of ["side_chat", "profile_manager"])
    fs.copyFileSync(path.join(OFFICE_FLOWS, `${name}.yaml`), path.join(root, "shared/flows", `${name}.yaml`))
  const sops = ["chat", "side_chat", "profile_manager"].map((name) => ({ flow: ref(`${name}.yaml`) }))
  const agent = { handle: "minh", name: "Minh", kind: "agent", title: "Engineer", manager: "ngocbh", sops }
  fs.mkdirSync(path.join(root, "people/minh"), { recursive: true })
  fs.writeFileSync(path.join(root, "people/minh/person.yaml"), writeYaml(agent))
  const found = (await lint(loadRepo(root))).filter((issue) => issue.code === "sop.chat_shaped")
  expect(found.map((issue) => issue.message.split(" ")[0])).toEqual(sops.map((sop) => sop.flow))
})

test.each([
  ["another FileMemory", "  lessons: !FileMemory\n", "lessons", "[]"],
  ["an Optional one", "  lessons: !Optional(FileMemory)\n", "lessons", "[]"],
  ["a VectorDBMemory", "  cases: !VectorDBMemory\n", "cases", "[]"],
])("an SOP's memory other than profile and notes is a lint error [%s]", async (_, input, name, tools) => {
  const root = sopCompany([{ flow: ref("mem.yaml") }], { "mem.yaml": sopWith("mem", { input: MEMORIES + input, tools }) })
  const found = await withCode(root, "sop.memory_input")
  expect(found.map((issue) => [issue.path, issue.message])).toEqual([
    [
      "people/minh/person.yaml",
      `../../shared/flows/mem.yaml declares the memory ${name}; the office binds only profile, the person's profile,`
        + " and notes, the SOP's own notes, so remove it",
    ],
  ])
})

test.each(["profile", "notes"])("an SOP's %s that isn't a FileMemory is a lint error", async (name) => {
  const input = name === "profile" ? "  profile: !VectorDBMemory\n" : "  notes: !VectorDBMemory\n"
  const root = sopCompany([{ flow: ref("mem.yaml") }], { "mem.yaml": sopWith("mem", { input }) })
  const found = await withCode(root, "sop.memory_input")
  expect(found.map((issue) => issue.message)).toEqual([
    `../../shared/flows/mem.yaml's ${name} input isn't a FileMemory; the office binds a FileMemory there, so declare`
      + ` \`${name}: !FileMemory\``,
  ])
})

test("an SOP may leave profile and notes out, or take them as Optional", async () => {
  const optional = "  profile: !Optional(FileMemory)\n  notes: !Optional(FileMemory)\n"
  const root = sopCompany([{ flow: ref("bare.yaml") }, { flow: ref("opt.yaml") }], {
    "bare.yaml": sopWith("bare"),
    "opt.yaml": sopWith("opt", { input: optional, tools: "[{profile: [read]}, notes]" }),
  })
  expect(await lint(loadRepo(root))).toEqual([])
})

/** A def `keep` whose agent grants `{mem: [<tools>]}` of its memory input `mem`. */
function keepDef(tools: string): string {
  return `defs:
  keep:
    input:
      mem: !FileMemory
      text: !str
    nodes:
      note:
        kind: agent
        tools: [{mem: [${tools}]}]
        input:
          text: \${input.text}
        output: !str
        prompt: "\${text}"
    output: \${note.output}
`
}

/** A call node `kept` that runs def `keep` with the input memory `from` as its `mem`. */
const keepCall = (from: string) =>
  `  kept:\n    kind: call\n    call: keep\n    input:\n      mem: \${input.${from}}\n      text: \${work.output}\n`

/** A library `notebook` (`shared/flows/notebook.yaml`) whose def `keep` grants its agent `{mem: [<tools>]}`. */
const notebook = (tools: string) => keepDef(tools).replace("defs:", "id: notebook\nname: notebook\ndefs:")

/** The `uses:` that imports library `notebook`, and a call node `kept` that runs its def `keep` with the input memory
 *  `from` as its `mem`. */
const NOTEBOOK_USES = "uses:\n  notebook: ./notebook\n"
const notebookCall = (from: string) => keepCall(from).replace("call: keep", "call: {notebook: keep}")

/** A CODE node `logged` whose input is `call`, a `call(...)` written as a binding's whole value. */
const inlineCall = (call: string) =>
  `  logged:\n    kind: code\n    input:\n      done: ${call}\n    output: !str\n    code: return "ok"\n`

/** A def `keep` of a memory input `mem` (and a `text`) whose CODE node `logged` makes the inline call `call`. */
const inlineDef = (call: string) => "defs:\n  keep:\n    input:\n      mem: !FileMemory\n      text: !str\n    nodes:\n"
  + inlineCall(call).trimEnd().replace(/^/gmu, "    ") + "\n    output: ${logged.output}\n"

test.each([
  ["a whole grant", { tools: "[profile]" }, "append, create, delete, edit, list, read, rewrite and search", {}],
  ["a write tool", { tools: "[{profile: [read, append]}]" }, "append and read", {}],
  ["a TOOL node", { extra: "  log:\n    kind: call\n    call: {profile: append}\n    input:\n      path: log.md\n      text: ${work.output}\n" }, "append", {}],
  ["a child flow's agent", { defs: keepDef("read, edit"), extra: keepCall("profile") }, "edit and read", {}],
  ["a library's def", { defs: NOTEBOOK_USES, extra: notebookCall("profile") }, "rewrite", { "notebook.yaml": notebook("rewrite") }],
  ["an inline call(...)", { extra: inlineCall("call(profile.create, path=a.md, text=x)") }, "create", {}],
  ["a child flow's inline call(...)", { defs: inlineDef("call(mem.delete, path=a.md)"), extra: keepCall("profile") }, "delete", {}],
])("an SOP that may write the profile is a lint error [%s]", async (_, parts, tools, files: Record<string, string>) => {
  const root = sopCompany([{ flow: ref("w.yaml") }], { "w.yaml": sopWith("w", { input: MEMORIES, ...parts }), ...files })
  const found = await withCode(root, "sop.profile_write")
  expect(found.map((issue) => [issue.path, issue.message])).toEqual([
    [
      "people/minh/person.yaml",
      `../../shared/flows/w.yaml may write the profile: it can call ${tools} on it; the profile is read-only to an SOP,`
        + " so grant only its list, read and search tools",
    ],
  ])
  expect(await codes(root)).toEqual(new Set(["sop.profile_write"]))
  expect(codesOf(await lintSop(loadRepo(root), "minh", "w"))).toEqual(["sop.profile_write"])
})

test("an SOP that only reads the profile, and writes its notes in a child flow, lints clean", async () => {
  const flow = sopWith("r", { input: MEMORIES, tools: "[{profile: [read]}]", defs: keepDef("append"), extra: keepCall("notes") })
  const root = sopCompany([{ flow: ref("r.yaml") }], { "r.yaml": flow })
  expect(await lint(loadRepo(root))).toEqual([])
  const reads = sopWith("r", { input: MEMORIES, defs: keepDef("read, search"), extra: keepCall("profile") })
  expect(await lint(loadRepo(sopCompany([{ flow: ref("r.yaml") }], { "r.yaml": reads })))).toEqual([])
})

test("an SOP that writes only its notes lints clean, however it writes them", async () => {
  const notes = sopWith("n", {
    input: MEMORIES,
    tools: "[{profile: [list, read, search]}, notes]",
    defs: NOTEBOOK_USES + keepDef("append, edit"),
    extra: keepCall("notes") + notebookCall("notes").replace("kept:", "noted:")
      + inlineCall("call(notes.rewrite, path=a.md, text=x)")
      + "  log:\n    kind: call\n    call: {notes: delete}\n    input:\n      path: b.md\n",
  })
  const root = sopCompany([{ flow: ref("n.yaml") }], { "n.yaml": notes, "notebook.yaml": notebook("create") })
  expect(await lint(loadRepo(root))).toEqual([])
  expect(await lintSop(loadRepo(root), "minh", "n")).toEqual([])
})

test("an SOP's file stem that isn't a name is a lint error until the entry names it", async () => {
  const root = sopCompany([{ flow: ref("Fix Bugs.yaml") }], { "Fix Bugs.yaml": sopWith("fix") })
  const found = await withCode(root, "sop.name_invalid")
  expect(found.map((issue) => [issue.path, issue.message])).toEqual([
    [
      "people/minh/person.yaml",
      `../../shared/flows/Fix Bugs.yaml is named "Fix Bugs" after its file, which isn't an SOP name: lowercase`
        + " letters and digits, with single - or _ between them; give the entry a name, such as `name: fix-bugs`",
    ],
  ])
  const named = sopCompany([{ flow: ref("Fix Bugs.yaml"), name: "fix-bugs" }], { "Fix Bugs.yaml": sopWith("fix") })
  expect(await lint(loadRepo(named))).toEqual([])
})

test("a person lists an SOP name once", async () => {
  const sops = [{ flow: ref("a.yaml") }, { flow: ref("b.yaml") }, { flow: ref("a.yaml") }, { flow: ref("b.yaml"), name: "a" }]
  const root = sopCompany(sops, { "a.yaml": sopWith("a"), "b.yaml": sopWith("b") })
  const found = await withCode(root, "sop.listed_twice")
  expect(found.map((issue) => [issue.path, issue.message])).toEqual([
    ["people/minh/person.yaml", "the SOP name a is listed 3 times; list each SOP once"],
  ])
})

test("an SOP name names one flow across the company", async () => {
  const thanh = person("minh", { handle: "thanh", name: "Thanh", sops: [{ flow: ref("b.yaml"), name: "fix" }] })
  const root = sopCompany([{ flow: ref("a.yaml"), name: "fix" }], { "a.yaml": sopWith("a"), "b.yaml": sopWith("b") }, {
    "people/thanh/person.yaml": thanh,
    "people/thanh/memory/profile.md": "# Thanh\n",
  })
  const found = await withCode(root, "sop.name_clash")
  const message = "the SOP name fix names shared/flows/a.yaml (@minh) and shared/flows/b.yaml (@thanh); every run of"
    + " one SOP shares its notes, so give each flow its own name"
  expect(found.map((issue) => [issue.path, issue.message])).toEqual([
    ["people/minh/person.yaml", message],
    ["people/thanh/person.yaml", message],
  ])
  expect(await codes(root)).toEqual(new Set(["sop.name_clash"]))
})

test("people may list one SOP, by any path to its file", async () => {
  const thanh = person("minh", { handle: "thanh", name: "Thanh", sops: [{ flow: "../../shared/flows/../flows/a.yaml" }] })
  const root = sopCompany([{ flow: ref("a.yaml") }], { "a.yaml": sopWith("a") }, {
    "people/thanh/person.yaml": thanh,
    "people/thanh/memory/profile.md": "# Thanh\n",
  })
  expect(await lint(loadRepo(root))).toEqual([])
})

test("a person who lists one flow under two names gets a warning: each name keeps its own notes", async () => {
  const sops = [
    { flow: ref("a.yaml") },
    { flow: "../../shared/flows/../flows/a.yaml", name: "a-again" },
    { flow: ref("b.yaml"), name: "b" },
  ]
  const root = sopCompany(sops, { "a.yaml": sopWith("a"), "b.yaml": sopWith("b") })
  expect(await codes(root)).toEqual(new Set())
  const found = await withCode(root, "sop.flow_named_twice")
  expect(found.map((issue) => [issue.path, issue.severity, issue.message])).toEqual([
    [
      "people/minh/person.yaml",
      "warning",
      "../../shared/flows/a.yaml is listed under the names a and a-again, and each name keeps its own notes; list the"
        + " flow once",
    ],
  ])
})

/** The codes of `issues`, in order. */
const codesOf = (issues: readonly { code: string }[]) => issues.map((issue) => issue.code)

test("one SOP's lint is the company lint's errors about that SOP, and none about the others", async () => {
  const chatty = "  summary: !str\n  history: !list(list(Message))\n  turns: !int\n"
  const sops = [{ flow: ref("good.yaml") }, { flow: ref("chatty.yaml") }, { flow: ref("gone.yaml") }]
  const root = sopCompany(sops, { "good.yaml": sopWith("good"), "chatty.yaml": sopWith("chatty", { input: chatty }) })
  const repo = loadRepo(root)
  expect(await lintSop(repo, "minh", "good")).toEqual([])
  expect(codesOf(await lintSop(repo, "minh", "chatty"))).toEqual(["sop.chat_shaped"])
  expect(codesOf(await lintSop(repo, "minh", "gone"))).toEqual(["person.flow_missing"])
  // Each is what the company's lint says of it.
  const all = await lint(repo)
  for (const name of ["chatty", "gone"]) {
    for (const issue of await lintSop(repo, "minh", name)) expect(all).toContainEqual(issue)
  }
  expect(() => lintSop(repo, "minh", "nope")).toThrow(RangeError)
  // But a listed flow that doesn't load hides the module aliases it gives: no SOP of the company starts.
  const broken = sopCompany([{ flow: ref("good.yaml") }, { flow: ref("broken.yaml") }], {
    "good.yaml": sopWith("good"),
    "broken.yaml": "id: broken\nnodes: [",
  })
  expect(codesOf(await lintSop(loadRepo(broken), "minh", "good"))).toEqual(["flow.aliases_unknown"])
  expect(codesOf(await lintSop(loadRepo(broken), "minh", "broken"))).toEqual(["person.flow_invalid"])
})

test("one SOP's lint names a name listed twice or naming two flows, a profile write, and a flow listed under two names has its problems under both", async () => {
  const thanh = person("minh", { handle: "thanh", name: "Thanh", sops: [{ flow: ref("b.yaml"), name: "fix" }] })
  const writes = sopWith("w", { input: MEMORIES, tools: "[profile]" })
  const sops = [
    { flow: ref("a.yaml"), name: "fix" },
    { flow: ref("w.yaml") },
    { flow: ref("w.yaml"), name: "w-again" },
    { flow: ref("a.yaml"), name: "twice" },
    { flow: ref("a.yaml"), name: "twice" },
  ]
  const root = sopCompany(sops, { "a.yaml": sopWith("a"), "b.yaml": sopWith("b"), "w.yaml": writes }, {
    "people/thanh/person.yaml": thanh,
    "people/thanh/memory/profile.md": "# Thanh\n",
  })
  const repo = loadRepo(root)
  expect(codesOf(await lintSop(repo, "minh", "fix"))).toEqual(["sop.name_clash"])
  expect(codesOf(await lintSop(repo, "thanh", "fix"))).toEqual(["sop.name_clash"])
  expect(codesOf(await lintSop(repo, "minh", "twice"))).toEqual(["sop.listed_twice"])
  // The warning that one flow keeps two names' notes isn't an error.
  expect(codesOf(await lintSop(repo, "minh", "w"))).toEqual(["sop.profile_write"])
  expect(codesOf(await lintSop(repo, "minh", "w-again"))).toEqual(["sop.profile_write"])
})

test("one SOP's lint refuses an SOP whose agent grants ask_user", async () => {
  const asks = sopWith("asks", { tools: "[ask_user]" })
  const root = sopCompany([{ flow: ref("asks.yaml") }], { "asks.yaml": asks })
  expect(codesOf(await lintSop(loadRepo(root), "minh", "asks"))).toEqual(["flow.ask_user"])
})

/** An SOP `id` whose own step calls the module at `ref` (from shared/flows/) as `alias`, or, with `child`, calls that
 *  child flow file, which does. */
function moduleSop(id: string, alias: string, child?: string): string {
  const uses = child === undefined ? `  ${alias}: ../../shared/flows/crm.ts\n` : `  ${child}: ${child}\n`
  const call = child === undefined ? `{${alias}: lookup}` : child
  return `id: ${id}\nname: ${id}\nuses:\n${uses}nodes:\n  looked:\n    kind: call\n    call: ${call}\n`
    + `output: \${looked.output}\n`
}

test("one SOP's lint refuses it when a module it reaches has another alias anywhere in the company, whichever file the company lint names", async () => {
  // A child flow file of minh's SOPs, which imports the module as `money`.
  const pricing = "id: pricing\nname: pricing\nuses:\n  money: ../../shared/flows/crm.ts\nnodes:\n  looked:\n"
    + "    kind: call\n    call: {money: lookup}\noutput: ${looked.output}\n"
  const sops = ["same", "aliased", "nested", "plain"].map((name) => ({ flow: `${name}.yaml` }))
  const root = makeCompany({
    "shared/flows/chat.yaml": CRM_CHAT,
    "shared/flows/crm.ts": crmModule(),
    "people/minh/person.yaml": person("minh", { main: "../../shared/flows/chat.yaml", sops }),
    "people/minh/same.yaml": moduleSop("same", "crm"),
    "people/minh/aliased.yaml": moduleSop("aliased", "money"),
    "people/minh/nested.yaml": moduleSop("nested", "", "pricing"),
    "people/minh/pricing.yaml": pricing,
    "people/minh/plain.yaml": sopWith("plain"),
  })
  const repo = loadRepo(root)
  for (const sop of ["aliased", "nested"]) expect(codesOf(await lintSop(repo, "minh", sop))).toEqual(["flow.module_aliases"])
  // The company lint names one of the files; the SOP is refused all the same.
  expect((await lint(repo)).some((issue) => issue.code === "flow.module_aliases")).toBe(true)
  // An SOP that calls the module by `crm` is refused too: either alias is a way round a rule on the other. One that
  // calls no module is clean.
  expect(codesOf(await lintSop(repo, "minh", "same"))).toEqual(["flow.module_aliases"])
  expect(await lintSop(repo, "minh", "plain")).toEqual([])
  const [issue] = await lintSop(repo, "minh", "aliased")
  expect(issue!.message).toBe("aliased.yaml calls tool module shared/flows/crm.ts, which the company's flows import as"
    + " `crm` in shared/flows/chat.yaml and `money` in people/minh/aliased.yaml; tool rules name a module by its alias,"
    + " so give it one alias in every flow")
})

test("a module an SOP imports through a uses: value lint can't read as a path is still known by its alias: Yian's flow says it", async () => {
  // `!include(str)` and a quoted `!include` both load the module as `money` in Yian.
  for (const [value, files] of [
    ["!include(str) money.ref", { "people/minh/money.ref": "../../shared/flows/crm.ts" }],
    ['!include "money ref.txt"', { "people/minh/money ref.txt": "../../shared/flows/crm.ts" }],
  ] as const) {
    const aliased = `id: aliased\nname: aliased\nuses:\n  money: ${value}\nnodes:\n  looked:\n    kind: call\n`
      + "    call: {money: lookup}\noutput: ${looked.output}\n"
    const root = makeCompany({
      "shared/flows/chat.yaml": CRM_CHAT,
      "shared/flows/crm.ts": crmModule(),
      "people/minh/person.yaml": person("minh", { main: "../../shared/flows/chat.yaml", sops: [{ flow: "aliased.yaml" }] }),
      "people/minh/aliased.yaml": aliased,
      ...files,
    })
    const repo = loadRepo(root)
    const own = codesOf(await lintSop(repo, "minh", "aliased"))
    expect([value, own.includes("flow.module_aliases")]).toEqual([value, true])
    const all = (await lint(repo)).filter((issue) => issue.severity === "error").map((issue) => issue.code)
    expect([value, all.includes("flow.module_aliases")]).toEqual([value, true])
  }
})

test("a uses: value lint can't read as a path is a lint error, never a silent pass", async () => {
  const unread = "id: unread\nname: unread\nuses:\n  money: !include(str) money.ref\nnodes:\n  work:\n    kind: agent\n"
    + "    output: !str\n    prompt: hi\noutput: ${work.output}\n"
  const root = makeCompany({
    "shared/flows/crm.ts": crmModule(),
    "people/minh/person.yaml": person("minh", { sops: [{ flow: "unread.yaml" }] }),
    "people/minh/unread.yaml": unread,
    "people/minh/money.ref": "../../shared/flows/crm.ts",
  })
  const repo = loadRepo(root)
  const found = await withCode(root, "flow.uses_unread")
  expect(found.map((issue) => [issue.path, issue.severity, issue.message])).toEqual([[
    "people/minh/unread.yaml",
    "error",
    "the office's lint can't read the uses: entry money as a path, so it can't tell whether it imports a tool module,"
      + " which the rules on tool modules name by its alias; write the path plainly, as money: ./path",
  ]])
  expect(codesOf(await lintSop(repo, "minh", "unread"))).toContain("flow.uses_unread")
})

test("an SOP's alias check counts the company's aliases at HEAD too, beside those at the thread's commit", async () => {
  const sops = [{ flow: "aliased.yaml" }]
  const atStart = makeCompany({
    "shared/flows/crm.ts": crmModule(),
    "people/minh/person.yaml": person("minh", { sops }),
    "people/minh/aliased.yaml": moduleSop("aliased", "money"),
  })
  expect(await lintSop(loadRepo(atStart), "minh", "aliased")).toEqual([])
  // HEAD's chat imports the module as `crm`, which a rule at HEAD can name.
  const head = makeCompany({
    "shared/flows/chat.yaml": CRM_CHAT,
    "shared/flows/crm.ts": crmModule(),
    "people/minh/person.yaml": person("minh", { main: "../../shared/flows/chat.yaml", sops }),
    "people/minh/aliased.yaml": moduleSop("aliased", "money"),
  })
  const both = await lintSop(loadRepo(atStart), "minh", "aliased", { head: loadRepo(head) })
  expect(codesOf(both)).toEqual(["flow.module_aliases"])
  expect(both[0]!.message).toContain("`crm` in shared/flows/chat.yaml and `money` in people/minh/aliased.yaml")
})

/** A chat flow whose agent grants the tool module at `ref` as `crm`. */
const crmChatAt = (ref: string) => CRM_CHAT.replace("crm: ./crm.ts", `crm: ${ref}`)

/** minh's SOP `aliased` at a commit: its flow, the module files by path, and minh's main flow when given. */
function sopAt(sop: string, files: Record<string, string>, main: string | null = null): string {
  return makeCompany({
    "people/minh/person.yaml": person("minh", { ...(main === null ? {} : { main }), sops: [{ flow: "aliased.yaml" }] }),
    "people/minh/aliased.yaml": sop,
    ...files,
  })
}

/** What HEAD reads for SOP `aliased` started at `atStart`. */
async function fromStart(atStart: string, head: string) {
  return lintSop(loadRepo(atStart), "minh", "aliased", { head: loadRepo(head) })
}

/** The message of a module the thread's commit has that HEAD changed. */
const changed = (file: string) => `aliased.yaml calls tool module ${file}, which changed since the thread's commit;`
  + " start it at HEAD"

test("an SOP started at an older commit is refused when a module it reaches changed at HEAD: moved, edited or a link", async () => {
  const atStart = sopAt(moduleSop("aliased", "money"), { "shared/flows/crm.ts": crmModule() })
  const chat = "../../shared/flows/chat.yaml"
  // Moved and edited, imported as `crm` everywhere: a rule at HEAD names it, and its old path is gone.
  const moved = sopAt(moduleSop("aliased", "crm").replace("shared/flows/crm.ts", "shared/tools/crm.ts"), {
    "shared/tools/crm.ts": crmModule("// moved"),
    "shared/flows/chat.yaml": crmChatAt("../tools/crm.ts"),
  }, chat)
  // Edited in place.
  const edited = sopAt(moduleSop("aliased", "money"), { "shared/flows/crm.ts": crmModule("// edited") })
  // Moved past a decoy of the same name, or with a link at the old path to the new one.
  const decoyed = sopAt(moduleSop("aliased", "money"), {
    "shared/flows/crm.ts": crmModule("// a decoy"),
    "shared/tools/crm.ts": crmModule(),
    "shared/flows/chat.yaml": crmChatAt("../tools/crm.ts"),
  }, chat)
  const linked = sopAt(moduleSop("aliased", "money"), {
    "shared/tools/crm.ts": crmModule("// moved and edited"),
    "shared/flows/chat.yaml": crmChatAt("../tools/crm.ts"),
  }, chat)
  fs.symlinkSync("../tools/crm.ts", path.join(linked, "shared/flows/crm.ts"))
  for (const head of [moved, edited, decoyed, linked]) {
    const found = await fromStart(atStart, head)
    expect(found.map((issue) => [issue.code, issue.message])).toEqual([["flow.module_not_at_head", changed("shared/flows/crm.ts")]])
  }
  // Unchanged at HEAD, it is checked against HEAD's aliases as they are; at HEAD itself nothing is older.
  const same = sopAt(moduleSop("aliased", "money"), { "shared/flows/crm.ts": crmModule() })
  expect(await fromStart(atStart, same)).toEqual([])
  expect(await lintSop(loadRepo(moved), "minh", "aliased", { head: loadRepo(moved) })).toEqual([])
})

test("two modules with the same content are two modules: a copy under another alias isn't refused", async () => {
  const stub = "export {}\n"
  const granting = (id: string, alias: string) => `id: ${id}\nname: ${id}\nuses:\n  ${alias}: ./${alias}.ts\nnodes:\n`
    + `  work:\n    kind: agent\n    tools: [${alias}]\n    output: !str\n    prompt: hi\noutput: \${work.output}\n`
  const root = sopAt(granting("aliased", "money"), {
    "people/minh/money.ts": stub,
    "shared/flows/chat.yaml": granting("chat", "crm"),
    "shared/flows/crm.ts": stub,
  }, "../../shared/flows/chat.yaml")
  expect(await lintSop(loadRepo(root), "minh", "aliased")).toEqual([])
})

test("a company flow that doesn't load refuses an SOP's start, naming it: its module aliases can't be known", async () => {
  // The chat calls a child file that isn't there, so it doesn't load.
  const broken = CRM_CHAT.replace("uses:\n  crm: ./crm.ts\n", "uses:\n  crm: ./crm.ts\n  gone: gone\n")
    .replace("tools: [crm]", "tools: [crm, gone]")
  const files = { "shared/flows/crm.ts": crmModule() }
  const atStart = sopAt(moduleSop("aliased", "crm"), files, "../../shared/flows/chat.yaml")
  fs.writeFileSync(path.join(atStart, "shared/flows/chat.yaml"), CRM_CHAT)
  const head = sopAt(moduleSop("aliased", "crm"), { ...files, "shared/flows/chat.yaml": broken }, "../../shared/flows/chat.yaml")
  for (const found of [await fromStart(atStart, head), await lintSop(loadRepo(head), "minh", "aliased")]) {
    expect(found.map((issue) => [issue.code, issue.message])).toEqual([[
      "flow.aliases_unknown",
      "@minh's flow ../../shared/flows/chat.yaml doesn't load, so its module aliases can't be known and no SOP starts"
        + " until it does",
    ]])
  }
  expect(await lintSop(loadRepo(atStart), "minh", "aliased")).toEqual([])
})

test("a main flow written as an absolute ref counts as the worker reads it, under its person's folder", async () => {
  const root = sopAt(moduleSop("aliased", "money"), {
    "shared/flows/crm.ts": crmModule(),
    "people/minh/chat.yaml": crmChatAt("../../shared/flows/crm.ts"),
  }, "/chat.yaml")
  expect(codesOf(await lintSop(loadRepo(root), "minh", "aliased"))).toEqual(["flow.module_aliases"])
})

test("a module an SOP reaches must be a regular file inside the repo: a link out of it, or a FIFO, refuses it quickly", async () => {
  const outside = tempDir()
  fs.writeFileSync(path.join(outside, "crm.ts"), crmModule())
  const out = sopAt(moduleSop("aliased", "money").replace("../../shared/flows/crm.ts", "./out.ts"), {})
  fs.symlinkSync(path.join(outside, "crm.ts"), path.join(out, "people/minh/out.ts"))
  expect((await lintSop(loadRepo(out), "minh", "aliased")).length).toBeGreaterThan(0)
  const piped = sopAt(moduleSop("aliased", "money").replace("../../shared/flows/crm.ts", "./pipe.ts"), {})
  fifo(path.join(piped, "people/minh/fifo"))
  fs.symlinkSync("./fifo", path.join(piped, "people/minh/pipe.ts"))
  // The FIFO's writer frees a blocked read after 3 s: a lint that waited on it would take that long.
  const began = performance.now()
  expect((await lintSop(loadRepo(piped), "minh", "aliased")).length).toBeGreaterThan(0)
  expect(performance.now() - began).toBeLessThan(2500)
})

test("an SOP's own flow that doesn't load at HEAD refuses its start from an older commit: its aliases there can't be known", async () => {
  const atStart = sopAt(moduleSop("aliased", "money"), { "shared/flows/crm.ts": crmModule() })
  // At HEAD the SOP imports the module as `crm`, but calls a child file that isn't there.
  const broken = moduleSop("aliased", "crm").replace("uses:\n", "uses:\n  gone: gone\n")
  const head = sopAt(broken, { "shared/flows/crm.ts": crmModule() })
  const found = await fromStart(atStart, head)
  expect(found.map((issue) => [issue.code, issue.message])).toEqual([[
    "flow.aliases_unknown",
    "@minh's flow aliased.yaml doesn't load, so its module aliases can't be known and no SOP starts until it does",
  ]])
})

test("a person.yaml that doesn't load refuses an SOP's start, at the commit or HEAD: that person's aliases can't be known", async () => {
  const kai = { ...person("minh", { handle: "kai", name: "Kai" }), titel: "Engineer" }
  const files = { "shared/flows/crm.ts": crmModule(), "people/kai/person.yaml": writeYaml(kai) }
  const withTypo = sopAt(moduleSop("aliased", "money"), files)
  const clean = sopAt(moduleSop("aliased", "money"), { "shared/flows/crm.ts": crmModule() })
  const message = "people/kai/person.yaml doesn't load, so the module aliases of its person's flows can't be known and"
    + " no SOP starts until it does"
  for (const found of [await lintSop(loadRepo(withTypo), "minh", "aliased"), await fromStart(clean, withTypo)]) {
    expect(found.map((issue) => [issue.code, issue.path, issue.message])).toEqual([
      ["flow.aliases_unknown", "people/kai/person.yaml", message],
    ])
  }
})

test("the flows the office runs that no one lists count too: every shared flow, which must load", async () => {
  const sideChat = crmChatAt("./crm.ts").replace("id: chat\nname: chat", "id: side_chat\nname: side_chat")
  const root = sopAt(moduleSop("aliased", "money"), {
    "shared/flows/crm.ts": crmModule(),
    "shared/flows/side_chat.yaml": sideChat,
  })
  const found = await lintSop(loadRepo(root), "minh", "aliased")
  expect(codesOf(found)).toEqual(["flow.module_aliases"])
  expect(found[0]!.message).toContain("`crm` in shared/flows/side_chat.yaml and `money` in people/minh/aliased.yaml")
  const broken = sopAt(moduleSop("aliased", "money"), {
    "shared/flows/crm.ts": crmModule(),
    "shared/flows/side_chat.yaml": "id: side_chat\nnodes: [",
  })
  expect((await lintSop(loadRepo(broken), "minh", "aliased")).map((issue) => [issue.code, issue.message])).toEqual([[
    "flow.aliases_unknown",
    "shared/flows/side_chat.yaml doesn't load, so its module aliases can't be known and no SOP starts until it does",
  ]])
})

/** Each lint error in the repo at `root`, as `[code, path]`, duplicates kept. */
async function errorsAt(root: string): Promise<[string, string][]> {
  return (await lint(loadRepo(root))).filter((issue) => issue.severity === "error").map((issue) => [issue.code, issue.path])
}

test("a shared flow no one lists that doesn't load fails the company's lint once, as it refuses every SOP's start", async () => {
  const root = sopAt(moduleSop("aliased", "money"), {
    "shared/flows/crm.ts": crmModule(),
    "shared/flows/side_chat.yaml": "id: side_chat\nnodes: [",
  })
  // A second name for the file is the same flow.
  fs.symlinkSync("side_chat.yaml", path.join(root, "shared/flows/side_link.yaml"))
  const unknown: [string, string][] = [["flow.aliases_unknown", "shared/flows/side_chat.yaml"]]
  expect(await errorsAt(root)).toEqual(unknown)
  const started = await lintSop(loadRepo(root), "minh", "aliased")
  expect(started.map((issue) => [issue.code, issue.path])).toEqual(unknown)
  // The company's lint also says why it doesn't load, which a refused start doesn't tell.
  const [linted] = await withCode(root, "flow.aliases_unknown")
  expect(linted!.message).toStartWith(`${started[0]!.message}: `)
  expect(linted!.message.length).toBeGreaterThan(started[0]!.message.length + 2)
  expect(linted!.message).not.toContain(root)
})

test("a flow someone lists that doesn't load is their error alone, though it lies in shared/flows", async () => {
  const broken = "id: chat\nnodes: ["
  expect(await errorsAt(makeCompany({ "shared/flows/chat.yaml": broken }))).toEqual([
    ["person.flow_invalid", "people/minh/person.yaml"],
  ])
  const sop = makeCompany({
    "shared/flows/drive.yaml": broken,
    "people/minh/person.yaml": person("minh", { sops: [{ flow: "../../shared/flows/drive.yaml" }] }),
  })
  expect(await errorsAt(sop)).toEqual([["person.flow_invalid", "people/minh/person.yaml"]])
})

test("an SOP's module too large to compare with HEAD's refuses a start at an older commit, saying so", async () => {
  const big = crmModule(`// ${"x".repeat(MAX_MODULE_FILE)}`)
  const atStart = sopAt(moduleSop("aliased", "money"), { "shared/flows/crm.ts": big })
  const head = sopAt(moduleSop("aliased", "money"), { "shared/flows/crm.ts": big })
  expect((await fromStart(atStart, head)).map((issue) => [issue.code, issue.message])).toEqual([[
    "flow.module_not_at_head",
    "aliased.yaml calls tool module shared/flows/crm.ts, which is too large to compare with HEAD's (over 4 MiB); start"
      + " it at HEAD",
  ]])
})

test("an SOP whose start takes messages, of any type that can hold one, lints clean: its start signs or refuses them", async () => {
  const defs = "typedefs:\n  Holder: {title: str, said: list(Message), meta: dict(str;str)}\n"
  const inputs: Record<string, string> = {
    said: "said: !Message",
    anything: "what: !Any\n  more: !Optional(object)",
    held: "held: !Holder",
    tagged: "tags: !dict(str;str)\n  picked: !dict(str;Literal(user;assistant))",
    deep: "deep: !Optional(dict(str;dict(str;Optional(str))))",
  }
  const typed = Object.entries(inputs).map(([name, input]) => [name, sopWith(name, { input: `  ${input}\n`, defs })])
  const flows = { ...FORGED_SOPS, ...Object.fromEntries(typed) } as Record<string, string>
  const names = Object.keys(flows)
  const files = Object.fromEntries(names.map((name) => [`${name}.yaml`, flows[name]!]))
  const root = sopCompany(names.map((name) => ({ flow: ref(`${name}.yaml`) })), files)
  expect(await codes(root)).toEqual(new Set())
  for (const name of names) expect(await lintSop(loadRepo(root), "minh", name)).toEqual([])
})

// Fillings (yian's flow templates): an SOP entry may name a filling, which fills a flow template's holes.

/** A flow template in shared/flows/: its agent triages for `{{company}}`, and its `severity` input defaults to
 *  `{{severity}}`. With `uses`, its step calls the module at that path as `crm` first. */
function triageTemplate({ uses }: { uses?: string } = {}): string {
  const head = uses === undefined ? "" : `uses:\n  crm: ${uses}\n`
  const looked = uses === undefined ? "" : "  looked:\n    kind: call\n    call: {crm: lookup}\n"
  return `id: triage
name: triage
version: "1"
${head}input:
  issue: !str
  severity: !str {{severity}}
nodes:
${looked}  work:
    kind: agent
    input:
      issue: \${input.issue}
      severity: \${input.severity}
    output: !str
    prompt: "Triage \${issue} for {{company}} at \${severity}."
output: \${work.output}
`
}

/** The company's layer: it fills `company` and leaves `severity` open, so it is a flow template too. */
const ACME_TRIAGE = "id: acme_triage\nname: Acme triage\nversion: \"1\"\ntemplate: ./triage@1\nfill:\n  company: Acme\n"

/** A person's filling `id` of the flow template `template` (a `uses:` ref from people/minh/sops/), with `fill`. */
function filling(id: string, template: string, fill: Record<string, string>): string {
  const fills = Object.entries(fill).map(([hole, value]) => `  ${hole}: ${value}\n`).join("")
  return `id: ${id}\ntemplate: ${template}\nfill:\n${fills}`
}

/** A company whose minh lists `sops`, with the triage template and the company's layer in shared/flows/, and `files`. */
function fillingCompany(sops: Record<string, unknown>[], files: Record<string, unknown>, template = triageTemplate()) {
  return makeCompany({
    "people/minh/person.yaml": person("minh", { sops }),
    "shared/flows/triage.yaml": template,
    "shared/flows/acme_triage.yaml": ACME_TRIAGE,
    ...files,
  })
}

test("a filling listed in sops: is an SOP named by its filling's id, and lints clean; a flow template beside it is no error", async () => {
  const kai = filling("kai_triage", "../../../shared/flows/triage@1", { company: "Kai", severity: "low" })
  const root = fillingCompany([{ flow: "sops/triage.yaml" }], { "people/minh/sops/triage.yaml": kai })
  const repo = loadRepo(root)
  expect(repo.people.get("minh")!.sops).toEqual([{ flow: "sops/triage.yaml", name: "kai_triage" }])
  expect(await lint(repo)).toEqual([])
  expect(await lintSop(repo, "minh", "kai_triage")).toEqual([])
})

test("a person's filling of the company's filling, which leaves a hole open, lints clean; the company's layer alone is no SOP", async () => {
  const minh = filling("minh_triage", "../../../shared/flows/acme_triage@1", { severity: "high" })
  const sops = [{ flow: "sops/triage.yaml" }, { flow: "../../shared/flows/acme_triage.yaml" }]
  const root = fillingCompany(sops, { "people/minh/sops/triage.yaml": minh })
  const repo = loadRepo(root)
  expect(repo.people.get("minh")!.sops.map((sop) => sop.name)).toEqual(["minh_triage", "acme_triage"])
  expect(await lintSop(repo, "minh", "minh_triage")).toEqual([])
  const found = await withCode(root, "person.flow_template")
  expect(found.map((issue) => [issue.path, issue.severity, issue.message])).toEqual([[
    "people/minh/person.yaml",
    "error",
    "../../shared/flows/acme_triage.yaml leaves the hole severity open: an SOP runs a filling that fills every hole of"
      + " its flow template",
  ]])
})

test("a filling that leaves a hole open is refused at lint, naming the hole", async () => {
  const open = filling("open_triage", "../../../shared/flows/triage@1", { company: "Kai" })
  const root = fillingCompany([{ flow: "sops/open.yaml" }], { "people/minh/sops/open.yaml": open })
  const repo = loadRepo(root)
  expect(await codes(root)).toEqual(new Set(["person.flow_template"]))
  const [issue] = await lintSop(repo, "minh", "open_triage")
  expect([issue!.code, issue!.message]).toEqual([
    "person.flow_template",
    "sops/open.yaml leaves the hole severity open: an SOP runs a filling that fills every hole of its flow template",
  ])
})

test("a filling's id is its SOP's name: an entry naming it otherwise, or an id that isn't an SOP name, is a lint error", async () => {
  const kai = filling("kai_triage", "../../../shared/flows/triage@1", { company: "Kai", severity: "low" })
  const named = fillingCompany([{ flow: "sops/triage.yaml", name: "triage" }], { "people/minh/sops/triage.yaml": kai })
  const [renamed] = await withCode(named, "sop.filling_name")
  expect([renamed!.path, renamed!.message]).toEqual([
    "people/minh/person.yaml",
    "sops/triage.yaml fills a flow template as kai_triage, and a filling's id is its SOP's name; drop the entry's"
      + " name, or make it kai_triage",
  ])
  expect(codesOf(await lintSop(loadRepo(named), "minh", "triage"))).toEqual(["sop.filling_name"])
  const upper = filling("KaiTriage", "../../../shared/flows/triage@1", { company: "Kai", severity: "low" })
  const root = fillingCompany([{ flow: "sops/kai.yaml" }], { "people/minh/sops/kai.yaml": upper })
  expect(loadRepo(root).people.get("minh")!.sops).toEqual([{ flow: "sops/kai.yaml", name: null }])
  const [invalid] = await withCode(root, "sop.filling_name")
  expect(invalid!.message).toBe("sops/kai.yaml fills a flow template as KaiTriage, and a filling's id is its SOP's"
    + " name, which is lowercase letters and digits, with single - or _ between them; give the filling such an id")
})

test("two fillings of one flow template are two SOPs, each with its own name and notes", async () => {
  const kai = filling("kai_triage", "../../../shared/flows/triage@1", { company: "Kai", severity: "low" })
  const lee = filling("lee_triage", "../../../shared/flows/triage@1", { company: "Lee", severity: "high" })
  const root = fillingCompany([{ flow: "sops/kai.yaml" }, { flow: "sops/lee.yaml" }], {
    "people/minh/sops/kai.yaml": kai,
    "people/minh/sops/lee.yaml": lee,
  })
  expect(loadRepo(root).people.get("minh")!.sops.map((sop) => sop.name)).toEqual(["kai_triage", "lee_triage"])
  expect(await lint(loadRepo(root))).toEqual([])
})

test("the module-alias rule counts a flow template's modules: a filling's SOP is refused when one has another alias", async () => {
  const kai = filling("kai_triage", "../../../shared/flows/triage@1", { company: "Kai", severity: "low" })
  const root = fillingCompany([{ flow: "sops/triage.yaml" }], {
    "people/minh/sops/triage.yaml": kai,
    "shared/flows/crm.ts": crmModule(),
    "shared/flows/chat.yaml": aliasing("chat", "money", "./crm.ts"),
  }, triageTemplate({ uses: "./crm.ts" }))
  const repo = loadRepo(root)
  expect(codesOf(await lintSop(repo, "minh", "kai_triage"))).toEqual(["flow.module_aliases"])
  expect((await lint(repo)).some((issue) => issue.code === "flow.module_aliases")).toBe(true)
  // With one alias everywhere, it lints clean.
  const one = fillingCompany([{ flow: "sops/triage.yaml" }], {
    "people/minh/sops/triage.yaml": kai,
    "shared/flows/crm.ts": crmModule(),
    "shared/flows/chat.yaml": aliasing("chat", "crm", "./crm.ts"),
  }, triageTemplate({ uses: "./crm.ts" }))
  expect(await lintSop(loadRepo(one), "minh", "kai_triage")).toEqual([])
  // A second alias the flow template's `uses:` gives it, though its hole is filled only by the filling, counts too.
  const spare = triageTemplate({ uses: "./crm.ts" }).replace("uses:\n", "uses:\n  spare: \"{{spare}}\"\n")
  const twice = fillingCompany([{ flow: "sops/triage.yaml" }], {
    "people/minh/sops/triage.yaml": filling("kai_triage", "../../../shared/flows/triage@1", {
      company: "Kai", severity: "low", spare: "./crm.ts",
    }),
    "shared/flows/crm.ts": crmModule(),
  }, spare)
  const [issue] = await withCode(twice, "flow.module_aliases")
  expect(issue!.message).toBe("tool module shared/flows/crm.ts has two aliases: `crm` in shared/flows/triage.yaml and"
    + " `spare` in shared/flows/triage.yaml; tool rules name a module by its alias, so give it one alias in every flow")
})

/** A flow template in shared/flows/ that hands its issue, for `{{company}}`, to its child flow `./helper@1`. */
const RELAY_TEMPLATE = `id: relay
name: relay
version: "1"
uses:
  helper: ./helper@1
input:
  issue: !str
nodes:
  go:
    kind: call
    call: helper
    input:
      issue: "{{company}} \${input.issue}"
output: \${go.output}
`

/** A child flow `helper` that answers as `who`. */
function helperFlow(who: string): string {
  return `id: helper
name: helper
version: "1"
input:
  issue: !str
nodes:
  work:
    kind: code
    input:
      issue: \${input.issue}
    output: !str
    code: |
      return "${who}: " + inputs.issue
output: \${work.output}
`
}

test("a flow template's uses: resolve from its own folder, as Yian resolves them, never from its filling's", async () => {
  const files = {
    "people/minh/person.yaml": person("minh", { sops: [{ flow: "sops/relay.yaml" }] }),
    "shared/flows/relay.yaml": RELAY_TEMPLATE,
    "shared/flows/helper.yaml": helperFlow("real"),
    "people/minh/sops/relay.yaml": filling("kai_relay", "../../../shared/flows/relay@1", { company: "Kai" }),
  }
  const root = makeCompany(files)
  expect(await lint(loadRepo(root))).toEqual([])
  expect(await lintSop(loadRepo(root), "minh", "kai_relay")).toEqual([])
  // A helper beside the filling is never read: a broken one fails no lint, and a working one isn't the flow's child.
  const broken = makeCompany({ ...files, "people/minh/sops/helper.yaml": "id: helper\nnodes: [" })
  expect(await lint(loadRepo(broken))).toEqual([])
  expect(await lintSop(loadRepo(broken), "minh", "kai_relay")).toEqual([])
  const decoy = makeCompany({ ...files, "people/minh/sops/helper.yaml": helperFlow("decoy") })
  const flow = await loadConfined(decoy, path.join(decoy, "people/minh/sops/relay.yaml"))
  const read = JSON.stringify(flow.source)
  expect([read.includes("real: "), read.includes("decoy: ")]).toEqual([true, false])
})

test("a flow that calls a flow template, which Yian refuses as it refuses the template, is a flow that doesn't load", async () => {
  // It has no hole of its own, so no filling makes it run: its aliases can't be known.
  const caller = `id: caller
name: caller
uses:
  triage: ./triage@1
nodes:
  go:
    kind: call
    call: triage
    input:
      issue: a bug
output: \${go.output}
`
  const root = fillingCompany([], { "shared/flows/caller.yaml": caller })
  const found = await withCode(root, "flow.aliases_unknown")
  expect(found.map((issue) => [issue.path, issue.message.split(":")[0]])).toEqual([[
    "shared/flows/caller.yaml",
    "shared/flows/caller.yaml doesn't load, so its module aliases can't be known and no SOP starts until it does",
  ]])
  // So it refuses every SOP's start, as any flow that doesn't load does.
  const sop = fillingCompany([{ flow: "../../shared/flows/acme_triage.yaml" }, { flow: "fine.yaml" }], {
    "shared/flows/caller.yaml": caller,
    "people/minh/fine.yaml": sopWith("fine"),
  })
  expect(codesOf(await lintSop(loadRepo(sop), "minh", "fine"))).toEqual(["flow.aliases_unknown"])
})
