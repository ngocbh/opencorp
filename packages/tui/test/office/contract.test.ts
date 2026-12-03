// One request script, run against the fake office and against a real office on a temp home: each step's status,
// error code and reply shape must match, so the frame tests' fake answers as the office does.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { officeFetch, seg } from "@opencorp/client"
import { startOffice, type TestOffice } from "@opencorp/office/testing/office"
import {
  Ack,
  BackgroundCalls,
  CancelBackgroundReply,
  ConnectionList,
  HireResponse,
  HqStatus,
  Instrument,
  Message,
  MessagePage,
  ModelList,
  Person,
  Profile,
  Question,
  RuleList,
  Session,
  SopForm,
} from "@opencorp/protocol"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createFakeOffice, type FakeOffice } from "../fixture/fake-office"

/** What a script run keeps: its folder, the chat it started, the profile version the office gave, the cursor of its
 *  messages' older page, and its first user message. */
type Ctx = { cwd: string; id: string; version: string; cursor?: string; message?: string }

type Step = {
  name: string
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  path: (ctx: Ctx) => string
  body?: (ctx: Ctx) => unknown
  /** Waits, before sending, until the chat `ctx.id` is idle, asking as `token`'s person. */
  idle?: true
  /** The protocol schema a 2xx reply parses with. */
  schema?: Schema
  /** Keeps a value of the reply (the profile version) for later steps. */
  keep?: (reply: any, ctx: Ctx) => void
  /** A value of the reply both offices must agree on. */
  pick?: (reply: any) => unknown
  /** The device token it is sent with, as that token's person; none acts as the CEO while no human has a device. */
  token?: string
  /** Whether both offices must say the same in a refusal's message. */
  message?: true
  /** The status and error code the real office must answer with, where the step is about that refusal. */
  refused?: { status: number; error: string }
  /** Sets both offices up for the step, once, before it is sent to either. */
  setup?: () => void
}

/** A protocol zod schema, as far as the script uses it: this package doesn't depend on zod. */
type Schema = { safeParse(value: unknown): { success: boolean; error?: { message: string } } }

/** A step's answer, as compared across the offices. */
type Answer = { status: number; error?: string; message?: string; keys?: string[]; picked?: unknown; invalid?: string }

/** A well-formed session id that neither office has. */
const NO_SESSION = "01JZZZZZZZZZZZZZZZZZZZZZZZ"
/** A well-formed run id that neither office has. */
const NO_RUN = "01JZZZZZZZZZZZZZZZZZZZZZZX"
/** A well-formed instrument id that neither office has. */
const NO_INSTRUMENT = "01JZZZZZZZZZZZZZZZZZZZZZZY"
const lan = { name: "Lan", handle: "lan", title: "QA", manager: "ngocbh" }
/** Ann, a designer under the CEO beside minh, so off minh's manager chain, as each office lists her. */
const ANN = { handle: "ann", name: "Ann", kind: "human", title: "Designer", manager: "ngocbh" } as const
/** The device token Ann acts with once given it. */
const ANN_TOKEN = `act_${randomBytes(32).toString("base64url")}`
/** The chat's one prompt, and the assistant's reply to it on both offices. */
const PROMPT = "Hi, who are you?"
const REPLY = "Hello from minh."
/** A 1x1 PNG, as a prompt attaches it. */
const SHOT = {
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  mime: "image/png",
  name: "shot.png",
}
/** A PDF that says it is a PNG. */
const PDF = { data: btoa("%PDF-1.7"), mime: "image/png", name: "a.pdf" }

const STEPS: Step[] = [
  { name: "health", method: "GET", path: () => "/health", schema: Ack },
  { name: "whoami", method: "GET", path: () => "/whoami" },
  { name: "hq status", method: "GET", path: () => "/hq", schema: HqStatus },
  { name: "people", method: "GET", path: () => "/people", schema: Person.array() },
  {
    name: "start a chat",
    method: "POST",
    path: () => "/sessions",
    body: (c) => ({ person: "minh", cwd: c.cwd }),
    schema: Session,
    keep: (s, c) => (c.id = s.id),
    pick: (s) => [s.status, s.opened_by],
  },
  { name: "people in a folder", method: "GET", path: (c) => `/folders/${seg(c.cwd)}/people`, schema: Person.array() },
  { name: "read a chat", method: "GET", path: (c) => `/sessions/${c.id}`, schema: Session },
  { name: "read a chat neither office has", method: "GET", path: () => `/sessions/${NO_SESSION}` },
  { name: "list chats", method: "GET", path: () => "/sessions?person=minh&limit=1", schema: Session.array() },
  { name: "prompt with a bad body", method: "POST", path: (c) => `/sessions/${c.id}/prompt`, body: () => ({}) },
  {
    name: "prompt",
    method: "POST",
    path: (c) => `/sessions/${c.id}/prompt`,
    body: () => ({ text: PROMPT }),
    idle: true,
    schema: Ack,
  },
  // Each image is refused, before anything is stored: the chat's model, stub on both offices, reads none.
  {
    name: "prompt with an image",
    method: "POST",
    path: (c) => `/sessions/${c.id}/prompt`,
    body: () => ({ text: "What is in this?", attachments: [SHOT] }),
    setup: () => {
      fake.state.connections.find((c) => c.name === "office")!.model = "stub"
    },
    message: true,
    refused: { status: 422, error: "not_supported" },
  },
  {
    name: "prompt with an image alone",
    method: "POST",
    path: (c) => `/sessions/${c.id}/prompt`,
    body: () => ({ attachments: [SHOT] }),
    message: true,
    refused: { status: 422, error: "not_supported" },
  },
  {
    name: "queue an image",
    method: "POST",
    path: (c) => `/sessions/${c.id}/queue`,
    body: () => ({ text: "And this?", attachments: [SHOT] }),
    message: true,
    refused: { status: 422, error: "not_supported" },
  },
  {
    name: "prompt with an attachment that isn't an image",
    method: "POST",
    path: (c) => `/sessions/${c.id}/prompt`,
    body: () => ({ text: "Read this.", attachments: [SHOT, PDF] }),
    message: true,
    refused: { status: 422, error: "invalid_body" },
  },
  {
    name: "read messages",
    method: "GET",
    path: (c) => `/sessions/${c.id}/messages`,
    idle: true,
    schema: Message.array(),
    keep: (r, c) => (c.message = r.find((m: Message) => m.role === "user")?.id),
    pick: (r) => r.map((m: Message) => [m.role, m.author, m.parts.map((p) => (p.type === "text" ? p.text : p.type))]),
  },
  // Minh lists no SOPs on either office: the lists are empty, and a start is refused.
  {
    name: "the SOPs a chat starts",
    method: "GET",
    path: (c) => `/sessions/${c.id}/sops`,
    schema: SopForm.array(),
    pick: (r) => r,
  },
  {
    name: "start an SOP the chat's employee doesn't list",
    method: "POST",
    path: (c) => `/sessions/${c.id}/sops`,
    body: () => ({ sop: "nope", inputs: {} }),
  },
  {
    name: "the SOPs of an employee",
    method: "GET",
    path: () => "/people/minh/sops",
    schema: SopForm.array(),
    pick: (r) => r,
  },
  { name: "the SOPs of a person neither office has", method: "GET", path: () => "/people/nobody/sops" },
  {
    name: "start an SOP the employee doesn't list from the home screen",
    method: "POST",
    path: () => "/people/minh/sops",
    body: (c) => ({ sop: "nope", inputs: {}, cwd: c.cwd }),
  },
  {
    name: "start an SOP from the home screen in a mode the office lacks",
    method: "POST",
    path: () => "/people/minh/sops",
    body: (c) => ({ sop: "nope", inputs: {}, cwd: c.cwd, mode: "yolo" }),
  },
  {
    name: "start an SOP the employee doesn't list from the home screen in a mode",
    method: "POST",
    path: () => "/people/minh/sops",
    body: (c) => ({ sop: "nope", inputs: {}, cwd: c.cwd, mode: "dontAsk" }),
  },
  { name: "the inboxes of a chat", method: "GET", path: (c) => `/sessions/${c.id}/inboxes` },
  { name: "the inboxes of a session neither office has", method: "GET", path: () => `/sessions/${NO_SESSION}/inboxes` },
  {
    name: "a value to a chat",
    method: "POST",
    path: (c) => `/sessions/${c.id}/prompt`,
    body: () => ({ inbox: "decision", value: { approve: true } }),
    idle: true,
  },
  {
    name: "text to an inbox of a chat",
    method: "POST",
    path: (c) => `/sessions/${c.id}/prompt`,
    body: () => ({ text: "Hello", inbox: "decision" }),
    idle: true,
  },
  {
    name: "take back a message read already",
    method: "DELETE",
    path: (c) => `/sessions/${c.id}/inbox/${seg(c.message!)}`,
    idle: true,
  },
  {
    name: "queue a message read already",
    method: "PATCH",
    path: (c) => `/sessions/${c.id}/inbox/${seg(c.message!)}`,
    body: () => ({ delivery: "queue" }),
  },
  {
    name: "move a message with a bad body",
    method: "PATCH",
    path: (c) => `/sessions/${c.id}/inbox/${seg(c.message!)}`,
    body: () => ({ delivery: "sideways" }),
  },
  {
    name: "take back a message neither office has",
    method: "DELETE",
    path: (c) => `/sessions/${c.id}/inbox/${seg(`${NO_SESSION}:000000000001`)}`,
  },
  {
    name: "an image of a message with none",
    method: "GET",
    path: (c) => `/sessions/${c.id}/messages/${seg(c.message!)}/files/1`,
    refused: { status: 404, error: "not_found" },
  },
  {
    name: "an image of a message neither office has",
    method: "GET",
    path: (c) => `/sessions/${c.id}/messages/${seg(`${NO_SESSION}:000000000001`)}/files/1`,
    refused: { status: 404, error: "not_found" },
  },
  { name: "queue with a bad body", method: "POST", path: (c) => `/sessions/${c.id}/queue`, body: () => ({}) },
  {
    name: "read the newest page of messages",
    method: "GET",
    path: (c) => `/sessions/${c.id}/messages?limit=1`,
    idle: true,
    schema: MessagePage,
    keep: (r, c) => (c.cursor = r.next),
    pick: (r) => [r.messages.map((m: Message) => m.role), r.next === null],
  },
  {
    name: "read the page before it",
    method: "GET",
    path: (c) => `/sessions/${c.id}/messages?limit=1&before=${c.cursor}`,
    schema: MessagePage,
    pick: (r) => [r.messages.map((m: Message) => m.role), r.next],
  },
  {
    name: "read a page before a cursor no page gave",
    method: "GET",
    path: (c) => `/sessions/${c.id}/messages?limit=1&before=nope`,
  },
  { name: "read a page of no messages", method: "GET", path: (c) => `/sessions/${c.id}/messages?limit=0` },
  {
    name: "raise a cost cap",
    method: "POST",
    path: (c) => `/sessions/${c.id}/cost-cap`,
    body: () => ({ cost_cap_usd: 5 }),
    schema: Session,
    pick: (s) => s.cost_cap_usd,
  },
  {
    name: "a cost cap of zero",
    method: "POST",
    path: (c) => `/sessions/${c.id}/cost-cap`,
    body: () => ({ cost_cap_usd: 0 }),
  },
  {
    name: "a cost cap as text",
    method: "POST",
    path: (c) => `/sessions/${c.id}/cost-cap`,
    body: () => ({ cost_cap_usd: "5" }),
  },
  // The body is checked before the chat is looked up.
  {
    name: "a cost cap as text on a chat neither office has",
    method: "POST",
    path: () => `/sessions/${NO_SESSION}/cost-cap`,
    body: () => ({ cost_cap_usd: "5" }),
  },
  // Both offices have a connection named office; a model other than either one's own is stored as asked.
  {
    name: "switch the chat's model",
    method: "POST",
    path: (c) => `/sessions/${c.id}/model`,
    body: () => ({ connection: "office", model: "other-model" }),
    schema: Session,
    pick: (s) => [s.connection, s.model, s.model_note],
  },
  {
    name: "switch the chat to dontAsk",
    method: "POST",
    path: (c) => `/sessions/${c.id}/mode`,
    body: () => ({ mode: "dontAsk" }),
    schema: Session,
    pick: (s) => [s.mode],
  },
  {
    name: "switch the chat to a mode neither office knows",
    method: "POST",
    path: (c) => `/sessions/${c.id}/mode`,
    body: () => ({ mode: "yolo" }),
  },
  {
    name: "switch the chat to a connection neither office has",
    method: "POST",
    path: (c) => `/sessions/${c.id}/model`,
    body: () => ({ connection: "nowhere", model: "other-model" }),
  },
  {
    name: "list the chat's rules",
    method: "GET",
    path: (c) => `/sessions/${c.id}/rules`,
    schema: RuleList,
    pick: (r) => [r.rules, r.errors],
  },
  {
    name: "remove a rule neither office has",
    method: "POST",
    path: (c) => `/sessions/${c.id}/rules/remove`,
    body: () => ({ effect: "allow", kind: "command", pattern: "nothing *", source: "session" }),
  },
  {
    name: "list the chat's instruments",
    method: "GET",
    path: (c) => `/sessions/${c.id}/instruments`,
    schema: Instrument.array(),
    pick: (r) => r,
  },
  {
    name: "the chat's background calls",
    method: "GET",
    path: (c) => `/sessions/${c.id}/background`,
    idle: true,
    schema: BackgroundCalls,
    pick: (r) => r,
  },
  {
    name: "cancel the chat's background calls",
    method: "POST",
    path: (c) => `/sessions/${c.id}/background/cancel`,
    schema: CancelBackgroundReply,
    pick: (r) => r,
  },
  // A named call that isn't open is skipped, not refused: it may have ended since the first press listed it.
  {
    name: "cancel a background call the chat doesn't have open",
    method: "POST",
    path: (c) => `/sessions/${c.id}/background/cancel`,
    body: () => ({ handles: ["01JF3Q8Z5V7W2X4Y6Z8A0B1C2D/reply/1/0"] }),
    schema: CancelBackgroundReply,
    pick: (r) => r,
  },
  {
    name: "cancel the chat's background calls with a bad body",
    method: "POST",
    path: (c) => `/sessions/${c.id}/background/cancel`,
    body: () => ({ handles: [] }),
    message: true,
    refused: { status: 422, error: "invalid_body" },
  },
  // The body is checked before the session is looked up.
  {
    name: "cancel with a bad body the background calls of a session neither office has",
    method: "POST",
    path: () => `/sessions/${NO_SESSION}/background/cancel`,
    body: () => ({ handles: [] }),
    refused: { status: 422, error: "invalid_body" },
  },
  { name: "the background calls of a session neither office has", method: "GET", path: () => `/sessions/${NO_SESSION}/background` },
  {
    name: "cancel the background calls of a session neither office has",
    method: "POST",
    path: () => `/sessions/${NO_SESSION}/background/cancel`,
  },
  {
    name: "keys to an instrument neither office has",
    method: "POST",
    path: (c) => `/sessions/${c.id}/instruments/${NO_INSTRUMENT}/keys`,
    body: () => ({ data: "ls\r" }),
  },
  {
    name: "open questions",
    method: "GET",
    path: (c) => `/questions?session=${c.id}&status=open`,
    schema: Question.array(),
  },
  {
    name: "read a profile",
    method: "GET",
    path: () => "/profiles/minh",
    schema: Profile,
    keep: (p, c) => (c.version = p.version),
  },
  {
    name: "write a profile",
    method: "PUT",
    path: () => "/profiles/minh",
    body: (c) => ({ text: "# Minh\n\nTests first.\n", base_version: c.version }),
    schema: Profile,
  },
  {
    name: "write a profile on a stale version",
    method: "PUT",
    path: () => "/profiles/minh",
    body: (c) => ({ text: "# Minh\n\nStale.\n", base_version: c.version }),
  },
  { name: "preview a hire", method: "POST", path: () => "/people", body: () => ({ ...lan, confirm: false }), schema: HireResponse },
  { name: "confirm a hire", method: "POST", path: () => "/people", body: () => ({ ...lan, confirm: true }), schema: HireResponse },
  {
    name: "preview a hire of a taken handle",
    method: "POST",
    path: () => "/people",
    body: () => ({ ...lan, confirm: false }),
    schema: HireResponse,
    pick: (r) => r.issues.map((i: { code: string; severity: string }) => [i.code, i.severity]),
  },
  {
    name: "preview a hire whose handle reads as a person's",
    method: "POST",
    path: () => "/people",
    body: () => ({ name: "Rninh Tran", handle: "rninh", title: "QA", manager: "ngocbh", confirm: false }),
    schema: HireResponse,
    pick: (r) => r.issues.map((i: { path: string; code: string; message: string }) => [i.path, i.code, i.message]),
  },
  { name: "connections", method: "GET", path: () => "/connections", schema: ConnectionList },
  { name: "the models of the office connection", method: "GET", path: () => "/connections/office/models", schema: ModelList },
  {
    name: "queue a message to an idle chat",
    method: "POST",
    path: (c) => `/sessions/${c.id}/queue`,
    body: () => ({ text: PROMPT }),
    idle: true,
    schema: Ack,
  },
  { name: "dismiss a chat's result", method: "POST", path: (c) => `/sessions/${c.id}/result/dismiss`, idle: true },
  { name: "dismiss the result of a session neither office has", method: "POST", path: () => `/sessions/${NO_SESSION}/result/dismiss` },
  { name: "read a run neither office has", method: "GET", path: () => `/runs/${NO_RUN}` },
  { name: "the nodes of a run neither office has", method: "GET", path: () => `/runs/${NO_RUN}/nodes` },
  { name: "a node view of a run neither office has", method: "GET", path: () => `/runs/${NO_RUN}/nodes/1/view` },
  { name: "the model calls of a run neither office has", method: "GET", path: () => `/runs/${NO_RUN}/calls?node=work` },
  { name: "end a chat", method: "POST", path: (c) => `/sessions/${c.id}/end`, idle: true, schema: Ack },
  { name: "no such route", method: "GET", path: () => "/no/such/route" },
  { name: "a wrong method", method: "DELETE", path: () => "/people" },
  // Last, as Ann: once a human has a device, a request needs a token. Her device goes again at the end.
  {
    name: "give a person off minh's chain a device",
    method: "POST",
    path: () => "/people/ann/devices",
    body: () => ({ name: "pc", token_sha256: createHash("sha256").update(ANN_TOKEN).digest("hex") }),
    schema: Person,
    setup: () => {
      // A person joins as the company repo lists them: the real office reads people/ at HEAD.
      const company = path.join(real.home, "company")
      fs.mkdirSync(path.join(company, "people", "ann"), { recursive: true })
      const yaml = Object.entries(ANN).map(([key, value]) => `${key}: ${value}`).join("\n")
      fs.writeFileSync(path.join(company, "people", "ann", "person.yaml"), `${yaml}\n`)
      const git = (...argv: string[]) =>
        execFileSync("git", ["-c", "user.name=Contract", "-c", "user.email=contract@example.invalid", ...argv], {
          cwd: company,
          env: real.env,
          stdio: "pipe",
        })
      git("add", "-A")
      git("commit", "-qm", "Ann joins")
      fake.state.people.push({ ...ANN })
    },
  },
  {
    name: "the SOPs of an employee, as a person off its chain",
    method: "GET",
    path: () => "/people/minh/sops",
    token: ANN_TOKEN,
    message: true,
    refused: { status: 403, error: "not_allowed" },
  },
  {
    name: "start an SOP of an employee from the home screen, as a person off its chain",
    method: "POST",
    path: () => "/people/minh/sops",
    body: (c) => ({ sop: "nope", inputs: {}, cwd: c.cwd }),
    token: ANN_TOKEN,
    message: true,
    refused: { status: 403, error: "not_allowed" },
  },
  {
    name: "the chat's background calls, as a person off minh's chain",
    method: "GET",
    path: (c) => `/sessions/${c.id}/background`,
    token: ANN_TOKEN,
    message: true,
    refused: { status: 403, error: "not_your_chat" },
  },
  {
    name: "cancel the chat's background calls, as a person off minh's chain",
    method: "POST",
    path: (c) => `/sessions/${c.id}/background/cancel`,
    token: ANN_TOKEN,
    message: true,
    refused: { status: 403, error: "not_your_chat" },
  },
  // Ann still chats with minh, but in her own chat neither reads the forms of his SOPs nor starts one.
  {
    name: "a person off minh's chain starts a chat with him",
    method: "POST",
    path: () => "/sessions",
    body: (c) => ({ person: "minh", cwd: c.cwd }),
    token: ANN_TOKEN,
    schema: Session,
    keep: (s, c) => (c.id = s.id),
    pick: (s) => [s.status, s.opened_by],
  },
  {
    name: "the SOPs a chat starts, as its opener off its employee's chain",
    method: "GET",
    path: (c) => `/sessions/${c.id}/sops`,
    idle: true,
    token: ANN_TOKEN,
    message: true,
    refused: { status: 403, error: "not_allowed" },
  },
  {
    name: "start an SOP from a chat, as its opener off its employee's chain",
    method: "POST",
    path: (c) => `/sessions/${c.id}/sops`,
    body: () => ({ sop: "nope", inputs: {} }),
    idle: true,
    token: ANN_TOKEN,
    message: true,
    refused: { status: 403, error: "not_allowed" },
  },
  {
    name: "remove an agent rule from a chat, as its opener off its employee's chain",
    method: "POST",
    path: (c) => `/sessions/${c.id}/rules/remove`,
    body: () => ({ effect: "deny", kind: "command", pattern: "rm *", source: "agent" }),
    idle: true,
    token: ANN_TOKEN,
    message: true,
    refused: { status: 403, error: "forbidden" },
  },
  { name: "end a chat, as its opener", method: "POST", path: (c) => `/sessions/${c.id}/end`, idle: true, token: ANN_TOKEN, schema: Ack },
  { name: "the person removes the device", method: "DELETE", path: () => "/people/ann/devices/pc", token: ANN_TOKEN, schema: Person },
]

/** Waits until the chat `ctx.id` on the office on `socket` is idle, asking as device `token`'s person when given; fails
 *  after 20 s. */
async function idle(socket: string, ctx: Ctx, token?: string) {
  const deadline = performance.now() + 20_000
  for (;;) {
    const headers: Record<string, string> = token === undefined ? {} : { authorization: `Bearer ${token}` }
    const res = await officeFetch({ socket }, `/sessions/${ctx.id}`, { headers })
    const { status } = await res.json()
    if (status === "idle") return
    if (performance.now() >= deadline) throw new Error(`chat ${ctx.id} is ${status}, not idle, after 20 s`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** Sends `step` to the office on `socket` and reduces its answer to what is compared. */
async function send(socket: string, step: Step, ctx: Ctx): Promise<Answer> {
  if (step.idle) await idle(socket, ctx, step.token)
  const body = step.body?.(ctx)
  const headers: Record<string, string> = {
    ...(body !== undefined && { "content-type": "application/json" }),
    ...(step.token !== undefined && { authorization: `Bearer ${step.token}` }),
  }
  const res = await officeFetch({ socket }, step.path(ctx), {
    method: step.method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : undefined
  if (!res.ok) return { status: res.status, error: json?.error, ...(step.message && { message: json?.message }) }
  step.keep?.(json, ctx)
  const answer: Answer = { status: res.status }
  if (step.schema) {
    const parsed = step.schema.safeParse(json)
    if (!parsed.success) answer.invalid = parsed.error?.message
  }
  const first = Array.isArray(json) ? json[0] : json
  if (first && typeof first === "object") answer.keys = Object.keys(first).sort()
  if (step.pick) answer.picked = step.pick(json)
  return answer
}

let fake: FakeOffice
let real: TestOffice
const fakeCtx: Ctx = { cwd: "/tmp/proj", id: "", version: "" }
let realCtx: Ctx

beforeAll(async () => {
  fake = createFakeOffice()
  // The fake's reply, as its tests drive one: the assistant message, then the reply ends.
  fake.onPrompt((id) => {
    fake.state.messages[id]!.push({
      id: fake.nextId(),
      session_id: id,
      role: "assistant",
      author: null,
      parts: [{ id: fake.nextId(), type: "text", text: REPLY }],
      created_at: new Date().toISOString(),
    })
    fake.replyEnded(id)
  })
  real = await startOffice()
  real.llm.script({ match: PROMPT, content: REPLY })
  realCtx = { cwd: path.join(real.root, "proj"), id: "", version: "" }
  fs.mkdirSync(realCtx.cwd)
}, 60_000)
afterAll(async () => {
  fake?.stop()
  await real?.stop()
})

for (const step of STEPS) {
  test(`${step.name}: ${step.method} answers as the real office does`, async () => {
    step.setup?.()
    const want = await send(real.socket, step, realCtx)
    if (step.refused) expect({ status: want.status, error: want.error }).toEqual(step.refused)
    const got = await send(fake.socket, step, fakeCtx)
    // An empty list has no keys to compare; the other office's list is then checked by its schema only.
    if (!want.keys || !got.keys) {
      delete want.keys
      delete got.keys
    }
    expect({ step: step.name, ...got }).toEqual({ step: step.name, ...want })
  }, 30_000)
}
