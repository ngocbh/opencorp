/** Check a loaded company repo for problems the schema can't express. */
import fs from "node:fs"
import { builtinModules } from "node:module"
import path from "node:path"
import { type ComposedFlow, FileMemory, inputSchema, LoadError, memoryUses } from "@ngocbh/yian"
import { loadSkillDir, type Skill, SkillError } from "@ngocbh/yian/skills"
import { SopName, sopName } from "@opencorp/protocol"
import { scannedImports } from "../platform.ts"
import { hiddenUnder } from "../util/hidden.ts"
import { codexDomains, isLocalRule, loopbackTargets, parseGrant, showRule } from "../util/hosts.ts"
import { MAIN_CHAT } from "./chat_flow.ts"
import { type ExtraFolder, extraFolders } from "./extra_folders.ts"
import {
  errno, fillingIdOf, FlowOutsideRepo, loadConfined, MAX_MODULE_FILE, outsideRoot,
  readFlowBytes, readModuleBytes, resolvePath, templateHoles, type UnreadUse, type UsedModule,
} from "./flows.ts"
import { flowShape } from "./flow_shape.ts"
import { type RepoIssue, repoIssue } from "./issues.ts"
import { type CompanyRepo, profilePath } from "./loader.ts"
import { labelProblems, MCP_SERVER_NAME, shownAssetToolName, TOOL_NAME } from "./naming.ts"
import { ProfileFolder } from "./profile.ts"
import { COMPANY_RULES, inTree, loadRules, ruledFile, ruledFlow, rulesPath } from "./rules.ts"
import { NotesFolder } from "./sop_notes.ts"
import { sharedFlow } from "./template.ts"

/** One lint check: the issues it finds in a repo. */
type Check = (repo: CompanyRepo) => Iterable<RepoIssue> | AsyncIterable<RepoIssue>

/** Returns load errors plus every lint finding, errors and warnings. */
export async function lint(repo: CompanyRepo): Promise<RepoIssue[]> {
  const issues = [...repo.errors]
  for (const check of CHECKS) {
    for await (const issue of check(repo)) issues.push(issue)
  }
  return issues
}

/** Whether `p` is a file; false for a path that doesn't exist or can't be one, as Python's `Path.is_file`. */
function isFile(p: string): boolean {
  return statOrNull(p)?.isFile() ?? false
}

/** Whether `p` is a directory; false for a path that doesn't exist or can't be one, as `Path.is_dir`. */
function isDir(p: string): boolean {
  return statOrNull(p)?.isDirectory() ?? false
}

/** `p`'s stat, or null for a path that doesn't exist or can't be one; other errors are thrown. */
function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p)
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EBADF", "ELOOP"].includes(errno(error) ?? "")) return null
    throw error
  }
}

/** `items`' entries sorted by key, as Python's `sorted(d.items())`. */
function sorted<T>(items: ReadonlyMap<string, T>): [string, T][] {
  return [...items].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

/** The repo path of a person's `person.yaml`. */
function personPath(handle: string): string {
  return `people/${handle}/person.yaml`
}

/** Each cycle in a child → parent map once, as its ids in child → parent order starting from the smallest. */
function cycles(links: ReadonlyMap<string, string | null>): string[][] {
  const seen = new Set<string>()
  const found: string[][] = []
  for (const start of [...links.keys()].sort()) {
    const path: string[] = []
    let node: string | null | undefined = start
    while (node != null && links.has(node) && !path.includes(node)) {
      path.push(node)
      node = links.get(node)
    }
    if (node != null && path.includes(node)) {
      const loop = path.slice(path.indexOf(node))
      const first = loop.indexOf([...loop].sort()[0]!)
      const cycle = [...loop.slice(first), ...loop.slice(0, first)]
      const key = JSON.stringify([...loop].sort())
      if (!seen.has(key)) {
        seen.add(key)
        found.push(cycle)
      }
    }
  }
  return found
}

/**
 * Group or asset ids don't differ only by case (their files collide on macOS).
 *
 * Slugs are lowercase and ULIDs uppercase, so the clash is a ULID and its lowercase spelling.
 * Handles are lowercase only, so people can't clash.
 */
function* checkIdCase(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [items, folder] of [[repo.groups, "groups"], [repo.assets, "assets"]] as const) {
    const first = new Map<string, string>()
    for (const [id] of sorted<unknown>(items)) {
      const key = id.toLowerCase()
      const earlier = first.get(key)
      if (earlier !== undefined) {
        yield repoIssue(`${folder}/${id}.yaml`, "repo.id_case_clash",
          `${earlier} and ${id} differ only by case`)
      } else {
        first.set(key, id)
      }
    }
  }
}

/** No person's name or handle is refused alone, and no handle reads as an earlier person's (`labelProblems`). */
function* checkLabels(repo: CompanyRepo): Iterable<RepoIssue> {
  const people = sorted(repo.people).map(([, person]) => person)
  for (const { index, field, kind, message } of labelProblems(people)) {
    yield repoIssue(personPath(people[index]!.handle), `person.${field}_${kind}`, message)
  }
}

/** Managers exist, and reporting lines have no cycles. */
function* checkManagers(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [handle, person] of sorted(repo.people)) {
    if (person.manager !== null && !repo.people.has(person.manager)) {
      yield repoIssue(personPath(handle), "person.unknown_manager",
        `manager @${person.manager} isn't a person in the company`)
    }
  }
  const links = new Map([...repo.people].map(([handle, person]) => [handle, person.manager]))
  for (const cycle of cycles(links)) {
    const loop = [...cycle, cycle[0]].map((h) => `@${h}`).join(" -> ")
    yield repoIssue(personPath(cycle[0]!), "person.manager_cycle", `reporting lines loop: ${loop}`)
  }
}

/** The CEO exists, is a human, and reports to nobody. */
function* checkCeo(repo: CompanyRepo): Iterable<RepoIssue> {
  if (repo.company === null) return
  const ceo = repo.people.get(repo.company.ceo)
  if (ceo === undefined) {
    yield repoIssue("company.yaml", "company.unknown_ceo", `ceo @${repo.company.ceo} isn't a person in the company`)
    return
  }
  // Agents can't sign in or hold devices, and the office acts as the CEO for tokenless requests.
  if (ceo.kind !== "human") {
    yield repoIssue("company.yaml", "company.ceo_not_human", `ceo @${ceo.handle} is an agent, not a human`)
  }
  if (ceo.manager !== null) {
    yield repoIssue("company.yaml", "company.ceo_has_manager", `${ceo.handle} reports to ${ceo.manager}`)
  }
}

/** Group parents and heads exist, and parents have no cycles. */
function* checkGroups(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [id, group] of sorted(repo.groups)) {
    if (group.parent !== null && !repo.groups.has(group.parent)) {
      yield repoIssue(`groups/${id}.yaml`, "group.unknown_parent", `parent group ${group.parent} doesn't exist`)
    }
    if (group.head !== null && !repo.people.has(group.head)) {
      yield repoIssue(`groups/${id}.yaml`, "group.unknown_head", `head @${group.head} isn't a person in the company`)
    }
  }
  const links = new Map([...repo.groups].map(([id, group]) => [id, group.parent]))
  for (const cycle of cycles(links)) {
    yield repoIssue(`groups/${cycle[0]}.yaml`, "group.parent_cycle",
      `parent groups loop: ${[...cycle, cycle[0]].join(" -> ")}`)
  }
}

/** People belong only to groups that exist. */
function* checkPersonGroups(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [handle, person] of sorted(repo.people)) {
    for (const id of person.groups) {
      if (!repo.groups.has(id)) yield repoIssue(personPath(handle), "person.unknown_group", `group ${id} doesn't exist`)
    }
  }
}

/** Tool names, as a model sees them through the toolbox, fit the model's limits; grants name real subjects and
 *  tools. */
function* checkAssets(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [id, asset] of sorted(repo.assets)) {
    const file = `assets/${id}.yaml`
    for (const tool of Object.keys(asset.tools)) {
      const shown = shownAssetToolName(id, tool)
      if (!TOOL_NAME.test(shown)) {
        yield repoIssue(file, "asset.tool_name_invalid",
          `${JSON.stringify(shown)}, the name a model sees, must match ${TOOL_NAME.source}`)
      }
    }
    const gated = new Set(Object.keys(asset.tools).filter((tool) => asset.tools[tool]!.risk === "gated"))
    for (const grant of asset.grants) {
      const colon = grant.who.lastIndexOf(":")
      const kind = colon < 0 ? "" : grant.who.slice(0, colon)
      const known: ReadonlyMap<string, unknown> = kind === "group" ? repo.groups : repo.people
      if (!known.has(grant.who.slice(colon + 1))) {
        yield repoIssue(file, "asset.unknown_grantee", `grantee ${grant.who} isn't a person or group in the company`)
      }
      for (const tool of grant.can) {
        if (tool !== "admin" && !Object.hasOwn(asset.tools, tool)) {
          yield repoIssue(file, "asset.unknown_tool", `tool ${JSON.stringify(tool)} isn't one of this asset's tools`)
        } else if (gated.has(tool)) {
          yield repoIssue(file, "asset.gated_tool_granted",
            `${tool} is gated; gated tools are not exposed to agents yet`, "warning")
        }
      }
    }
  }
}

/** The inputs the office passes a main flow; Yian refuses inputs a flow doesn't declare. The office binds the
 *  person's memory folder to `profile`. */
const MAIN_INPUTS = ["messages", "person", "talking_to", "summary", "history", "turns", "max_turns", "profile"]

/** The fields of a compiled node or type the chat-shape and instrument checks read; yian exports none of their
 *  classes. */
interface Shape {
  kind?: string
  memory?: string
  element?: Shape
  required?: ReadonlySet<string>
  nullable?: boolean
  child?: Compiled
  predicateKind?: string
  steerInbox?: boolean
  outputContract?: { type?: Shape } | null
  /** An AGENT's grants (`{kind: "name", name}` or `{kind: "group", group}`), the memory inputs and flows they
   *  name, which are never host groups. */
  tools?: readonly { kind?: string; name?: string; group?: string }[]
  memoryInputs?: readonly string[]
  flowTools?: readonly { name?: string; child?: Compiled }[]
}

/** The host tool groups whose calls hear Esc only through an interrupt of the agent that made them, which yian gives
 *  only an agent reading a steer inbox: the harness instruments. */
const INSTRUMENT_GROUPS: ReadonlySet<string> = new Set(["codex", "claude"])

/** A compiled flow's nodes and input wiring, as the chat-shape checks read them. */
interface Compiled {
  nodes: ReadonlyMap<string, Shape>
  wiring: ReadonlyMap<string, ReadonlyMap<string, { source: unknown }>>
}

/** Whether a wiring binding's source reads `${input.<name>}`; yian accepts spaces inside the braces. */
function readsInput(binding: { source: unknown } | undefined, name: string): boolean {
  return typeof binding?.source === "string" && binding.source.replace(/\s/g, "") === `\${input.${name}}`
}

/** What's wrong with a main flow's chat shape, each with its fix; empty when it has the template's shape. */
function chatShapeProblems(ref: string, flow: ComposedFlow): string[] {
  const like = "as the template's shared/flows/chat.yaml does"
  const [loopName, replyName] = MAIN_CHAT.reply.split("/") as [string, string]
  const inbox = `\${input.${MAIN_CHAT.inbox}}`
  const problems: string[] = []
  const parameter = flow.input.find((p) => p.name === MAIN_CHAT.inbox)
  const type = parameter?.contract?.type as Shape | undefined
  const element = type?.kind === "inbox" ? type.element : undefined
  if (element?.kind !== "object" || !element.required?.has("role") || !element.required.has("parts")) {
    problems.push(`${ref}'s ${MAIN_CHAT.inbox} input isn't an inbox of messages; the office sends what people say`
      + ` there, so declare \`${MAIN_CHAT.inbox}: !Inbox(Message)\` ${like}`)
  }
  const profile = flow.input.find((p) => p.name === "profile")?.contract?.type as Shape | undefined
  if (profile?.kind !== "memory" || profile.memory !== "FileMemory") {
    problems.push(`${ref}'s profile input isn't a FileMemory; the office binds the person's memory folder there, so`
      + ` declare \`profile: !FileMemory\` ${like}`)
  }
  const compiled = flow.compiled as unknown as Compiled
  const loop = compiled.nodes.get(loopName)
  if (loop?.child === undefined || loop.predicateKind === undefined
    || !readsInput(compiled.wiring.get(loopName)?.get(MAIN_CHAT.inbox), MAIN_CHAT.inbox)) {
    problems.push(`${ref} has no LOOP node ${loopName} that passes ${MAIN_CHAT.inbox}: ${inbox} to its turn; the`
      + ` office reads each turn there, so loop a turn def as ${loopName} ${like}`)
    return problems
  }
  const reply = loop.child.nodes.get(replyName)
  if (reply?.kind !== "agent") {
    problems.push(`${ref}'s turn has no AGENT node ${MAIN_CHAT.reply}; the office reads each reply there, so name`
      + ` the turn's agent ${replyName} ${like}`)
    return problems
  }
  // "__steer_inbox" is yian's STEER_INBOX_KEY, which yian doesn't export. Only steer_inbox: sets it: yian refuses a
  // flow's own input or variable named with a leading "__".
  const steer = loop.child.wiring.get(replyName)?.get("__steer_inbox")
  if (reply.steerInbox !== true || !readsInput(steer, MAIN_CHAT.inbox)) {
    problems.push(`${ref}'s ${MAIN_CHAT.reply} doesn't read the ${MAIN_CHAT.inbox} inbox as its steer inbox, so`
      + ` messages sent while it works never reach it; set \`steer_inbox: ${inbox}\` on it ${like}`)
  }
  if (reply.outputContract?.type?.nullable !== true) {
    problems.push(`${ref}'s ${MAIN_CHAT.reply} output isn't optional; an interrupt cuts the reply and fails a strict`
      + ` output, so declare it as !Optional(...), such as \`output: !Optional(str)\`, ${like}`)
  }
  return problems
}

/** An AGENT that grants instrument groups: its node path, the groups, and whether it reads a steer inbox. */
type InstrumentAgent = { node: string; groups: string[]; steered: boolean }

/** An AGENT of a flow: its node path, and the tools it grants by name or group, less its own memory inputs and the
 *  flows it grants as tools, which are never host groups or built-ins. */
type Agent = { path: string; node: Shape; granted: string[] }

/** Each AGENT of `flow`, in its defs, loops, the flows it calls and the flows it grants as tools too, in node
 *  order. */
function agentsOf(flow: ComposedFlow): Agent[] {
  const found: Agent[] = []
  const seen = new Set<Compiled>()
  const walk = (compiled: Compiled, at: string) => {
    if (seen.has(compiled)) return
    seen.add(compiled)
    for (const [name, node] of compiled.nodes) {
      const here = at ? `${at}/${name}` : name
      if (node.kind === "agent") {
        const own = new Set([...(node.memoryInputs ?? []), ...(node.flowTools ?? []).map((tool) => tool.name)])
        const granted = (node.tools ?? [])
          .map((grant) => (grant.kind === "group" ? grant.group : grant.name))
          .filter((named): named is string => named !== undefined && !own.has(named))
        found.push({ path: here, node, granted })
        for (const tool of node.flowTools ?? []) if (tool.child !== undefined) walk(tool.child, `${here}/${tool.name}`)
      }
      if (node.child !== undefined) walk(node.child, here)
    }
  }
  walk(flow.compiled as unknown as Compiled, "")
  return found
}

/** Each AGENT of `flow` (`agentsOf`) that grants an instrument group, in node order. */
function instrumentAgents(flow: ComposedFlow): InstrumentAgent[] {
  return agentsOf(flow).flatMap(({ path: node, node: shape, granted }) => {
    const groups = granted.filter((group) => INSTRUMENT_GROUPS.has(group))
    return groups.length > 0 ? [{ node, groups, steered: shape.steerInbox === true }] : []
  })
}

/** Each AGENT of `flow` (`agentsOf`) that grants yian's `ask_user`, by node path, in node order. */
function askUserAgents(flow: ComposedFlow): string[] {
  return agentsOf(flow).filter((agent) => agent.granted.includes(ASK_USER)).map((agent) => agent.path)
}

/** Yian's built-in question tool, which OpenCorp doesn't serve: its people are asked through `ask_question`. */
const ASK_USER = "ask_user"

/** The `flow.ask_user` error for flow file `rel`, each of whose agents `nodes` grants `ask_user`. */
function askUserIssue(rel: string, nodes: readonly string[]): RepoIssue {
  const which = nodes.length === 1 ? `agent ${nodes[0]} grants` : `agents ${nodes.join(", ")} grant`
  return repoIssue(rel, "flow.ask_user",
    `${which} ask_user, which the office refuses: use ask_question, the company group's company_ask_question, to ask`
    + " the thread's person, a manager or anyone in the company")
}

/** Why a person who uses `tools` can't run the SOP or routine `ref`, whose agents grant the instrument groups
 *  `granted`, or null: it drives none of them, and the office binds an instrument's group, empty otherwise, only for a
 *  harness its person uses. A main flow isn't asked: a chat offers its instruments beside its other tools, while an
 *  SOP that drives a harness exists for it. */
function unusedHarnesses(
  ref: string,
  handle: string,
  granted: ReadonlySet<string>,
  tools: readonly string[],
): string | null {
  if (granted.size === 0 || [...granted].some((group) => tools.includes(group))) return null
  const groups = [...granted]
  if (groups.length === 1) {
    return `${ref} drives ${groups[0]}, but @${handle} doesn't use the ${groups[0]} harness, so it gets no ${groups[0]}`
      + ` tools and can't start a session; add ${groups[0]} to tools`
  }
  return `${ref} drives ${groups.join(" or ")}, but @${handle} uses neither harness, so it gets neither's tools and`
    + " can't start a session; add the one it should drive to tools"
}

/** A file Bun runs as JavaScript or TypeScript, whose imports load too. */
const CODE_FILE = /\.[cm]?[jt]sx?$/
/** What an import with no extension may name, tried in order, as a module's runtime resolves one. */
const TRIED = ["", ".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.js"]

/**
 * Why each of `modules` (tool modules company flows name) may load code from outside the company repo at `root`: an
 * import, in the module or in a repo file it imports in turn, that resolves outside the repo (a relative path that
 * leaves it, through a symlink too), names an absolute path, or names a package, which resolves from a
 * `node_modules` outside it. Built-ins pass. Only imports written as literal paths are read. It is an early warning:
 * under the repo as its code root, Yian refuses each such import, a computed one too, when the module makes it.
 */
function outsideImports(root: string, modules: readonly UsedModule[]): string[] {
  const found: string[] = []
  for (const module of modules) {
    const start = resolvePath(module.file)
    const seen = new Set([start])
    const queue = [start]
    while (queue.length > 0) {
      const file = queue.shift()!
      const where = (rel: string) => `tool module ${path.relative(root, start)}${file === start ? "" : ` (in ${rel})`}`
      let imports: string[]
      try {
        // Read as a flow is: a FIFO or a device in a module's place can't hang or flood the lint.
        imports = scannedImports(readModuleBytes(root, file).toString("utf8"), file)
      } catch {
        continue // yian refuses a module it can't import, naming it
      }
      for (const spec of imports) {
        const outside = (shown: string) =>
          found.push(`${where(path.relative(root, file))} imports ${shown}, which resolves outside the company repo;`
            + " Yian refuses it when a run starts, so keep all of the module's code in the repo")
        if (spec.startsWith("node:") || spec.startsWith("bun:") || builtinModules.includes(spec.split("/")[0]!)) continue
        if (path.isAbsolute(spec) || spec.startsWith("file:")) {
          outside(`.../${path.basename(spec)}`)
          continue
        }
        if (!spec.startsWith("./") && !spec.startsWith("../")) {
          outside(`the package ${JSON.stringify(spec)}`)
          continue
        }
        const base = path.resolve(path.dirname(file), spec)
        const exists = TRIED.map((ext) => base + ext).find((name) => isFile(name))
        const real = resolvePath(exists ?? base)
        if (outsideRoot(root, real)) {
          outside(JSON.stringify(spec))
          continue
        }
        if (exists !== undefined && CODE_FILE.test(real) && !seen.has(real)) {
          seen.add(real)
          queue.push(real)
        }
      }
    }
  }
  return found
}

/** Agents have a main flow; every main, SOP, and routine flow is a relative path to a file inside the repo
 *  that compiles and isn't a library; every flow in `shared/flows/` that no one lists loads, since an SOP's start
 *  counts its module aliases (`flow.aliases_unknown`); no agent of these flows grants `ask_user` (once per flow file);
 *  an agent that grants an instrument group reads a steer inbox; an SOP or routine that drives harnesses drives one its
 *  person uses (a warning); a main flow declares the inputs the office passes it and has the template chat's shape. */
async function* checkFlows(repo: CompanyRepo): AsyncIterable<RepoIssue> {
  const used: UsedModule[] = []
  const unread: UnreadUse[] = []
  /** The flow files whose agents were read for `ask_user`. */
  const asked = new Set<string>()
  /** The flow files people list, each checked as theirs. */
  const listed = new Set<string>()
  for (const [handle, person] of sorted(repo.people)) {
    if (person.kind === "agent" && !person.main) {
      yield repoIssue(personPath(handle), "person.no_main", "agents need a main flow")
    }
    const refs: [ref: string, isMain: boolean][] = person.main ? [[person.main, true]] : []
    for (const { flow } of [...person.sops, ...person.routines]) refs.push([flow, false])
    for (const [ref, isMain] of refs) {
      if (!ref.includes("\0")) listed.add(resolvePath(path.resolve(repo.root, "people", handle, ref)))
      yield* flowRefIssues(repo, handle, ref, isMain, { used, asked, unread })
    }
  }
  yield* sharedFlows(repo.root, listed)
  yield* moduleAliases(repo.root, used)
  yield* unreadUses(unread)
}

/** A `flow.uses_unread` error for each of `unread`, once: a module the office can't see could get round a rule on the
 *  alias it has elsewhere. */
function* unreadUses(unread: readonly UnreadUse[]): Iterable<RepoIssue> {
  const seen = new Set<string>()
  for (const { flow, alias } of unread) {
    const key = `${flow}\0${alias}`
    if (seen.has(key)) continue
    seen.add(key)
    yield repoIssue(flow, "flow.uses_unread", alias === null
      ? "the office's lint can't list the tool modules this flow's steps and agents reach, so the rules on tool"
        + " modules can't be checked against it"
      : `the office's lint can't read the uses: entry ${alias} as a path, so it can't tell whether it imports a tool`
        + ` module, which the rules on tool modules name by its alias; write the path plainly, as ${alias}: ./path`)
  }
}

/**
 * The problems of flow `ref`, which `handle` lists in `repo` (as their main flow when `isMain`), as `checkFlows` finds
 * them. The tool modules it reaches go into `used`, and the `uses:` entries the office can't read into `unread`; its
 * agents are read for `ask_user` unless `asked` has its file, which then joins `asked`.
 */
async function* flowRefIssues(
  repo: CompanyRepo,
  handle: string,
  ref: string,
  isMain: boolean,
  { used, asked, unread }: { used: UsedModule[]; asked: Set<string>; unread: UnreadUse[] },
): AsyncIterable<RepoIssue> {
  const person = repo.people.get(handle)!
  const file = personPath(handle)
  const base = path.join(repo.root, "people", handle)
  if (ref.includes("\0")) {
    yield repoIssue(file, "person.flow_invalid", `${JSON.stringify(ref)}: embedded null byte`)
    return
  }
  const resolved = resolvePath(path.resolve(base, ref))
  // The worker joins the ref under the session's pinned worktree, where an absolute path names no file; read
  // as absolute, it would name the live clone rather than the pinned commit. The message shows only the file
  // name, never the folders above the repo. An absolute ref outside the repo is reported below as outside it.
  if (path.isAbsolute(ref) && !outsideRoot(repo.root, resolved)) {
    yield repoIssue(file, "person.flow_invalid",
      `flow path .../${path.basename(ref)} is absolute; write it relative to people/${handle}/`)
    return
  }
  if (!outsideRoot(repo.root, resolved) && !isFile(resolved)) {
    yield repoIssue(file, "person.flow_missing", `${ref} does not exist`)
    return
  }
  let flow: ComposedFlow
  const modules: UsedModule[] = []
  const unreadHere: UnreadUse[] = []
  const files: string[] = []
  try {
    flow = await loadConfined(repo.root, resolved, { modules, unread: unreadHere, files })
  } catch (error) {
    const holes = await templateHoles(error, repo.root, resolved)
    if (holes.length > 0) {
      yield repoIssue(file, "person.flow_template", templateProblem(ref, holes, isMain))
      return
    }
    const code = error instanceof FlowOutsideRepo ? "person.flow_outside_repo" : "person.flow_invalid"
    yield repoIssue(file, code, `${ref}: ${loadProblem(error)}${copiedApart(repo.root, files)}`)
    return
  }
  used.push(...modules)
  unread.push(...unreadHere)
  if (!asked.has(resolved)) {
    asked.add(resolved)
    const nodes = askUserAgents(flow)
    if (nodes.length > 0) yield askUserIssue(path.relative(resolvePath(repo.root), resolved), nodes)
  }
  for (const message of outsideImports(repo.root, modules)) {
    yield repoIssue(file, "person.module_import_outside", `${ref}: ${message}`)
  }
  // yian loads a library (a file of defs) but won't run one.
  if (flow.library !== null) {
    yield repoIssue(file, "person.flow_invalid",
      `${ref} is a library (defs: and no nodes:), which can't run; import it with uses: and call a def`)
    return
  }
  const instruments = instrumentAgents(flow)
  for (const { node, groups } of instruments.filter((agent) => !agent.steered)) {
    yield repoIssue(file, "person.instrument_unsteered",
      `${ref}'s agent ${node} grants ${groups.join(" and ")} but reads no steer inbox, so Esc can't reach a turn`
      + " of the harness it waits on; set `steer_inbox:` on it, as the template's shared/flows/chat.yaml does")
  }
  if (!isMain) {
    const unused = unusedHarnesses(ref, handle, new Set(instruments.flatMap((agent) => agent.groups)), person.tools)
    if (unused !== null) yield repoIssue(file, "person.harness_not_used", unused, "warning")
    if (!person.tools.includes("github") && agentsOf(flow).some((agent) => agent.granted.includes("github"))) {
      yield repoIssue(file, "person.github_not_granted",
        `${ref} works on GitHub, but @${handle} isn't granted github, so its agents get no github tool; add github to`
        + " tools", "warning")
    }
    return
  }
  const declared = new Set(flow.input.map((parameter) => parameter.name))
  const missing = MAIN_INPUTS.filter((name) => !declared.has(name))
  if (missing.length > 0) {
    const names = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0]
    const [them, s] = missing.length > 1 ? ["them", "s"] : ["it", ""]
    yield repoIssue(file, "person.main_inputs_missing",
      `${ref} doesn't declare the ${names} input${s}; the office passes ${them} to a main flow and Yian refuses`
      + ` inputs a flow doesn't declare, so declare ${them} under input: as the template's`
      + " shared/flows/chat.yaml does")
    return
  }
  if (person.tools.includes("github") && !agentsOf(flow).some((agent) => agent.granted.includes("github"))) {
    yield repoIssue(file, "person.github_not_offered",
      `@${handle} is granted github, but ${ref} doesn't offer the tool; add github to its agent's tools, as the`
      + " template's shared/flows/chat.yaml does", "warning")
  }
  for (const problem of chatShapeProblems(ref, flow)) yield repoIssue(file, "person.main_chat_shape", problem)
  if (flowShape(flow).choice !== "connection") {
    yield repoIssue(file, "person.main_chat_model",
      `${ref}'s model input takes no connection, so its chats keep the model they start on and /model is refused;`
      + " declare `model: !Optional(Model) null`, with `Model: {connection: str, provider: Optional(str), model: str,"
      + " reasoning: Optional(Reasoning)}`, and read it in the reply's llm_config as the template's"
      + " shared/flows/chat.yaml does; copy shared/flows/compact_history.yaml with it, as a chat.yaml doesn't load with"
      + " an older one",
      "warning")
  }
}

/** Why flow `ref`, a flow template whose `holes` are open, can't run as a person's main flow (`isMain`) or SOP. */
function templateProblem(ref: string, holes: readonly string[], isMain: boolean): string {
  const names = holes.length > 1 ? `holes ${holes.slice(0, -1).join(", ")} and ${holes.at(-1)}` : `hole ${holes[0]}`
  return `${ref} leaves the ${names} open: ${isMain ? "a main flow" : "an SOP"} runs a filling that fills every hole of`
    + " its flow template"
}

/** Why a flow didn't load, as lint tells it: the message of yian's `LoadError` or of `FlowOutsideRepo`, else the
 *  error's type and message (a system error or RangeError from a child file, or a surprise). */
function loadProblem(error: unknown): string {
  if (error instanceof FlowOutsideRepo || error instanceof LoadError) return error.message
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/** What lint adds of a flow that is this version's template file and doesn't load, as a flow file it uses, named as one
 *  of the template's, isn't this version's or is missing: yian says only how the two don't fit. Nothing of any other
 *  flow, which may be wrong in itself. `files` are those its load came to, its own first. */
function copiedApart(root: string, files: readonly string[]): string {
  const holds = (file: string, shipped: Buffer): boolean => {
    try {
      return readFlowBytes(path.join(root, file), file).equals(shipped)
    } catch {
      return false
    }
  }
  const [flow = "", ...used] = files
  const own = sharedFlow(path.basename(flow))
  if (own === null || !holds(flow, own)) return ""
  const other = used.filter((file) => {
    const shipped = sharedFlow(path.basename(file))
    return shipped !== null && !holds(file, shipped)
  })
  if (other.length === 0) return ""
  return `; files copied from the template have to be copied together: copy ${other.join(" and ")} with ${flow}`
}

/** The repo paths of the flows in `shared/flows/`, sorted: those no one lists, such as the chat's child flows, among
 *  them. */
function sharedFlowRefs(root: string): string[] {
  const dir = path.join(root, "shared", "flows")
  const names = isDir(dir) ? fs.readdirSync(dir).filter((name) => /\.ya?ml$/u.test(name)).sort() : []
  return names.map((name) => `shared/flows/${name}`)
}

/** The problems of each flow file in `shared/flows/` not in `listed` (the files people list, checked as theirs), such
 *  as the chat's child flows, once per file under its first name: one that doesn't load gets the
 *  `flow.aliases_unknown` error that refuses every SOP's start, as its module aliases can't be known, with why it
 *  doesn't load; one that loads, a `flow.ask_user` error when an agent of it grants `ask_user`. */
async function* sharedFlows(root: string, listed: ReadonlySet<string>): AsyncIterable<RepoIssue> {
  const seen = new Set(listed)
  for (const ref of sharedFlowRefs(root)) {
    const resolved = resolvePath(path.join(root, ref))
    if (seen.has(resolved) || outsideRoot(root, resolved) || !isFile(resolved)) continue
    seen.add(resolved)
    let flow: ComposedFlow
    const files: string[] = []
    try {
      flow = await loadConfined(root, resolved, { files })
    } catch (error) {
      // A flow template runs only as its fillings, whose loads count its modules.
      if ((await templateHoles(error, root, resolved)).length > 0) continue
      const [unknown] = aliasesUnknown([{ handle: null, ref }])
      // A refused start tells its message as it is, never a load error; here lint says why.
      yield { ...unknown!, message: `${unknown!.message}: ${loadProblem(error)}${copiedApart(root, files)}` }
      continue
    }
    const nodes = askUserAgents(flow)
    if (nodes.length > 0) yield askUserIssue(path.relative(resolvePath(root), resolved), nodes)
  }
}

/**
 * An error for each tool module file the company's flows give more than one `uses:` alias: tool rules name a module's
 * tools by the alias (`module crm *`), so a second alias would slip past a rule on the first. Each names the first
 * alias and its flow (by repo path, then alias) and the other alias and its flow, where it is reported.
 */
function* moduleAliases(root: string, used: readonly UsedModule[]): Iterable<RepoIssue> {
  const byFile = new Map<string, Map<string, UsedModule>>()
  for (const module of used) {
    const file = resolvePath(module.file)
    const found = byFile.get(file) ?? new Map<string, UsedModule>()
    byFile.set(file, found)
    found.set(`${module.flow}\0${module.alias}`, module)
  }
  for (const [file, found] of [...byFile].sort(([a], [b]) => a.localeCompare(b))) {
    const order = [...found.values()].sort((a, b) => a.flow.localeCompare(b.flow) || a.alias.localeCompare(b.alias))
    const first = order[0]!
    const reported = new Set([first.alias])
    for (const other of order) {
      if (reported.has(other.alias)) continue
      reported.add(other.alias)
      yield repoIssue(other.flow, "flow.module_aliases",
        `tool module ${path.relative(root, file)} has two aliases: \`${first.alias}\` in ${first.flow} and`
        + ` \`${other.alias}\` in ${other.flow}; tool rules name a module by its alias, so give it one alias in every flow`)
    }
  }
}

/**
 * Loads each skill directory under one root and returns their names; each bad one becomes a `skill.invalid`
 * issue in `issues`.
 *
 * Mirrors yian's `loadSkills`: hidden entries and directories without `SKILL.md` are skipped, and two skills
 * with one name in the same root are a problem. It loads each directory itself to report each problem
 * at its own path.
 */
function skillRoot(root: string, rel: string, issues: RepoIssue[]): Set<string> {
  const names = new Set<string>()
  const entries = isDir(root) ? fs.readdirSync(root).sort() : []
  for (const name of entries) {
    const dir = path.join(root, name)
    if (name.startsWith(".") || !isFile(path.join(dir, "SKILL.md"))) continue
    let skill: Skill
    try {
      skill = loadSkillDir(dir)
    } catch (error) {
      if (!(error instanceof SkillError) && errno(error) === undefined) throw error
      issues.push(repoIssue(`${rel}/${name}`, "skill.invalid", (error as Error).message))
      continue
    }
    if (names.has(skill.name)) {
      issues.push(repoIssue(`${rel}/${name}`, "skill.invalid",
        `skill name ${JSON.stringify(skill.name)} is used twice in ${rel}`))
    }
    names.add(skill.name)
  }
  return names
}

/** Granted skills exist in the person's own skills or in shared/skills. */
function checkSkills(repo: CompanyRepo): RepoIssue[] {
  const issues: RepoIssue[] = []
  const shared = skillRoot(path.join(repo.root, "shared", "skills"), "shared/skills", issues)
  for (const [handle, person] of sorted(repo.people)) {
    const own = skillRoot(path.join(repo.root, "people", handle, "skills"), `people/${handle}/skills`, issues)
    for (const name of person.skills) {
      if (!own.has(name) && !shared.has(name)) {
        issues.push(repoIssue(personPath(handle), "person.unknown_skill",
          `skill ${JSON.stringify(name)} isn't in people/${handle}/skills or shared/skills`))
      }
    }
  }
  return issues
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Agents should have a profile; humans may skip it. A profile, `memory/profile.md`, must be a regular UTF-8 file in a
 *  memory folder that is a real folder. */
function* checkProfiles(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [handle, person] of sorted(repo.people)) {
    const rel = profilePath(handle)
    const found = profileState(path.join(repo.root, rel))
    if (found === "absent" && person.kind === "agent") {
      yield repoIssue(rel, "person.no_profile", "an agent's chats read memory/profile.md; create one", "warning")
    }
    // Errors: chats with that person can't start without the folder, and leave any other such profile out of their
    // memory, which the office can't read or write either.
    if (found === "not_a_folder") {
      yield repoIssue(path.posix.dirname(rel), "person.profile_not_a_file",
        "memory must be a folder, not a symlink or file")
    }
    if (found === "not_a_file") {
      yield repoIssue(rel, "person.profile_not_a_file",
        "memory/profile.md must be a regular file, not a symlink, folder or hard link")
    }
    if (found === "not_utf8") {
      yield repoIssue(rel, "person.profile_not_utf8", "memory/profile.md is not UTF-8; save it as UTF-8")
    }
  }
}

/** Whether the profile at `p` is absent, in a memory folder that isn't a folder (a symlink, a file), not a regular
 *  file (a symlink, a folder, a hard link), not UTF-8, or fine. */
function profileState(p: string): "absent" | "not_a_folder" | "not_a_file" | "not_utf8" | "ok" {
  const absent = (error: unknown) => ["ENOENT", "ENOTDIR", "EBADF"].includes(errno(error) ?? "")
  let fd: number
  try {
    if (!fs.lstatSync(path.dirname(p)).isDirectory()) return "not_a_folder"
    if (!fs.lstatSync(p).isFile()) return "not_a_file"
    // No follow, so a symlink swapped in since isn't read; no block, so a FIFO isn't waited on.
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
    fd = fs.openSync(p, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch (error) {
    if (absent(error)) return "absent"
    if (errno(error) === "ELOOP") return "not_a_file"
    throw error
  }
  try {
    const st = fs.fstatSync(fd)
    // yian's FileMemory leaves a file with another link out of the memory.
    if (!st.isFile() || st.nlink > 1) return "not_a_file"
    UTF8.decode(fs.readFileSync(fd))
    return "ok"
  } catch (error) {
    if (error instanceof TypeError) return "not_utf8"
    throw error
  } finally {
    fs.closeSync(fd)
  }
}

/** Only humans list devices or have a password, each device name once per person, and no token hash under
 *  two people. */
function* checkDevices(repo: CompanyRepo): Iterable<RepoIssue> {
  const owners = new Map<string, Set<string>>()
  for (const [handle, person] of sorted(repo.people)) {
    if (person.devices.length > 0 && person.kind !== "human") {
      yield repoIssue(personPath(handle), "person.agent_devices",
        "agents act through the office, not from devices; remove devices")
    }
    if (person.password_hash && person.kind !== "human") {
      yield repoIssue(personPath(handle), "person.agent_password",
        "agents act through the office and never log in; remove password_hash")
    }
    const names = person.devices.map((device) => device.name)
    const twice = new Set(names.filter((name, i) => names.indexOf(name) !== i))
    for (const name of [...twice].sort()) {
      yield repoIssue(personPath(handle), "person.duplicate_device", `device ${name} is listed twice`)
    }
    if (person.kind === "human") {
      for (const device of person.devices) {
        const handles = owners.get(device.token_sha256) ?? new Set()
        owners.set(device.token_sha256, handles.add(handle))
      }
    }
  }
  // The office ignores a hash two people list, since it can't tell who acts.
  for (const [handle, person] of sorted(repo.people)) {
    if (person.kind !== "human") continue
    for (const device of person.devices) {
      const others = [...owners.get(device.token_sha256)!].filter((other) => other !== handle).sort()
      if (others.length > 0) {
        yield repoIssue(personPath(handle), "person.shared_device_token",
          `device ${device.name}'s token is also listed by ${others.join(", ")}`)
      }
    }
  }
}

/** Each folder a person's `permissions` lists is one their sandboxes take: absolute or starting with `~/`,
 *  the owner's home; not the whole disk, listed once, with no pattern character, neither holding nor in the harnesses'
 *  private folder under `/tmp` (`harnessTemps`), and, read-only, no `:` (its `bin` goes on PATH). Each one that is
 *  gets a warning that it is unguarded: the person's commands get it as listed, whatever it
 *  holds; and one that opens a path hidden otherwise (`hiddenUnder`) gets another, naming it. */
function* checkFolders(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [handle, person] of sorted(repo.people)) {
    const seen = new Set<string>()
    for (const folder of extraFolders(person.permissions)) {
      const problem = folderProblem(folder, seen)
      if (problem !== null) {
        yield repoIssue(personPath(handle), "person.folder_invalid", `folder ${JSON.stringify(folder.path)}${problem}`)
        continue
      }
      const writes = folder.access === "write"
        ? " and change anything in it, programs included, and a program in it that you run yourself runs their"
          + " change as you"
        : ""
      yield repoIssue(personPath(handle), "person.folder_unguarded",
        `folder ${JSON.stringify(folder.path)} is unguarded: @${handle}'s commands can read everything in`
        + ` it${writes}; list no folder that holds secrets`, "warning")
      const opened = openedBy(folder.path)
      if (opened !== null) {
        yield repoIssue(personPath(handle), "person.folder_opens_hidden",
          `folder ${JSON.stringify(folder.path)} opens ${opened.names} to @${handle},`
          + ` which ${opened.count > 1 ? "are" : "is"} hidden otherwise`, "warning")
      }
    }
  }
}

/** The hidden paths the listed `folder` opens, the first three by name, or null for none. */
function openedBy(folder: string): { names: string; count: number } | null {
  const found = hiddenUnder(folder)
  if (found.length === 0) return null
  // One it lies inside is the only one it opens, and only in part.
  const part = found.length === 1 && within(path.normalize(folder), found[0]!) && !within(found[0]!, listedKey(folder))
  if (part) return { names: `part of ${found[0]}`, count: 1 }
  const shown = found.slice(0, 3).join(", ")
  const more = found.length - 3
  return { names: more > 0 ? `${shown} and ${more} more` : shown, count: found.length }
}

/** A listed path as written, normalized and less any trailing `/`, to tell one listed twice. */
function listedKey(p: string): string {
  return path.normalize(p).replace(/(?<=.)\/+$/, "")
}

/** What a person may read, and what is hidden from them (`filesystem.read`, and `deny_read` here and in
 *  `company.yaml`): each `deny_read` path is one the sandboxes can hold (`denyReadProblem`). A warning: open reads
 *  with an every-host network. */
function* checkReads(repo: CompanyRepo): Iterable<RepoIssue> {
  const company = repo.company?.sandbox?.deny_read ?? []
  for (const why of denyReadProblems(company)) yield repoIssue("company.yaml", "company.deny_read_invalid", why)
  for (const [handle, person] of sorted(repo.people)) {
    const file = personPath(handle)
    const { read, deny_read = [] } = person.permissions?.filesystem ?? {}
    for (const why of denyReadProblems(deny_read)) yield repoIssue(file, "person.deny_read_invalid", why)
    if (read === "system" && person.permissions?.network === true) {
      yield repoIssue(file, "person.open_reads_any_host", `read: system with network: true lets @${handle} send anything`
        + " they can read, all of your machine but the hidden paths, to any host; list the hosts they need instead",
        "warning")
    }
  }
}

/** Why each of `paths` that the sandboxes can't hide can't be, in order. */
function* denyReadProblems(paths: readonly string[]): Iterable<string> {
  const seen = new Set<string>()
  for (const p of paths) {
    const problem = denyReadProblem(p, seen)
    if (problem !== null) yield `deny_read path ${JSON.stringify(p)}${problem}`
  }
}

/** Why the sandboxes can't hide `p` (the text after its name), or null; `seen` holds those listed before it. */
function denyReadProblem(p: string, seen: Set<string>): string | null {
  if (p.includes("\0")) return ": embedded null byte"
  if (!path.isAbsolute(p) && !p.startsWith("~/")) return " isn't absolute; write it as /… or as ~/… in your home"
  const key = listedKey(p)
  if (key === "/") return " is the whole disk; list only the paths in it to hide"
  if (key === "~" || !(path.isAbsolute(p) || key.startsWith("~/"))) {
    return " is your whole home; list only the paths in it to hide"
  }
  if (seen.has(key)) return " is listed twice"
  seen.add(key)
  if (/[*?[\]{}]/.test(p)) return " holds *, ?, [, ], { or }, which the harnesses read as a pattern"
  return null
}

/** Why a harness won't start with the listed `folder` (the text after its name), or null; `seen` holds the folders
 *  listed before it, as written less a trailing `/`. */
function folderProblem(folder: ExtraFolder, seen: Set<string>): string | null {
  const p = folder.path
  if (p.includes("\0")) return ": embedded null byte"
  if (!path.isAbsolute(p) && !p.startsWith("~/")) return " isn't absolute; write it as /… or as ~/… in your home"
  const key = p.replace(/(?<=.)\/+$/, "")
  if (/^\/+$/.test(key)) return " is the whole disk, which no harness starts with; list only the folders in it you need"
  if (seen.has(key)) return " is listed twice"
  seen.add(key)
  if (/[*?[\]{}]/.test(p)) return " holds *, ?, [, ], { or }, which the harnesses read as a pattern"
  if (path.isAbsolute(p)) {
    const resolved = path.resolve(p)
    for (const top of harnessTemps()) {
      const where = within(resolved, top) ? "lies in" : within(top, resolved) ? "holds" : null
      if (where !== null) {
        return ` ${where} ${top}, where the harnesses keep every session's private folders; list a folder outside it`
      }
    }
  }
  if (folder.access === "read" && p.includes(":")) {
    return " holds a ':', which can't go on PATH, where a read-only folder's bin goes"
  }
  return null
}

/** Each MCP server a person's `permissions` allows is named plainly (`MCP_SERVER_NAME`) and once: one named
 *  otherwise allows nothing. Each one that is gets a warning: it runs as the owner, outside the person's folder fence,
 *  with whatever credentials the owner gave it. */
function* checkMcpServers(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [handle, person] of sorted(repo.people)) {
    const seen = new Set<string>()
    for (const name of person.permissions?.mcp_servers ?? []) {
      const shown = JSON.stringify(name)
      if (!MCP_SERVER_NAME.test(name)) {
        yield repoIssue(personPath(handle), "person.mcp_server_invalid", `MCP server ${shown} isn't a server name:`
          + " write it with letters, digits, - and _ only, and no __, as your Codex or Claude Code config names it")
        continue
      }
      if (seen.has(name)) {
        yield repoIssue(personPath(handle), "person.mcp_server_invalid", `MCP server ${shown} is listed twice`)
        continue
      }
      seen.add(name)
      yield repoIssue(personPath(handle), "person.mcp_server_unguarded",
        `MCP server ${shown} runs as you, outside @${handle}'s folder fence: their Codex and Claude Code can do`
        + " whatever it can with your credentials", "warning")
    }
  }
}

/** A person granted `browser` uses a harness that gets its tools, Codex or Claude Code (a warning otherwise), and
 *  their network reaches something: every host, a listed host, or loopback (an error otherwise, since the browser
 *  could open no page). A warning each time: the browser works on macOS only. */
function* checkBrowser(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [handle, person] of sorted(repo.people)) {
    if (!person.tools.includes("browser")) continue
    const file = personPath(handle)
    if (!person.tools.includes("codex") && !person.tools.includes("claude")) {
      yield repoIssue(file, "person.browser_no_harness",
        `@${handle} is granted browser, but uses neither Codex nor Claude Code, the only sessions that get its tools;`
        + " add codex or claude to tools", "warning")
    }
    const network = person.permissions?.network ?? false
    const reaches = typeof network === "object" ? (network.hosts ?? []).length > 0 || network.localhost === true : network
    if (!reaches) {
      yield repoIssue(file, "person.browser_nothing_to_reach",
        `@${handle} is granted browser, but their network reaches nothing, so the browser can open no page; list the`
        + " hosts they need, or set localhost: true to open the apps they run")
    }
    yield repoIssue(file, "person.browser_macos",
      `browser works on macOS only: elsewhere @${handle}'s Codex and Claude Code sessions get no browser tools`,
      "warning")
  }
}

/** Each entry of a person's host list (`permissions.network.hosts`) parses (`parseGrant`): one that doesn't grants
 *  nothing. Warnings: a listed local or private literal reaches a service on the owner's machine or network,
 *  `localhost: true` reaches every loopback service on macOS, the proxy's port of every other session included; for a
 *  person who uses Claude Code, most programs there can't reach a local or private literal (a loopback one only on
 *  Linux, with `localhost: true`), and a listed name may resolve to a private address; and for one who uses Codex, an
 *  entry with a port grants nothing there (`codexDomains`), and with `localhost: true` Codex lets a listed name resolve
 *  to a private address, and it asks about no host, whatever `ask` says. */
function* checkNetwork(repo: CompanyRepo): Iterable<RepoIssue> {
  for (const [handle, person] of sorted(repo.people)) {
    const network = person.permissions?.network
    if (typeof network !== "object") continue
    const file = personPath(handle)
    const { grant, errors } = parseGrant({ hosts: network.hosts ?? [], localhost: network.localhost ?? false })
    for (const error of errors)
      yield repoIssue(file, "person.network_invalid", `host ${JSON.stringify(error.entry)} ${error.why}`)
    for (const rule of grant.rules.filter(isLocalRule)) {
      yield repoIssue(file, "person.network_local",
        `host ${JSON.stringify(showRule(rule))} reaches a service on your machine or network`, "warning")
    }
    if (grant.localhost) {
      yield repoIssue(file, "person.network_localhost", "localhost: true on macOS reaches every service on your"
        + " loopback, the office's and other employees' included, and the hosts on other employees' lists", "warning")
    }
    if (person.tools.includes("claude")) {
      const loopback = new Set(loopbackTargets(grant).map((target) => target.address))
      for (const rule of grant.rules.filter(isLocalRule)) {
        // With localhost: true, macOS lets its commands reach the owner's loopback directly.
        const where = grant.localhost && rule.kind === "ip" && loopback.has(rule.address) ? " on Linux" : ""
        yield repoIssue(file, "person.network_claude_local", `host ${JSON.stringify(showRule(rule))} is out of reach${where}`
          + ` for most programs in @${handle}'s Claude Code, which has them skip its proxy for local addresses`, "warning")
      }
      if (grant.rules.some((rule) => rule.kind !== "ip")) {
        yield repoIssue(file, "person.network_claude_private", `@${handle}'s Claude Code also reaches a listed name`
          + " that resolves to a private address, on your network", "warning")
      }
    }
    if (!person.tools.includes("codex")) continue
    if (network.ask) {
      yield repoIssue(file, "person.network_ask", `ask: true doesn't cover @${handle}'s Codex, which refuses a host that`
        + " isn't listed without asking", "warning")
    }
    const { dropped } = codexDomains(grant)
    for (const rule of dropped) {
      yield repoIssue(file, "person.network_codex_port", `host ${JSON.stringify(showRule(rule))} grants nothing in`
        + ` @${handle}'s Codex, which can't hold a host to one port`, "warning")
    }
    if (grant.localhost && grant.rules.some((rule) => rule.kind !== "ip" && !dropped.includes(rule))) {
      yield repoIssue(file, "person.network_codex_private", `with localhost: true, @${handle}'s Codex also reaches a`
        + " listed name that resolves to a private address, on your machine or network", "warning")
    }
  }
}

/** The harnesses' private folder under `/tmp` (`/tmp/opencorp-<uid>`, which holds every session's temp folder and
 *  the programs its sandbox runs), and the same through macOS's `/private/tmp`. */
function harnessTemps(): string[] {
  const top = `/tmp/opencorp-${process.getuid?.() ?? 0}`
  return [top, `/private${top}`]
}

/** Whether `p` is `root` or inside it (both resolved). */
function within(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`)
}

/** The company's `rules.yaml` and each person's `people/<handle>/rules.yaml` load, read as the office reads them at a
 *  commit (`inTree`): while one doesn't, every command of the sessions it covers asks. A `*` that isn't a pattern's
 *  last word on its own is a warning: it matches only a literal `*`. A rule on a flow's file names one in the repo: while
 *  a deny rule doesn't, every flow call is refused, as any flow may be the one it means. */
function* checkRules(repo: CompanyRepo): Iterable<RepoIssue> {
  const files: [string, "agent" | "company"][] = [[COMPANY_RULES, "company"]]
  for (const [handle] of sorted(repo.people)) files.push([rulesPath(handle), "agent"])
  for (const [rel, source] of files) {
    const read = loadRules(rel, inTree(repo.root, rel), source)
    if ("issue" in read) {
      yield read.issue
      continue
    }
    yield* read.warnings
    for (const [i, rule] of read.rules.entries()) {
      const named = ruledFlow(rule)
      if (named === null || ruledFile(repo.root, named) !== null) continue
      yield repoIssue(rel, "rules.flow_file", `rule ${i + 1}: pattern: names no flow file in the repo; write all of the`
        + " file's path, such as flow shared/flows/deploy.yaml, and change it with the file's, or remove the rule")
    }
  }
}

/** The inputs a chat's job binds. An SOP that declares all of them is a chat, which is started as a chat. */
const CHAT_JOB_INPUTS = ["summary", "history", "turns"] as const

/** The memories the office binds to an SOP, by input name: its person's profile, which it only reads, and the SOP's
 *  own notes. */
const SOP_MEMORIES: readonly string[] = ["profile", "notes"]

/** The memory classes the office binds to an SOP's profile and notes, which its flow loads with, so Yian counts each
 *  tool any of them marks a write. */
const SOP_MEMORY_TYPES = [ProfileFolder, NotesFolder]

/** A FileMemory's read tools, as a message lists them. */
const MEMORY_READS = FileMemory.contract.tools.filter((tool) => !tool.write).map((tool) => tool.name)

/** A flow file's repo path for a message, or `.../<file name>` outside the repo, so no folder above it shows. */
function shownFlow(root: string, resolved: string): string {
  return outsideRoot(root, resolved) ? `.../${path.basename(resolved)}` : path.relative(root, resolved)
}

/** `name` made an SOP name, or null when nothing of it is left: lowercase, each run of other characters a `-`. */
function suggestedName(name: string): string | null {
  const made = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 64).replace(/-$/u, "")
  return SopName.safeParse(made).success ? made : null
}

/** Why SOP flow `ref`, a filling whose id is `id`, isn't named by it: a filling's id is its SOP's name. */
function fillingName(ref: string, id: string): string {
  const is = `${ref} fills a flow template as ${id}, and a filling's id is its SOP's name`
  return SopName.safeParse(id).success
    ? `${is}; drop the entry's name, or make it ${id}`
    : `${is}, which is lowercase letters and digits, with single - or _ between them; give the filling such an id`
}

/** An SOP issue and what it is about: the person whose file it is in, and the SOP names (or the resolved flow) it
 *  concerns there, so one SOP's lint (`lintSop`) can pick its own. */
interface SopIssue {
  readonly issue: RepoIssue
  readonly handle: string
  readonly names: ReadonlySet<string>
  readonly resolved: string | null
}

/**
 * Each SOP has a name (its own, or its flow file's stem), which a person lists once and which names one flow across
 * the company, since every run of one SOP shares its notes; a person who lists one flow under two names gets a
 * warning, since each name keeps its own notes. Each SOP flow that loads isn't shaped as a chat, declares no memory
 * but `profile` and `notes`, each a FileMemory, never writes `profile`, and has a JSON Schema for every input, which
 * its start's form, the employee's `sop_start` and its typed inboxes' forms are built from. A flow that doesn't load, or isn't a file
 * in the repo, is left to `checkFlows`, which reports it.
 */
async function* checkSops(repo: CompanyRepo): AsyncIterable<RepoIssue> {
  for await (const { issue } of sopIssues(repo)) yield issue
}

/** `checkSops`'s issues, each with what it is about. */
async function* sopIssues(repo: CompanyRepo): AsyncIterable<SopIssue> {
  /** Each valid name, by the resolved flow it names, with the handles that list it so. */
  const named = new Map<string, Map<string, Set<string>>>()
  const loaded = new Map<string, ComposedFlow | null>()
  for (const [handle, person] of sorted(repo.people)) {
    const file = personPath(handle)
    const base = path.join(repo.root, "people", handle)
    const about = (issue: RepoIssue, names: Iterable<string>, resolved: string | null = null): SopIssue =>
      ({ issue, handle, names: new Set(names), resolved })
    const counts = new Map<string, number>()
    const checked = new Set<string>()
    /** Each flow this person lists, by its resolved path: the ref it is first listed by, and its valid names. */
    const listed = new Map<string, { ref: string; names: Set<string> }>()
    for (const sop of person.sops) {
      const name = sopName(sop)
      if (!SopName.safeParse(name).success) {
        const suggested = suggestedName(name)
        yield about(repoIssue(file, "sop.name_invalid", `${sop.flow} is named ${JSON.stringify(name)} after its file,`
          + " which isn't an SOP name: lowercase letters and digits, with single - or _ between them; give the entry"
          + ` a name${suggested === null ? "" : `, such as \`name: ${suggested}\``}`), [name])
      } else {
        counts.set(name, (counts.get(name) ?? 0) + 1)
      }
      if (sop.flow.includes("\0")) continue
      const resolved = resolvePath(path.resolve(base, sop.flow))
      if (SopName.safeParse(name).success) {
        const flows = named.get(name) ?? new Map<string, Set<string>>()
        named.set(name, flows.set(resolved, (flows.get(resolved) ?? new Set()).add(handle)))
        const entry = listed.get(resolved) ?? { ref: sop.flow, names: new Set<string>() }
        listed.set(resolved, { ...entry, names: entry.names.add(name) })
      }
      // An absolute ref, one outside the repo and a missing one are checkFlows' to report.
      if (path.isAbsolute(sop.flow) || outsideRoot(repo.root, resolved) || !isFile(resolved)) continue
      if (!loaded.has(resolved)) loaded.set(resolved, await loadedFlow(repo.root, resolved))
      const flow = loaded.get(resolved)
      if (flow == null) continue
      const id = fillingIdOf(flow)
      if (id !== null && id !== name) {
        yield about(repoIssue(file, "sop.filling_name", fillingName(sop.flow, id)), [name], resolved)
      }
      if (checked.has(resolved)) continue
      checked.add(resolved)
      for (const [code, message] of sopFlowProblems(sop.flow, flow)) {
        yield about(repoIssue(file, code, message), [name], resolved)
      }
    }
    for (const [name, count] of counts) {
      if (count < 2) continue
      yield about(repoIssue(file, "sop.listed_twice",
        `the SOP name ${name} is listed ${count === 2 ? "twice" : `${count} times`}; list each SOP once`), [name])
    }
    for (const [resolved, { ref, names }] of listed) {
      if (names.size < 2) continue
      const all = [...names]
      yield about(repoIssue(file, "sop.flow_named_twice", `${ref} is listed under the names ${all.slice(0, -1).join(", ")}`
        + ` and ${all.at(-1)}, and each name keeps its own notes; list the flow once`, "warning"), names, resolved)
    }
  }
  for (const [name, flows] of [...named].sort(([a], [b]) => a.localeCompare(b))) {
    if (flows.size < 2) continue
    const listed = [...flows].map(([resolved, handles]) =>
      `${shownFlow(repo.root, resolved)} (${[...handles].map((handle) => `@${handle}`).join(", ")})`)
    const message = `the SOP name ${name} names ${listed.slice(0, -1).join(", ")} and ${listed.at(-1)}; every run of`
      + " one SOP shares its notes, so give each flow its own name"
    const handles = new Set([...flows.values()].flatMap((each) => [...each]))
    for (const handle of [...handles].sort()) {
      yield { issue: repoIssue(personPath(handle), "sop.name_clash", message), handle, names: new Set([name]), resolved: null }
    }
  }
}

/**
 * The lint errors of SOP `sop`, which `handle` lists in `repo` (`RangeError` when they list none): the errors the
 * company's lint finds of its flow file as `handle` lists it (it is a file inside the repo that loads and isn't a
 * library, no agent of it grants `ask_user`, its modules import nothing outside the repo, an agent that grants an
 * instrument reads a steer inbox) and of it as an SOP (its name, listed once and naming one flow across the company,
 * and its flow's shape, memories, profile grants and input schemas). And the rule that a tool module has one alias
 * across the company (`flow.module_aliases`), applied to every module the SOP reaches as Yian loads it, in it and its
 * child flow files, whichever file the company's lint names: a rule names a module by its alias, so another alias would be a way round
 * it. A module is its real path in the repo, which must be a regular file there (`flow.module_unsafe`). The aliases
 * counted are those of every flow the company's people list or keep in `shared/flows/`, in `repo`
 * and at `head` (the commit whose rules judge the start, when it is another), and such a flow that doesn't load, or a
 * `person.yaml` that doesn't, refuses the start, as its aliases can't be known (`flow.aliases_unknown`). At another `head`, each module the SOP reaches must be there unchanged, at the same path, a
 * regular file with the same bytes, so `head`'s aliases apply to it as they are (`flow.module_not_at_head`). A `uses:`
 * entry of its flows the office can't read is an error too (`flow.uses_unread`). What the company's lint finds
 * elsewhere isn't this SOP's.
 */
export async function lintSop(
  repo: CompanyRepo,
  handle: string,
  sop: string,
  { head = null }: { head?: CompanyRepo | null } = {},
): Promise<RepoIssue[]> {
  const entry = repo.people.get(handle)?.sops.find((listed) => sopName(listed) === sop)
  if (entry === undefined) throw new RangeError(`@${handle} lists no SOP ${JSON.stringify(sop)}`)
  const found: RepoIssue[] = []
  const reached: UsedModule[] = []
  const unread: UnreadUse[] = []
  for await (const issue of flowRefIssues(repo, handle, entry.flow, false, { used: reached, asked: new Set(), unread })) {
    found.push(issue)
  }
  found.push(...unreadUses(unread))
  const own = reached.map((module) => known(repo.root, module))
  found.push(...unsafeModules(handle, entry.flow, own))
  const later = head === null || head === repo ? null : head
  const company = [await companyModules(repo), ...(later === null ? [] : [await companyModules(later)])]
  // The SOP's own flow that doesn't load at its commit is its own lint error; at HEAD it hides HEAD's aliases.
  const own_ = (flow: ListedFlow) => flow.handle === handle && flow.ref === entry.flow
  const broken = [...company[0]!.broken.filter((flow) => !own_(flow)), ...(company[1]?.broken ?? [])]
  found.push(...aliasesUnknown(broken))
  const safe = own.filter((module) => module.problem === null)
  if (later !== null) found.push(...changedAtHead(repo, later, handle, entry.flow, safe))
  found.push(...aliasesReached(handle, entry.flow, safe, company.flatMap((each) => each.modules)))
  const resolved = entry.flow.includes("\0") ? null : resolvePath(path.resolve(repo.root, "people", handle, entry.flow))
  for await (const tagged of sopIssues(repo)) {
    if (tagged.handle !== handle) continue
    if (tagged.names.has(sop) || (resolved !== null && tagged.resolved === resolved)) found.push(tagged.issue)
  }
  return found.filter((issue) => issue.severity === "error")
}

/** A tool module as an SOP's alias check knows it: its real path, repo relative (`file`) and absolute (`real`), and
 *  why it can't be one (`problem`: it resolves outside the repo, or isn't a regular file), or null. */
interface KnownModule extends UsedModule {
  readonly real: string
  readonly problem: string | null
}

/** `module`, whose flow is in the repo at `root`, as the alias check knows it. */
function known(root: string, module: UsedModule): KnownModule {
  const top = resolvePath(root)
  const real = resolvePath(module.file)
  const file = path.relative(top, real)
  if (outsideRoot(top, real)) return { ...module, file, real, problem: "resolves outside the company repo" }
  const regular = fs.statSync(real, { throwIfNoEntry: false })?.isFile() === true
  return { ...module, file, real, problem: regular ? null : "isn't a regular file" }
}

/** A `flow.module_unsafe` error at `handle`'s file for each module of `own` (SOP flow `ref`'s) that can't be one. */
function unsafeModules(handle: string, ref: string, own: readonly KnownModule[]): RepoIssue[] {
  const issues = new Map<string, RepoIssue>()
  for (const { file, problem } of own) {
    if (problem === null || issues.has(file)) continue
    issues.set(file, repoIssue(personPath(handle), "flow.module_unsafe",
      `${ref} calls tool module ${shownModule(file)}, which ${problem}`))
  }
  return [...issues.values()]
}

/** A `flow.module_not_at_head` error at `handle`'s file for each module of `own` (SOP flow `ref`'s, in `repo`) that
 *  `head` doesn't have at the same path as a regular file, through no link, with the same bytes. */
function changedAtHead(
  repo: CompanyRepo,
  head: CompanyRepo,
  handle: string,
  ref: string,
  own: readonly KnownModule[],
): RepoIssue[] {
  const top = resolvePath(head.root)
  const issues = new Map<string, RepoIssue>()
  for (const module of own) {
    if (issues.has(module.file)) continue
    const at = sameAtHead(repo.root, top, module)
    if (at === "same") continue
    const why = at === "too_large"
      ? `is too large to compare with HEAD's (over ${MAX_MODULE_FILE >> 20} MiB)`
      : "changed since the thread's commit"
    issues.set(module.file, repoIssue(personPath(handle), "flow.module_not_at_head",
      `${ref} calls tool module ${shownModule(module.file)}, which ${why}; start it at HEAD`))
  }
  return [...issues.values()]
}

/** Whether `module`, of the repo at `root`, is at the same path under `top` (HEAD's real root) as a regular file,
 *  reached through no link, with the same bytes (`same`); else `changed`, or `too_large` when either side is over
 *  `MAX_MODULE_FILE`, which the office doesn't read. Any read that fails says it changed. */
function sameAtHead(root: string, top: string, module: KnownModule): "same" | "changed" | "too_large" {
  const there = path.join(top, module.file)
  try {
    if (resolvePath(there) !== there || !fs.lstatSync(there).isFile()) return "changed"
    if (fs.statSync(module.real).size > MAX_MODULE_FILE || fs.statSync(there).size > MAX_MODULE_FILE) return "too_large"
    return readModuleBytes(root, module.real).equals(readModuleBytes(top, there)) ? "same" : "changed"
  } catch {
    return "changed"
  }
}

/** A repo-relative module file as a message shows it: `.../<name>` should it lie outside the repo. */
function shownModule(file: string): string {
  return file.startsWith("..") || path.isAbsolute(file) ? `.../${path.basename(file)}` : file
}

/** A company flow whose aliases count: whose list names it, and how (`ref`); or, with `handle` null, a flow the office
 *  runs by its repo path (`ref`), or a `person.yaml` that doesn't load (`person` true). */
interface ListedFlow {
  readonly handle: string | null
  readonly ref: string
  readonly person?: boolean
}

/**
 * The tool modules the flows the company's people list (main, SOPs, routines) in `repo` reach, each as `checkFlows`
 * collects them, from each flow and its child flow files, as the alias check knows them (one that can't be a module is
 * no module another could be); and the listed flows that are files in the repo but don't load, whose aliases can't be
 * known (`broken`). A ref resolves as the worker joins it, under its person's folder, an absolute one too. One that
 * names no file in the repo runs nowhere, so it has no aliases.
 */
async function companyModules(repo: CompanyRepo): Promise<{ modules: KnownModule[]; broken: ListedFlow[] }> {
  const modules: KnownModule[] = []
  // A person whose person.yaml doesn't load lists flows nobody can read.
  const broken: ListedFlow[] = repo.errors
    .filter(({ path: rel }) => rel === "people" || /^people\/[^/]+(\/person\.yaml)?$/u.test(rel))
    .map(({ path: rel }) => ({ handle: null, ref: rel, person: true }))
  /** The flow files counted, so a shared flow someone lists counts once, as theirs. */
  const counted = new Set<string>()
  const count = async (resolved: string, flow: ListedFlow) => {
    if (counted.has(resolved) || outsideRoot(repo.root, resolved) || !isFile(resolved)) return
    counted.add(resolved)
    const used: UsedModule[] = []
    try {
      await loadConfined(repo.root, resolved, { modules: used })
    } catch (error) {
      // A flow template never runs, so no alias of it is used but through a filling, which counts it.
      if ((await templateHoles(error, repo.root, resolved)).length === 0) broken.push(flow)
      return
    }
    modules.push(...used.map((module) => known(repo.root, module)).filter((module) => module.problem === null))
  }
  for (const [handle, person] of sorted(repo.people)) {
    const refs = [...(person.main ? [person.main] : []), ...[...person.sops, ...person.routines].map(({ flow }) => flow)]
    for (const ref of refs) {
      if (!ref.includes("\0")) await count(resolvePath(path.join(repo.root, "people", handle, ref)), { handle, ref })
    }
  }
  // The shared flows no one lists, such as the chat's child flows.
  for (const ref of sharedFlowRefs(repo.root)) await count(resolvePath(path.join(repo.root, ref)), { handle: null, ref })
  return { modules, broken }
}

/** A `flow.aliases_unknown` error for each of `broken`, once: a flow that doesn't load hides the aliases it gives. */
function aliasesUnknown(broken: readonly ListedFlow[]): RepoIssue[] {
  const issues = new Map<string, RepoIssue>()
  for (const { handle, ref, person } of broken) {
    const key = `${handle}\0${ref}`
    if (issues.has(key)) continue
    const until = "can't be known and no SOP starts until it does"
    issues.set(key, person === true
      ? repoIssue(ref, "flow.aliases_unknown", `${ref} doesn't load, so the module aliases of its person's flows ${until}`)
      : handle === null
        ? repoIssue(ref, "flow.aliases_unknown", `${ref} doesn't load, so its module aliases ${until}`)
        : repoIssue(personPath(handle), "flow.aliases_unknown", `@${handle}'s flow ${ref} doesn't load, so its module aliases ${until}`))
  }
  return [...issues.values()]
}

/** A `flow.module_aliases` error at `handle`'s file for each module of `own` (the modules SOP flow `ref` reaches)
 *  that it or `used` (the company's) imports under more than one alias, a module being its path in the repo. */
function aliasesReached(
  handle: string,
  ref: string,
  own: readonly KnownModule[],
  used: readonly KnownModule[],
): RepoIssue[] {
  const byFile = new Map<string, Map<string, string>>()
  for (const module of [...own, ...used]) {
    const aliases = byFile.get(module.file) ?? new Map<string, string>()
    byFile.set(module.file, aliases)
    if (!aliases.has(module.alias)) aliases.set(module.alias, module.flow)
  }
  const issues: RepoIssue[] = []
  for (const file of new Set(own.map((module) => module.file))) {
    const aliases = [...byFile.get(file)!].sort(([a], [b]) => a.localeCompare(b))
    if (aliases.length < 2) continue
    const named = aliases.map(([alias, flow]) => `\`${alias}\` in ${flow}`)
    issues.push(repoIssue(personPath(handle), "flow.module_aliases",
      `${ref} calls tool module ${shownModule(file)}, which the company's flows import as`
      + ` ${named.slice(0, -1).join(", ")} and ${named.at(-1)}; tool rules name a module by its alias, so give it one`
      + " alias in every flow"))
  }
  return issues
}

/** The flow at `file`, loaded confined to the repo at `root`, or null when it doesn't load or is a library. */
async function loadedFlow(root: string, file: string): Promise<ComposedFlow | null> {
  try {
    const flow = await loadConfined(root, file, { memoryTypes: SOP_MEMORY_TYPES })
    return flow.library === null ? flow : null
  } catch {
    return null
  }
}

/** What's wrong with `flow` as an SOP, each as `[code, message]`; `ref` is how its person names it. */
function sopFlowProblems(ref: string, flow: ComposedFlow): [string, string][] {
  const problems: [string, string][] = []
  const declared = new Set(flow.input.map((parameter) => parameter.name))
  if (CHAT_JOB_INPUTS.every((name) => declared.has(name))) {
    problems.push(["sop.chat_shaped", `${ref} declares summary, history and turns, the inputs a chat's job binds; a`
      + " chat is started as a chat, not as an SOP, so take it out of sops"])
  }
  for (const parameter of flow.input) {
    const type = parameter.contract?.type as Shape | undefined
    const memory = type?.kind === "memory"
    if (SOP_MEMORIES.includes(parameter.name)) {
      if (!memory || type.memory !== "FileMemory") {
        problems.push(["sop.memory_input", `${ref}'s ${parameter.name} input isn't a FileMemory; the office binds a`
          + ` FileMemory there, so declare \`${parameter.name}: !FileMemory\``])
      }
    } else if (memory) {
      problems.push(["sop.memory_input", `${ref} declares the memory ${parameter.name}; the office binds only profile,`
        + " the person's profile, and notes, the SOP's own notes, so remove it"])
    }
  }
  try {
    inputSchema(flow)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    // Yian's words name the first input with no schema, and why.
    problems.push(["sop.input_schema", `${ref}: ${error.message}; no form or tool can give it, so give it a type JSON`
      + " describes"])
  }
  // The memory tools it and its child flows can call on the profile; one that any class it may be bound to marks a
  // write counts, so the check fails closed.
  const profile = memoryUses(flow)["profile"]
  if (profile?.writes === true) {
    const { tools } = profile
    const calls = tools.length > 1 ? `${tools.slice(0, -1).join(", ")} and ${tools.at(-1)}` : tools[0]
    const reads = `${MEMORY_READS.slice(0, -1).join(", ")} and ${MEMORY_READS.at(-1)}`
    problems.push(["sop.profile_write", `${ref} may write the profile: it can call ${calls} on it; the profile is`
      + ` read-only to an SOP, so grant only its ${reads} tools`])
  }
  return problems
}

const CHECKS: Check[] = [checkIdCase, checkLabels, checkManagers, checkCeo, checkGroups, checkPersonGroups, checkAssets,
  checkFlows, checkSkills, checkProfiles, checkDevices, checkFolders, checkReads, checkMcpServers, checkBrowser, checkNetwork, checkRules, checkSops]
