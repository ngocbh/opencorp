/** The run specs of a person's main chat, a side chat and the profile manager, and the jobs built from them. */
import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { stringify } from "yaml"
import { personInputs, talkingTo } from "../../../src/features/chat/identity.ts"
import { chatJob, managerSpec, mainSpec, sideSpec, sopInputs, sopSpec } from "../../../src/features/chat/run_spec.ts"
import { readShape } from "../../../src/company/flow_shape.ts"
import { EmployeeTerminal } from "../../../src/features/chat/terminal.ts"
import { decidedFor } from "../../../src/tools/terminal/terminal.ts"
import { Instruments } from "../../../src/runtime/sessions/instruments.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { MAIN_CHAT } from "../../../src/company/chat_flow.ts"
import { CompanyGit } from "../../../src/company/git.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { writeCompany } from "../../../src/company/template.ts"
import { Monitor } from "../../../src/runtime/permissions/monitor.ts"
import { FileMemory, type MemoryBase } from "@ngocbh/yian"
import { ApiKeyCredentials, ConnectionStore } from "@ngocbh/yian/llm_clients"
import { OFFICE } from "@opencorp/protocol"
import type { Provider } from "../../../src/models/provider.ts"
import { SecretStore } from "../../../src/runtime/secrets.ts"
import { LLM_CONFIG } from "../../../src/testing/fake_llm.ts"
import { READ_TOOLS } from "../../../src/tools/workspace.ts"
import type { OfficeTool } from "../../../src/runtime/worker/rpc.ts"
import { groupSpecs, JobError, personFlow } from "../../../src/runtime/worker/job.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { openStore, question, session, workItem } from "../../runtime/store/helpers.ts"
import { advanceJob, Recorder, run, waitsOf } from "../../runtime/worker/helpers.ts"
import { fakePipes, json, permissions } from "../../tools/terminal/helpers.ts"
import { fakeLlm } from "./helpers.ts"
import { NOTES_SOP, REVIEW_SOP, STEADY_SOP, TASK_SOP } from "../../company/helpers.ts"

setDefaultTimeout(30_000)

const SECRET = "sk-run-spec-5c1d7e02"

const MINH = {
  handle: "minh",
  name: "Minh",
  kind: "agent",
  title: "Engineer",
  manager: "ngocbh",
  main: "../../shared/flows/chat.yaml",
  tools: ["yian"],
  skills: ["deploy"],
}

/** Stands in for `WorkspaceTools`: building a spec's tools never runs the workspace. */
const NO_WORKSPACE = {
  call: (): never => {
    throw new Error("the workspace is never called")
  },
  interrupt: (): never => {
    throw new Error("the workspace is never interrupted")
  },
}

/** minh's SOPs, as flows in his folder, and the entries that list them. */
const SOPS: Record<string, string> = {
  "summarize.yaml": TASK_SOP,
  "review.yaml": REVIEW_SOP,
  "steady.yaml": STEADY_SOP,
  "noted.yaml": NOTES_SOP,
}

/** A template company (a git repo) with agent minh, his profile, a granted skill and his SOPs, `sops` listed after
 *  them and `files` added; a store with a session of minh's; the company's git and a monitor over it. */
async function office({ files = {}, sops = [] }: { files?: Record<string, string>; sops?: { flow: string }[] } = {}) {
  const dir = tempDir()
  const root = path.join(dir, "company")
  const worktrees = path.join(dir, "worktrees")
  await writeCompany(root, worktrees, {
    company: "Acme",
    owner: { handle: "ngocbh", name: "Ngoc" },
    extra: {
      "people/minh/person.yaml": Buffer.from(
        stringify({ ...MINH, sops: [...Object.keys(SOPS).map((flow) => ({ flow })), ...sops] }),
      ),
      ...Object.fromEntries(Object.entries(SOPS).map(([file, text]) => [`people/minh/${file}`, Buffer.from(text)])),
      ...Object.fromEntries(Object.entries(files).map(([file, text]) => [file, Buffer.from(text)])),
      "people/minh/memory/profile.md": Buffer.from("# Minh, Engineer\n"),
      "shared/skills/deploy/SKILL.md": Buffer.from("---\nname: deploy\ndescription: Ship it.\n---\nShip.\n"),
    },
  })
  const store = openStore()
  const repo = loadRepo(root)
  return {
    dir,
    root,
    repo,
    store,
    git: new CompanyGit(root, worktrees),
    session: store.createSession(session({ person: "minh" })),
    monitor: new Monitor(root, new SecretStore(path.join(dir, "secrets"))),
    defaults: repo.company!.defaults!,
    minh: repo.people.get("minh")!,
  }
}

type Office = Awaited<ReturnType<typeof office>>

/** The status and code of the `HarnessError` `call` throws. */
function refusal(call: () => unknown): [number, string] {
  try {
    call()
  } catch (error) {
    if (error instanceof HarnessError) return [error.status, error.code]
    throw error
  }
  throw new Error("no HarnessError was thrown")
}

/** The identity and file cap of the memory `memory` opens, and its class's contract. */
async function opened(memory: MemoryBase): Promise<unknown[]> {
  const session = await memory.open({ create: true, itemType: null, signal: new AbortController().signal })
  await session.close()
  const contract = (memory.constructor as typeof MemoryBase).contract
  return [contract, session.info.identity, session.info.settings.max_file_chars]
}

/** minh's terminal in `o`'s session, over pipes that run nothing (`fakePipes`), its records under `o.dir`. */
function shellsOf(o: Office) {
  const pipes = fakePipes(o.dir)
  const terminal = new EmployeeTerminal({
    shells: pipes.shells,
    sessionId: o.session.id,
    person: "minh",
    folder: path.join(o.dir, "session"),
    instruments: new Instruments(() => {}),
    mode: () => "auto",
  })
  return { terminal, pipes }
}

/** minh's main spec in `o`, on `terminal` (one of `shellsOf`'s by default). */
function main(o: Office, terminal = shellsOf(o).terminal) {
  return mainSpec({ ...o, workspace: NO_WORKSPACE, terminal, carried: () => [] })
}

/** A thread of minh's SOP `name`, opened by the CEO, started with `inputs`, and its spec over `o`'s pinned company,
 *  built from its flow's shape. */
async function sop(o: Office, name: string, inputs: Record<string, unknown> = {}) {
  const thread = o.store.createSopThread(session({ kind: "sop", opened_by: "ngocbh", sop: { name, inputs } }))
  const shape = await readShape(o.root, personFlow("minh", `${name}.yaml`))
  const spec = sopSpec({ ...o, session: thread, shape, workspace: NO_WORKSPACE, terminal: shellsOf(o).terminal, carried: () => [] })
  return { thread, shape, spec }
}

/** A chat job of `spec` for `o`'s session, pinned at the company dir, logging under `o.dir`. */
/** A new chat's job for `o`'s session, its calls on `provider`'s connection, or on no store's when there is none. */
function job(
  o: Office,
  spec: ReturnType<typeof main>,
  tools: Record<string, Record<string, OfficeTool>>,
  provider?: Provider,
) {
  return chatJob(spec, tools, {
    kind: "chat",
    session: o.session,
    runId: "r1",
    pin: o.root,
    log: path.join(o.dir, "runs", "r1", "log.jsonl"),
    llmConfig: provider?.llm_config ?? { ...LLM_CONFIG },
    store: provider?.store ?? null,
    turns: 0,
  })
}

test("the main spec runs the persons main flow with their tools memory and skills", async () => {
  const o = await office()
  const spec = main(o)
  expect(spec.flow).toBe(personFlow("minh", "../../shared/flows/chat.yaml"))
  expect(spec.chat).toBe(MAIN_CHAT)
  expect(Object.keys(spec.groups({ session: o.session, runId: "r1" }))).toEqual(["toolbox", "workspace", "terminal", "codex", "claude", "company", "sop"])
  expect(Object.keys(spec.memories)).toEqual(["profile"])
  // minh's memory folder, with the same settings in every company.
  expect(await opened(spec.memories.profile!)).toEqual([FileMemory.contract, "people/minh", 1_000_000n])
  expect(spec.skills).toEqual(["deploy"])
  expect(spec.skills).toEqual(o.minh.skills)
  expect(spec.inputs).toEqual({
    person: personInputs(o.repo, o.minh),
    talking_to: talkingTo(o.repo, o.minh, o.session.opened_by),
    max_turns: o.defaults.max_turns,
  })
  expect(spec.workspace).toBe(NO_WORKSPACE)
  const owner = o.store.createSession(session({ person: "ngocbh" }))
  const ownerSpec = () => mainSpec({ ...o, session: owner, workspace: NO_WORKSPACE, terminal: shellsOf(o).terminal, carried: () => [] })
  // A 422 says which field failed, never its value.
  expect(ownerSpec).toThrow(/^the person has no main flow to chat with$/)
  expect(refusal(ownerSpec)).toEqual([422, "not_an_agent"])
})

test("a main run's build binds its permissions to the terminal, whose commands act on what the run's gate decided", async () => {
  const o = await office()
  const { terminal, pipes } = shellsOf(o)
  const spec = main(o, terminal)
  expect(spec.terminal).toBe(terminal)
  const callId = "r1/chat#0/reply/0/0"
  const { perms, held } = permissions({ mode: "ask" })
  // The run's gate held the command, and its approver said Yes: what it decided is the call's to take.
  const plan = terminal.plan("run", { command: "make", why: "builds it" })
  expect(plan).toMatchObject({ decide: true, tool: "terminal_run", action: { kind: "command", text: "make" } })
  if (!plan.decide) throw new Error("the terminal has nothing to decide")
  const decided = (id: string | undefined) => (id === callId ? decidedFor(plan, true) : null)
  const groups = spec.groups({ session: o.session, runId: "r1", permissions: { ...perms, decided } })
  expect(Object.keys(groups.terminal!)).toEqual(["run", "type", "read", "interrupt", "close"])
  const ran = groups.terminal!.run!.call({ command: "make", why: "builds it" }, { callId })
  await waitFor(() => pipes.running().length === 1, { what: "the approved command" })
  pipes.end("make", 0)
  expect(json(await ran)).toMatchObject({ shell: "shell 1", status: "idle", exit: 0 })
  expect(pipes.commands).toEqual(["make"])
  // The terminal holds nothing itself.
  expect(held).toEqual([])
  // A command the gate decided nothing for runs nothing.
  const refused = await groups.terminal!.run!.call({ command: "ls", why: "x" }, { callId: "r1/chat#0/reply/0/1" })
  expect(json(refused)).toEqual({ refused: "no permission check decided this call" })
  expect(pipes.commands).toEqual(["make"])
  await terminal.close()
})

test("the side spec has read only lookups and room for its seed", async () => {
  const o = await office()
  // A question about someone else's work item: the side chat's work items show it only through the question.
  const item = o.store.createWorkItem(workItem({ title: "Ship v2", requester: "ngocbh", assignee: "lan" }))
  const asked = o.store.addQuestion(question(o.session.id, { work_item_id: item.id }))
  const spec = sideSpec({ ...o, workspace: NO_WORKSPACE, question: asked, root: "/office/flow" })
  // The office's own flow, from the folder it wrote it to.
  expect([spec.flow, spec.root]).toEqual(["side_chat.yaml", "/office/flow"])
  expect(spec.chat).toBe(MAIN_CHAT)
  const groups = spec.groups({ session: o.session, runId: "r1" })
  expect(Object.keys(groups)).toEqual(["workspace", "work_items"])
  expect(Object.keys(groups.workspace!)).toEqual([...READ_TOOLS])
  const listed = JSON.parse(groups.work_items!.list_work_items!.call({}) as string) as { title: string }[]
  expect(listed.map((i) => i.title)).toEqual(["Ship v2"])
  expect(spec.skills).toEqual([])
  expect(await opened(spec.memories.profile!)).toEqual([FileMemory.contract, "people/minh", 1_000_000n])
  expect(spec.inputs).toEqual({
    person: personInputs(o.repo, o.minh),
    talking_to: talkingTo(o.repo, o.minh, o.session.opened_by),
    max_turns: o.defaults.max_turns,
    history_budget: o.defaults.side_seed_max_chars + 32000,
  })
  const nobody = o.store.createSession(session({ person: "nobody" }))
  const missing = () => sideSpec({ ...o, session: nobody, workspace: NO_WORKSPACE, question: undefined, root: "/f" })
  expect(missing).toThrow(HarnessError)
  expect(refusal(missing)).toEqual([422, "not_found"])
})

test("every run's job keeps its background calls from signing as a person or an instrument, a thread's and a side chat's too", async () => {
  const o = await office()
  const labels = job(o, main(o), {}).background
  expect(labels).toEqual({
    people: expect.arrayContaining(["minh", "Minh", "ngocbh", "Ngoc"]),
    reserved: { shell: ["terminal_run"], codex: ["codex_start", "codex_send"], claude: ["claude_start", "claude_send"] },
    signers: [],
  })
  const { spec: thread } = await sop(o, "summarize", { task: "Sum up the week." })
  const side = sideSpec({ ...o, workspace: NO_WORKSPACE, question: undefined, root: "/f" })
  const manager = managerSpec({ repo: o.repo, tools: {}, root: "/f" })
  for (const spec of [thread, side, manager]) expect(job(o, spec, {}).background).toEqual(labels)
})

test("the side specs parent is the cards run and node, as a side chat, and no job carries it", async () => {
  const o = await office()
  const asked = o.store.addQuestion(question(o.session.id, { run_id: "run-card", node_id: "chat#0/ask" }))
  const spec = sideSpec({ ...o, workspace: NO_WORKSPACE, question: asked, root: "/f" })
  expect(spec.parent).toEqual({ run_id: "run-card", node: "chat#0/ask", kind: "side_chat" })
  // How the runs relate is the office's record, which the session actor writes: the run itself names no parent.
  const tools = spec.groups({ session: o.session, runId: "r1" })
  expect(Object.hasOwn(job(o, spec, tools), "parent")).toBe(false)
  const advance = chatJob(spec, tools, {
    kind: "advance",
    session: o.session,
    runId: "r1",
    pin: o.root,
    log: path.join(o.dir, "runs", "r1", "log.jsonl"),
    llmConfig: { ...LLM_CONFIG },
    store: null,
    turns: 1,
  })
  expect(advance.kind).toBe("advance")
  expect(Object.hasOwn(advance, "parent")).toBe(false)
  const unasked = sideSpec({ ...o, workspace: NO_WORKSPACE, question: undefined, root: "/f" })
  expect(unasked.parent).toBeNull()
  expect(main(o).parent ?? null).toBeNull()
  expect(managerSpec({ repo: o.repo, tools: {}, root: "/f" }).parent ?? null).toBeNull()
})

test("the manager spec has only the profile tools", async () => {
  const o = await office()
  const profile: Record<string, OfficeTool> = { read_profile: { description: "Reads.", call: () => "" } }
  const spec = managerSpec({ repo: o.repo, tools: profile, root: "/office/flow" })
  // The office's own flow, from the folder it wrote it to.
  expect([spec.flow, spec.root]).toEqual(["profile_manager.yaml", "/office/flow"])
  expect(spec.chat).toBe(MAIN_CHAT)
  expect(spec.groups({ session: o.session, runId: "r1" })).toEqual({ profile })
  expect([spec.memories, spec.skills]).toEqual([{}, []])
  expect(spec.inputs).toEqual({ max_turns: o.defaults.max_turns })
})

test("a new chats job starts with an empty history", async () => {
  const o = await office()
  const spec = main(o)
  const tools = spec.groups({ session: o.session, runId: "r1" })
  // The key is saved in a store; the job names only the store and its connections.
  const store = path.join(o.dir, "connections", "auth.json")
  const login = { ...LLM_CONFIG, endpoint: "http://127.0.0.1:9/v1", credentials: new ApiKeyCredentials(SECRET) }
  await new ConnectionStore(store).add(OFFICE, login)
  const llmConfig = { connection: OFFICE, ...LLM_CONFIG }
  const args = {
    kind: "chat" as const,
    session: o.session,
    runId: "r1",
    pin: o.root,
    log: path.join(o.dir, "runs", "r1", "log.jsonl"),
    llmConfig,
    store,
    turns: 3,
  }
  const built = chatJob(spec, tools, args)
  expect(built.inputs).toEqual({ ...spec.inputs, summary: "", history: [], turns: 3 })
  expect(built.groups).toEqual(groupSpecs(tools))
  expect(Object.hasOwn(built.groups, "ask_user")).toBe(false)
  expect(built.memory).toEqual(["profile"])
  expect(built.llm_config).toEqual(llmConfig)
  expect([built.kind, built.skills, built.flow, built.pin, built.log]).toEqual([
    "chat",
    spec.skills,
    spec.flow,
    o.root,
    args.log,
  ])
  expect([built.run_id, built.session_id, built.person]).toEqual(["r1", o.session.id, "minh"])
  expect([built.connections, built.allow_connections]).toEqual([store, [OFFICE]])
  expect(JSON.stringify(built)).not.toContain(SECRET)
  let thrown: unknown
  try {
    chatJob(spec, tools, { ...args, log: "runs/r1/log.jsonl" })
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(JobError)
  expect((thrown as JobError).message).not.toContain(SECRET)
})

test("a job built with a seed carries it and an empty history", async () => {
  const o = await office()
  const spec = main(o)
  const tools = spec.groups({ session: o.session, runId: "r1" })
  const args = {
    kind: "chat" as const,
    session: o.session,
    runId: "r1",
    pin: o.root,
    log: path.join(o.dir, "runs", "r1", "log.jsonl"),
    llmConfig: { ...LLM_CONFIG },
    store: null,
    turns: 2,
  }
  const seed = { log: path.join(o.dir, "runs", "r0", "log.jsonl"), env: { PATH: "/bin" }, cancel: true, hold: false, cut: "keep" as const }
  const built = chatJob(spec, tools, { ...args, seed })
  expect(built.seed).toEqual(seed)
  expect(built.inputs.history).toEqual([])
  expect(built.inputs.summary).toBe("")
  expect(chatJob(spec, tools, args).seed).toBeNull()
})

test("chat job carries its deliveries and advance", async () => {
  const o = await office()
  const spec = main(o)
  const tools = spec.groups({ session: o.session, runId: "r1" })
  const args = {
    kind: "advance" as const,
    session: o.session,
    runId: "r1",
    pin: o.root,
    log: path.join(o.dir, "runs", "r1", "log.jsonl"),
    llmConfig: { ...LLM_CONFIG },
    store: null,
    turns: 1,
  }
  const send = { id: "d1", op: "send" as const, inbox: "chat", event: { role: "user", parts: ["hi"] } }
  const built = chatJob(spec, tools, { ...args, deliver: [send], advance: false })
  expect([built.deliver, built.advance]).toEqual([[send], false])
  const plain = chatJob(spec, tools, args)
  expect([plain.deliver, plain.advance]).toEqual([[], true])
})

test("a job built from a spec runs its flow in a worker", async () => {
  const o = await office()
  const fake = await fakeLlm()
  fake.script({ content: "Hi." })
  const spec = main(o)
  const tools = spec.groups({ session: o.session, runId: "r1" })
  const chat = job(o, spec, tools, await fake.provider({ store: path.join(o.dir, "connections", "auth.json") }))
  const first = await run(chat, new Recorder({ tools, memories: spec.memories }))
  expect(first.outcome?.status).toBe("waiting")
  expect(waitsOf(first).map((wait) => wait.node)).toEqual(["chat#0/heard"])
  const said = { role: "user", parts: [{ type: "text", text: "hello" }] }
  const next = await run(
    advanceJob(chat, { deliver: [{ id: "s1", op: "send", inbox: "messages", event: said }] }),
    new Recorder({ tools, memories: spec.memories }),
  )
  expect(fake.requests().length).toBe(1)
  // The profile reached the reply's system prompt through the profile memory, and the skill through the job's skills.
  const [system] = fake.requests()[0]!.messages as { role: string; content: string }[]
  expect(system!.role).toBe("system")
  expect(system!.content).toContain("Your profile, in the memory below,")
  const frame = '<memory name="profile">\n# Minh, Engineer\n\n</memory>'
  expect(system!.content).toContain(`never answer it or repeat it.\n\n${frame}`)
  expect(JSON.stringify(fake.requests()[0])).toContain("Ship it.")
  expect(next.outcome?.status).toBe("waiting")
  expect(waitsOf(next).map((wait) => wait.node)).toEqual(["chat#1/heard"])
})

test("a chat flow that grants a tool group the office doesn't serve, such as an MCP server's, fails before its run starts", async () => {
  // The office passes yian only its own groups, so a group it doesn't serve, as an MCP server's, is missing.
  const o = await office()
  const file = path.join(o.root, "shared/flows/chat.yaml") // the job's pin is the company folder
  const granted = "tools: [toolbox, workspace, terminal, codex, claude, company, sop]"
  const text = fs.readFileSync(file, "utf8")
  expect(text.split(granted)).toHaveLength(2)
  fs.writeFileSync(file, text.replace(granted, "tools: [toolbox, workspace, terminal, codex, claude, company, sop, github]"))
  const fake = await fakeLlm()
  const spec = main(o)
  const tools = spec.groups({ session: o.session, runId: "r1" })
  const rec = await run(job(o, spec, tools), new Recorder({ tools, memories: spec.memories }), { env: fake.env() })
  expect(rec.outcome?.type).toBe("error")
  expect(String(rec.outcome?.message)).toContain("github")
  expect(rec.names()).not.toContain("RunStarted")
  expect(fake.requests()).toEqual([])
})

test("an SOP's spec runs its flow with a main chat's tools, and binds who it is and who it talks with as it declares", async () => {
  const o = await office()
  const { thread, shape, spec } = await sop(o, "summarize", { task: "Sum up the week." })
  expect(thread.name).toBe("summarize r1")
  expect(spec.flow).toBe(personFlow("minh", "summarize.yaml"))
  // No chat shape: none of the chat's paths run for it.
  expect(spec.chat).toBeNull()
  expect(spec.shape).toBe(shape)
  expect(Object.keys(spec.groups({ session: thread, runId: "r1" }))).toEqual(Object.keys(main(o).groups({ session: o.session, runId: "r1" })))
  // Its person is the thread's: the CEO, who opened it.
  expect(spec.inputs).toEqual({
    task: "Sum up the week.",
    person: personInputs(o.repo, o.minh),
    talking_to: talkingTo(o.repo, o.minh, "ngocbh"),
  })
  // It declares no memory, so it binds none, and it writes none.
  expect(spec.memories).toEqual({})
  expect(spec.writes?.("r1") ?? {}).toEqual({})
  expect([spec.skills, spec.parent ?? null]).toEqual([["deploy"], null])
  // A flow that declares neither gets neither.
  const { spec: review } = await sop(o, "review", { change: "PR 12" })
  expect(review.inputs).toEqual({ change: "PR 12" })
})

test("an SOP binds its person's profile read-only and its own notes, which its runs change as the employee", async () => {
  const o = await office()
  const { thread, spec } = await sop(o, "noted", { task: "Note it." })
  expect(spec.inputs).toEqual({ task: "Note it." })
  expect(Object.keys(spec.memories).sort()).toEqual(["notes", "profile"])
  expect(await opened(spec.memories.profile!)).toEqual([FileMemory.contract, "people/minh", 1_000_000n])
  expect(await opened(spec.memories.notes!)).toEqual([FileMemory.contract, "sops/noted", 100_000n])
  // Only the notes are written, each change as minh, with the run, under the run's own change ids.
  expect(spec.writes!("r7")).toEqual({ notes: { author: { kind: "agent", name: "minh", run: "r7" }, changePrefix: "r7" } })
  const tools = spec.groups({ session: thread, runId: "r7" })
  const built = chatJob(spec, tools, {
    kind: "chat",
    session: thread,
    runId: "r7",
    pin: o.root,
    log: path.join(o.dir, "runs", "r7", "log.jsonl"),
    llmConfig: { ...LLM_CONFIG },
    store: null,
    turns: 4,
    seed: { log: path.join(o.dir, "runs", "r0", "log.jsonl"), env: {}, cancel: true, hold: false, cut: "keep" },
  })
  // Only what it was started with and what the office binds: no history and no turns, and never a seed.
  expect(built.inputs).toEqual({ task: "Note it." })
  expect(built.seed).toBeNull()
  expect([built.memory.sort(), built.writable]).toEqual([["notes", "profile"], ["notes"]])
  // A chat's job writes nothing.
  const chat = job(o, main(o), {})
  expect(chat.writable).toEqual([])
})

test("a filling's SOP is named by its filling's id: its thread, and its notes, which no other filling shares", async () => {
  // NOTES_SOP as a flow template whose prompt opens with a tone a filling gives.
  const template = NOTES_SOP.replace("id: noted\nname: noted", 'id: noted_template\nname: noted\nversion: "1"')
    .replace('prompt: "${task}"', 'prompt: "{{tone}}: ${task}"')
  expect(template).toContain("{{tone}}")
  const filling = (id: string, tone: string) =>
    `id: ${id}\ntemplate: ../../../shared/flows/noted_template@1\nfill:\n  tone: ${tone}\n`
  const o = await office({
    files: {
      "shared/flows/noted_template.yaml": template,
      "people/minh/sops/kept.yaml": filling("kept_notes", "Briefly"),
      "people/minh/sops/other.yaml": filling("other_notes", "Fully"),
    },
    sops: [{ flow: "sops/kept.yaml" }, { flow: "sops/other.yaml" }],
  })
  expect(o.minh.sops.slice(-2)).toEqual([
    { flow: "sops/kept.yaml", name: "kept_notes" },
    { flow: "sops/other.yaml", name: "other_notes" },
  ])
  const thread = o.store.createSopThread(
    session({ kind: "sop", opened_by: "ngocbh", sop: { name: "kept_notes", inputs: { task: "Note it." } } }),
  )
  expect(thread.name).toBe("kept_notes r1")
  const shape = await readShape(o.root, personFlow("minh", "sops/kept.yaml"))
  const spec = sopSpec({ ...o, session: thread, shape, workspace: NO_WORKSPACE, terminal: shellsOf(o).terminal, carried: () => [] })
  expect(spec.flow).toBe(personFlow("minh", "sops/kept.yaml"))
  expect(spec.inputs).toEqual({ task: "Note it." })
  expect(await opened(spec.memories.notes!)).toEqual([FileMemory.contract, "sops/kept_notes", 100_000n])
})

test("an SOP input named notes or profile that isn't a memory is a start's input, never bound as a memory", async () => {
  const o = await office()
  const { thread, shape } = await sop(o, "summarize", { task: "x", notes: "n", profile: "p" })
  // As a flow declaring `notes: !str` and `profile: !str` is shaped: inputs, not memories.
  const plain = { ...shape, inputs: [...shape.inputs, "notes", "profile"], memories: [] }
  const spec = sopSpec({ ...o, session: thread, shape: plain, workspace: NO_WORKSPACE, terminal: shellsOf(o).terminal, carried: () => [] })
  expect(spec.memories).toEqual({})
  expect(spec.writes!("r1")).toEqual({})
  expect(spec.inputs).toMatchObject({ task: "x", notes: "n", profile: "p" })
})

test("an SOP's stored inputs give only what its flow takes from a start", async () => {
  const o = await office()
  const names = async (name: string) => sopInputs((await sop(o, name)).shape)
  // Inboxes, memories, and what the office binds (who it is and talks with, a per-turn model) aren't a start's.
  expect(await names("summarize")).toEqual(["task"])
  expect(await names("review")).toEqual(["change"])
  expect(await names("steady")).toEqual(["task"])
  expect(await names("noted")).toEqual(["task"])
  const { spec } = await sop(o, "summarize", { task: "x", person: "forged", other: 1 })
  expect(spec.inputs).toMatchObject({ task: "x", person: personInputs(o.repo, o.minh) })
  expect(Object.hasOwn(spec.inputs, "other")).toBe(false)
})

test("an SOP its person doesn't list at the thread's commit has no spec", async () => {
  const o = await office()
  const { shape } = await sop(o, "summarize")
  const gone = o.store.createSopThread(session({ kind: "sop", sop: { name: "gone", inputs: {} } }))
  const build = () => sopSpec({ ...o, session: gone, shape, workspace: NO_WORKSPACE, terminal: shellsOf(o).terminal, carried: () => [] })
  expect(refusal(build)).toEqual([422, "unknown_sop"])
  expect(build).toThrow(/^@minh lists no SOP gone at commit [0-9a-f]{12}$/)
})
