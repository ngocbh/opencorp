/** How the office starts a session's runs: the run specs of a main chat, a side chat, the profile manager, an SOP
 *  thread and an ask thread, and the worker job built from one. */
import fs from "node:fs"
import path from "node:path"
import type { MemoryBase } from "@ngocbh/yian"
import { CompanyDefaults, type Person as PersonSchema, type SopForm, sopName } from "@opencorp/protocol"
import type { z } from "zod"
import type { CompanyGit } from "../../company/git.ts"
import type { CompanyRepo } from "../../company/loader.ts"
import type { Monitor } from "../../runtime/permissions/monitor.ts"
import type { Permissions } from "../../runtime/permissions/policy.ts"
import { GitProfileStore } from "../../company/profile.ts"
import { GitSopNotes } from "../../company/sop_notes.ts"
import type { FlowShape } from "../../company/flow_shape.ts"
import type { MemoryWrites } from "../../runtime/worker/memory_host.ts"
import type { Carried, OnQuestion } from "../../runtime/questions/ask.ts"
import type { QuestionRecord, RunLinkKind, SessionRecord, Store } from "../../runtime/store/store.ts"
import type { GithubDesk } from "../../tools/github.ts"
import { build } from "../../tools/index.ts"
import type { WorkspaceTools } from "../../tools/workspace.ts"
import type { SopHost } from "../../tools/sops.ts"
import type { AskHost } from "../../tools/work.ts"
import {
  type BackgroundLabels,
  connectionFields,
  type Delivery,
  groupSpecs,
  type Job,
  parseJob,
  personFlow,
  type Seed,
} from "../../runtime/worker/job.ts"
import type { OfficeTool } from "../../runtime/worker/rpc.ts"
import { personInputs, talkingTo } from "./identity.ts"
import type { EmployeeTerminal } from "./terminal.ts"
import type { EmployeeInstrument } from "./instrument.ts"
import { HarnessError, notAnAgent } from "../../runtime/sessions/state.ts"
import { type ChatFlow, MAIN_CHAT } from "../../company/chat_flow.ts"
import { callNode } from "./sop_start.ts"
import { embedded } from "../../platform.ts"
import { makePrivateFolder, writePrivate } from "../../util/private_files.ts"
import type { OfficePaths } from "../../util/home.ts"
import askYaml from "./flows/ask.yaml" with { type: "file" }
import compactHistoryYaml from "./flows/compact_history.yaml" with { type: "file" }
import profileManagerYaml from "./flows/profile_manager.yaml" with { type: "file" }
import sideChatYaml from "./flows/side_chat.yaml" with { type: "file" }

/** The flow an ask thread runs, relative to the folder the office writes it to (`writeOfficeFlow`). */
export const ASK_FLOW = "ask.yaml"
/** The flow a side chat runs, as `ASK_FLOW` is. */
export const SIDE_CHAT_FLOW = "side_chat.yaml"
/** The flow the profile manager runs, as `ASK_FLOW` is. */
export const MANAGER_FLOW = "profile_manager.yaml"

/** The sessions that run a flow of the office's own, never a company's copy, whose code would run outside every
 *  sandbox: each kind's flow and the child flows it calls, by file name, and their embedded files. */
const OFFICE_FLOWS: Readonly<Record<string, readonly [string, string][]>> = {
  ask: [[ASK_FLOW, askYaml]],
  side: [
    [SIDE_CHAT_FLOW, sideChatYaml],
    ["compact_history.yaml", compactHistoryYaml],
  ],
  profile_manager: [
    [MANAGER_FLOW, profileManagerYaml],
    ["compact_history.yaml", compactHistoryYaml],
  ],
}
/** The tool groups of a side chat's runs and of an ask thread's: read-only lookups. */
const LOOKUP_GROUPS = ["workspace", "work_items"] as const
/** The tool groups of a main chat's runs, and of an SOP thread's. */
const MAIN_GROUPS = ["toolbox", "workspace", "terminal", "codex", "claude", "github", "company", "sop"] as const
/** The inputs the office binds to an SOP's flow when it declares them: who the employee is, and who it talks with. */
const SOP_BOUND = ["person", "talking_to"]
/** The memories the office binds to an SOP's flow when it declares them: its person's profile, which it only reads,
 *  and the SOP's own notes, which its runs change through the office. */
const SOP_PROFILE = "profile"
const SOP_NOTES = "notes"
/** The input an SOP that takes a per-turn model, as the chat does, gets its first model in. */
const SOP_MODEL = "model"
// Room in a side chat's history beyond its seed, so compaction doesn't fold the seed.
const SIDE_HISTORY_CHARS = 32000

type Person = z.output<typeof PersonSchema>
type Workspace = Pick<WorkspaceTools, "call" | "interrupt">
/** What the session actor and the approvals use of a main chat's terminal. */
type Shells = Pick<
  EmployeeTerminal,
  | "tools"
  | "bind"
  | "plan"
  | "where"
  | "interruptWaits"
  | "close"
  | "onUnattached"
  | "onOwnerClose"
  | "ran"
  | "stopDetached"
>
/** What the session actor uses of a main chat's Codex or Claude Code instrument. */
type Harnessed = Pick<
  EmployeeInstrument,
  "tools" | "cutCalls" | "close" | "suspend" | "onUnattached" | "ran" | "stopDetached"
>

/** What a run's tool groups are built for: the session, the run, how its tools ask questions, and the permissions
 *  its terminal's commands run under. */
export interface GroupContext {
  readonly session: SessionRecord
  readonly runId: string
  readonly onQuestion?: OnQuestion
  readonly permissions?: Permissions
}

/**
 * How to start (and restart) a session's runs.
 *
 * `flow` is relative to `root`, the folder it is read from and its runs' code root, when the flow is the office's own
 * (an ask thread's, a side chat's or the profile manager's), else to the session's pinned commit. `chat` names the turn
 * and reply nodes of the conversation flow; null for an SOP thread's flow, which has no chat shape. `shape` is what the flow declares, read once from it at
 * the pinned commit (`FlowShape`): an SOP thread's spec is built from it, and a chat's has it attached once built, null
 * when its flow doesn't load (its worker then says why). `groups` builds the office tools of one run, `{group: {tool
 * name: tool}}`. `memories` are the office memories the worker binds to the flow's memory inputs of the same names, on
 * every run call; a chat's history lives in the flow's `summary` and `history` inputs, not in a memory. `writes`, if
 * given, names those of them run `runId` changes through the office, each change by the binding's author and under its
 * change id prefix (`MemoryWrites`): only an SOP's notes. `workspace` is the workspace the run's workspace tools call,
 * if it has one; `terminal` the shells its commands run in, if it has them; `codex` and `claude` the Codex and Claude
 * Code sessions its employee drives, if it has them. `parent` is the run (and node) that starts the session's fresh
 * runs, and how, if any: the office records each fresh run's link to it. Python's `learnable` is dropped: learning is
 * deferred.
 */
export interface RunSpec {
  readonly flow: string
  readonly root?: string
  readonly chat: ChatFlow | null
  readonly shape: FlowShape | null
  readonly inputs: Record<string, unknown>
  groups(ctx: GroupContext): Record<string, Record<string, OfficeTool>>
  readonly memories: Record<string, MemoryBase>
  writes?(runId: string): Record<string, MemoryWrites>
  readonly skills: string[]
  readonly workspace?: Workspace
  readonly terminal?: Shells
  readonly codex?: Harnessed
  readonly claude?: Harnessed
  /** What its employee's `github` tool acts with, if they have it: it says what a change's card names. */
  readonly github?: GithubDesk
  readonly parent?: SpecParent | null
  /** Whom the run's background calls may not sign as: the people at the pinned commit, and the stems the instruments
   *  keep (`INSTRUMENT_STEMS`). Every run has them, an SOP thread's, an ask thread's and a side chat's too, so a company
   *  flow that sets `background_tools` there can't sign a call as a person or an instrument. Each job adds the labels
   *  others sign the run's inboxes with then (`chatJob`'s `signers`). */
  readonly labels: Omit<BackgroundLabels, "signers">
}

/** The label stems kept for the instruments' own tools: a background call of any other tool may not sign as a shell,
 *  or as a Codex or Claude Code session (yian's `background.reserved`, which matches a label's stem). The instruments
 *  sign their calls `shell 1 cmd`, `codex 1 turn` and `claude 1 turn`, which yian numbers. */
export const INSTRUMENT_STEMS: Readonly<Record<string, readonly string[]>> = {
  shell: ["terminal_run"],
  codex: ["codex_start", "codex_send"],
  claude: ["claude_start", "claude_send"],
}

/** The run that starts a session's fresh runs, its node if one node did, how, and the label it knows them by. */
export interface SpecParent {
  readonly run_id: string
  readonly node: string | null
  readonly kind: RunLinkKind
  readonly label?: string | null
}

/** The company defaults of `repo`; the schema's defaults without any. */
export function defaultsOf(repo: CompanyRepo): z.output<typeof CompanyDefaults> {
  return repo.company?.defaults ?? CompanyDefaults.parse({})
}

/** `session.person` in `repo`. Throws `HarnessError` (`422`) when the pinned commit has no such person. */
function personOf(repo: CompanyRepo, session: SessionRecord): Person {
  const person = repo.people.get(session.person)
  if (person === undefined) {
    const commit = session.repo_commit.slice(0, 12)
    throw new HarnessError(422, "not_found", `no person ${session.person} at commit ${commit}`)
  }
  return person
}

/** The flow's `profile` memory: `handle`'s memory folder in the company clone, whose settings are the same in every
 *  company, so every advance of a run binds the settings it recorded. */
function profileMemory(git: CompanyGit, handle: string): Record<string, MemoryBase> {
  return { profile: new GitProfileStore(git, handle).memory() }
}

/**
 * The run spec of a person's main chat, `repo` being the session's pinned commit.
 *
 * The person's main flow, who they are and who they're talking with, their profile as its `profile` memory, their
 * skills, and the toolbox, workspace (the file tools), terminal, codex, claude, github, company and sop groups; codex is empty
 * without `codex`, claude without `claude`, github without `github`, and sop without `sops` or any of `sopForms`, the forms of the SOPs the
 * person lists at the session's commit. Each run's build binds its permissions to `terminal`, whose commands they
 * gate; an approved call runs there. `asks` makes the ask threads its `ask_question` to an employee opens.
 * Throws `HarnessError` (`422`) when the person isn't in `repo` or has no main flow.
 */
export function mainSpec({
  store,
  git,
  repo,
  session,
  workspace,
  terminal,
  codex,
  claude,
  github,
  monitor,
  carried,
  asks,
  sops,
  sopForms,
}: {
  store: Store
  git: CompanyGit
  repo: CompanyRepo
  session: SessionRecord
  workspace: Workspace
  terminal: Shells
  codex?: Harnessed
  claude?: Harnessed
  github?: GithubDesk
  monitor: Monitor
  carried: Carried
  asks?: AskHost
  sops?: SopHost
  sopForms?: readonly SopForm[]
}): RunSpec {
  const person = personOf(repo, session)
  if (!person.main) throw notAnAgent()
  const defaults = defaultsOf(repo)
  return {
    flow: personFlow(person.handle, person.main),
    chat: MAIN_CHAT,
    shape: null,
    inputs: {
      person: personInputs(repo, person),
      talking_to: talkingTo(repo, person, session.opened_by),
      max_turns: defaults.max_turns,
    },
    groups: ({ session, runId, onQuestion, permissions }) => {
      if (permissions !== undefined) terminal.bind(permissions)
      const ctx = {
        store, repo, session, runId, onQuestion, carried, asks, sops, sopForms, monitor, workspace, terminal, codex, claude,
        github, approved: (callId: string | undefined) => permissions?.approved?.(callId) ?? null,
      }
      return build(MAIN_GROUPS, ctx)
    },
    memories: profileMemory(git, person.handle),
    skills: [...person.skills],
    workspace,
    terminal,
    ...(codex === undefined ? {} : { codex }),
    ...(claude === undefined ? {} : { claude }),
    ...(github === undefined ? {} : { github }),
    labels: backgroundLabels(repo),
  }
}

/** Whom a run's background calls may not sign as: each person of `repo` (`peopleLabels`), and the instruments'
 *  stems. */
function backgroundLabels(repo: CompanyRepo): Omit<BackgroundLabels, "signers"> {
  const reserved = Object.fromEntries(Object.entries(INSTRUMENT_STEMS).map(([stem, tools]) => [stem, [...tools]]))
  return { people: peopleLabels(repo.people.values()), reserved }
}

/** How a run's agents know `people`, its `background.people`: each one by handle and by name, each label once. */
export function peopleLabels(people: Iterable<Person>): string[] {
  const labels = [...people].flatMap((person) => [person.handle, person.name])
  return [...new Set(labels.filter((name) => name !== ""))]
}

/**
 * The run spec of a side chat about `question`, `repo` being the session's pinned commit.
 *
 * The office's side chat flow, from `root`, the folder the office wrote it to (`writeOfficeFlow`), who the asker is and
 * who they're talking with, their profile as its `profile` memory, and read-only lookups: the workspace's read tools
 * and the work items. The caller passes a `workspace` built read-only and offline whatever the person's
 * `permissions` says: a side chat explains, it doesn't act. Its history budget leaves room for the seed, the first
 * turn. Its runs nest under the question's run and node; with no question, under none. Throws `HarnessError` (`422`)
 * when the asker isn't in `repo`.
 */
export function sideSpec({
  store,
  git,
  repo,
  session,
  workspace,
  question,
  root,
}: {
  store: Store
  git: CompanyGit
  repo: CompanyRepo
  session: SessionRecord
  workspace: Workspace
  question: QuestionRecord | undefined
  root: string
}): RunSpec {
  const person = personOf(repo, session)
  const defaults = defaultsOf(repo)
  return {
    flow: SIDE_CHAT_FLOW,
    root,
    chat: MAIN_CHAT,
    shape: null,
    inputs: {
      person: personInputs(repo, person),
      talking_to: talkingTo(repo, person, session.opened_by),
      max_turns: defaults.max_turns,
      history_budget: defaults.side_seed_max_chars + SIDE_HISTORY_CHARS,
    },
    groups: ({ session, runId }) =>
      build(LOOKUP_GROUPS, { store, session, runId, workspace, readOnly: true, question }),
    memories: profileMemory(git, person.handle),
    skills: [],
    workspace,
    parent: question === undefined ? null : { run_id: question.run_id, node: question.node_id, kind: "side_chat" },
    labels: backgroundLabels(repo),
  }
}

/** Whether a session of `kind` runs a flow of the office's own (`writeOfficeFlow`): an ask thread, a side chat and the
 *  profile manager. */
function runsOfficeFlow(kind: SessionRecord["kind"]): boolean {
  return Object.hasOwn(OFFICE_FLOWS, kind)
}

/** Writes the office's own flow of a session of `kind` and the child flows it calls, as they are embedded, to `dir`,
 *  made private if it is missing, and returns `dir`. Such a session runs it from there, never a company's copy, which
 *  could run code outside every sandbox: its own module or code steps, or a module granted to its agent. */
export async function writeOfficeFlow(dir: string, kind: SessionRecord["kind"]): Promise<string> {
  makePrivateFolder(dir)
  for (const [name, file] of OFFICE_FLOWS[kind] ?? []) await writePrivate(path.join(dir, name), embedded(file))
  return dir
}

/** The folder session `sessionId` runs the office's own flow from (`writeOfficeFlow`): `flow` in its session's
 *  folder. */
export function officeFlowDir(paths: OfficePaths, sessionId: string): string {
  return path.join(paths.sessionDir(sessionId), "flow")
}

/**
 * The code root of `session`'s runs: the folder their jobs run the flow from, which yian records with each run and
 * holds every later read or advance of its log to. An ask thread's, a side chat's and the profile manager's is the
 * folder of the office's own flow (`officeFlowDir`), the flows written there again from the office's copy when one is
 * gone, as a pin's worktree is made again; every other session's is its commit's pinned worktree (`git.pin`, which
 * rejects a commit it can't pin).
 */
export async function runCodeRoot(
  { git, paths }: { git: CompanyGit; paths: OfficePaths },
  session: SessionRecord,
): Promise<string> {
  if (!runsOfficeFlow(session.kind)) return git.pin(session.repo_commit)
  const dir = officeFlowDir(paths, session.id)
  const whole = OFFICE_FLOWS[session.kind]!.every(([name]) => fs.existsSync(path.join(dir, name)))
  return whole ? dir : writeOfficeFlow(dir, session.kind)
}

/**
 * The run spec of an ask thread answering `question`, `repo` being the session's pinned commit (the asking thread's),
 * `root` the folder the office wrote its own ask flow to (`writeOfficeFlow`) and `shape` that flow's.
 *
 * The office's `ask.yaml`, in which the asked employee, the session's person, answers in one reply: who they are, who asks and for
 * whom (`asked_by`: the question's asker, and the thread's person, its opener), the question and its options, their
 * profile as its `profile` memory, read-only, and read-only lookups: the workspace's read tools and the work items
 * around the question. The caller passes a `workspace` built read-only and offline whatever the employee's
 * `permissions` says: an ask thread explains, it doesn't act. It has no terminal, instruments, toolbox, company or
 * `sop` group and no skills, so it can't change anything, ask anyone or start anything. Its run nests under the run
 * whose call asked, and that call's node (`run_links` kind `ask`). Throws `HarnessError` (`422`) when the employee
 * isn't in `repo`.
 */
export function askSpec({
  store,
  git,
  repo,
  session,
  workspace,
  question,
  root,
  shape,
}: {
  store: Store
  git: CompanyGit
  repo: CompanyRepo
  session: SessionRecord
  workspace: Workspace
  question: QuestionRecord
  root: string
  shape: FlowShape
}): RunSpec {
  const person = personOf(repo, session)
  const node = question.call_id === null ? null : callNode(question.run_id, question.call_id)
  return {
    flow: ASK_FLOW,
    root,
    chat: null,
    shape,
    inputs: {
      person: personInputs(repo, person),
      asked_by: askedBy(repo, question, session.opened_by),
      question: question.question,
      options: [...question.options],
    },
    groups: ({ session, runId }) =>
      build(LOOKUP_GROUPS, { store, session, runId, workspace, readOnly: true, question }),
    memories: profileMemory(git, person.handle),
    skills: [],
    workspace,
    parent: { run_id: question.run_id, node, kind: "ask" },
    labels: backgroundLabels(repo),
  }
}

/** Who asks `question` of an ask thread, and for whom, as its flow's `asked_by` says it: its asker, by name, noting
 *  when they asked their manager, and the thread's person, `opener`, unless that is the asker. */
function askedBy(repo: CompanyRepo, question: QuestionRecord, opener: string | null): string {
  const named = (handle: string) => {
    const person = repo.people.get(handle)
    return person === undefined ? `@${handle}` : `${person.name} (@${person.handle})`
  }
  const reports = question.asked_to === "manager" ? ", who reports to you," : ""
  const whom = opener === null || opener === question.asker ? "" : ` while working with ${named(opener)}`
  return `${named(question.asker)}${reports} asks you this${whom}.`
}

/**
 * The run spec of a profile-manager session, `repo` being the session's pinned commit: the office's profile manager
 * flow, from `root`, the folder the office wrote it to (`writeOfficeFlow`).
 *
 * Its only group is `profile`, the given profile tools, which already carry the person whose profile they edit and
 * the session. It has no memory: it edits the profile rather than learning from it.
 */
export function managerSpec({
  repo,
  tools,
  root,
}: {
  repo: CompanyRepo
  tools: Record<string, OfficeTool>
  root: string
}): RunSpec {
  return {
    flow: MANAGER_FLOW,
    root,
    chat: MAIN_CHAT,
    shape: null,
    inputs: { max_turns: defaultsOf(repo).max_turns },
    groups: () => ({ profile: tools }),
    memories: {},
    skills: [],
    labels: backgroundLabels(repo),
  }
}

/** The flow of `session`'s SOP, relative to the pinned commit `repo`: the entry its person lists by that name. Throws
 *  `HarnessError` (`422`) when the session runs no SOP, or the person lists none of that name there. */
export function sopFlow(repo: CompanyRepo, session: SessionRecord): string {
  const person = personOf(repo, session)
  const name = session.sop?.name
  const listed = name === undefined ? undefined : person.sops.find((sop) => sopName(sop) === name)
  if (listed === undefined) {
    const at = session.repo_commit.slice(0, 12)
    throw new HarnessError(422, "unknown_sop", `@${person.handle} lists no SOP ${name ?? "for this thread"} at commit ${at}`)
  }
  return personFlow(person.handle, listed.flow)
}

/** The inputs a start of an SOP of `shape` gives, in the flow's order: every input it declares but its inboxes, its
 *  memories, and those the office binds (`person`, `talking_to`, and `model` when it takes a per-turn model). */
export function sopInputs(shape: FlowShape): string[] {
  const bound = new Set([...SOP_BOUND, ...(perTurnModel(shape) ? [SOP_MODEL] : [])])
  return shape.inputs.filter((name) => !shape.inboxes.has(name) && !shape.memories.includes(name) && !bound.has(name))
}

/** The inputs the office binds to a thread of an SOP of `shape` that `person` of `repo` runs for `openedBy`, its
 *  person: who the employee is (`person`) and who it works with (`talking_to`), each when the flow declares it. */
export function sopBound(
  repo: CompanyRepo,
  person: Person,
  openedBy: string | null,
  shape: FlowShape,
): Record<string, unknown> {
  const bound: Record<string, unknown> = {}
  if (shape.inputs.includes("person")) bound.person = personInputs(repo, person)
  if (shape.inputs.includes("talking_to")) bound.talking_to = talkingTo(repo, person, openedBy)
  return bound
}

/** Whether a flow of `shape` takes a per-turn model as the chat does: a `model` input it starts on, and a queue
 *  (`MAIN_CHAT.queue`), where a person's `/model` action waits for its next turn. */
export function perTurnModel(shape: FlowShape): boolean {
  return shape.inputs.includes(SOP_MODEL) && shape.inboxes.has(MAIN_CHAT.queue)
}

/**
 * The run spec of an SOP thread, `repo` being the session's pinned commit and `shape` its SOP's flow's there.
 *
 * Its flow is the SOP's (`sopFlow`), with no chat shape. Its runs get a main chat's tool groups (built as `mainSpec`
 * builds them, under the person's `permissions`, which `workspace` and `terminal` carry) and its person's skills;
 * the flow's agents grant what they use. The office binds what the flow declares of: `person` and `talking_to` (the
 * thread's person, its opener), the person's profile as `profile`, read-only, and the SOP's notes as `notes`
 * (`GitSopNotes`), which each run changes through the office as the employee, with the run, under change ids prefixed
 * with the run's id. Every other input but an inbox comes from the stored inputs it was started with (`sopInputs`).
 * A thread started from another runs under the run it was started from (`started_from`), as an SOP link labelled
 * with its SOP's name. `asks` makes the ask threads its `ask_question` to an employee opens, and `sops` serves its
 * `sop` group, which starts the SOPs of `sopForms`, as `mainSpec`'s does. Throws `HarnessError` (`422`) when the person
 * isn't in `repo`, or lists no such SOP there.
 */
export function sopSpec({
  store,
  git,
  repo,
  session,
  shape,
  workspace,
  terminal,
  codex,
  claude,
  github,
  monitor,
  carried,
  asks,
  sops,
  sopForms,
}: {
  store: Store
  git: CompanyGit
  repo: CompanyRepo
  session: SessionRecord
  shape: FlowShape
  workspace: Workspace
  terminal: Shells
  codex?: Harnessed
  claude?: Harnessed
  github?: GithubDesk
  monitor: Monitor
  carried: Carried
  asks?: AskHost
  sops?: SopHost
  sopForms?: readonly SopForm[]
}): RunSpec {
  const person = personOf(repo, session)
  const flow = sopFlow(repo, session)
  const name = session.sop!.name
  const from = session.started_from
  const stored = session.sop!.inputs
  const inputs: Record<string, unknown> = {}
  for (const input of sopInputs(shape)) if (Object.hasOwn(stored, input)) inputs[input] = stored[input]
  Object.assign(inputs, sopBound(repo, person, session.opened_by, shape))
  const memories: Record<string, MemoryBase> = {}
  // By the memories the flow declares: an input of another type with one of these names is never bound as a memory.
  const declaredMemories = new Set(shape.memories)
  if (declaredMemories.has(SOP_PROFILE)) Object.assign(memories, profileMemory(git, person.handle))
  const notes = declaredMemories.has(SOP_NOTES)
  if (notes) memories[SOP_NOTES] = new GitSopNotes(git, name).memory(session.name ?? name)
  return {
    flow,
    chat: null,
    shape,
    inputs,
    groups: ({ session, runId, onQuestion, permissions }) => {
      if (permissions !== undefined) terminal.bind(permissions)
      const ctx = {
        store, repo, session, runId, onQuestion, carried, asks, sops, sopForms, monitor, workspace, terminal, codex, claude,
        github, approved: (callId: string | undefined) => permissions?.approved?.(callId) ?? null,
      }
      return build(MAIN_GROUPS, ctx)
    },
    memories,
    writes: (runId): Record<string, MemoryWrites> =>
      notes ? { [SOP_NOTES]: { author: { kind: "agent", name: person.handle, run: runId }, changePrefix: runId } } : {},
    skills: [...person.skills],
    workspace,
    terminal,
    ...(codex === undefined ? {} : { codex }),
    ...(claude === undefined ? {} : { claude }),
    ...(github === undefined ? {} : { github }),
    parent: from === null ? null : { run_id: from.run_id, node: from.node_id, kind: "sop", label: name },
    labels: backgroundLabels(repo),
  }
}

/**
 * The worker job that runs `spec` for `session` as run `runId`, its office tools being `tools` (what
 * `spec.groups` built for this run), from `spec.root` when the spec has one, else from `pin`, the code root of the
 * session's runs (`runCodeRoot`).
 *
 * A new chat starts with an empty history at `turns`, the session's turns so far, and on `model`, the flow's `model`
 * input when it takes one (its `/model` choice; left out when undefined); with a `seed` (the run it replaces) the
 * worker replaces the empty `summary` and `history` with that run's. An SOP thread's run (`spec.chat` null) starts
 * with `spec.inputs` and `model` alone, and never from a seed. No job carries `spec.parent`, which the session actor
 * records as the run's link. Every job names `spec.memories`, which the worker binds on every run call, and as
 * writable those `spec.writes` binds for `runId`. With `keep`, the worker stays parked after a run call that leaves
 * the run waiting, for the run's next job. Its background calls' labels avoid `spec.labels` and `signers`, the labels
 * others sign the run's inboxes with as it starts. The run's model calls go through the connections in the store at
 * `store` it may use, `allow` when given, else only `llmConfig`'s (`connectionFields`); a job whose run calls no model
 * gets a null `store`, and so no connections. With `rebind`, an advance moves the names it lists to the connections
 * they name now (yian's `rebind`). Throws `JobError`, whose message holds no value, when a field is invalid.
 */
export function chatJob(
  spec: RunSpec,
  tools: Record<string, Record<string, OfficeTool>>,
  {
    kind,
    session,
    runId,
    pin,
    log,
    llmConfig,
    store,
    turns,
    model,
    allow,
    rebind = {},
    seed = null,
    deliver = [],
    advance = true,
    keep = false,
    holdNotes = false,
    signers = [],
  }: {
    kind: "chat" | "advance"
    session: SessionRecord
    runId: string
    pin: string
    log: string
    llmConfig: Record<string, unknown> | null
    store: string | null
    turns: number
    model?: Record<string, unknown> | null
    allow?: readonly string[]
    rebind?: Readonly<Record<string, string>>
    seed?: Seed | null
    deliver?: Delivery[]
    advance?: boolean
    keep?: boolean
    holdNotes?: boolean
    signers?: readonly string[]
  },
): Job {
  return parseJob({
    kind,
    session_id: session.id,
    run_id: runId,
    person: session.person,
    pin: spec.root ?? pin,
    flow: spec.flow,
    log,
    inputs: {
      ...spec.inputs,
      ...(spec.chat === null ? {} : { summary: "", history: [], turns }),
      ...(model === undefined ? {} : { model }),
    },
    llm_config: llmConfig,
    ...connectionFields(store, llmConfig, allow),
    skills: spec.skills,
    groups: groupSpecs(tools),
    memory: Object.keys(spec.memories),
    writable: Object.keys(spec.writes?.(runId) ?? {}),
    seed: spec.chat === null ? null : seed,
    deliver,
    advance,
    keep,
    // Every run's: a thread's notes wake its run as a chat's do (the actor's `onNote`), and a thread at its cost cap
    // holds them, as a chat does.
    background: { ...spec.labels, signers: [...signers] },
    hold_notes: holdNotes,
    rebind,
  })
}
