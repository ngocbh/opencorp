/** Chat test helpers (Python's `tests/chat/conftest.py`): the fake LLM, the chat flow and OpenAI's
 *  sign-in, faked. */
import { expect, onTestFinished, spyOn } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ApiKeyCredentials, ConnectionStore, HttpResponse, OAuthCredentials } from "@ngocbh/yian/llm_clients"
import { realScheduler, type Scheduler } from "@ngocbh/yian/platform"
import { agentCall, agentCalls, type AgentToolResult, iterRunRecords, type RunLogEntry } from "@ngocbh/yian/run"
import { pending } from "@ngocbh/yian/tools"
import { type LiveEvent, type Message, now, OFFICE, Session, WorkItem } from "@opencorp/protocol"
import { ChatHarness } from "../../../src/features/chat/harness.ts"
import { GROUPS as GROUP_NAMED, type SopStarter } from "../../../src/features/chat/sop_start.ts"
import { Hooks } from "../../../src/runtime/sessions/hooks.ts"
import { type Lister, ModelCache } from "../../../src/models/models.ts"
import type { Connections } from "../../../src/models/connections.ts"
import { type Price, Provider, ProviderError } from "../../../src/models/provider.ts"
import { mainSpec, type RunSpec, sopFlow } from "../../../src/features/chat/run_spec.ts"
import { EmployeeTerminal } from "../../../src/features/chat/terminal.ts"
import { MAIN_CHAT } from "../../../src/company/chat_flow.ts"
import { readShape } from "../../../src/company/flow_shape.ts"
import { loadConfined } from "../../../src/company/flows.ts"
import { type ActorContext, type ActorWorker, SessionActor, type Wait } from "../../../src/features/chat/session_actor.ts"
import { type LiveCalls, pageOf, Transcript } from "../../../src/features/chat/transcript.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { LiveRelay } from "../../../src/features/chat/live.ts"
import { register as registerQuestions } from "../../../src/features/questions/extension.ts"
import type { Office } from "../../../src/server/office.ts"
import { sameProcess, startTime } from "../../../src/util/proc.ts"
import { Monitor } from "../../../src/runtime/permissions/monitor.ts"
import { Answers } from "../../../src/runtime/questions/ask.ts"
import { SecretStore } from "../../../src/runtime/secrets.ts"
import { newId, type QuestionRecord, type SessionRecord, type Store, type WorkItemRecord } from "../../../src/runtime/store/store.ts"
import {
  type ConnectionInput,
  FakeLLM,
  LLM_CONFIG,
  type ScriptedReply,
  savedProvider,
} from "../../../src/testing/fake_llm.ts"
import type { Frame } from "../../../src/runtime/worker/channel.ts"
import { type Delivery, Job, type JobInput, personFlow } from "../../../src/runtime/worker/job.ts"
import { MemoryHost, type MemoryRequest } from "../../../src/runtime/worker/memory_host.ts"
import type { JobWorker, OfficeTool, WorkerHandlers } from "../../../src/runtime/worker/rpc.ts"
import type { Worker, WorkerRegistry } from "../../../src/runtime/worker/spawn.ts"
import { ownToolCalls } from "../../../src/runtime/worker/wraps.ts"
import type { Result, RunOptions } from "../../../src/runtime/sandbox/run.ts"
import { WorkspaceTools } from "../../../src/tools/workspace.ts"
import { baseFiles, person } from "../../company/helpers.ts"
import { CEO, makeOffice, ownListing } from "../../server/helpers.ts"
import { type Codex, makeCodex } from "../codex/helpers.ts"
import { type Claude, makeClaude } from "../claude/helpers.ts"
import { goldenPolicy } from "../../runtime/sandbox/helpers.ts"
import { pipesResult } from "../../tools/terminal/helpers.ts"
import { NO_GROUP, tempDir, waitFor } from "../../helpers.ts"
import {
  advanceJob,
  inProcessWorker,
  makeJob,
  makeRegistry,
  profileMemory,
  Recorder,
  run,
  waitsOf,
} from "../../runtime/worker/helpers.ts"

/** The template's chat flow, as a hire's main points at it. */
export const CHAT_FLOW = fs.readFileSync(
  new URL("../../../src/company/template/shared/flows/chat.yaml", import.meta.url),
  "utf8",
)

/** The template's chat flow with no queue: one inbox, which its turn's take and its reply's steers read. */
export const UNQUEUED_CHAT_FLOW = [
  ["  queued: !Inbox(Message)  # what people send for the next turn: only each turn's take reads it\n", ""],
  ["      queued: !Inbox(Message)\n", ""],
  [
    "          from:\n            - ${input.messages}\n            - ${input.queued}\n",
    "          from: ${input.messages}\n",
  ],
  ["events: ${[e.event for e in heard.output.events]}", "events: ${heard.output.events}"],
  ["      queued: ${input.queued}\n", ""],
].reduce((flow, [from, to]) => {
  if (flow.split(from!).length !== 2) throw new Error(`the chat flow no longer holds ${JSON.stringify(from)} once`)
  return flow.replace(from!, to!)
}, CHAT_FLOW)

/** The template's chat flow as a company's copy of an older template has it: it takes no `model` input, so its run
 *  fixes the provider its replies ask for. */
export const MODELLESS_CHAT_FLOW = [
  ["  model: !Optional(Model) null  # the replies' connection and model; the office passes it\n", ""],
  ["      model: ${input.model}\n    while", "      model: !Optional(Model) null\n    while"],
].reduce((flow, [from, to]) => {
  if (flow.split(from!).length !== 2) throw new Error(`the chat flow no longer holds ${JSON.stringify(from)} once`)
  return flow.replace(from!, to!)
}, CHAT_FLOW)

/** The template's `compact_history.yaml`, which the chat flow uses. */
export const COMPACT_HISTORY = fs.readFileSync(
  new URL("../../../src/company/template/shared/flows/compact_history.yaml", import.meta.url),
  "utf8",
)

/** The chat flow and the flow it uses, by repo path. */
export const CHAT_FILES = {
  "shared/flows/chat.yaml": CHAT_FLOW,
  "shared/flows/compact_history.yaml": COMPACT_HISTORY,
}

/** Flow file `file`, whose text is `flow`, as it was before a `/model` choice named its connection's provider. */
function older(file: string, flow: string): string {
  const old = flow.replace(" provider: Optional(str),", "").replace(/\n {10}provider: \$\{.*\}/u, "")
    .replace("              provider: typeof provider === \"string\" ? provider : null,\n", "")
    .replace("const { connection, provider, model,", "const { connection, model,")
  if (old === flow || /provider(:|\?)/u.test(old.replace(/^ *#.*$/gmu, ""))) throw new Error(`${file} can't be made older`)
  return old
}

/** Those two as a company's copies of older templates have them, whose `/model` choice names no provider. */
export const OLDER_CHAT_FILES = Object.fromEntries(
  Object.entries(CHAT_FILES).map(([file, flow]) => [file, older(file, flow)]),
)

/** `flow` with the first agent's connection, provider and model after `after` written as `lines`. */
export function writes(flow: string, after: string, lines: string[]): string {
  const at = flow.indexOf(after)
  const [head, rest] = [flow.slice(0, at), flow.slice(at)]
  const block = / {10}connection: .*\n(?: {10}provider: .*\n)? {10}model: .*\n {10}openai: .*\n/u
  if (at < 0 || !block.test(rest)) throw new Error(`the flow has no agent after ${after} that names its connection`)
  return head + rest.replace(block, lines.map((line) => `          ${line}\n`).join(""))
}

/** A chat flow whose replies run on the person's pick, and whose summarizer asks for a vllm login by the office's
 *  name: a run at rest can't move to another provider's login, and no fresh run starts on it. */
export const FIXED = {
  ...OLDER_CHAT_FILES,
  "shared/flows/compact_history.yaml": writes(
    OLDER_CHAT_FILES["shared/flows/compact_history.yaml"]!,
    "kind: agent",
    ["connection: office", "provider: vllm", "model: stub"],
  ),
}

/** Has `h`'s office run its own flows (a side chat's) as an older one had them, whose choice names no provider, or as
 *  `files` writes one, until it opens again (`reopen`), as at an update. */
export function olderOffice(h: { harness: ChatHarness }, files: Readonly<Record<string, string>> = {}): void {
  const { harness } = h
  const spec = harness.spec.bind(harness)
  harness.spec = async (session) => {
    const built = await spec(session)
    if (built.root === undefined) return built
    for (const name of fs.readdirSync(built.root).filter((name) => name.endsWith(".yaml"))) {
      const file = path.join(built.root, name)
      fs.writeFileSync(file, files[name] ?? older(name, fs.readFileSync(file, "utf8")))
    }
    return { ...built, shape: await readShape(built.root, built.flow) }
  }
}

/** A started fake LLM, closed when the current test finishes. Call inside a test. */
export async function fakeLlm(): Promise<FakeLLM> {
  const fake = await FakeLLM.start()
  onTestFinished(() => fake.close())
  return fake
}

/** A started model server that refuses every POST with a 401 whose message is `message`, as a provider that quotes
 *  the key it refuses does; its URL is `http://127.0.0.1:<port>`. Closed when the current test finishes. */
export async function refusingLlm(message: string): Promise<string> {
  const server = http.createServer((req, res) => {
    req.resume()
    res.writeHead(req.method === "POST" ? 401 : 404, { "content-type": "application/json" })
    res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message } }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** A mixed-case key, so its lowercase and uppercase copies differ from it. */
export const MIXED_KEY = "sk-MiXeD-7Qd93C10e5B2aZ"

/** Copies of `key` that a provider may quote: in lowercase, in uppercase and base64-encoded. */
export function keyCopies(key: string): string[] {
  return [key.toLowerCase(), key.toUpperCase(), Buffer.from(key).toString("base64")]
}

// OpenAI's device sign-in, faked: its replies and a token whose signature and refresh are fake secrets.

export const SIGNATURE = "fake-signature-6e2a90d4"
export const REFRESH = "fake-refresh-b81c5f37"

/** A token shaped like OpenAI's, naming `account`; its signature part is a fake secret. */
function jwt(account = "account-test"): string {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: account } }
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${SIGNATURE}`
}

export const ACCESS = jwt()

/** A connection on the fake as a test names it: its provider (`vllm` by default), model (`stub`), `api_key` (none)
 *  and `base_url` (the fake's endpoint). */
export interface FakeLogin {
  provider?: string
  model?: string
  api_key?: string
  base_url?: string
}

/** `login` as a login Yian saves. */
export function fakeLogin(fake: FakeLLM, login: FakeLogin = {}): ConnectionInput {
  const { provider = LLM_CONFIG.provider, model = LLM_CONFIG.model, api_key: key, base_url = fake.endpoint } = login
  return { provider, model, endpoint: base_url, credentials: key === undefined ? null : new ApiKeyCredentials(key) }
}

/** Where a worker's calls to chatgpt.com go in a test: nowhere. */
const NO_NETWORK = { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" }

/** Saves subscription `name` of `o`'s office on model `gpt-sub`, signed in with fake tokens good for a year, with its
 *  own `prices`; returns its id. A subscription's runs go to chatgpt.com, so a worker on it is spawned with proxies
 *  that lead nowhere. */
export async function subscribe(
  o: { office: { connections: Connections } },
  name = "chatgpt",
  prices: Record<string, Price> = {},
): Promise<string> {
  const connections = o.office.connections
  const credentials = new OAuthCredentials({
    accessToken: ACCESS,
    refreshToken: REFRESH,
    expiresAt: Date.now() / 1000 + 365 * 86400,
    accountId: "account-test",
  })
  const { connection } = await connections.store.add(name, { provider: "openai", credentials, model: "gpt-sub" })
  if (Object.keys(prices).length) await connections.setPrices(connection.id, prices)
  const resolve = connections.resolve
  connections.resolve = async (n, model) => {
    const provider = await resolve.call(connections, n, model)
    return provider.id === connection.id ? Provider.parse({ ...provider, env: NO_NETWORK }) : provider
  }
  return connection.id
}

/** Saves `o`'s office connection on `fake` again, with a key, under a new id, as removing it and adding it back does. A
 *  run moves to it at its next model call, but a reply at work can't when the login it had took no key, another kind
 *  (yian's `rebind.method`). */
export async function resave(o: { office: { connections: Connections } }, fake: FakeLLM): Promise<void> {
  const store = o.office.connections.store
  await store.remove(OFFICE)
  await fake.provider({ store: store.path, name: OFFICE, apiKey: "sk-new-key-3f1a" })
}

/** Removes connection `name` (`office` by default) of `o`'s office and adds it again as another kind of login:
 *  OpenAI's Responses API on `fake`, on gpt-5.5. A reply at work can't move there, nor can a run whose flow takes no
 *  connection's choice (`MODELLESS_CHAT_FLOW`), so its chat goes on in a fresh run (yian's `rebind.provider`). */
export async function relogin(
  o: { office: { connections: Connections } },
  fake: FakeLLM,
  name: string = OFFICE,
): Promise<void> {
  const store = o.office.connections.store
  await store.remove(name)
  const login = { provider: "openai", model: "gpt-5.5", api_key: "sk-test-relogin-0000", base_url: `${fake.baseUrl}/v1` }
  await store.add(name, fakeLogin(fake, login))
}

/** Makes connection `name` of `o`'s office one that can't be read or used, as a store Yian can't read makes every
 *  connection: reading or resolving it rejects with `ProviderError`, saying `why`. Returns the undo. */
export function breakConnection(
  o: { office: { connections: Connections } },
  name: string,
  why = `connection '${name}' can't be read`,
): () => void {
  const connections = o.office.connections
  const { get, resolve } = connections
  connections.get = async (n) => {
    if (n === name) throw new ProviderError(why)
    return get.call(connections, n)
  }
  connections.resolve = async (n, model) => {
    if ((n ?? OFFICE) === name) throw new ProviderError(why)
    return resolve.call(connections, n, model)
  }
  return () => {
    connections.get = get
    connections.resolve = resolve
  }
}

/** Makes the office's default connection of `o` one that can't be read, as a store Yian can't read makes it. */
export function unreadDefault(o: { office: { connections: Connections } }): void {
  o.office.connections.default = async () => {
    throw new ProviderError("the office's connections can't be read")
  }
}

export const USERCODE = new HttpResponse(200, { device_auth_id: "device-1", user_code: "ABCD-EFGH", interval: 1n })
export const PENDING = new HttpResponse(403, { error: "pending" })
export const APPROVED = new HttpResponse(200, { authorization_code: "auth-code", code_verifier: "verifier" })
export const TOKENS = new HttpResponse(200, {
  access_token: ACCESS,
  refresh_token: REFRESH,
  id_token: ACCESS,
  expires_in: 3600n,
})
export const CATALOG = new HttpResponse(200, {
  models: [
    { slug: "gpt-5.5-codex", visibility: "list", priority: 2n },
    { slug: "gpt-5.5", visibility: "list", priority: 1n },
  ],
})

/** A scheduler that moves its clock by each sleep, giving way for ~5 real ms; `now` starts at real time, so a token's
 *  expiry stays real. A sleep of a minute or more (the login's deadline) only ends by its abort, so it never fires
 *  while a test holds a request. */
export function testScheduler(): Scheduler {
  let slept = 0
  return {
    now: () => Date.now() + slept,
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason)
        let timer: ReturnType<typeof setTimeout> | undefined
        const abort = () => {
          clearTimeout(timer)
          reject(signal!.reason)
        }
        signal?.addEventListener("abort", abort, { once: true })
        if (ms < 60_000) {
          timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort)
            slept += ms
            resolve()
          }, 5)
        }
      }),
  }
}

// The template's chat flows, run in an in-process worker.

/** The company template's root. */
export const ROOT = fileURLToPath(new URL("../../../src/company/template/", import.meta.url))

/** The folder of the office's own flows: the ask thread's, the side chat's and the profile manager's. */
export const OFFICE_FLOWS = fileURLToPath(new URL("../../../src/features/chat/flows/", import.meta.url))

/** A copy of the template at `pin` with the office's own chat flows beside its shared flows, so a flow contract test
 *  runs any chat flow, the office's or the company's, by its name in `shared/flows/`. */
export function templatePin(pin: string): void {
  fs.cpSync(ROOT, pin, { recursive: true })
  for (const name of ["side_chat.yaml", "profile_manager.yaml"])
    fs.copyFileSync(path.join(OFFICE_FLOWS, name), path.join(pin, "shared", "flows", name))
}

/** The person a template run plays. */
export const PERSON = { name: "Minh", handle: "minh", title: "Engineer", company: "Acme", reports_to: "" }

/** The groups each template flow names. */
export const GROUPS: Record<string, string[]> = {
  chat: ["toolbox", "workspace", "terminal", "codex", "claude", "github", "company", "sop"],
  side_chat: ["workspace", "work_items"],
  profile_manager: ["profile"],
  ask: ["workspace", "work_items"],
}

/** The company group's `ask_question` as a model sees it, with no body. */
const ASK_TOOL = {
  description: "Ask a person.",
  parameters: {
    type: "object",
    properties: { question: { type: "string" }, to: { type: "string" } },
    required: ["question"],
  },
  resumable: true,
}

/** A tool's schema that takes no arguments. */
export const EMPTY = { type: "object", properties: {} }

/** A user message saying `text`, from `author` when given. */
export function message(text: string, author?: string): Record<string, unknown> {
  return { role: "user", parts: [{ type: "text", text }], ...(author === undefined ? {} : { author }) }
}

/** A send of `text` to the messages inbox. */
export function send(id: string, text: string, author?: string): Delivery {
  return { id, op: "send", inbox: "messages", event: message(text, author) }
}

/** A send of `text` to the queued inbox, which only a turn's take reads. */
export function queue(id: string, text: string, author?: string): Delivery {
  return { id, op: "send", inbox: "queued", event: message(text, author) }
}

/** A close of the messages inbox. */
export const CLOSE: Delivery = { id: "close", op: "close", inbox: "messages" }

/** A close of the queued inbox: a template chat ends once both are closed. */
export const CLOSE_QUEUE: Delivery = { id: "close-queue", op: "close", inbox: "queued" }

/** The memories each template flow declares, which the office binds. */
export const MEMORIES: Record<string, string[]> = {
  chat: ["profile"],
  side_chat: ["profile"],
  profile_manager: [],
  ask: ["profile"],
}

/** minh's profile for the template runs of `pin`: a FileMemory in `profile/` beside the pin, which every run of
 *  that pin binds, and a test may write `profile.md` in before the first. */
export function templateProfile(pin: string): ReturnType<typeof profileMemory> {
  return profileMemory(path.join(path.dirname(pin), "profile"))
}

/** A `Recorder` serving one no-op tool, `stub` (which a model calls `<group>_stub`), for each group `name`'s flow
 *  names, and the tools of `extra`, by group, merged in; and the `profile` memory, `templateProfile` of the job's
 *  pin. */
export class TemplateOffice extends Recorder {
  #profile: MemoryHost | null = null

  constructor(name = "chat", extra: Record<string, Record<string, OfficeTool>> = {}) {
    const tools: Record<string, Record<string, OfficeTool>> = Object.fromEntries(
      GROUPS[name]!.map((group) => [
        group,
        { stub: { description: "Does nothing.", parameters: EMPTY, call: () => "ok" } },
      ]),
    )
    // A question the model asks waits for its answer, as the office's `ask_question` does.
    if (tools.company !== undefined) tools.company.ask_question = { ...ASK_TOOL, call: () => pending() }
    for (const [group, named] of Object.entries(extra)) tools[group] = { ...tools[group], ...named }
    super({ tools })
  }

  override memory(worker: unknown, request: MemoryRequest): Promise<Frame> {
    this.#profile ??= new MemoryHost({ profile: templateProfile((worker as JobWorker).job.pin) })
    return this.#profile.answer(request)
  }

  override released(worker: unknown): void {
    super.released(worker)
    void this.#profile?.close()
  }

  override exited(worker: unknown, returncode: number | null): void {
    super.exited(worker, returncode)
    void this.#profile?.close()
  }
}

/** A chat job running the template flow `name` from a temp copy of the template, or, with `base`, from `base.pin`
 *  (which holds the flow at `shared/flows/<name>.yaml`) logging under `base.runs`; `inputs` replace the defaults.
 *  Without `base` it logs under `runs` (a temp folder by default); it runs as `runId` (`r1` by default); `over`
 *  replaces the job's fields. */
export function templateJob(
  name: string,
  handlers: Recorder,
  inputs: Record<string, unknown> = {},
  {
    runs,
    runId,
    base,
    ...over
  }: { runs?: string; runId?: string; base?: { pin: string; runs: string } } & Partial<JobInput> = {},
): Job {
  let where = base
  if (where === undefined) {
    const root = tempDir()
    where = { pin: path.join(root, "pin"), runs: runs ?? path.join(root, "runs") }
    templatePin(where.pin)
  }
  const who = name === "profile_manager" ? {} : { person: PERSON, talking_to: "" }
  const fields: Partial<JobInput> = {
    inputs: { ...who, summary: "", history: [], turns: 0, max_turns: 500, ...inputs },
    memory: MEMORIES[name],
    ...(runId === undefined ? {} : { run_id: runId }),
    ...over,
  }
  return makeJob(where, `shared/flows/${name}.yaml`, fields, handlers)
}

/** A fresh chat job after `job`: run `r2` in the same runs folder, same pin, flow, inputs and grants, with no
 *  deliveries and no seed; `over` replaces fields. */
export function nextRun(job: Job, over: Partial<JobInput> = {}): Job {
  const runs = path.dirname(path.dirname(job.log))
  return Job.parse({
    ...job,
    kind: "chat",
    run_id: "r2",
    log: path.join(runs, "r2", "log.jsonl"),
    deliver: [],
    seed: null,
    ...over,
  })
}

/** Advances the run `chat` started, applying `deliver` first; returns its recorder. */
export function advance(chat: Job, fake: FakeLLM, deliver: Delivery[], name = "chat"): Promise<Recorder> {
  return run(advanceJob(chat, { deliver }), new TemplateOffice(name), { env: fake.env() })
}

/** The payloads of the `interrupted` records of run log `log`, in order. */
export function interrupts(log: string): Record<string, unknown>[] {
  return fs
    .readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; payload: Record<string, unknown> })
    .filter((record) => record.kind === "interrupted")
    .map((record) => record.payload)
}

/** The nodes a waiting result waits at. */
export function waitingAt(rec: Recorder): unknown[] {
  expect(rec.outcome?.status).toBe("waiting")
  return waitsOf(rec).map((wait) => wait.node)
}

/** The data of each NodeSucceeded event `rec` recorded for `node`. */
export function succeeded(rec: Recorder, node: string): Record<string, any>[] {
  return rec.frames
    .filter((frame) => frame.name === "NodeSucceeded" && (frame.data as Record<string, unknown>).node_id === node)
    .map((frame) => frame.data as Record<string, any>)
}

/** Starts a chat job of `name` with no deliveries and runs it to waiting at its first take; returns the job. `runs`,
 *  `runId` and the fields `job` replaces are `templateJob`'s. */
export async function waitingChat(
  fake: FakeLLM,
  name = "chat",
  inputs: Record<string, unknown> = {},
  { runs, runId, job: over = {} }: { runs?: string; runId?: string; job?: Partial<JobInput> } = {},
): Promise<Job> {
  const rec = new TemplateOffice(name)
  const job = templateJob(name, rec, inputs, { runs, runId, ...over })
  await run(job, rec, { env: fake.env() })
  expect(waitingAt(rec)).toEqual(["chat#0/heard"])
  return job
}

/** Holds the reply's first model call (answering `held`), sends "queued", interrupts, then releases; returns the
 *  recorder of that run, which answers "queued" as its next turn and waits at the one after. With `held.hold_after`,
 *  the interrupt waits until the run has streamed text. The run logs under `runs` (a temp folder by default) as
 *  `r1`. */
export async function interruptMidReply(
  fake: FakeLLM,
  held: ScriptedReply,
  { runs }: { runs?: string } = {},
): Promise<Recorder> {
  fake.script({ ...held, hold: true }, { content: "Got it." })
  const job = await waitingChat(fake, "chat", {}, { runs })
  const cut = new TemplateOffice()
  const worker = await inProcessWorker(advanceJob(job, { deliver: [send("s1", "one")] }), cut, { env: fake.env() })
  await fake.waitForRequests(1, 30_000)
  if (held.hold_after) {
    const streamed = () => cut.streams.some((frame) => frame.type === "chunk" && frame.text !== "")
    await waitFor(streamed, { timeout: 10_000, what: "the first chunk" })
  }
  expect(await worker.deliver(send("queued", "queued"))).toBe(true)
  await waitFor(() => cut.replies.some((reply) => reply.id === "queued"), { timeout: 10_000, what: "the send" })
  expect(await worker.deliver({ id: "cut", op: "interrupt", inbox: "messages", until: "turn" })).toBe(true)
  await waitFor(() => cut.replies.some((reply) => reply.id === "cut"), { timeout: 10_000, what: "the interrupt" })
  fake.release()
  expect(await worker.wait()).not.toBeNull()
  // The queued message the cut reply never read is the next turn, taken by the same worker.
  expect(waitingAt(cut)).toEqual(["chat#2/heard"])
  return cut
}

/** What a transcript is made with. */
export type TranscriptOptions = ConstructorParameters<typeof Transcript>[1]

/** The options of a transcript that reads every run from its log's end, however small, and never switches to a whole
 *  read for what is left. */
export const FROM_END = { smallLog: 0, wholePastHalf: false }

/**
 * Checks that the runs `runIds` under `runs`, read from their logs' ends by fresh transcripts made with `options`
 * (`FROM_END` on top), give every page of each size that `pageOf` cuts from `read`, their whole read with `live`, from
 * the newest page back to the first, and that the last run's newest messages (`recent`, as the live relay reads them)
 * are the end of that run's whole read, from an assistant message on when it has one.
 */
export function expectPages(
  runs: string,
  sessionId: string,
  runIds: readonly string[],
  read: Message[],
  { live, options = {} }: { live?: LiveCalls; options?: TranscriptOptions } = {},
): void {
  for (const limit of [1, 2, 3, 20]) {
    const transcript = new Transcript(runs, { ...options, ...FROM_END })
    const got: Message[] = []
    for (let before: string | null = null; ; ) {
      const page = transcript.pageNow(sessionId, runIds, { limit, before }, live)
      expect([limit, before, page]).toEqual([limit, before, pageOf(read, limit, before)])
      got.unshift(...page!.messages)
      if (page!.next === null) break
      before = page!.next
    }
    expect(got).toEqual(read)
  }
  const last = runIds.at(-1)
  if (last === undefined) return
  const own = new Transcript(runs, options).messages(sessionId, [last], live)
  const recent = new Transcript(runs, { ...options, ...FROM_END }).recent(sessionId, last, live)
  expect(recent).toEqual(own.slice(own.length - recent.length))
  if (own.some((m) => m.role === "assistant")) expect(recent.some((m) => m.role === "assistant")).toBe(true)
}

/** `expectPages` for session `sid` of `o`, against its whole read: call it once its runs rest. */
export function expectSessionPages(o: ChatOffice, sid: string): void {
  const runIds = session(o, sid).run_ids
  expectPages(o.office.paths.runs, sid, runIds, new Transcript(o.office.paths.runs).messages(sid, runIds))
}

/** Writes the leading records of the run log `log` while `keep` holds for each to `<runs>/<run id>/log.jsonl`, under
 *  the same run id: what a crash leaves. Returns the new log's path. */
export function logPrefix(log: string, keep: (entry: RunLogEntry) => boolean, runs: string): string {
  let end = 0
  for (const entry of iterRunRecords(log, { payloads: true })) {
    if (!keep(entry)) break
    end = entry.end
  }
  const out = path.join(runs, path.basename(path.dirname(log)), "log.jsonl")
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, fs.readFileSync(log).subarray(0, end))
  return out
}

// The session actor over an office, real worker processes and the fake LLM (Python's `make_harness` and friends).

/** A model turn that asks the thread's person to pick A or B. */
export const ASK_QUESTION: ScriptedReply = {
  tool_calls: [{ name: "company_ask_question", arguments: { question: "Which?", options: ["A", "B"] } }],
}

/** A model question's `ask_question` arguments, as a worker sends them in a `tool_call` of the company group. */
export const ASKED: Record<string, unknown> = { question: "Which?" }

/** A model turn that asks the person's manager. */
export const ASK_MANAGER: ScriptedReply = {
  tool_calls: [{ name: "company_ask_question", arguments: { question: "Budget?", to: "manager" } }],
}

/** The template chat with a `pick` def the reply may call as a tool, whose `ask` asks the thread's person and gives up
 *  after a second: the run waits on a question with a deadline. */
export const TIMED_CHAT = CHAT_FLOW
  .replace("\ndefs:\n", [
    "",
    "defs:",
    "  pick:",
    "    description: Ask which one.",
    "    input:",
    "      topic: !str",
    "    nodes:",
    "      asked:",
    "        kind: call",
    "        call: ask",
    "        input:",
    "          prompt: Which ${input.topic}?",
    "          timeout: 1s",
    "        output: !Optional(str)",
    "    output: '${asked.output :- \"timed out: no answer\"}'",
    "",
  ].join("\n"))
  .replace(
    "tools: [toolbox, workspace, terminal, codex, claude, github, company, sop]",
    "tools: [toolbox, workspace, terminal, codex, claude, github, company, sop, pick]",
  )

/** A model turn that asks through `TIMED_CHAT`'s `pick`. */
export const PICK: ScriptedReply = { tool_calls: [{ name: "pick", arguments: { topic: "one" } }] }

/** A human designer, lan, managed by the CEO. */
export const LAN = {
  "people/lan/person.yaml": { handle: "lan", name: "Lan", kind: "human", title: "Designer", manager: CEO },
}

/** An agent, kai, who manages minh. */
export const KAI = {
  "people/kai/person.yaml": person("minh", { handle: "kai", name: "Kai" }),
  "people/minh/person.yaml": person("minh", { manager: "kai" }),
}

/** A main flow that only asks its `setup` pages at its node (a flow `ask`), declaring what the office passes but
 *  the inbox, which a flow must read. */
export const GATE = `id: gate
name: gate
typedefs:
  Person:
    name: str
    handle: str
    title: str
    company: str
    reports_to: str
input:
  person: !Person
  talking_to: !str
  summary: !str
  history: !list(list(Message))
  turns: !int
  max_turns: !int
  profile: !FileMemory
nodes:
  setup:
    kind: call
    call: ask
    input:
      questions:
        - question: Which database?
          header: db
          options: [{label: Postgres}, {label: SQLite}]
        - question: Which features?
          header: features
          multi_select: true
          options: [{label: auth}, {label: search}]
output: \${setup.output}
`

/** minh's main flow is the gate. */
export const GATE_FILES = {
  "people/minh/gate.yaml": GATE,
  "people/minh/person.yaml": person("minh", { main: "gate.yaml" }),
}

/** An answer to the gate's pages. */
export const GATE_ANSWER = { db: "Postgres", features: ["auth"] }

/** Prices the fake's model at $1 an input token, so one call can pass the company's $5 cap. */
export const PRICES = { stub: { input: 1_000_000, output: 0 } }

/** A model turn that calls the toolbox's `noop` and costs $6 at `PRICES`, over the company's $5 cap. */
export const PRICEY: ScriptedReply = {
  tool_calls: [{ name: "toolbox_noop", arguments: {} }],
  usage: { prompt_tokens: 6, completion_tokens: 1 },
}

/** A `noop` tool (`groups`, for `chatOffice`) that answers only once the cap stopped a watched worker or cut its reply,
 *  so the reply still runs when the stop or the cut comes; a resumed reply's call answers at once. */
export function capGate(): {
  groups: Record<string, Record<string, OfficeTool>>
  /** How often the watched workers were stopped. */
  stops: () => number
  /** How often the cap cut a watched worker's reply (an interrupt `until: "now"`). */
  cuts: () => number
  /** Watches `o`'s next spawned worker. */
  watch: (o: ChatOffice) => void
} {
  let stops = 0
  let cuts = 0
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  const noop: OfficeTool = {
    description: "Does nothing.",
    parameters: EMPTY,
    call: async () => {
      await opened
      return "ok"
    },
  }
  return {
    groups: { toolbox: { noop } },
    stops: () => stops,
    cuts: () => cuts,
    watch(o) {
      o.afterSpawn((worker) => {
        const stop = worker.stop.bind(worker)
        worker.stop = () => {
          stops += 1
          // Opened once the stop frame is written, so the worker reads the stop before the tool's answer.
          const sent = stop()
          sent.then(open, open)
          return sent
        }
        const deliver = worker.deliver.bind(worker)
        worker.deliver = (delivery) => {
          const sent = deliver(delivery)
          if (delivery.op === "interrupt" && delivery.until === "now") {
            cuts += 1
            // Opened once the interrupt is written, so the agent is cut before the tool answers.
            sent.then(open, open)
          }
          return sent
        }
      })
    },
  }
}

/** A model turn saying `content` that costs nothing. */
export function free(content: string): ScriptedReply {
  return { content, usage: { prompt_tokens: 0, completion_tokens: 0 } }
}

/** The open "raise the cost cap" work item, if any. */
export function capItem(o: ChatOffice): WorkItemRecord | undefined {
  return o.office.store
    .listWorkItems({ status: ["open", "in_progress"] })
    .find((item) => item.title.startsWith("Raise the cost cap"))
}

/** Each worker a chat office spawned: its pid and start time. */
const spawnedWorkers: { pid: number; started: number | null }[] = []

/** The workers the chat offices spawned that still run. */
export function livingWorkers(): { pid: number; started: number | null }[] {
  return spawnedWorkers.filter(({ pid, started }) => started !== null && sameProcess(pid, started))
}

/** Waits up to 10 s for every worker the chat offices spawned to be gone; each actor test file's `afterAll`. */
export async function noWorkersLeft(): Promise<void> {
  await waitFor(() => livingWorkers().length === 0, { timeout: 10_000, what: "the workers to exit" })
}

/** Records each worker `registry` spawns, so `noWorkersLeft` waits for it too; returns `registry`. */
export function followWorkers(registry: WorkerRegistry): WorkerRegistry {
  const spawn = registry.spawn.bind(registry)
  registry.spawn = async (...args) => {
    const worker = await spawn(...args)
    spawnedWorkers.push({ pid: worker.pid, started: startTime(worker.pid) })
    return worker
  }
  return registry
}

/** An office for session actors: its registry, the context its actors share, and what its spawns did. */
export interface ChatOffice {
  readonly office: Office
  readonly registry: WorkerRegistry
  readonly ctx: ActorContext
  /** Each job's kind, spawned or sent to a parked worker, in order. */
  readonly kinds: string[]
  /** Each job, spawned or sent to a parked worker, in order. */
  readonly jobs: Job[]
  readonly transcript: Transcript
  /** The live relay its actors feed, over `transcript` and the office's bus. */
  readonly live: LiveRelay
  readonly hooks: Hooks
  readonly answers: Answers
  /** The lines the actors, hooks and answers logged. */
  readonly logs: string[]
  /** Each live event published on the office's bus, in order. */
  readonly lives: LiveEvent[]
  /** The workspace stand-in: how often it was interrupted, each file call it ran, and what a call does (`run`:
   *  answers "ok" at once by default; its signal aborts on the call's stop, an interrupt included). */
  readonly workspace: {
    interrupts: number
    readonly calls: { tool: string; args: Record<string, unknown> }[]
    run: (tool: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<string>
  }
  /** The terminal's pipes runner stand-in: each command it was given, and what one does (`run`: prints nothing and
   *  exits 0 at once by default; its signal aborts when the command is stopped, and it then ends with no exit). */
  readonly pipes: {
    readonly commands: string[]
    run: (command: string, signal: AbortSignal) => Promise<{ output?: string; exit: number | null }>
  }
  /** The actors made through these helpers; each is closed when the test finishes. */
  readonly actors: SessionActor[]
  /** Holds the next spawn, or job sent to a parked worker, before it starts; `entered` resolves once it is held. */
  hold(): { entered: Promise<void>; release: () => void }
  /** Makes the next spawn, or job sent to a parked worker, throw before it starts. */
  failNextSpawn(): void
  /** Runs `fn` with the next worker to start a job (spawned, or parked and sent one) once it has started it. */
  afterSpawn(fn: (worker: Worker) => void): void
  /** How many reply node starts (or wakes) its workers have told their actors of. */
  replyStarts(): number
  /** How many jobs went to a parked worker (`next`) instead of a new one. */
  reused(): number
  /** Another registry over the office, its spawns recorded, held, failed or followed as `registry`'s are; it stops
   *  when the test finishes. */
  newRegistry(): WorkerRegistry
}

/**
 * An office over the base company with the template's chat flow (and `files` on top), its `office` connection on
 * `fake` (`fakeLogin(fake, llmConfig)`, and `prices`), each of `connections` (name to model) added the same way, the
 * company `defaults` merged in, and a registry whose `spawn` is wrapped to record, hold, fail or follow each spawn.
 * Its actors share one `Hooks`, `Answers`, `Transcript` and `LiveRelay`, and a run spec from `mainSpec`, its flow's
 * shape attached, over a
 * workspace stand-in and a real terminal over a pipes runner stand-in, with the tools of `groups` merged into its
 * groups. `office` builds the office from the company
 * files (default `makeOffice`'s). At test end the actors close, then the workers stop, before the office's store
 * closes.
 */
export async function chatOffice(
  fake: FakeLLM,
  {
    files = {},
    prices = {},
    llmConfig = LLM_CONFIG,
    defaults = {},
    groups = {},
    office: build = (files) => makeOffice({ files }),
    connections = {},
    codexInstrument,
  }: {
    files?: Record<string, unknown>
    prices?: Record<string, Price>
    llmConfig?: FakeLogin
    defaults?: Record<string, unknown>
    groups?: Record<string, Record<string, OfficeTool>>
    office?: (files: Record<string, unknown>) => Office
    connections?: Record<string, string>
    /** Makes each spec's Codex instrument, over the session's folder. */
    codexInstrument?: (session: SessionRecord, folder: string, office: Office) => Promise<NonNullable<RunSpec["codex"]>>
  } = {},
): Promise<ChatOffice> {
  const actors: SessionActor[] = []
  const registries: WorkerRegistry[] = []
  // Registered before makeOffice's, so it runs first.
  onTestFinished(async () => {
    for (const actor of actors) actor.close()
    for (const registry of registries) await registry.closeAll(5000)
  })
  const company = baseFiles()["company.yaml"] as { defaults: Record<string, unknown> }
  const office = build({
    ...CHAT_FILES,
    "company.yaml": { ...company, defaults: { ...company.defaults, ...defaults } },
    ...files,
  })
  office.connections.ensureDir()
  const lives: LiveEvent[] = []
  const publishLive = office.bus.publishLive.bind(office.bus)
  office.bus.publishLive = (event) => {
    lives.push(event)
    publishLive(event)
  }
  const file = office.connections.store.path
  const saved = await savedProvider(fakeLogin(fake, llmConfig), { store: file })
  if (Object.keys(prices).length) await office.connections.setPrices(saved.id!, prices)
  for (const [name, model] of Object.entries(connections)) {
    await savedProvider(fakeLogin(fake, { ...llmConfig, model }), { store: file, name })
  }
  const kinds: string[] = []
  const jobs: Job[] = []
  const holds: { entered: () => void; released: Promise<void> }[] = []
  const afters: ((worker: Worker) => void)[] = []
  let failNext = false
  let replies = 0
  let reused = 0
  /** Records `job`, counts the reply starts `handlers` see, then holds or fails the start as asked. */
  const track = async (job: Job, handlers: WorkerHandlers<Worker>) => {
    kinds.push(job.kind)
    jobs.push(job)
    const held = holds.shift()
    if (held !== undefined) {
      held.entered()
      await held.released
    }
    if (failNext) {
      failNext = false
      throw new Error("the spawn failed")
    }
    const event = handlers.event.bind(handlers)
    handlers.event = (worker, frame) => {
      const data = frame.data as { node_id?: unknown } | undefined
      const starts = frame.name === "NodeStarted" || frame.name === "NodeWoken"
      if (starts && MAIN_CHAT.isReply(typeof data?.node_id === "string" ? data.node_id : null)) replies += 1
      event(worker, frame)
    }
  }
  const newRegistry = () => {
    const registry = followWorkers(makeRegistry(office.store))
    const spawn = registry.spawn.bind(registry)
    registry.spawn = async (job, sessionDir, handlers, options) => {
      await track(job, handlers)
      const worker = await spawn(job, sessionDir, handlers, options)
      afters.shift()?.(worker)
      return worker
    }
    const next = registry.next.bind(registry)
    registry.next = async (worker, job, handlers) => {
      await track(job, handlers)
      const sent = await next(worker, job, handlers)
      if (sent) {
        reused += 1
        afters.shift()?.(worker)
      }
      return sent
    }
    registries.push(registry)
    return registry
  }
  const registry = newRegistry()
  const logs: string[] = []
  const log = (line: string) => void logs.push(line)
  const hooks = new Hooks({ log })
  const answers = new Answers(office.store, { log })
  const transcript = new Transcript(office.paths.runs)
  const live = new LiveRelay({ bus: office.bus, transcript, log })
  const monitor = new Monitor(office.paths.company, new SecretStore(office.paths.secrets))
  const workspace: ChatOffice["workspace"] = { interrupts: 0, calls: [], run: async () => "ok" }
  // The calls an interrupt stops.
  const active = new Set<AbortController>()
  const standIn = {
    call: async (tool: string, args: Record<string, unknown>, options: { signal?: AbortSignal } = {}) => {
      workspace.calls.push({ tool, args })
      const own = new AbortController()
      active.add(own)
      try {
        return await workspace.run(tool, args, options.signal ? AbortSignal.any([own.signal, options.signal]) : own.signal)
      } finally {
        active.delete(own)
      }
    },
    interrupt: () => {
      workspace.interrupts += 1
      for (const controller of active) controller.abort()
    },
  }
  const pipes: ChatOffice["pipes"] = { commands: [], run: async () => ({ exit: 0 }) }
  /** The terminal's `run`: the pipes stand-in plays each command, its output going where a sandboxed call's would. */
  const runner = async (argv: readonly string[], options: RunOptions) => {
    const command = argv[2]!.replace(/^exec 2>&1; /, "")
    pipes.commands.push(command)
    const started = performance.now()
    const signal = options.signal ?? new AbortController().signal
    const { output = "", exit } = await pipes.run(command, signal)
    if (output !== "") options.onOutput?.("stdout", Buffer.from(output))
    return pipesResult(signal.aborted ? null : exit, signal.aborted, (performance.now() - started) / 1000)
  }
  const { store, git } = office
  const ctx: ActorContext = {
    store,
    git,
    snapshots: office.snapshots,
    paths: office.paths,
    bus: office.bus,
    connections: office.connections,
    summaries: office.summaries,
    workers: registry,
    environ: registry.environ,
    hooks,
    answers,
    transcript,
    live,
    spec: async (session) => {
      const pin = await git.pin(session.repo_commit)
      const repo = loadRepo(pin)
      const carried = (q: QuestionRecord) => answers.carried(q)
      // A workspace's sandbox over the session's folder, which the stand-in runs nothing in.
      const sandbox = goldenPolicy({ workspace: session.cwd, writable: true, network: false, tmpdir: os.tmpdir() })
      const terminal = new EmployeeTerminal({
        shells: { kind: "pipes", sandbox, run: runner, release: async () => {} },
        sessionId: session.id,
        person: session.person,
        folder: office.paths.sessionDir(session.id),
        instruments: office.instruments,
        mode: () => store.getSession(session.id)?.mode ?? session.mode,
      })
      const instrument = await codexInstrument?.(session, office.paths.sessionDir(session.id), office)
      const spec = mainSpec({
        store, git, repo, session, workspace: standIn, terminal, monitor, carried,
        ...(instrument === undefined ? {} : { codex: instrument }),
      })
      return {
        ...spec,
        // As the harness attaches it: none when the flow doesn't load.
        shape: await readShape(pin, spec.flow).catch(() => null),
        groups: (c) => {
          const built = spec.groups(c)
          for (const [group, named] of Object.entries(groups)) built[group] = { ...built[group], ...named }
          return built
        },
      }
    },
    sopFlow: async (session) => {
      const pin = await git.pin(session.repo_commit)
      return loadConfined(pin, path.join(pin, sopFlow(loadRepo(pin), session)))
    },
    chatCalls: async (session) => {
      const pin = await git.pin(session.repo_commit)
      const flow = personFlow(session.person, loadRepo(pin).people.get(session.person)!.main!)
      return ownToolCalls(await loadConfined(pin, path.join(pin, flow)), GROUP_NAMED)
    },
    scheduler: realScheduler,
    log,
  }
  return {
    office,
    registry,
    ctx,
    kinds,
    jobs,
    transcript,
    live,
    hooks,
    answers,
    logs,
    lives,
    workspace,
    pipes,
    actors,
    hold() {
      let release!: () => void
      let entered!: () => void
      const released = new Promise<void>((resolve) => (release = resolve))
      const enteredP = new Promise<void>((resolve) => (entered = resolve))
      holds.push({ entered, released })
      return { entered: enteredP, release }
    },
    failNextSpawn() {
      failNext = true
    },
    afterSpawn(fn) {
      afters.push(fn)
    },
    replyStarts: () => replies,
    reused: () => reused,
    newRegistry,
  }
}

/** Stores a `starting` main chat of minh's in a fresh folder, with its work item, as a start opens one; `openedBy`
 *  is the human who opened it, `connection` and `model` what it runs on (`office` and its own model by default).
 *  Returns its id. */
export async function newSession(
  o: ChatOffice,
  {
    openedBy = null,
    connection = OFFICE,
    model = null,
  }: { openedBy?: string | null; connection?: string; model?: string | null } = {},
): Promise<string> {
  const { store, git } = o.office
  const cwd = tempDir()
  const t = now()
  const item = store.createWorkItem(
    WorkItem.parse({
      id: newId(),
      title: `Chat with Minh in ${path.basename(cwd)}`,
      kind: "task",
      status: "in_progress",
      requester: openedBy ?? CEO,
      assignee: "minh",
      created_at: t,
      updated_at: t,
    }),
  )
  const session = store.createSession(
    Session.parse({
      id: newId(),
      person: "minh",
      harness: "yian",
      office: os.hostname(),
      cwd,
      repo_commit: await git.head(),
      status: "starting",
      kind: "main",
      work_item_id: item.id,
      opened_by: openedBy,
      connection,
      model,
      created_at: t,
      updated_at: t,
    }),
  )
  return session.id
}

/** A new actor over session `sid`, on `o`'s context with `overrides` on top, closed when the test finishes. */
export function makeActor(o: ChatOffice, sid: string, overrides: Partial<ActorContext> = {}): SessionActor {
  const actor = new SessionActor({ ...o.ctx, ...overrides }, sid)
  o.actors.push(actor)
  return actor
}

/** A new session (`newSession`'s options) and its actor, started; resolves once the session is idle. */
export async function startActor(
  o: ChatOffice,
  options: { openedBy?: string | null } = {},
): Promise<{ actor: SessionActor; sid: string }> {
  const sid = await newSession(o, options)
  const actor = makeActor(o, sid)
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  return { actor, sid }
}

/** The actor each session command runs on, by session id: `SessionActor.prototype.prompt`, spied. */
export function actorsOf(): Map<string, SessionActor> {
  const seen = new Map<string, SessionActor>()
  const prompt = SessionActor.prototype.prompt
  const spy = spyOn(SessionActor.prototype, "prompt").mockImplementation(function (
    this: SessionActor,
    ...args: Parameters<SessionActor["prompt"]>
  ) {
    seen.set(this.sessionId, this)
    return prompt.apply(this, args)
  })
  onTestFinished(() => spy.mockRestore())
  return seen
}

/** Waits until `actor` has no running worker, closes it and waits for its parked worker to exit, and returns a new
 *  actor over its session: the session asleep, as an office that stopped and started again would find it. */
export async function reopen(o: ChatOffice, actor: SessionActor): Promise<SessionActor> {
  await waitFor(() => !actor.hasWorker, { what: "the worker to exit" })
  actor.close()
  // The closed actor's parked worker goes too, as the office stop ends it.
  await waitFor(() => o.registry.get(actor.sessionId) === undefined, { what: "the parked worker to exit" })
  return makeActor(o, actor.sessionId)
}

/** Makes run `runId` of `office` look as if its worker never started it: no log, and its row not marked started. */
export function neverStarted(office: Office, runId: string): void {
  fs.rmSync(path.join(office.paths.runs, runId, "log.jsonl"))
  office.store.db.prepare("UPDATE runs SET started_at = NULL WHERE run_id = ?").run(runId)
}

/** A started session, asleep under a new actor (Python's `asleep`). */
export async function asleep(o: ChatOffice): Promise<{ actor: SessionActor; sid: string }> {
  const { actor, sid } = await startActor(o)
  return { actor: await reopen(o, actor), sid }
}

/** Sends `text` and waits for one more assistant text and the session idle; returns that text. */
export async function say(o: ChatOffice, actor: SessionActor, sid: string, text: string): Promise<string> {
  const n = texts(o, sid).length
  await actor.prompt(text)
  await waitFor(() => texts(o, sid).length > n && status(o, sid) === "idle", { what: `the reply to ${text}` })
  return texts(o, sid).at(-1)!
}

/** Waits for session `sid`'s open question from `source`; returns it. */
export async function card(o: ChatOffice, sid: string, source: string): Promise<QuestionRecord> {
  const open = () => o.office.store.listQuestions({ sessionId: sid, status: "open", source })
  await waitFor(() => open().length > 0, { what: `the ${source} card` })
  return open()[0]!
}

/** The log of session `sid`'s latest run. */
export function runLog(o: { office: Office }, sid: string): string {
  return path.join(o.office.paths.runs, o.office.store.getSession(sid)!.run_ids.at(-1)!, "log.jsonl")
}

/** Each tool call the agent of session `sid`'s last run made, with its result, the gate's note, whether it was held
 *  and the note it was released with, in order, as yian reads them back from the run's log. */
export async function toolResults(o: { office: Office }, sid: string): Promise<AgentToolResult[]> {
  const log = runLog(o, sid)
  const found: AgentToolResult[] = []
  for (const call of agentCalls(log)) found.push(...(await agentCall(log, call)).toolResults)
  return found
}

/** The text parts of session `sid`'s messages with `role`, in order. */
export function texts(o: ChatOffice, sid: string, role = "assistant"): string[] {
  return o.transcript
    .messages(sid, session(o, sid).run_ids)
    .filter((message) => message.role === role)
    .flatMap((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])))
}

/** The messages of the error parts of session `sid`'s live `message.updated` events, in order: the notices, which
 *  the transcript never returns. */
export function errors(o: ChatOffice, sid: string): string[] {
  return o.lives
    .filter((event) => event.type === "message.updated" && event.session_id === sid)
    .flatMap((event) => (event.data.parts as { type: string; message?: string }[]).filter((p) => p.type === "error"))
    .map((part) => part.message!)
}

/** Waits until `o`'s workers have told their actors of `n` reply starts: the `NodeStarted` reached the actor's queue,
 *  so a command sent after it finds the reply running. The model getting the request shows only the worker's side. */
export async function replyRunning(o: ChatOffice, n = 1): Promise<void> {
  await waitFor(() => o.replyStarts() >= n, { what: "the actor to see the reply start" })
}

/** Session `sid` as stored. */
export function session(o: ChatOffice, sid: string): SessionRecord {
  return o.office.store.getSession(sid)!
}

/** Session `sid`'s status. */
export function status(o: ChatOffice, sid: string): string {
  return session(o, sid).status
}

/** Session `sid`'s run state: its status, who it waits on and whether its cap holds it. */
export function state(o: ChatOffice, sid: string): Pick<SessionRecord, "status" | "waiting_on" | "capped"> {
  const { status, waiting_on, capped } = session(o, sid)
  return { status, waiting_on, capped }
}

/** The turn's unsettled take on the messages inbox. */
export const TAKE: Wait = {
  node: "chat#0/heard",
  call_id: "c1",
  tool: "take",
  inbox: "messages",
  deadline: null,
  settled: false,
}

/** A `waiting` result frame of run `runId` waiting on `waits`. */
export function waitingResult(runId: string, waits: Wait[] = [TAKE]): Record<string, unknown> {
  return { type: "result", status: "waiting", run_id: runId, output: null, failure: null, waits }
}

/** A connection as yian's model call events name it. */
export type CalledConnection = { name: string; id: string }

/** The connection `job`'s run is allowed, as a model call on it names it: its name, and its id in the job's store. */
export function jobConnection(job: Job): CalledConnection {
  const name = String(job.llm_config?.connection ?? job.allow_connections[0])
  return { name, id: new ConnectionStore(job.connections!).get(name)!.id }
}

/** `scripted`'s run finishes a model call of `model` that used `usage`, as its worker forwards yian's
 *  `ModelCallFinished`, on `on.connection` (by default its job's, `jobConnection`) of `on.provider`. */
export function callFinished(
  scripted: ScriptedWorker,
  model: string,
  usage: Record<string, unknown>,
  on: { connection?: CalledConnection | null; provider?: string } = {},
): void {
  const connection = on.connection === undefined ? jobConnection(scripted.job) : on.connection
  const data = { provider: on.provider ?? "vllm", model, usage, connection }
  scripted.handlers.event(scripted.worker, { type: "event", name: "ModelCallFinished", data })
}

/** A worker a test drives in place of a process: its job, the handlers the actor gave it, each delivery sent to it,
 *  and what its `deliver` answers for a delivery (true by default). */
export interface ScriptedWorker {
  readonly worker: ActorWorker
  readonly job: Job
  readonly handlers: WorkerHandlers<ActorWorker>
  readonly deliveries: Delivery[]
  /** The labels each `signers` frame sent to it gave, in order. */
  readonly signers: (readonly string[])[]
  accept: (delivery: Delivery) => boolean | Promise<boolean>
  /** Every delivery it got: its job's, then each one sent to it. */
  given(): Delivery[]
}

/** Makes `o`'s spawns return scripted workers (still recording each kind and job) whose `deliver` records the
 *  delivery and returns what the worker's `accept` says; a `chat` job's worker makes its run's log, as a worker
 *  that starts the run does. A job sent to a parked scripted worker gets a scripted worker of its own over the same
 *  worker, and closing a scripted worker's channel exits it 0. Returns the scripted workers, in order. */
export function scriptedWorker(o: ChatOffice): ScriptedWorker[] {
  const spawned: ScriptedWorker[] = []
  /** What a job sent to a parked worker does, by worker. */
  const nexts = new Map<ActorWorker, (job: Job, handlers: WorkerHandlers<ActorWorker>) => void>()
  /** The scripted worker of `job` and `handlers` over `worker`, recorded. */
  const scriptedOf = (worker: ActorWorker, job: Job, handlers: WorkerHandlers<ActorWorker>): ScriptedWorker => {
    o.kinds.push(job.kind)
    o.jobs.push(job)
    const deliveries: Delivery[] = []
    const scripted: ScriptedWorker = {
      worker,
      job,
      handlers,
      deliveries,
      signers: [],
      accept: () => true,
      given: () => [...job.deliver, ...deliveries],
    }
    spawned.push(scripted)
    return scripted
  }
  o.registry.spawn = async (job, _sessionDir, handlers) => {
    if (job.kind === "chat") {
      fs.mkdirSync(path.dirname(job.log), { recursive: true })
      fs.writeFileSync(job.log, "")
    }
    let current: ScriptedWorker
    let gone: Promise<number> | null = null
    const worker: ActorWorker = {
      job,
      pid: NO_GROUP,
      deliver: async (delivery) => {
        current.deliveries.push(delivery)
        return current.accept(delivery)
      },
      stop: async () => true,
      follow: async () => true,
      holdNotes: async () => true,
      signers: async (labels) => {
        current.signers.push(labels)
        return true
      },
      // As a parked worker that sees its channel close: it exits 0.
      closeChannel: () => {
        gone ??= Promise.resolve().then(() => {
          current.handlers.exited(worker, 0)
          return 0
        })
      },
      wait: async () => (gone === null ? null : await gone),
    }
    current = scriptedOf(worker, job, handlers)
    // A job sent to the parked worker gets a scripted worker of its own over the same worker.
    nexts.set(worker, (next, nextHandlers) => {
      ;(worker as { job: Job }).job = next
      current = scriptedOf(worker, next, nextHandlers)
    })
    return worker as Worker
  }
  o.registry.next = async (worker, job, handlers) => {
    nexts.get(worker)!(job, handlers)
    return true
  }
  return spawned
}

/** A lister that gives each connection in `listings` (name to model ids) as listed, and any other connection only
 *  its configured model; it never reaches the network. */
export function listed(listings: Record<string, string[]>): Lister {
  return async (store, name, options) =>
    Object.hasOwn(listings, name)
      ? { connection: name, models: listings[name]!.map((id) => ({ id, name: null })), listed: true, error: null }
      : ownListing(store, name, options)
}

/**
 * A real `ChatHarness` over a `chatOffice` (its options but `office`) whose first registry it spawns in, with a real
 * `Monitor` and the real workspace tools of `harness.spec`, the tools of `groups` merged into its groups;
 * `office.harness` and `office.workers` are the harness. `scheduler` is its actors' (default `realScheduler`).
 * `folder` is a folder to chat in. `connections` (`{name: model}`) adds connections on `fake`, each on `model`. With
 * `codex`, the office is `makeCodex`'s and its Codex sessions over a fake app-server are `office.codex`, on the
 * harness's hooks (minh may then use Codex unless `files` replace him); `codex` is what `makeCodex` returned. With
 * `claude`, the office is `makeClaude`'s and its Claude Code sessions over the fake Claude Code are `office.claude`
 * (minh may then use Claude Code unless `files` replace him); `claude` is what `makeClaude` returned. With
 * `questions`, the questions extension is registered on each harness (`office.cards`).
 * The harness's start choice lists models through `lister`, else `listed(listings)`, never the network, and
 * waits `chooseDeadlineMs` if given. Auto's check asks once it runs past `checkTimeoutMs`, if given.
 * `reopen()` closes the harness and the cards, the store left open, and puts a second harness over the same office
 * in `harness`, on a new registry: the office stopped and started again. Call inside a test: when it finishes the
 * harness closes before the store does.
 */
export async function makeHarness(
  fake: FakeLLM,
  {
    codex = false,
    claude = false,
    scheduler = realScheduler,
    questions = false,
    listings = {},
    lister = listed(listings),
    chooseDeadlineMs,
    checkTimeoutMs,
    platform,
    ...options
  }: Omit<NonNullable<Parameters<typeof chatOffice>[1]>, "office"> & {
    codex?: boolean
    claude?: boolean
    scheduler?: Scheduler
    questions?: boolean
    listings?: Record<string, string[]>
    lister?: Lister
    chooseDeadlineMs?: number
    checkTimeoutMs?: number
    platform?: string
  } = {},
) {
  let harness: ChatHarness | undefined
  // Registered first, so it runs before the registries stop and the store closes.
  onTestFinished(() => harness?.closeAll())
  let c: Codex | undefined
  let cl: Claude | undefined
  const o = await chatOffice(fake, {
    ...options,
    ...(codex ? { office: (files: Record<string, unknown>) => (c = makeCodex({ files })).office } : {}),
    ...(claude ? { office: (files: Record<string, unknown>) => (cl = makeClaude({ files })).office } : {}),
  })
  const { office } = o
  const codexed = c as Codex | undefined
  const clauded = cl as Claude | undefined
  const hooks = codexed?.hooks ?? o.hooks
  office.codex = codexed?.sessions
  // The office's one transcript and relay, which the harness's actors share with these helpers.
  office.transcript = o.transcript
  office.live = o.live
  const models = new ModelCache(office.connections, { lister })
  const make = (workers: WorkerRegistry) => {
    harness = new ChatHarness(office, {
      monitor: new Monitor(office.paths.company, office.secrets),
      hooks,
      workers,
      scheduler,
      log: (line) => void o.logs.push(line),
      models,
      ...(chooseDeadlineMs === undefined ? {} : { chooseDeadlineMs }),
      ...(checkTimeoutMs === undefined ? {} : { checkTimeoutMs }),
      ...(platform === undefined ? {} : { platform }),
    })
    const { groups } = options
    if (groups !== undefined) {
      const spec = harness.spec.bind(harness)
      harness.spec = async (session) => {
        const built = await spec(session)
        return {
          ...built,
          groups: (c) => {
            const all = built.groups(c)
            for (const [group, named] of Object.entries(groups)) all[group] = { ...all[group], ...named }
            return all
          },
        }
      }
    }
    office.harness = harness
    office.workers = harness
    if (questions) registerQuestions(office)
    return harness
  }
  const h = {
    ...o,
    harness: make(o.registry),
    store: office.store,
    hooks,
    folder: codexed?.workspace ?? clauded?.workspace ?? tempDir(),
    codex: codexed,
    claude: clauded,
    async reopen(): Promise<ChatHarness> {
      // The office's stop, in its order: the harness, then its cards.
      await h.harness.closeAll()
      await office.cards?.close()
      h.registry = o.newRegistry()
      h.harness = make(h.registry)
      return h.harness
    },
  }
  return h
}

/** Whether a worker of session `sid` runs a job in `registry`: one parked between jobs doesn't. */
export function running(registry: WorkerRegistry, sid: string): boolean {
  const worker = registry.get(sid)
  return worker !== undefined && !worker.parked
}

/** A `makeHarness` office. */
export type HarnessOffice = Awaited<ReturnType<typeof makeHarness>>

/** Runs `change` once, just before `o`'s next job goes to a worker, a new one or a parked one: after the office's
 *  checks, as another process's change to the store would come. */
export function beforeNextJob(o: { registry: WorkerRegistry }, change: () => unknown): void {
  const { registry } = o
  const spawn = registry.spawn.bind(registry)
  const next = registry.next.bind(registry)
  let done = false
  const once = async () => {
    if (done) return
    done = true
    await change()
  }
  registry.spawn = async (...args) => {
    await once()
    return spawn(...args)
  }
  registry.next = async (...args) => {
    await once()
    return next(...args)
  }
}

/** Kills `h`'s next worker whose run takes a message, before the office hears that it did; the returned function says
 *  whether it has. `now` runs just before the kill. */
export function killApplied(h: { registry: WorkerRegistry }, now: () => void = () => {}): () => boolean {
  const { registry } = h
  const [spawn, next] = [registry.spawn.bind(registry), registry.next.bind(registry)]
  let killed = false
  const deaf = (handlers: WorkerHandlers<Worker>): WorkerHandlers<Worker> => {
    const { deliverReply, result } = handlers
    let mine = false
    handlers.deliverReply = (worker, frame) => {
      if (!killed && Object.hasOwn(frame, "seq")) {
        killed = mine = true
        now()
        process.kill(-worker.pgid, "SIGKILL")
      }
      if (!mine) deliverReply.call(handlers, worker, frame)
    }
    handlers.result = (worker, frame) => void (mine || result.call(handlers, worker, frame))
    return handlers
  }
  registry.spawn = (job, dir, handlers, options) => spawn(job, dir, deaf(handlers), options)
  registry.next = (worker, job, handlers) => next(worker, job, deaf(handlers))
  return () => killed
}

/** Once `hold` is called, the office doesn't hear that a worker of `registry` left, as in the moment between a run
 *  call's result and its worker's exit, until `go` is: `waits` says whether one did. Until then `hold`'s `waiting` runs
 *  as a node of the run waits, and its `ended` as the run call ends. */
export function lingering({ registry }: { registry: WorkerRegistry }) {
  const [spawn, next] = [registry.spawn.bind(registry), registry.next.bind(registry)]
  let holds = false
  let on: { waiting?: () => void; ended?: () => void } = {}
  const left: (() => void)[] = []
  const late = (handlers: WorkerHandlers<Worker>): WorkerHandlers<Worker> => {
    const { event, result, exited, parked } = handlers
    handlers.event = (...args) => {
      event.apply(handlers, args)
      if (holds && args[1].name === "NodeWaiting") on.waiting?.()
    }
    handlers.result = (...args) => {
      result.apply(handlers, args)
      if (holds) on.ended?.()
    }
    handlers.exited = (...args) => void (holds ? left.push(() => exited.apply(handlers, args)) : exited.apply(handlers, args))
    handlers.parked = (...args) => void (holds ? left.push(() => parked.apply(handlers, args)) : parked.apply(handlers, args))
    return handlers
  }
  registry.spawn = (job, dir, handlers, options) => spawn(job, dir, late(handlers), options)
  registry.next = (worker, job, handlers) => next(worker, job, late(handlers))
  return {
    hold: (does: typeof on = {}) => {
      holds = true
      on = does
    },
    waits: () => left.length > 0,
    go: () => {
      holds = false
      for (const leave of left.splice(0)) leave()
    },
  }
}

/** The longest a command of `shellWith`'s may run: one that hangs fails the test fast instead. */
const COMMAND_S = 30

/** Runs each command of the employee's terminal with `/bin/sh` in the workspace, with `bin` first on its PATH, a temp
 *  HOME and no system git config, in its own process group, killed whole when its call is stopped or after its
 *  timeout (at most `COMMAND_S`). This bypasses the sandbox, whose PATH is fixed: the sandbox has its own tests. Every
 *  chunk of output goes to `onOutput`, as the sandbox's `run` passes them, and the result keeps none, so `maxOutput`
 *  has nothing to cap. Restored when the test finishes. */
export function shellWith(bin: string): void {
  const home = tempDir()
  const pipes = WorkspaceTools.prototype.pipes
  const spy = spyOn(WorkspaceTools.prototype, "pipes").mockImplementation(function (this: WorkspaceTools) {
    const real = pipes.call(this)
    const cwd = (real.sandbox as { workspace: string }).workspace
    const run = (argv: readonly string[], options: RunOptions): Promise<Result> =>
      new Promise((resolve) => {
        const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1" }
        const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true })
        child.stdout.on("data", (chunk: Buffer) => options.onOutput?.("stdout", chunk))
        child.stderr.on("data", (chunk: Buffer) => options.onOutput?.("stderr", chunk))
        let timedOut = false
        const kill = () => {
          try {
            process.kill(-child.pid!, "SIGKILL")
          } catch {
            // The group has gone.
          }
        }
        const timer = setTimeout(() => {
          timedOut = true
          kill()
        }, Math.min(options.timeout ?? 120, COMMAND_S) * 1000)
        options.signal?.addEventListener("abort", kill, { once: true })
        child.on("close", (code) => {
          clearTimeout(timer)
          options.signal?.removeEventListener("abort", kill)
          const cut = options.signal?.aborted ?? false
          resolve({ ...pipesResult(cut || timedOut ? null : code, cut), timedOut })
        })
      })
    return { ...real, run }
  })
  onTestFinished(() => spy.mockRestore())
}

/** Leaves each session's run holding a message it never read, as an office that died just after the message reached
 *  the run's log would, then stops the office and starts a new one (`h.reopen`), not yet restored: its restore must
 *  advance each run. */
export async function unreadAtRestart(h: HarnessOffice, ...sids: string[]): Promise<void> {
  const exited = (sid: string) => waitFor(() => !running(h.registry, sid), { what: "the run call to end" })
  for (const sid of sids) {
    await exited(sid)
    // Over the company's $5 cap the message only reaches the run's log.
    h.store.updateSession(sid, { cost: 6 })
    expect(await h.harness.prompt(sid, "hello")).toBe("queued")
    await exited(sid)
  }
  await h.reopen()
  for (const sid of sids) h.store.updateSession(sid, { cost: 0 })
}

/** How many starts `fromThread` has made without a call number, so each is a call of its own. */
let calls = 0

/** The employee's start of an SOP from session `sid`'s newest run, as the `n`th tool call of its agent `work` there
 *  (by default, a call no start made before). */
export function fromThread(o: { store: Store }, sid: string, n = calls++): SopStarter {
  const runId = o.store.getSession(sid)!.run_ids.at(-1)!
  return { session: sid, runId, callId: `${runId}/work/1/${n}` }
}
