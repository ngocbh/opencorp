// A fake office for the frame tests and the CLI's scripted cases: an in-memory office on a unix
// socket that speaks the office's HTTP routes and SSE framing. `bun run dev` and the tests that
// check office behaviour use the real office; `test/office/contract.test.ts` checks this fake
// against the real office.
import {
  APPROVAL_YES,
  Approval as ApprovalSchema,
  approvalSessionOption,
  Attachment as AttachmentSchema,
  CancelBackgroundRequest,
  Instrument as InstrumentSchema,
  InstrumentKeysRequest,
  InstrumentSizeRequest,
  MAX_ATTACHMENTS,
  Person as PersonSchema,
  RemoveRuleRequest,
  RuleList as RuleListSchema,
  Session as SessionSchema,
  SessionMode,
  validationMessage,
} from "@opencorp/protocol"
import type {
  Approval,
  Attachment,
  BackgroundCall,
  BrowserSession,
  Comment,
  Connection,
  ConnectionList,
  ConnectionLogin,
  Event,
  HireRequest,
  HireResponse,
  HqStatus,
  Instrument,
  LiveEvent,
  Message,
  ModelList,
  PairCode,
  PairCodeRequest,
  Person,
  Profile,
  ProfileProposal,
  RepoIssue,
  Question,
  RuleList,
  RunCallEntry,
  RunNode,
  RunNodeView,
  RunSummary,
  Session,
  SopForm,
  ThreadInboxes,
  WorkItem,
} from "@opencorp/protocol"
import { readAttachments } from "@opencorp/office/runtime/sessions/attachments"
import { shownAction } from "@opencorp/office/util/show"
import { createTwoFilesPatch } from "diff"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import type { TuiInput } from "../../src/app"
import { HANDLE, harnessesOf } from "../../src/routes/picker/people"
import { createTuiResolvedConfig } from "./tui-runtime"

/** Returns `run()` input (minus `args`) wired to `office`, or to a socket nothing listens on. */
export function createStub(office?: FakeOffice): Omit<TuiInput, "args"> {
  // Without a token the fake office takes requests as its CEO, as `/whoami` says.
  const person = office?.state.people.find((p) => p.kind === "human" && !p.manager)?.handle
  return {
    socket: office?.socket ?? "/tmp/act-none/o.sock",
    cwd: "/tmp/proj",
    config: createTuiResolvedConfig(),
    ...(person && { person }),
  }
}

/** Serves `fetch` on a new unix socket under /tmp (macOS caps socket paths at 104 bytes). */
export function serveUnix(fetch: (req: Request) => Response | Promise<Response>, socket?: string) {
  const dir = socket ? undefined : mkdtempSync("/tmp/act-")
  const at = socket ?? path.join(dir!, "o.sock")
  // Bun's types omit idleTimeout for unix sockets, but it still applies: without 0 an event
  // stream that is quiet for 10 s is closed.
  const server = Bun.serve({ unix: at, fetch, ...({ idleTimeout: 0 } as {}) })
  return {
    socket: at,
    stop: () => {
      server.stop(true)
      rmSync(dir ?? at, { recursive: true, force: true })
    },
  }
}

export type FakeState = {
  people: Person[]
  /** cwd → handles, most recent first. */
  folders: Record<string, string[]>
  sessions: Session[]
  messages: Record<string, Message[]>
  questions: Record<string, Question>
  profiles: Record<string, Profile>
  proposals: Record<string, ProfileProposal>
  workItems: Record<string, WorkItem>
  comments: Record<string, Comment[]>
  /** Hire previews by handle. */
  hires: Record<string, HireRequest>
  /** The office's model connections, in the order it lists them; `default` comes from `defaultConnection`. */
  connections: Connection[]
  defaultConnection: string
  /** What each connection's models route answers; a connection with none offers only its own model. */
  models: Record<string, ModelList>
  /** Who may add, remove or set the default connection. */
  managers: string[]
  /** Each chat's rules, with their sources, and the rules files that don't load, by session id; none when absent. */
  rules: Record<string, RuleList>
  /** Each chat's live instruments, oldest first, by session id; their output is kept beside them. */
  instruments: Record<string, Instrument[]>
  /** The company's CEO at HEAD as `/whoami` names them (null: none); the one human with no manager when unset. */
  headCeo?: string | null
  /** The SOPs each employee lists, by handle, each with its start's form; none when absent. */
  sops?: Record<string, SopForm[]>
}

/** A run the fake's run reader serves: its summary, its node attempts oldest first, each attempt's view by its start
 *  seq, and each agent node's model calls. */
export type FakeRun = {
  summary: RunSummary
  nodes: RunNode[]
  views: Record<number, RunNodeView>
  calls: Record<string, RunCallEntry[]>
}

const now = () => new Date().toISOString()

/** `person` as the office serves them: every field, defaults filled, and never a password hash. */
const served = (person: Person): Person => PersonSchema.parse({ ...person, password_hash: null })
/** `session` as the office serves it: every field, defaults filled. */
const servedSession = (session: Session): Session => SessionSchema.parse(session)
/** `message` as the office serves it: a message with no author has a null one, one not marked unread or queued is
 *  neither, and one that says no reason it wasn't sent was sent. */
const servedMessage = (message: Message): Message => ({
  author: null,
  instrument: null,
  unread: false,
  queued: false,
  not_sent: null,
  ...message,
})

/** Words a side chat refuses, in any case: only the office ends a side run. */
const SIDE_EXIT = new Set(["/end", "/exit", "/quit"])
/** The connection the office sets up at onboarding, which can't be removed. */
const OFFICE = "office"
/** The providers composer has a default model for; any other needs one named. */
const DEFAULT_MODELS = new Set(["openai", "anthropic"])
/** Statuses with a live run, which take interrupt and end. */
const LIVE: Session["status"][] = ["starting", "queued", "idle", "busy", "waiting", "ending"]

/** An SOP thread's inboxes unless a test sets others: a message inbox alone, as `chat.yaml`'s. */
const MESSAGE_INBOX: ThreadInboxes = {
  message: "messages",
  inboxes: [{ name: "messages", takes: "text", items: null }],
}

/** A git blob id for `text`, so fake profile versions look like the office's. */
export function blobId(text: string) {
  const body = Buffer.from(text)
  return new Bun.CryptoHasher("sha1").update(`blob ${body.length}\0`).update(body).digest("hex")
}

/** Ids that sort like ULIDs: a 26-character, zero-padded counter. */
function counter() {
  let n = 0
  return () => String(++n).padStart(26, "0")
}

/**
 * A seeded office: @minh (agent, worked in /tmp/proj), @ngocbh (human, who manages connections),
 * one idle main session, and two Azure connections.
 */
export function seed(nextId = counter()): FakeState {
  const at = now()
  const people: Person[] = [
    { handle: "minh", name: "Minh", kind: "agent", title: "Software engineer", manager: "ngocbh" },
    { handle: "ngocbh", name: "Ngoc Bui", kind: "human", title: "CEO", manager: null },
  ]
  const session: Session = {
    id: nextId(),
    person: "minh",
    harness: "yian",
    office: "laptop",
    cwd: "/tmp/proj",
    repo_commit: blobId("company"),
    status: "idle",
    kind: "main",
    cost: 0,
    cost_cap_usd: null,
    created_at: at,
    updated_at: at,
  }
  const profile = "# Minh\n\nWrites small, tested changes.\n"
  return {
    people,
    folders: { "/tmp/proj": ["minh"] },
    sessions: [session],
    messages: { [session.id]: [] },
    questions: {},
    profiles: { minh: { person: "minh", text: profile, version: blobId(profile), over_budget: false } },
    proposals: {},
    workItems: {},
    comments: {},
    hires: {},
    connections: [
      { name: OFFICE, provider: "azure", method: "api_key", model: "gpt-4o" },
      { name: "azure-2", provider: "azure", method: "api_key", model: "gpt-4o-mini" },
    ],
    defaultConnection: OFFICE,
    models: {
      [OFFICE]: { connection: OFFICE, models: [{ id: "gpt-4.1" }, { id: "gpt-4o" }], listed: true, error: null },
      "azure-2": { connection: "azure-2", models: [{ id: "gpt-4o-mini" }, { id: "o3-mini" }], listed: true, error: null },
    },
    managers: ["ngocbh"],
    rules: {},
    instruments: {},
  }
}

/** `actor` is who the request acts as and `device` the device it came from, as the office's `/whoami` says. */
type Ctx = {
  params: Record<string, string>
  query: URLSearchParams
  body: any
  path: string
  actor: string
  device: string | null
}
type Handler = (ctx: Ctx) => Response | Promise<Response>
type Stream = { ctl: ReadableStreamDefaultController<Uint8Array>; session?: string }

/** Thrown by a handler to answer with an `ApiError` body. */
class Fail {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly message: string,
  ) {}
}

export type FakeOffice = ReturnType<typeof createFakeOffice>

/** An in-memory office on a unix socket, speaking the office's HTTP routes and SSE framing. */
export function createFakeOffice(
  opts: {
    seed?: FakeState
    socket?: string
    notImplemented?: Iterable<string>
    /** Route keys an older office doesn't have: it answers them `404 no_route`. */
    missing?: Iterable<string>
    /** The company's `profile_max_chars`; a longer profile is `over_budget`. */
    profileMaxChars?: number
    /**
     * HQ's TCP listener: off by default; on, it listens unless `listening` is false (`error` says why not). The web
     * app is built unless `app` is false; `socketError` is why hq.sock isn't listening; `warnings` are GET /hq's.
     */
    hq?: {
      tcp?: boolean
      listening?: boolean
      port?: number
      error?: string
      app?: boolean
      socketError?: string
      warnings?: string[]
    }
  } = {},
) {
  const nextId = counter()
  const profileMaxChars = opts.profileMaxChars ?? 32000
  const state = opts.seed ?? seed(nextId)
  const notImplemented = new Set(opts.notImplemented ?? [])
  const broken = new Set<string>()
  const missing = new Set(opts.missing ?? [])
  const staleOnAnswer = new Set<string>()
  const answerRefusals = new Map<string, { status: number; error: string; message: string }>()
  const requests: { method: string; path: string; raw: string; body: unknown; at: number; authorization?: string }[] = []
  // Humans' passwords by handle, kept as given: the office keeps only a hash, and never serves it.
  const passwords = new Map<string, string>()
  const holds = new Map<string, Promise<void>>()
  const replyHolds = new Map<string, Promise<void>>()
  const refusals: { error: string; message: string }[] = []
  const loginFailures: string[] = []
  const loginCodeReads: number[] = []
  // Subscription sign-ins by id, with who started each, how often it was read, the read that brings its code, and
  // why it will fail, if it will.
  const logins = new Map<
    string,
    { login: ConnectionLogin; by: string; polls: number; codeAt: number; failure?: string }
  >()
  const CODE = { url: "https://auth.openai.com/codex/device", user_code: "ABCD-EFGH" }
  // Called for a prompt that starts a chat's reply.
  const prompts: ((sessionId: string, req: { text: string }) => void)[] = []
  const interrupts: ((sessionId: string) => void)[] = []
  // Messages sent while a session is neither idle nor busy, or while its reply is being stopped, by session; the
  // next reply takes them.
  const queued = new Map<string, string[]>()
  // How the next moves of a message fail after it was taken back: `back` where it was, or `lost`, its text returned.
  const moveFailures: ("back" | "lost")[] = []
  // The images the office keeps, as base64 by their path in the run; a file part whose path has none is gone.
  const media: Record<string, string> = {}
  // Image paths whose read fails with a 500, though the file is still kept.
  const unreadable = new Set<string>()
  // The messages taken back, by session: their senders still read their images.
  const withdrawn = new Map<string, Message[]>()
  // Sessions whose reply was interrupted and hasn't ended yet.
  const interrupted = new Set<string>()
  // The runs the run reader serves, by id, and the SOP threads' inboxes, by id, where not a message inbox alone.
  const runs = new Map<string, FakeRun>()
  const inboxes = new Map<string, ThreadInboxes>()
  // The background calls each session's run has open, by session id; a session missing here has none.
  const background = new Map<string, BackgroundCall[]>()
  const streams = new Set<Stream>()
  const encoder = new TextEncoder()

  const fail = (status: number, error: string, message: string) => new Fail(status, error, message)
  const refused = () => fail(422, "refused", "use /back to return to the question")
  const need = <T>(value: T | undefined, what: string): T => {
    if (value === undefined) throw fail(404, "not_found", `no ${what}`)
    return value
  }
  const check = (ok: unknown, message: string) => {
    if (!ok) throw fail(422, "invalid_body", message)
  }
  const str = (v: unknown) => typeof v === "string" && v.length > 0
  /** The message id a page's cursor names in session `session`, as the office reads it; 400 `bad_cursor` otherwise. */
  const cursorId = (raw: string, session: string) => {
    const bad = () => fail(400, "bad_cursor", "before isn't a cursor a page of this session's messages gave")
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw bad()
    let value: { session?: unknown; id?: unknown } | null
    try {
      value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))
    } catch {
      throw bad()
    }
    if (typeof value?.session !== "string" || typeof value.id !== "string" || value.id === "") throw bad()
    if (value.session !== session) throw fail(400, "bad_cursor", "before is a cursor of another session's messages")
    return value.id
  }
  const human = () => state.people.find((p) => p.kind === "human")?.handle ?? "ngocbh"
  const ceo = () => state.people.find((p) => p.kind === "human" && !p.manager)?.handle ?? human()
  /** The CEO at HEAD, with the CEO's say over every chat and thread, as `/whoami` names them. */
  const headCeo = () => (state.headCeo === undefined ? ceo() : state.headCeo)

  /**
   * Who a request with `header` acts as, as the office decides: a token must be one a human lists;
   * no token acts as the CEO until some human has a device.
   */
  function authenticate(header: string | null): { actor: string; device: string | null } {
    const humans = state.people.filter((p) => p.kind === "human")
    if (header === null) {
      if (humans.some((p) => p.devices?.length))
        throw fail(401, "unauthenticated", "this office needs a device token; run `opencorp login`")
      return { actor: ceo(), device: null }
    }
    const token = /^bearer +(act_[A-Za-z0-9_-]{43})$/i.exec(header)?.[1]
    if (!token) throw fail(401, "bad_token", "the Authorization header isn't `Bearer <device token>`")
    const hash = createHash("sha256").update(token).digest("hex")
    for (const p of humans)
      for (const d of p.devices ?? []) if (d.token_sha256 === hash) return { actor: p.handle, device: d.name }
    throw fail(401, "bad_token", "the office doesn't know this device; run `opencorp login`")
  }

  /** The human `handle`, if `actor` may change their `what`: themselves, or the CEO. */
  function deviceOwner(handle: string, actor: string, what = "devices") {
    const person = need(
      state.people.find((p) => p.handle === handle),
      `person @${handle}`,
    )
    if (person.kind !== "human") throw fail(422, "not_a_human", `the person is an agent; agents have no ${what}`)
    if (actor !== handle && actor !== ceo())
      throw fail(403, "forbidden", `only @${handle} or the CEO can change @${handle}'s ${what}`)
    return person
  }

  function addDevice(handle: string, body: any, actor: string) {
    check(
      typeof body?.name === "string" && /^[a-z0-9][a-z0-9._-]{0,62}$/.test(body.name),
      "name must be a device name",
    )
    check(typeof body.token_sha256 === "string" && /^[0-9a-f]{64}$/.test(body.token_sha256), "token_sha256 must be a sha256")
    check(Object.keys(body).length === 2, "only name and token_sha256 are allowed")
    const person = deviceOwner(handle, actor)
    const same = person.devices?.find((d) => d.name === body.name)
    if (same?.token_sha256 === body.token_sha256) return person
    if (same) throw fail(409, "device_exists", `@${handle} already has a device named ${body.name}`)
    if (state.people.some((p) => p.devices?.some((d) => d.token_sha256 === body.token_sha256)))
      throw fail(409, "token_in_use", "another device already lists this token")
    person.devices = [...(person.devices ?? []), { name: body.name, token_sha256: body.token_sha256 }]
    return person
  }

  function login(body: any) {
    check(str(body?.handle) && str(body.password), "handle and password are required")
    const person = state.people.find((p) => p.handle === body.handle && p.kind === "human")
    if (person && !passwords.has(person.handle))
      throw fail(409, "no_password", `@${person.handle} has no password; set one with \`opencorp password\``)
    if (!person || passwords.get(person.handle) !== body.password)
      throw fail(401, "bad_login", "wrong handle or password")
    return addDevice(body.handle, { name: body.device, token_sha256: body.token_sha256 }, body.handle)
  }

  function setPassword(handle: string, body: any, actor: string) {
    check(typeof body?.password === "string" && body.password.length >= 12, "use at least 12 characters")
    deviceOwner(handle, actor, "password")
    passwords.set(handle, body.password)
    return state.people.find((p) => p.handle === handle)!
  }

  function removeDevice(handle: string, name: string, actor: string) {
    const person = deviceOwner(handle, actor)
    need(
      person.devices?.find((d) => d.name === name),
      `device ${name} for @${handle}`,
    )
    person.devices = person.devices!.filter((d) => d.name !== name)
    // An empty list drops the field, as the office writes person.yaml.
    if (!person.devices.length) delete person.devices
    return person
  }

  function write(text: string, filter?: (s: Stream) => boolean) {
    for (const s of streams) {
      if (filter && !filter(s)) continue
      try {
        s.ctl.enqueue(encoder.encode(text))
      } catch {
        streams.delete(s)
      }
    }
  }
  function closeAll() {
    for (const s of streams) {
      try {
        s.ctl.close()
      } catch {}
    }
    streams.clear()
  }

  /** Publishes a metadata event, as the office's outbox would. */
  function emit(e: Event) {
    const wants = (s: Stream) => !s.session || e.subject_id === s.session || e.data.session_id === s.session
    write(`event: meta\nid: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`, wants)
  }
  /** Publishes a live transcript event. */
  function live(e: LiveEvent) {
    write(`event: live\ndata: ${JSON.stringify(e)}\n\n`, (s) => !s.session || s.session === e.session_id)
  }
  const publish = (type: Event["type"], subject: string, data: object) =>
    emit({ id: nextId(), type, at: now(), subject_id: subject, data: structuredClone(data) as Event["data"] })

  const session = (id: string) =>
    need(
      state.sessions.find((s) => s.id === id),
      `session ${id}`,
    )
  function upsertSession(s: Session, type: "session.created" | "session.updated" = "session.updated") {
    const i = state.sessions.findIndex((x) => x.id === s.id)
    if (i >= 0) state.sessions[i] = s
    else state.sessions.unshift(s)
    state.messages[s.id] ??= []
    publish(type, s.id, s)
    return s
  }
  function setStatus(id: string, status: Session["status"]) {
    return upsertSession({ ...session(id), status, updated_at: now() })
  }
  /** Creates a session, as `POST /sessions` would. */
  function newSession(fields: Partial<Session> & Pick<Session, "person" | "cwd">): Session {
    const at = now()
    const s = upsertSession(
      {
        id: nextId(),
        harness: "yian",
        office: "laptop",
        repo_commit: blobId("company"),
        status: "idle",
        kind: "main",
        cost: 0,
        cost_cap_usd: null,
        created_at: at,
        updated_at: at,
        ...fields,
      },
      "session.created",
    )
    return s
  }
  /** Adds a user message from `author` (the first human by default), as the office names every sender. */
  function userMessage(
    sessionId: string,
    text: string,
    author?: string,
    waits: Pick<Message, "unread" | "queued"> = {},
    images: readonly Attachment[] = [],
  ) {
    const files = images.map((image) => ({
      id: nextId(),
      type: "file" as const,
      path: image.name ?? "image",
      mime: image.mime,
      name: image.name ?? null,
      size: Buffer.from(image.data, "base64").length,
      missing: false,
    }))
    const msg: Message = {
      id: nextId(),
      session_id: sessionId,
      role: "user",
      author: author ?? human(),
      parts: text === "" && files.length > 0 ? files : [{ id: nextId(), type: "text", text }, ...files],
      created_at: now(),
      ...waits,
    }
    state.messages[sessionId] = [...(state.messages[sessionId] ?? []), msg]
    live({ type: "message.updated", session_id: sessionId, data: structuredClone(msg) as unknown as LiveEvent["data"] })
    return msg
  }
  /** A session with a live run, else the office's `409 not_live`. */
  function liveSession(id: string) {
    const s = session(id)
    if (!LIVE.includes(s.status)) throw fail(409, "not_live", `session ${id} has no live run`)
    return s
  }
  /** As the office: a session's people, its opener (a thread's person) and the CEO at HEAD. */
  function peopleOf(s: Session): string[] {
    return [...new Set([s.opened_by, headCeo()].filter((who): who is string => !!who))]
  }
  /** `@a or @b`, as the office's refusals name them. */
  const named = (people: string[]) => `only ${people.map((p) => `@${p}`).join(" or ")}`
  /** As the office, before anything else: only a session's people may `what` (end, press Esc on) it, or a Codex or
   *  Claude Code session of it: else `403 not_your_chat` for a chat, `403 forbidden` for a thread, whose act is Stop. */
  function mayAct(id: string, actor: string, what: string) {
    const stored = session(id)
    const target = (stored.instrument_of && state.sessions.find((s) => s.id === stored.instrument_of)) || stored
    const people = peopleOf(target)
    if (people.includes(actor)) return
    if (target.kind === "sop" || target.kind === "ask") throw fail(403, "forbidden", `${named(people)} may stop this thread`)
    throw fail(403, "not_your_chat", `${named(people)} may ${what} this chat`)
  }
  /** Adds a side chat's user message to its question's discussion. */
  function discuss(side: Session, text: string) {
    const q = side.question_id ? state.questions[side.question_id] : undefined
    if (!q) return
    updateQuestion({ ...q, discussion: [...(q.discussion ?? []), { role: "user", text }], updated_at: now() })
  }
  /**
   * The office's prompt: to a waiting session with an open `ask_question` addressed to the sender it answers that
   * question (anyone else's text is a message); to an idle
   * session it starts a reply; while a reply runs (busy) it is a steer (written to the transcript, no new reply);
   * otherwise, or while an interrupted reply ends, it is queued for the next reply.
   */
  function turn(id: string, body: any, actor?: string) {
    const text = body?.text ?? null
    const inbox = body?.inbox ?? null
    check(text === null || str(text), "text must be a non-empty string")
    check(inbox === null || str(inbox), "inbox must be a non-empty string")
    const attachments = attachmentsOf(body)
    check(
      text !== null || inbox !== null || attachments.length > 0,
      "text is required, unless images are sent or a value goes to the inbox named",
    )
    const s = liveSession(id)
    if (s.status === "ending") throw fail(409, "ending", `session ${id} is ending`)
    if (attachments.length > 0 && s.harness === "yian") throw imageRefusal(s, text)
    if (s.kind === "sop" || s.kind === "ask") return threadSend(s, body, actor)
    if (text === null && attachments.length === 0) throw fail(422, "not_supported", "a chat takes text, not values")
    if (inbox !== null) throw fail(422, "not_supported", "a chat takes messages only in its own inbox")
    if (s.harness !== "yian" && attachments.length > 0) {
      userMessage(id, text ?? "", actor, {}, attachments)
      if (s.status !== "busy") setStatus(id, "busy")
      return Response.json({ ok: true })
    }
    if (s.harness === "codex") {
      // Codex takes every message as a turn, or as a steer of the running one; the sender is its author.
      userMessage(id, body.text, actor)
      if (s.status !== "busy") setStatus(id, "busy")
      return Response.json({ ok: true })
    }
    if (s.kind === "side" && SIDE_EXIT.has(body.text.trim().toLowerCase())) throw refused()
    const typer = actor ?? human()
    const asked = Object.values(state.questions)
      .filter((q) => q.session_id === id && q.status === "open" && q.source === "ask_question" && q.addressee === typer)
      .toSorted((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))[0]
    if (s.status === "waiting" && asked) {
      close(asked.id, { answer: body.text, answer_kind: "text", answered_by: typer })
      return Response.json({ ok: true })
    }
    userMessage(id, body.text, actor)
    if (s.kind === "side") discuss(s, body.text)
    if (s.status === "idle") startReply(id, body.text)
    else if (s.status !== "busy" || interrupted.has(id)) queued.set(id, [...(queued.get(id) ?? []), body.text])
    return Response.json({ ok: true })
  }
  /** The request's images, checked as the office checks them before it resizes any (`readAttachments`), with its
   *  status and words. */
  function attachmentsOf(body: any): Attachment[] {
    const list = body?.attachments ?? []
    check(Array.isArray(list) && list.length <= MAX_ATTACHMENTS, `attachments: at most ${MAX_ATTACHMENTS} images`)
    check(list.every((a: unknown) => AttachmentSchema.safeParse(a).success), "attachments: isn't a list of images")
    try {
      readAttachments(list)
    } catch (error: any) {
      throw fail(error.status, error.code, error.message)
    }
    return list
  }
  /** As the office, why a message with images to chat `s` is refused: a side chat, an SOP or ask thread and the exit
   *  command take none, and no model of the fake's reads them. */
  function imageRefusal(s: Session, text: string | null) {
    const refused = (why: string) => fail(422, "not_supported", why)
    if (s.kind === "side") return refused("a side chat takes no images")
    if (s.kind === "sop" || s.kind === "ask") {
      return refused(`an ${s.kind === "ask" ? "ask" : "SOP"} thread takes no images`)
    }
    if (text === "/exit") return refused("the exit command takes no images")
    const connection = state.connections.find((c) => c.name === (s.connection ?? state.defaultConnection))
    return refused(`\`${s.model ?? connection?.model ?? s.connection}\` can't read images`)
  }
  /** As the office: the session whose background calls a request reads or cancels, once its people's check passed:
   *  `409 not_live` without a live run, `422 not_supported` for a Codex or Claude Code session. */
  function backgroundOf(id: string) {
    const s = session(id)
    if (s.harness !== "yian")
      throw fail(422, "not_supported", "a Codex or Claude Code session runs its own turns, with no background calls")
    return liveSession(id)
  }
  /** As the office: a switch to `target` on another connection refused while `person`'s background calls `open` run. */
  function backgroundOpen(person: string, target: string, open: readonly BackgroundCall[]) {
    const labels = open.map((call) => call.label).join(", ")
    const one = open.length === 1
    const calls = one ? "background call" : `${open.length} background calls`
    const [they, end] = one ? ["it", "ends"] : ["they", "end"]
    return fail(
      409,
      "background_open",
      `Switching to ${target} needs a fresh run, which would end @${person}'s ${calls} (${labels}). Switch once ${they} ` +
        `${end}, or cancel ${one ? "it" : "them"} first (ctrl+x ctrl+k) and then switch.`,
    )
  }
  /** SOP thread `s`'s inboxes, as its flow declares them: a message inbox alone unless a test set others. */
  const inboxesOf = (s: Session): ThreadInboxes => inboxes.get(s.id) ?? MESSAGE_INBOX
  /**
   * As the office, a thread's message or value: text goes to the inbox named, else to its message inbox, which must
   * take text, and the flow reads it in its own time (it answers no question); a value goes to a typed inbox, from the
   * thread's person alone, and must fit the inbox's items. An ask thread has no inbox.
   */
  function threadSend(s: Session, body: any, actor?: string) {
    const text = body.text ?? null
    if (text === null && s.kind === "sop") {
      const person = s.opened_by ?? headCeo()
      if (actor !== undefined && actor !== person)
        throw fail(403, "forbidden", `only @${person} may send values to this thread`)
    }
    const shape = s.kind === "sop" ? inboxesOf(s) : { message: null, inboxes: [] }
    const name = body.inbox ?? shape.message
    const inbox = shape.inboxes.find((i) => i.name === name)
    if (!inbox) {
      const what = name === null ? "no message inbox" : `no inbox ${name}`
      throw fail(409, "no_inbox", `this thread's flow has ${what}`)
    }
    if ((text !== null) !== (inbox.takes === "text")) throw fail(422, "refused", "the run refused it (invalid_value)")
    if (text === null && misfit(inbox.items ?? {}, body.value ?? null) !== null)
      throw fail(422, "refused", "the run refused it (invalid_value)")
    if (s.status === "queued") throw fail(409, "queued", "this thread waits for a slot to run in")
    return Response.json({ ok: true })
  }
  /** Why `value` doesn't fit JSON Schema `schema`, its refs into `defs`, loosely as Yian says it; null when it fits. */
  function misfit(
    schema: Record<string, any>,
    value: unknown,
    defs: Record<string, any> = schema.$defs ?? {},
    at = "value",
  ): string | null {
    const ref = typeof schema.$ref === "string" ? defs[schema.$ref.slice("#/$defs/".length)] : undefined
    const own = ref ? { ...ref, ...schema } : schema
    if (Array.isArray(own.anyOf))
      return own.anyOf.some((o: any) => misfit(o, value, defs, at) === null) ? null : `${at}: fits none of its types`
    if (Array.isArray(own.enum) && !own.enum.includes(value)) return `${at}: must be one of ${own.enum.join(", ")}`
    const record = typeof value === "object" && value !== null && !Array.isArray(value)
    const fits: Record<string, boolean> = {
      string: typeof value === "string",
      integer: Number.isInteger(value),
      number: typeof value === "number",
      boolean: typeof value === "boolean",
      null: value === null,
      array: Array.isArray(value),
      object: record,
    }
    if (typeof own.type === "string" && fits[own.type] === false) return `${at}: must be of type ${own.type}`
    if (typeof own.minimum === "number" && typeof value === "number" && value < own.minimum)
      return `${at}: must be at least ${own.minimum}`
    if (Array.isArray(value) && own.items) {
      for (const item of value) if (misfit(own.items, item, defs, at) !== null) return misfit(own.items, item, defs, at)
    }
    if (record) {
      const fields = value as Record<string, unknown>
      for (const name of own.required ?? []) if (!Object.hasOwn(fields, name)) return `${name}: is required`
      for (const [name, inner] of Object.entries(fields)) {
        const why = own.properties?.[name] ? misfit(own.properties[name], inner, defs, name) : null
        if (why !== null) return why
      }
    }
    return null
  }
  /** The SOPs employee `handle` lists, each with its start's form. */
  const sopsOf = (handle: string) => state.sops?.[handle] ?? []
  /**
   * As the office, a start of SOP `body.sop` of employee `handle` with `body.inputs`, by `actor`: refused 422
   * `unknown_sop` for one they don't list and `invalid_inputs` for inputs its form doesn't take. The new thread is
   * stored queued, named `<sop> r<n>` (n counts the employee's threads of the SOP), its person the one who started it.
   */
  function startThread(handle: string, body: any, actor: string, fields: Partial<Session> & Pick<Session, "cwd">) {
    const form = sopsOf(handle).find((f) => f.name === body.sop)
    if (!form) throw fail(422, "unknown_sop", `@${handle} lists no SOP ${JSON.stringify(body.sop)}`)
    const inputs = (body.inputs ?? {}) as Record<string, unknown>
    const takes = (form.inputs.properties ?? {}) as Record<string, unknown>
    const unknown = Object.keys(inputs).find((name) => !Object.hasOwn(takes, name))
    if (unknown !== undefined)
      throw fail(422, "invalid_inputs", `the SOP ${form.name} takes no input ${JSON.stringify(unknown)}`)
    const why = misfit(form.inputs, inputs)
    if (why !== null) throw fail(422, "invalid_inputs", `the SOP ${form.name}'s inputs don't fit: ${why}`)
    const same = (x: Session) => x.kind === "sop" && x.person === handle && x.sop?.name === form.name
    const n = state.sessions.filter(same).length + 1
    return newSession({
      person: handle,
      kind: "sop",
      status: "queued",
      name: `${form.name} r${n}`,
      sop: { name: form.name, inputs },
      opened_by: actor,
      ...fields,
    })
  }
  /** As the office, chat or thread `id` that `actor` would start an SOP thread from by typing there: refused 409
   *  `not_live` while it has no run or once it ended, as its people's act (`not_your_chat`, `forbidden`), and as a start
   *  of its employee's SOPs by someone neither the CEO nor up its chain (`not_allowed`, `employee`). */
  function starter(id: string, actor: string) {
    const s = session(id)
    if (!s.run_ids?.length) throw fail(409, "not_live", `session ${s.id} has no run to start from yet`)
    const people = peopleOf(s)
    if (!people.includes(actor)) {
      if (s.kind === "sop" || s.kind === "ask")
        throw fail(403, "forbidden", `${named(people)} may start SOP threads from this thread`)
      throw fail(403, "not_your_chat", `${named(people)} may start SOP threads from this chat`)
    }
    if (s.harness !== "yian" || (s.kind !== "main" && s.kind !== "sop"))
      throw fail(422, "not_supported", "only a chat or an SOP thread starts an SOP")
    if (!LIVE.includes(s.status)) throw fail(409, "not_live", `session ${s.id} has ended`)
    employee(s.person, actor)
    return s
  }
  /** As the office, whether `actor` oversees employee `found`: a human who is the CEO at HEAD or up its manager chain
   *  (an agent on it passed, never counted). */
  function oversees(found: Person, actor: string) {
    const seen = new Set<string>()
    let up = false
    for (let at = found.manager; at && !seen.has(at); ) {
      seen.add(at)
      const above = state.people.find((p) => p.handle === at)
      if (!above) break
      if (at === actor) {
        up = above.kind === "human"
        break
      }
      at = above.manager
    }
    const human = state.people.find((p) => p.handle === actor)?.kind === "human"
    return human && (actor === headCeo() || up)
  }
  /** As the office, the employee `handle` whose SOPs `actor` starts, in a chat or outside one: 404 for no such person,
   *  403 `not_allowed` unless `actor` oversees them (`oversees`). */
  function employee(handle: string, actor: string) {
    const found = need(
      state.people.find((p) => p.handle === handle),
      `person @${handle}`,
    )
    if (!oversees(found, actor)) {
      const who = `only the CEO or someone @${handle} reports to, directly or up the chain`
      throw fail(403, "not_allowed", `${who}, may start @${handle}'s SOPs`)
    }
    return handle
  }
  /**
   * The office's queue: to an idle session a turn at once, as a prompt; else a message that waits unread in the
   * queue, which the running reply never reads, until the reply ends and the next turn takes it.
   */
  function queueTurn(id: string, body: any, actor?: string) {
    const attachments = attachmentsOf(body)
    check(str(body?.text) || (body?.text == null && attachments.length > 0), "text must be a non-empty string")
    const s = liveSession(id)
    if (s.status === "ending") throw fail(409, "ending", `session ${id} is ending`)
    if (s.harness !== "yian") throw fail(422, "not_supported", "only a chat keeps a queue")
    if (attachments.length > 0) throw imageRefusal(s, body.text ?? null)
    if (s.status === "idle") {
      userMessage(id, body.text, actor)
      startReply(id, body.text)
    } else {
      userMessage(id, body.text, actor, { unread: true, queued: true })
    }
    return Response.json({ ok: true })
  }
  /** The approver's unread message `messageId` of session `id`, taken out of the transcript and dropped for clients;
   *  refused as the office refuses it. */
  function takeBack(id: string, messageId: string, actor?: string, { keep = false }: { keep?: boolean } = {}) {
    const s = liveSession(id)
    const by = actor ?? human()
    const approver = s.opened_by ?? human()
    if (by !== approver) throw fail(403, "forbidden", `only @${approver} may move a message`)
    const list = state.messages[id] ?? []
    const msg = list.find((m) => m.id === messageId)
    if (!msg || msg.role !== "user" || msg.author !== by) {
      throw fail(404, "not_found", "no message of yours waits in this chat by that id")
    }
    if (!msg.unread) throw fail(409, "already_read", "the message was already read")
    if (keep) return msg
    state.messages[id] = list.filter((m) => m !== msg)
    withdrawn.set(id, [...(withdrawn.get(id) ?? []), msg])
    live({ type: "message.removed", session_id: id, data: { id: msg.id, session_id: id } })
    return msg
  }
  /** Sets the session busy and starts a reply to `text`. */
  function startReply(sessionId: string, text: string) {
    setStatus(sessionId, "busy")
    for (const fn of prompts) fn(sessionId, { text })
  }
  /**
   * Esc: answers the open `ask_question` questions and approval cards (of one run, when given) and stops the reply. The
   * session stays busy until the stopped reply ends (`onInterrupt` drivers call `replyEnded`), and
   * messages sent meanwhile wait for the next reply.
   */
  function interrupt(s: Session, runId?: string) {
    if (s.status === "busy") interrupted.add(s.id)
    const held = (q: Question) => q.source === "ask_question" || q.source === "approval"
    for (const q of Object.values(state.questions))
      if (q.session_id === s.id && q.status === "open" && held(q) && (!runId || q.run_id === runId))
        close(q.id, { answer: "[interrupted by the user]", answer_kind: "interrupted" })
    for (const fn of interrupts) fn(s.id)
  }

  const question = (id: string) => need(state.questions[id], `question ${id}`)
  function updateQuestion(q: Question, type: "question.created" | "question.updated" = "question.updated") {
    state.questions[q.id] = q
    publish(type, q.id, q)
    return q
  }
  function close(id: string, fields: Partial<Question>) {
    const q = question(id)
    if (q.status !== "open") throw fail(409, "not_open", `question ${id} is ${q.status}, not open`)
    // The office ends a question's side chat when the question closes.
    const side = state.sessions.find((s) => s.id === q.side_session_id)
    if (side && side.status !== "ended") setStatus(side.id, "ended")
    return updateQuestion({ ...q, status: "answered", answered_by: human(), updated_at: now(), ...fields })
  }
  /** Marks an open question stale, as the office does when its run restarts, and ends its side chat. */
  function expire(id: string) {
    const q = question(id)
    const side = state.sessions.find((s) => s.id === q.side_session_id)
    if (side && side.status !== "ended") setStatus(side.id, "ended")
    return updateQuestion({ ...q, status: "stale", updated_at: now() })
  }
  /**
   * The office's answer check, loosely: a model question takes text (an option one of its
   * options), a question with pages a record with a label (a list for multi-select) per header.
   */
  function checkAnswer(q: Question, answer: unknown, kind: string) {
    const invalid = (message: string) => fail(422, "invalid_answer", message)
    const label = (v: unknown) => typeof v === "string" && v.trim().length > 0
    // A Codex question card (it has pages) is answered like an ask node; a Codex approval like a model question.
    if (q.source !== "ask" && !(q.source === "harness" && q.questions?.length)) {
      if (!label(answer)) throw invalid("the answer must be text")
      if (kind === "option" && !q.options?.includes(answer as string))
        throw invalid("the answer is not one of the options")
      return
    }
    if (!q.questions?.length) return
    if (!answer || typeof answer !== "object" || Array.isArray(answer))
      throw invalid("the answer must be a record with one entry per question header")
    const record = answer as Record<string, unknown>
    if (Object.keys(record).some((h) => !q.questions!.some((p) => p.header === h)))
      throw invalid("the answer has a key no question has")
    for (const page of q.questions) {
      if (!(page.header in record)) throw invalid(`${JSON.stringify(page.header)} has no answer`)
      const value = record[page.header]
      const ok = page.multi_select ? Array.isArray(value) && value.every(label) : label(value)
      const shape = page.multi_select ? "a list of labels" : "one label"
      if (!ok) throw invalid(`${JSON.stringify(page.header)} takes ${shape}`)
    }
  }
  /**
   * An answer as the office stores it: on a card with a secret page, only its other pages' values are kept, and
   * anything else is `[secret]`.
   */
  function masked(q: Question, answer: unknown) {
    const pages = q.questions ?? []
    if (!pages.some((p) => p.secret)) return answer
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) return "[secret]"
    const safe = new Set(pages.filter((p) => !p.secret).map((p) => p.header))
    return Object.fromEntries(Object.entries(answer).map(([k, v]) => [k, safe.has(k) ? v : "[secret]"]))
  }
  /** An open question for send back or stop, which an `ask` node question doesn't offer (`code`). */
  function openModelQuestion(id: string, code: string) {
    const q = question(id)
    if (q.status !== "open") throw fail(409, "not_open", `question ${q.id} is ${q.status}, not open`)
    if (q.source === "ask") throw fail(422, code, `question ${q.id} is a flow's ask node question`)
    return q
  }
  /** Refuses a side chat or send back on an approval card, as the office does. */
  function notApproval(q: Question) {
    if (q.source === "approval")
      throw fail(422, "approval_card", "An approval card takes only Yes or what the agent should do instead.")
  }
  /** Opens a question in a session (the seeded one by default), as an agent's `ask_question` would, addressed to the
   *  session's opener, else the company's human, unless `fields` says. */
  const run = (id: string) => need(runs.get(id), `run ${id}`)
  /** A run's header, as `GET /runs/{id}` gives it. */
  function runDetail(r: FakeRun) {
    return {
      run: r.summary,
      parent: null,
      repo_commit: blobId("company"),
      flow_fingerprint: null,
      models: {},
      usage: null,
      log_state: "ok",
      log_message: null,
    }
  }
  /** Adds run `id` of session `sessionId`, or changes it, and publishes `run.updated`, as the office does. */
  function putRun(id: string, sessionId: string, fields: Partial<Omit<FakeRun, "summary">> & { summary?: Partial<RunSummary> } = {}) {
    const was = runs.get(id)
    const summary: RunSummary = {
      run_id: id,
      session_id: sessionId,
      flow: "sop",
      flow_path: "people/minh/sop.yaml",
      person: session(sessionId).person,
      driver: "office",
      status: "running",
      launched_at: now(),
      ...was?.summary,
      ...fields.summary,
    }
    const next: FakeRun = {
      nodes: fields.nodes ?? was?.nodes ?? [],
      views: fields.views ?? was?.views ?? {},
      calls: fields.calls ?? was?.calls ?? {},
      summary,
    }
    runs.set(id, next)
    publish("run.updated", id, {
      run_id: id,
      session_id: sessionId,
      parent_run_id: summary.parent_run_id ?? null,
      status: summary.status,
      current_nodes: summary.current_nodes ?? [],
    })
    return next
  }

  function addQuestion(fields: Partial<Question>) {
    const at = now()
    const sessionId = fields.session_id ?? state.sessions[0]?.id ?? ""
    const q: Question = {
      id: nextId(),
      session_id: sessionId,
      run_id: "run-1",
      node_id: null,
      source: "ask_question",
      asker: "minh",
      addressee: state.sessions.find((s) => s.id === sessionId)?.opened_by ?? human(),
      question: "Proceed?",
      status: "open",
      created_at: at,
      updated_at: at,
      ...fields,
    }
    return updateQuestion(q, "question.created")
  }
  let approvals = 0
  /**
   * Opens an approval card in session `sessionId` holding `approval` for a new call of its run, as the office's
   * gate does for an agent's command: asked by the session's agent, titled by what it wants, its action as the
   * question (escaped and numbered with the office's own `shownAction`), and Yes, then "don't ask again this
   * session" when it has rules to add.
   */
  function addApproval(sessionId: string, approval: Approval, fields: Partial<Question> = {}) {
    const asker = session(sessionId).person
    const held = ApprovalSchema.parse(approval)
    const rules = held.rules
    const what =
      held.kind === "tool" ? "call a tool" : held.kind === "input" ? "type into a running command" : "run a command"
    return addQuestion({
      session_id: sessionId,
      call_id: `run-1/reply/${++approvals}/0`,
      source: "approval",
      asker,
      title: `@${asker} wants to ${what}`,
      question: shownAction(held.action),
      options: rules.length ? [APPROVAL_YES, approvalSessionOption(rules)] : [APPROVAL_YES],
      approval: held,
      ...fields,
    })
  }
  /**
   * Ends a session's reply (or its start): the session goes idle, or the queued messages start one
   * reply at once, joined by a blank line.
   */
  function replyEnded(sessionId: string) {
    interrupted.delete(sessionId)
    // The next turn takes what waits unread, steers and the queue alike: each comes again, read.
    const waiting = (state.messages[sessionId] ?? []).filter((m) => m.unread)
    for (const m of waiting) {
      const read = { ...m, unread: false, queued: false }
      state.messages[sessionId] = state.messages[sessionId]!.map((x) => (x === m ? read : x))
      const data = structuredClone(read) as unknown as LiveEvent["data"]
      live({ type: "message.updated", session_id: sessionId, data })
    }
    const lastText = (m: Message) => m.parts.findLast((p) => p.type === "text")?.text ?? ""
    const pending = [...(queued.get(sessionId) ?? []), ...waiting.map(lastText)]
    queued.delete(sessionId)
    if (pending.length > 0) startReply(sessionId, pending.join("\n\n"))
    else if (["busy", "starting"].includes(session(sessionId).status)) setStatus(sessionId, "idle")
  }

  function profile(person: string) {
    need(
      state.people.find((p) => p.handle === person),
      `person ${person}`,
    )
    const p = need(state.profiles[person], `profile for ${person}`)
    return { ...p, over_budget: p.text.length > profileMaxChars }
  }
  function writeProfile(person: string, text: string) {
    state.profiles[person] = { ...profile(person), text, version: blobId(text) }
    const p = profile(person)
    publish("profile.updated", person, p)
    return p
  }
  function updateProposal(p: ProfileProposal, type: "profile_proposal.created" | "profile_proposal.updated") {
    state.proposals[p.id] = p
    publish(type, p.id, p)
    return p
  }
  /**
   * Records the profile manager's proposal for a `profile_manager` session, as its propose tool
   * would: the diff is against the current profile, and the session's older open proposals are
   * discarded.
   */
  function propose(sessionId: string, text: string) {
    const s = session(sessionId)
    const current = profile(s.person)
    for (const old of Object.values(state.proposals))
      if (old.session_id === s.id && old.status === "open")
        updateProposal({ ...old, status: "discarded" }, "profile_proposal.updated")
    const file = `people/${s.person}/memory/profile.md`
    // Without the `===` line, like the office's difflib diff.
    const diff = createTwoFilesPatch(`a/${file}`, `b/${file}`, current.text, text).replace(/^=+\n/, "")
    return updateProposal(
      {
        id: nextId(),
        session_id: s.id,
        person: s.person,
        base_version: current.version,
        text,
        diff,
        status: "open",
        commit: null,
        created_at: now(),
      },
      "profile_proposal.created",
    )
  }

  /**
   * The office's hire: a preview writes nothing and returns lint issues; a confirm must repeat the
   * preview's fields, and is refused while lint has an error or when the handle was never previewed.
   */
  function hire(body: any) {
    const fields = ["name", "handle", "title", "manager"] as const
    for (const f of fields) check(str(body?.[f]), `${f} must be a non-empty string`)
    const extra = Object.keys(body).filter((k) => ![...fields, "confirm"].includes(k))
    check(!extra.length, `unexpected fields: ${extra.join(", ")}`)
    check(HANDLE.test(body.handle), "handle must be lowercase letters, digits and dashes")
    const file = `people/${body.handle}/person.yaml`
    const taken = state.people.some((p) => p.handle === body.handle)
    // Scripted: the office's own check is Yian's, by Unicode's confusables; here only rn read as m.
    const alike = taken ? undefined : state.people.find((p) => p.handle === body.handle.replaceAll("rn", "m"))
    const issues: RepoIssue[] = [
      ...(taken
        ? [{ path: file, code: "person.duplicate_handle", message: `@${body.handle} is already taken` }]
        : []),
      ...(alike
        ? [{
            path: file,
            code: "person.handle_clash",
            message: `@${body.handle} reads as @${alike.handle} by Unicode's confusables: Yian can't tell them apart`,
          }]
        : []),
      ...(state.people.some((p) => p.handle === body.manager)
        ? []
        : [{ path: file, code: "person.unknown_manager", message: `manager @${body.manager} isn't a person in the company` }]),
    ].map((i) => ({ ...i, severity: "error" as const }))
    const person: Person = {
      handle: body.handle,
      name: body.name,
      kind: "agent",
      title: body.title,
      manager: body.manager,
    }
    // A taken handle's files are there already, so the office's diff adds nothing.
    const diff = taken ? "" : `+++ b/${file}\n+name: ${person.name}\n+handle: ${person.handle}\n+kind: agent\n+title: ${person.title}\n+manager: ${person.manager}\n`
    if (!body.confirm) {
      state.hires[body.handle] = body
      return Response.json({ person: served(person), diff, issues, commit: null } satisfies HireResponse)
    }
    const previewed = state.hires[body.handle]
    // The office keeps previews in memory, so a hire it never previewed (or lost on restart) is a lint failure.
    if (!previewed) throw fail(422, "lint_failed", `no preview of @${body.handle}; preview it again`)
    if (fields.some((f) => previewed[f] !== body[f])) {
      throw fail(422, "lint_failed", "confirm must repeat the previewed fields")
    }
    if (issues.length) throw fail(422, "lint_failed", issues[0].message)
    delete state.hires[body.handle]
    state.people.push(person)
    return Response.json({ person: served(person), diff, issues, commit: blobId(diff) } satisfies HireResponse)
  }

  const connection = (name: string) =>
    need(
      state.connections.find((c) => c.name === name),
      `connection ${name}`,
    )
  function connectionList(actor: string): ConnectionList {
    return {
      connections: state.connections.map((c) => ({ ...c, default: c.name === state.defaultConnection })),
      default: state.defaultConnection,
      can_manage: state.managers.includes(actor),
    }
  }
  function checkManage(actor: string) {
    if (!state.managers.includes(actor))
      throw fail(403, "forbidden", "managing this office's connections needs its owner or a grant")
  }
  /**
   * Adds an API-key connection named for its provider as the office labels it (`azure`, `custom` for another
   * OpenAI-compatible endpoint, or the provider), checking its fields as the office does; the key is checked
   * only by `refusals`.
   */
  function addConnection(body: any) {
    check(str(body?.provider) && str(body?.api_key), "provider and api_key are required")
    const invalid = (message: string) => fail(422, "invalid_connection", message)
    const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : ""
    if (body.provider === "azure" && !endpoint) throw invalid("an Azure connection needs its endpoint or resource name")
    if (endpoint && body.provider !== "azure" && body.provider !== "openai")
      throw invalid("only provider azure or openai takes an endpoint")
    if (endpoint && body.provider === "openai" && !body.model) throw invalid("an OpenAI-compatible endpoint needs a model")
    if (!body.model && !endpoint && !DEFAULT_MODELS.has(body.provider))
      throw invalid(`llm_config.model is missing, and ${body.provider} has no default model`)
    const refusal = refusals.shift()
    if (refusal) throw fail(422, refusal.error, refusal.message)
    const label = body.provider === "openai" && endpoint ? "custom" : body.provider
    const taken = (name: string) => state.connections.some((c) => c.name === name)
    let name = label
    for (let n = 2; taken(name); n++) name = `${label}-${n}`
    const c: Connection = { name, provider: label, method: "api_key", model: body.model ?? null }
    state.connections.push(c)
    return c
  }
  /** A sign-in `actor` started; the office answers 404 to anyone else. */
  function startedLogin(id: string, actor: string) {
    const found = logins.get(id)
    if (!found || found.by !== actor) throw fail(404, "not_found", `no sign-in ${id}`)
    return found
  }
  /**
   * A sign-in as it is now: a waiting one signs in on its third read, adding a subscription connection named
   * `chatgpt` (then `chatgpt-2`, …), or fails on its first read if `loginFailures` gave it a message.
   */
  function readLogin(id: string, actor: string) {
    const found = startedLogin(id, actor)
    const { login } = found
    if (login.state !== "waiting") return login
    found.polls++
    if (found.polls >= found.codeAt) Object.assign(login, CODE)
    if (found.failure !== undefined) {
      Object.assign(login, { state: "failed", message: found.failure })
    } else if (found.polls >= 3) {
      const taken = (name: string) => state.connections.some((c) => c.name === name)
      let name = "chatgpt"
      for (let n = 2; taken(name); n++) name = `chatgpt-${n}`
      state.connections.push({ name, provider: "chatgpt", method: "subscription", model: "gpt-5" })
      Object.assign(login, { state: "signed_in", connection: name })
    }
    return login
  }
  /** The office's switch: the next reply runs on `connection`; its own model is stored as null. Another connection
   *  starts a fresh run, which the office refuses while the session has background calls open. */
  function setModel(id: string, body: any) {
    check(str(body?.connection) && str(body?.model), "connection and model are required")
    const s = liveSession(id)
    if (s.status === "ending") throw fail(409, "ending", `session ${id} is ending`)
    const c = state.connections.find((x) => x.name === body.connection)
    // As the office: a 422 echoes nothing of the request.
    if (!c) throw fail(422, "unknown_connection", "no such connection on this office")
    const open = background.get(id) ?? []
    if (open.length > 0 && c.name !== (s.connection ?? OFFICE)) throw backgroundOpen(s.person, body.model, open)
    const model = body.model === c.model ? null : body.model
    return upsertSession({ ...s, connection: c.name, model, model_note: null, updated_at: now() })
  }
  /** The office's removal of a session or agent rule, with no approver rule: the scripts run as the CEO, who opened
   *  the chat. As the office, a company rule changes only by editing rules.yaml. */
  /** As the office, removes `rule` from chat `id` as `actor`: only its approver (its opener, else the CEO) may, and an
   *  agent rule only one who oversees its employee (`oversees`). */
  function removeRule(id: string, body: unknown, actor: string) {
    const parsed = RemoveRuleRequest.safeParse(body)
    check(parsed.success, "the body isn't a rule")
    const rule = parsed.data!
    const s = session(id)
    const list = state.rules[s.id]
    const approver = s.opened_by ?? headCeo()
    if (actor !== approver) throw fail(403, "forbidden", `only @${approver} may change this chat's rules`)
    if (rule.source === "company")
      throw fail(409, "company_rule", "company rules change only by editing rules.yaml in the company repo")
    const employee = state.people.find((p) => p.handle === s.person)
    if (rule.source === "agent" && (employee === undefined || !oversees(employee, actor))) {
      const who = `only the CEO or someone @${s.person} reports to, directly or up the chain`
      throw fail(403, "forbidden", `${who}, may change @${s.person}'s rules`)
    }
    const same = (r: RuleList["rules"][number]) =>
      r.effect === rule.effect && r.kind === rule.kind && r.pattern === rule.pattern && r.source === rule.source
    if (!list?.rules.some(same)) throw fail(404, "not_found", "this chat has no such rule")
    state.rules[id] = { ...list, rules: list.rules.filter((r) => !same(r)) }
  }
  /** The office's mode switch, with no approver rule: the scripts run as the CEO, who opened the chat. */
  function setMode(id: string, body: any) {
    check(SessionMode.safeParse(body?.mode).success, "mode: isn't an allowed value")
    // As the office: Codex doesn't follow the mode yet.
    if (session(id).harness === "codex")
      throw fail(422, "not_supported", "a Codex session runs on Codex's own model and login")
    if (session(id).kind === "ask") throw fail(409, "mode_fixed", "an ask thread asks no one: it stays in dontAsk")
    const s = liveSession(id)
    return upsertSession({ ...s, mode: body.mode, updated_at: now() })
  }

  // Each instrument's output so far, by id: the fake keeps all of it, so its screen starts at offset 0.
  const outputs = new Map<string, Buffer>()
  /** Session `sessionId`'s instrument `id`, or the office's 404. */
  function instrument(sessionId: string, id: string) {
    return need(
      state.instruments[session(sessionId).id]?.find((i) => i.id === id),
      `instrument ${id} in session ${sessionId}`,
    )
  }
  /** Adds or replaces an instrument of `sessionId`, as its host does, and publishes it. */
  function addInstrument(sessionId: string, fields: Instrument) {
    const added = InstrumentSchema.parse({ ...fields, session_id: sessionId })
    const list = (state.instruments[sessionId] ??= [])
    const i = list.findIndex((x) => x.id === added.id)
    if (i >= 0) list[i] = added
    else list.push(added)
    live({ type: "instrument.updated", session_id: sessionId, data: structuredClone(added) as LiveEvent["data"] })
    return added
  }
  /** Prints `text` in instrument `id`, published with its byte offset as the office's coalesced output is. */
  function instrumentOutput(sessionId: string, id: string, text: string) {
    instrument(sessionId, id)
    const before = outputs.get(id) ?? Buffer.alloc(0)
    const chunk = Buffer.from(text)
    outputs.set(id, Buffer.concat([before, chunk]))
    const data = { instrument_id: id, offset: before.length, data: chunk.toString("base64") }
    live({ type: "instrument.output", session_id: sessionId, data })
  }
  /** Takes an instrument out of its session's list, as its host does, and publishes its removal. */
  function removeInstrument(sessionId: string, id: string) {
    instrument(sessionId, id)
    state.instruments[sessionId] = state.instruments[sessionId]!.filter((i) => i.id !== id)
    outputs.delete(id)
    live({ type: "instrument.removed", session_id: sessionId, data: { id, session_id: sessionId } })
  }
  /** As the office's guard: only the session's approver (its opener, else the CEO) may type, resize or close (`what`),
   *  then the instrument must be listed; the body is checked after. */
  function approverOnly(sessionId: string, id: string, actor: string, what = "type into or resize") {
    const approver = session(sessionId).opened_by ?? ceo()
    if (actor !== approver) throw fail(403, "forbidden", `only @${approver} may ${what} this session's shells`)
    return instrument(sessionId, id)
  }
  /** The office's 409 for a shell still starting, or one that ended or failed: it takes no keys or size. */
  function running(found: Instrument) {
    if (found.status === "starting") throw fail(409, "not_live", "this shell is still starting; try once it is ready")
    if (found.status === "ended" || found.status === "failed") throw fail(409, "not_live", `this shell has ${found.status}`)
  }
  /** The office's keys: straight to the shell; a pipes shell takes only Ctrl-C. */
  function instrumentKeys(sessionId: string, id: string, body: unknown, actor: string) {
    const found = approverOnly(sessionId, id, actor)
    const parsed = InstrumentKeysRequest.safeParse(body)
    check(parsed.success, "data: isn't valid")
    running(found)
    if (!found.interactive && parsed.data!.data !== "\x03")
      throw fail(409, "not_interactive", "this shell takes no keys but Ctrl-C, which interrupts its command")
  }
  /** The office's close: the shell ends, signed by the approver; only a shell closes. */
  function closeShell(sessionId: string, id: string, actor: string) {
    const found = approverOnly(sessionId, id, actor, "close")
    running(found)
    if (found.kind !== "terminal") throw fail(409, "not_supported", "this instrument can't be closed from a client")
    addInstrument(sessionId, { ...found, status: "ended", command: null, updated_at: now() })
  }
  /** The office's resize: the PTY takes it, and the instrument says so. */
  function instrumentSize(sessionId: string, id: string, body: unknown, actor: string) {
    const found = approverOnly(sessionId, id, actor)
    const parsed = InstrumentSizeRequest.safeParse(body)
    check(parsed.success, "cols or rows: isn't valid")
    running(found)
    if (!found.interactive) throw fail(409, "not_interactive", "this shell has no terminal to resize")
    const { cols, rows } = parsed.data!
    addInstrument(sessionId, { ...found, size: { cols, rows }, updated_at: now() })
  }

  /**
   * The office's choice for a new chat: the pick when its connection is here (its own model stored as null), else
   * the default on its own model with a note saying why. Unlike the office, it skips the agent's model: the fake
   * people have none.
   */
  function choose(body: any): Pick<Session, "connection" | "model" | "model_note"> {
    if (body.connection == null && body.model == null)
      return { connection: state.defaultConnection, model: null, model_note: null }
    const picked: string = body.connection ?? state.defaultConnection
    const c = state.connections.find((x) => x.name === picked)
    if (c) return { connection: c.name, model: body.model === c.model ? null : (body.model ?? null), model_note: null }
    const own = state.connections.find((x) => x.name === state.defaultConnection)?.model
    const uses = own ? `${state.defaultConnection}/${own}` : state.defaultConnection
    return {
      connection: state.defaultConnection,
      model: null,
      model_note: `Your last pick '${picked}' isn't on this office; this chat uses ${uses}.`,
    }
  }

  const hqOpts = { tcp: false, port: 49380, ...opts.hq }
  // The socket's path is known only once serveUnix has run, after the routes are built: read it at request time.
  const hqSocket = () => path.join(path.dirname(server.socket), "hq.sock")
  const hqListening = () => hqOpts.tcp && (hqOpts.listening ?? true)
  function hqStatus(): HqStatus {
    return {
      socket: hqSocket(),
      tcp: {
        enabled: hqOpts.tcp,
        port: hqOpts.port,
        listening: hqListening(),
        error: hqOpts.error ?? null,
        next_retry_at: null,
      },
      url: hqListening() ? `http://127.0.0.1:${hqOpts.port}/` : null,
      health: {
        ok: true,
        office: { api: "0.0.1+fake" },
        app: hqOpts.app === false ? null : { build: "fake", api: "0.0.1+fake" },
      },
      socket_error: hqOpts.socketError ?? null,
      warnings: hqOpts.warnings ?? [],
    }
  }
  /** Refuses unless `handle` is a human and `actor` is them or the CEO: HQ's rule, the one for devices. */
  function hqFor(handle: string, actor: string) {
    const person = need(
      state.people.find((p) => p.handle === handle),
      `person @${handle}`,
    )
    if (person.kind !== "human") throw fail(422, "not_a_human", "the person is an agent; agents don't sign in to HQ")
    if (actor !== handle && actor !== ceo())
      throw fail(403, "forbidden", `only @${handle} or the CEO can do this for @${handle}`)
  }
  /** A one-time HQ link for `body.handle` (the actor by default), under the rule for devices. */
  function mintPair(body: PairCodeRequest, actor: string): PairCode {
    const handle = body.handle ?? actor
    hqFor(handle, actor)
    const code = randomBytes(16).toString("base64url")
    const url = hqListening() ? `http://127.0.0.1:${hqOpts.port}/pair#${code}` : null
    return {
      path: `/pair#${code}`,
      url,
      socket: hqSocket(),
      port: hqOpts.port,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      // Only the path: the fake writes no file.
      open_file:
        body.open_file && url
          ? path.join(path.dirname(server.socket), `pair-${randomBytes(8).toString("hex")}.html`)
          : null,
    }
  }

  // This office's browser sessions, newest first. Office-local, so not part of FakeState (person.yaml's view).
  const browsers: BrowserSession[] = []
  /** Adds a browser session, as `opencorp hq` and a browser's POST /api/pair would. */
  function addBrowser(fields: Partial<BrowserSession> & Pick<BrowserSession, "person" | "issued_by">): BrowserSession {
    const at = new Date()
    const b: BrowserSession = {
      id: nextId(),
      // From a-z0-9, as the office names them.
      name: `web-${Array.from(randomBytes(6), (x) => "abcdefghijklmnopqrstuvwxyz0123456789"[x % 36]).join("")}`,
      label: null,
      via: "pair",
      created_at: at.toISOString(),
      expires_at: new Date(at.getTime() + 30 * 86_400_000).toISOString(),
      last_used_at: null,
      ...fields,
    }
    browsers.unshift(b)
    return b
  }

  const routes: [string, string, Handler][] = [
    ["GET", "/health", () => Response.json({ ok: true })],
    [
      "GET",
      "/whoami",
      ({ actor, device }) => Response.json({ person: actor, device, ceo: headCeo() }),
    ],
    ["GET", "/hq", () => Response.json(hqStatus())],
    ["POST", "/hq/pair", ({ body, actor }) => Response.json(mintPair(body ?? {}, actor))],
    [
      "GET",
      "/hq/browsers",
      ({ query, actor }) => {
        const handle = query.get("person") || actor
        hqFor(handle, actor)
        return Response.json(browsers.filter((b) => b.person === handle))
      },
    ],
    [
      "DELETE",
      "/hq/browsers/:id",
      ({ params, actor }) => {
        const b = need(
          browsers.find((x) => x.id === params.id),
          `browser session ${params.id}`,
        )
        hqFor(b.person, actor)
        browsers.splice(browsers.indexOf(b), 1)
        return Response.json({ ok: true })
      },
    ],
    [
      "POST",
      "/people/:handle/devices",
      ({ params, body, actor }) => Response.json(served(addDevice(params.handle, body, actor))),
    ],
    ["POST", "/login", ({ body }) => Response.json(served(login(body)))],
    [
      "PUT",
      "/people/:handle/password",
      ({ params, body, actor }) => Response.json(served(setPassword(params.handle, body, actor))),
    ],
    [
      "DELETE",
      "/people/:handle/devices/:name",
      ({ params, actor }) => Response.json(served(removeDevice(params.handle, params.name, actor))),
    ],
    ["GET", "/people", () => Response.json(state.people.map(served))],
    [
      "GET",
      "/folders/:cwd/people",
      ({ params }) =>
        Response.json(
          (state.folders[params.cwd] ?? []).flatMap((handle) => state.people.filter((p) => p.handle === handle).map(served)),
        ),
    ],
    ["POST", "/people", ({ body }) => hire(body)],
    [
      "GET",
      "/sessions",
      ({ query }) => {
        const limit = query.has("limit") ? Number(query.get("limit")) : 50
        check(Number.isInteger(limit) && limit >= 1 && limit <= 500, "limit must be an integer from 1 to 500")
        const person = query.get("person"),
          kind = query.get("kind"),
          cwd = query.get("cwd")
        const list = state.sessions
          .filter((s) => (!person || s.person === person) && (!kind || s.kind === kind) && (!cwd || s.cwd === cwd))
          .toSorted((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
        return Response.json(list.slice(0, limit).map(servedSession))
      },
    ],
    [
      "POST",
      "/sessions",
      ({ body, actor }) => {
        check(str(body?.person) && str(body?.cwd), "person and cwd must be non-empty strings")
        const person = need(
          state.people.find((p) => p.handle === body.person),
          `person ${body.person}`,
        )
        const harness = body.harness ?? "yian"
        // Like the office, refuse a harness the person doesn't use before recording the folder.
        if (!(harnessesOf(person) as string[]).includes(harness))
          throw fail(422, "unsupported_harness", `the person doesn't use the ${harness} harness`)
        state.folders[body.cwd] = [body.person, ...(state.folders[body.cwd] ?? []).filter((p) => p !== body.person)]
        if (harness === "codex") {
          const s = newSession({ person: body.person, cwd: body.cwd, harness, status: "starting", opened_by: actor })
          // The office's owner load: the session goes idle.
          setTimeout(() => session(s.id).status === "starting" && setStatus(s.id, "idle"), 10)
          return Response.json(servedSession(s))
        }
        const s = newSession({
          person: body.person,
          cwd: body.cwd,
          harness,
          status: "starting",
          opened_by: actor,
          ...choose(body),
        })
        // Like the office, the session starts its run first and goes idle once that run is ready.
        setTimeout(() => {
          if (session(s.id).status !== "starting") return
          upsertSession({ ...session(s.id), run_ids: [nextId()] })
          replyEnded(s.id)
        }, 10)
        return Response.json(servedSession(s))
      },
    ],
    [
      "POST",
      "/sessions/:id/continue",
      ({ params, actor }) => {
        const old = session(params.id)
        if (old.harness !== "codex") throw fail(422, "not_continuable", "only a Codex session can be continued")
        if (!old.harness_session_id)
          throw fail(
            422,
            "not_continuable",
            "this Codex session never loaded its thread, so there is nothing to continue",
          )
        if (LIVE.includes(old.status)) throw fail(409, "live", `session ${old.id} is still open`)
        const thread = state.sessions.filter(
          (s) => s.harness === "codex" && s.harness_session_id === old.harness_session_id,
        )
        const holder = thread.find((s) => LIVE.includes(s.status))
        if (holder) throw fail(409, "live", `this Codex thread is open in session ${holder.id}`)
        // Like the office, the newest stretch on the thread is the parent, whichever one was asked for.
        const newest = thread.reduce((a, b) =>
          (b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)) > 0 ? b : a,
        )
        const s = newSession({
          person: old.person,
          cwd: old.cwd,
          harness: "codex",
          status: "starting",
          opened_by: actor,
          connection: old.connection,
          model: old.model,
          harness_session_id: old.harness_session_id,
          parent_session_id: newest.id,
        })
        // Like the office, the session resumes the thread and goes idle.
        setTimeout(() => session(s.id).status === "starting" && setStatus(s.id, "idle"), 10)
        return Response.json(servedSession(s))
      },
    ],
    ["GET", "/sessions/:id", ({ params }) => Response.json(servedSession(session(params.id)))],
    [
      "GET",
      "/sessions/:id/messages",
      ({ params, query }) => {
        session(params.id)
        const all = (state.messages[params.id] ?? []).map(servedMessage)
        // As the office: the whole list unless `limit` or `before` asks for a page, the newest before the cursor.
        if (!query.has("limit") && !query.has("before")) return Response.json(all)
        const raw = query.get("limit") ?? "50"
        const limit = /^[0-9]+$/.test(raw) ? Number(raw) : 0
        check(limit >= 1 && limit <= 500, "limit must be an integer from 1 to 500")
        const before = query.has("before") ? cursorId(query.get("before")!, params.id) : null
        const end = before === null ? all.length : all.findIndex((m) => m.id === before)
        if (end < 0) throw fail(400, "bad_cursor", "before names a message this session's transcript no longer has")
        const start = Math.max(0, end - limit)
        const cursor = (id: string) => Buffer.from(JSON.stringify({ session: params.id, id })).toString("base64url")
        return Response.json({ messages: all.slice(start, end), next: start > 0 ? cursor(all[start]!.id) : null })
      },
    ],
    ["POST", "/sessions/:id/prompt", ({ params, body, actor }) => turn(params.id, body, actor)],
    ["POST", "/sessions/:id/steer", ({ params, body, actor }) => turn(params.id, body, actor)],
    ["POST", "/sessions/:id/queue", ({ params, body, actor }) => queueTurn(params.id, body, actor)],
    [
      "PATCH",
      "/sessions/:id/inbox/:message",
      ({ params, body, actor }) => {
        check(body?.delivery === "steer" || body?.delivery === "queue", "delivery: isn't an allowed value")
        const msg = state.messages[params.id]?.find((m) => m.id === params.message)
        const there = msg !== undefined && !!msg.queued === (body.delivery === "queue")
        const taken = takeBack(params.id, params.message, actor, { keep: there })
        const moved = { moved: true, why: null, text: null }
        if (there) return Response.json(moved)
        const text = taken.parts.findLast((p) => p.type === "text")?.text ?? ""
        // A send there that fails, as `moveFailures` says: back where it was, or nowhere with its text.
        const failed = moveFailures.shift()
        const waits = { unread: true, queued: failed ? !!taken.queued : body.delivery === "queue" }
        if (failed !== "lost") userMessage(params.id, text, taken.author ?? undefined, waits)
        if (failed === undefined) return Response.json(moved)
        return Response.json({ moved: false, why: "the session is ending", text: failed === "lost" ? text : null })
      },
    ],
    [
      "DELETE",
      "/sessions/:id/inbox/:message",
      ({ params, actor }) => {
        takeBack(params.id, params.message, actor)
        return Response.json({ ok: true })
      },
    ],
    [
      "GET",
      "/sessions/:id/messages/:message/files/:k",
      ({ params, actor }) => {
        // As the office: only the sender reads a message's images, unread, read or taken back.
        const sent = [...(state.messages[params.id] ?? []), ...(withdrawn.get(params.id) ?? [])]
        const msg = sent.find((m) => m.id === params.message && m.role === "user" && m.author === (actor ?? human()))
        const part = msg?.parts.find((p) => p.type === "file" && p.id === `${msg.id}:${params.k}`)
        if (part?.type !== "file") {
          const what = `no image ${params.k} of a message of yours ${params.message} in session ${params.id}`
          throw fail(404, "not_found", what)
        }
        if (unreadable.has(part.path)) throw fail(500, "internal", "the office couldn't read the image")
        const data = media[part.path]
        if (data === undefined) {
          throw fail(404, "media_gone", `image ${params.k} of message ${params.message} is no longer stored`)
        }
        return Response.json({ data, mime: part.mime, name: part.name ?? null })
      },
    ],
    [
      "POST",
      "/sessions/:id/interrupt",
      ({ params, actor }) => {
        mayAct(params.id, actor, "press Esc on")
        const s = liveSession(params.id)
        interrupt(s)
        upsertSession({ ...session(s.id), interrupted_by: actor, interrupted_at: now(), updated_at: now() })
        return Response.json({ ok: true })
      },
    ],
    [
      "GET",
      "/sessions/:id/background",
      ({ params, actor }) => {
        mayAct(params.id, actor, "see the background calls of")
        const s = backgroundOf(params.id)
        return Response.json({ calls: background.get(s.id) ?? [] })
      },
    ],
    [
      "POST",
      "/sessions/:id/background/cancel",
      ({ params, body, actor }) => {
        // As the office: the body, none being `{}`, is checked before the session is looked up.
        const parsed = CancelBackgroundRequest.safeParse(body === undefined ? {} : body)
        if (!parsed.success)
          throw fail(422, "invalid_body", validationMessage(CancelBackgroundRequest, parsed.error, body))
        mayAct(params.id, actor, "cancel the background calls of")
        const s = backgroundOf(params.id)
        const { handles } = parsed.data
        const open = background.get(s.id) ?? []
        // Only the named calls still open go; a named call that ended, or that the run never had, is skipped.
        const left = handles === null ? [] : open.filter((call) => !handles.includes(call.handle))
        if (left.length > 0) background.set(s.id, left)
        else background.delete(s.id)
        return Response.json({ cancelled: open.length - left.length })
      },
    ],
    [
      "POST",
      "/sessions/:id/end",
      ({ params, actor }) => {
        mayAct(params.id, actor, "end")
        const s = liveSession(params.id)
        if (s.status === "ending") return Response.json({ ok: true })
        // Kept as who ended it, unless someone already is.
        const by = { ended_by: s.ended_by ?? actor }
        // Stop: a thread ends now, its run cancelled, and an SOP thread keeps why as its result.
        if (s.kind === "sop" || s.kind === "ask") {
          const last = s.run_ids?.at(-1)
          if (last && runs.has(last)) putRun(last, s.id, { summary: { status: "interrupted", reason: "stopped" } })
          const result = s.kind === "sop" ? { result: "Stopped before it finished." } : {}
          upsertSession({ ...s, status: "ended", waiting_on: [], ...result, ...by, updated_at: now() })
          return Response.json({ ok: true })
        }
        upsertSession({ ...s, ...by, updated_at: now() })
        setStatus(s.id, "ending")
        setTimeout(() => session(s.id).status === "ending" && setStatus(s.id, "ended"), 20)
        return Response.json({ ok: true })
      },
    ],
    [
      "POST",
      "/sessions/:id/cost-cap",
      ({ params, body }) => {
        // Like the office, the body is checked before the session is looked up.
        check(typeof body?.cost_cap_usd === "number" && body.cost_cap_usd >= 0, "cost_cap_usd must be a number from 0")
        const s = session(params.id)
        // As the office: Codex prices nothing here, so its sessions have no cap to raise.
        if (s.harness === "codex")
          throw fail(422, "not_supported", "a Codex session runs on Codex's own model and login")
        if (body.cost_cap_usd <= (s.cost ?? 0)) {
          throw fail(422, "cap_too_low", `the cap must be above the session's cost of $${s.cost ?? 0}`)
        }
        return Response.json(servedSession(upsertSession({ ...s, cost_cap_usd: body.cost_cap_usd, updated_at: now() })))
      },
    ],
    [
      "POST",
      "/sessions/:id/result/dismiss",
      ({ params, actor }) => {
        const s = session(params.id)
        // As the office: only the thread's person, or one of the people of the chat it was started from, checked
        // first.
        const from = s.started_from ? state.sessions.find((x) => x.id === s.started_from!.session_id) : undefined
        const people = [...new Set([...peopleOf(s), ...(from ? peopleOf(from) : [])])]
        if (s.kind === "sop" && !people.includes(actor)) {
          const code = from && from.kind !== "sop" && from.kind !== "ask" ? "not_your_chat" : "forbidden"
          throw fail(403, code, `${named(people)} may dismiss its result`)
        }
        if (s.kind !== "sop") throw fail(422, "not_supported", "only an SOP thread has a result")
        if (s.result == null) throw fail(409, "live", "this thread has no result yet")
        const dismissed = { result_dismissed_at: now(), result_dismissed_by: actor }
        return Response.json(servedSession(upsertSession({ ...s, ...dismissed, updated_at: now() })))
      },
    ],
    [
      "GET",
      "/sessions/:id/sops",
      ({ params, actor }) => Response.json(sopsOf(starter(params.id, actor).person)),
    ],
    [
      "POST",
      "/sessions/:id/sops",
      ({ params, body, actor }) => {
        check(str(body?.sop), "sop must be a non-empty string")
        const from = starter(params.id, actor)
        const trusted = actor === (from.opened_by ?? headCeo())
        const runId = from.run_ids!.at(-1)!
        const started_from = { session_id: from.id, run_id: runId, node_id: null, trusted }
        return Response.json(servedSession(startThread(from.person, body, actor, { cwd: from.cwd, started_from })))
      },
    ],
    [
      "GET",
      "/people/:handle/sops",
      ({ params, actor }) => Response.json(sopsOf(employee(params.handle, actor))),
    ],
    [
      "POST",
      "/people/:handle/sops",
      ({ params, body, actor }) => {
        check(str(body?.sop) && str(body?.cwd), "sop and cwd must be non-empty strings")
        check(body.mode === undefined || SessionMode.safeParse(body.mode).success, "mode: isn't an allowed value")
        const handle = employee(params.handle, actor)
        if (!body.cwd.startsWith("/")) throw fail(422, "invalid_body", `${body.cwd} isn't a folder`)
        const fields = { cwd: body.cwd, mode: body.mode ?? "auto" }
        return Response.json(servedSession(startThread(handle, body, actor, fields)))
      },
    ],
    [
      "GET",
      "/sessions/:id/inboxes",
      ({ params }) => {
        const s = session(params.id)
        if (s.kind !== "sop") throw fail(422, "not_supported", "only an SOP thread has inboxes to show")
        return Response.json(inboxesOf(s))
      },
    ],
    ["GET", "/runs/:id", ({ params }) => Response.json(runDetail(run(params.id)))],
    [
      "GET",
      "/runs/:id/nodes",
      ({ params }) =>
        Response.json({ nodes: run(params.id).nodes.toReversed(), dividers: [], next_before: null, dropped: false }),
    ],
    [
      "GET",
      "/runs/:id/nodes/:seq/view",
      ({ params }) => Response.json(need(run(params.id).views[Number(params.seq)], `node attempt ${params.seq}`)),
    ],
    [
      "GET",
      "/runs/:id/calls",
      ({ params, query }) => Response.json({ calls: run(params.id).calls[query.get("node") ?? ""] ?? [] }),
    ],
    ["POST", "/sessions/:id/model", ({ params, body }) => Response.json(servedSession(setModel(params.id, body)))],
    ["POST", "/sessions/:id/mode", ({ params, body }) => Response.json(servedSession(setMode(params.id, body)))],
    [
      "GET",
      "/sessions/:id/rules",
      // As the office serves it: every field, defaults filled.
      ({ params }) => Response.json(RuleListSchema.parse(state.rules[session(params.id).id] ?? { rules: [] })),
    ],
    [
      "POST",
      "/sessions/:id/rules/remove",
      ({ params, body, actor }) => {
        removeRule(params.id, body, actor)
        return Response.json({ ok: true })
      },
    ],
    [
      "GET",
      "/sessions/:id/instruments",
      // As the office serves them: every field, defaults filled.
      ({ params }) => Response.json(InstrumentSchema.array().parse(state.instruments[session(params.id).id] ?? [])),
    ],
    [
      "GET",
      "/sessions/:id/instruments/:iid/screen",
      ({ params }) => {
        instrument(params.id, params.iid)
        const held = outputs.get(params.iid) ?? Buffer.alloc(0)
        return Response.json({ offset: 0, end: held.length, data: held.toString("base64") })
      },
    ],
    [
      "POST",
      "/sessions/:id/instruments/:iid/keys",
      ({ params, body, actor }) => {
        instrumentKeys(params.id, params.iid, body, actor)
        return Response.json({ ok: true })
      },
    ],
    [
      "POST",
      "/sessions/:id/instruments/:iid/size",
      ({ params, body, actor }) => {
        instrumentSize(params.id, params.iid, body, actor)
        return Response.json({ ok: true })
      },
    ],
    [
      "POST",
      "/sessions/:id/instruments/:iid/close",
      ({ params, actor }) => {
        closeShell(params.id, params.iid, actor)
        return Response.json({ ok: true })
      },
    ],
    ["GET", "/connections", ({ actor }) => Response.json(connectionList(actor))],
    [
      "GET",
      "/connections/:name/models",
      ({ params }) => {
        const c = connection(params.name)
        const own = c.model ? [{ id: c.model }] : []
        return Response.json(state.models[c.name] ?? { connection: c.name, models: own, listed: false, error: null })
      },
    ],
    ["POST", "/connections", ({ body, actor }) => (checkManage(actor), Response.json(addConnection(body)))],
    [
      "POST",
      "/connections/login",
      ({ body, actor }) => {
        checkManage(actor)
        check(body?.provider === "openai", "provider must be openai")
        const codeAt = loginCodeReads.shift() ?? 0
        const login: ConnectionLogin = {
          id: nextId(),
          state: "waiting",
          ...(codeAt ? { url: null, user_code: null } : CODE),
          connection: null,
          message: null,
        }
        logins.set(login.id, { login, by: actor, polls: 0, codeAt, failure: loginFailures.shift() })
        return Response.json(login)
      },
    ],
    ["GET", "/connections/login/:id", ({ params, actor }) => Response.json(readLogin(params.id, actor))],
    [
      "DELETE",
      "/connections/login/:id",
      ({ params, actor }) => {
        const { login } = startedLogin(params.id, actor)
        if (login.state === "waiting") login.state = "cancelled"
        return Response.json({ ok: true })
      },
    ],
    [
      "DELETE",
      "/connections/:name",
      ({ params, actor }) => {
        checkManage(actor)
        if (params.name === OFFICE)
          throw fail(422, "set_up_by_onboard", "office is office/connections/office.json; `opencorp onboard` changes it")
        connection(params.name)
        state.connections = state.connections.filter((c) => c.name !== params.name)
        return Response.json({ ok: true })
      },
    ],
    [
      "PUT",
      "/connections/default",
      ({ body, actor }) => {
        checkManage(actor)
        check(str(body?.connection), "connection is required")
        state.defaultConnection = connection(body.connection).name
        return Response.json(connectionList(actor))
      },
    ],
    [
      "GET",
      "/work-items/:id",
      ({ params }) => Response.json(need(state.workItems[params.id], `work item ${params.id}`)),
    ],
    [
      "GET",
      "/work-items/:id/comments",
      ({ params }) => (
        need(state.workItems[params.id], `work item ${params.id}`),
        Response.json(state.comments[params.id] ?? [])
      ),
    ],
    [
      "GET",
      "/questions",
      ({ query }) => {
        const session = query.get("session")
        const statuses = query
          .getAll("status")
          .flatMap((s) => s.split(","))
          .filter(Boolean)
        const list = Object.values(state.questions)
          .filter((q) => (!session || q.session_id === session) && (!statuses.length || statuses.includes(q.status)))
          .toSorted((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
        return Response.json(list)
      },
    ],
    ["GET", "/questions/:id", ({ params }) => Response.json(question(params.id))],
    [
      "POST",
      "/questions/:id/answer",
      ({ params, body }) => {
        check(
          body && "answer" in body && ["option", "text"].includes(body.answer_kind),
          "answer_kind must be option or text",
        )
        const q = question(params.id)
        const refusal = answerRefusals.get(q.id)
        if (refusal) {
          answerRefusals.delete(q.id)
          throw fail(refusal.status, refusal.error, refusal.message)
        }
        checkAnswer(q, body.answer, body.answer_kind)
        if (q.source === "harness") {
          // Like the office: the answer becomes Codex's reply and the card is consumed, or Codex no longer waits
          // and the card goes stale, keeping no answer.
          if (q.status !== "open") throw fail(409, "not_open", `question ${q.id} is ${q.status}, not open`)
          const answered = { answer: masked(q, body.answer), answer_kind: body.answer_kind, answered_by: human() }
          const fields = staleOnAnswer.has(q.id)
            ? { status: "stale" as const }
            : { ...answered, status: "consumed" as const }
          return Response.json(updateQuestion({ ...q, ...fields, updated_at: now() }))
        }
        return Response.json(close(params.id, { answer: body.answer, answer_kind: body.answer_kind }))
      },
    ],
    [
      "POST",
      "/questions/:id/side",
      ({ params, body }) => {
        check(str(body?.text), "text must be a non-empty string")
        const q = question(params.id)
        if (q.status !== "open") throw fail(409, "not_open", `question ${q.id} is ${q.status}, not open`)
        notApproval(q)
        if (SIDE_EXIT.has(body.text.trim().toLowerCase())) throw refused()
        // One side session per question: later messages reach it too, and an ended one restarts.
        let side = state.sessions.find((x) => x.id === q.side_session_id)
        if (!side) {
          const cwd = session(q.session_id).cwd
          // The office keeps the seed in the side session's run dir, not on the session.
          side = newSession({ person: q.asker, cwd, kind: "side", question_id: q.id })
          updateQuestion({ ...q, side_session_id: side.id, updated_at: now() })
        } else if (!LIVE.includes(side.status) || side.status === "ending") {
          // The office waits for an ending side session's end, then starts it again: at its cap it waits for a raise.
          const capped = (side.cost ?? 0) >= (side.cost_cap_usd ?? Infinity)
          if (capped) upsertSession({ ...side, status: "waiting", waiting_on: [human()], capped, updated_at: now() })
          else setStatus(side.id, "idle")
        }
        turn(side.id, body)
        return Response.json(servedSession(session(side.id)))
      },
    ],
    [
      "POST",
      "/questions/:id/send-back",
      ({ params, body }) => {
        check(typeof body?.note === "string", "note must be a string")
        const q = openModelQuestion(params.id, "cannot_send_back")
        notApproval(q)
        if (!q.discussion?.length && !q.carried_from)
          throw fail(422, "no_discussion", `question ${q.id} has no discussion to send back`)
        // A non-blank note becomes the discussion's last entry.
        const note = body.note.trim() ? [{ role: "user" as const, text: body.note }] : []
        const discussion = [...(q.discussion ?? []), ...note]
        return Response.json(close(q.id, { answer: null, answer_kind: "sent_back", discussion }))
      },
    ],
    [
      "POST",
      "/questions/:id/stop",
      ({ params }) => {
        const q = openModelQuestion(params.id, "cannot_stop")
        // Stopping a live main chat's model question or approval card is Esc on that chat, for every open one of its run.
        const asker = session(q.session_id)
        const esc = q.source === "ask_question" || q.source === "approval"
        if (esc && asker.kind === "main" && LIVE.includes(asker.status)) {
          interrupt(asker, q.run_id)
          return Response.json(question(q.id))
        }
        return Response.json(close(q.id, { answer: "[interrupted by the user]", answer_kind: "interrupted" }))
      },
    ],
    [
      "POST",
      "/questions/:id/take",
      ({ params }) => {
        const q = question(params.id)
        if (q.status !== "open") throw fail(409, "not_open", `question ${q.id} is ${q.status}, not open`)
        const by = human()
        if (q.addressee === by) return Response.json(q)
        const note = `@${by} took the question`
        const taken = { ...q, addressee: by, addressee_session: null, fallback_note: note, updated_at: now() }
        return Response.json(updateQuestion(taken))
      },
    ],
    [
      "POST",
      "/questions/:id/carried/dismiss",
      ({ params }) => {
        const q = question(params.id)
        if (q.status !== "open") throw fail(409, "not_open", `question ${q.id} is ${q.status}, not open`)
        return Response.json(updateQuestion({ ...q, carried_from: null, updated_at: now() }))
      },
    ],
    ["GET", "/profiles/:person", ({ params }) => Response.json(profile(params.person))],
    [
      "PUT",
      "/profiles/:person",
      ({ params, body }) => {
        check(typeof body?.text === "string" && str(body?.base_version), "text and base_version are required")
        const current = profile(params.person)
        if (current.version !== body.base_version)
          return Response.json({ expected: body.base_version, current: current.version }, { status: 409 })
        return Response.json(writeProfile(params.person, body.text))
      },
    ],
    [
      "POST",
      "/profiles/:person/manager",
      ({ params, body }) => {
        check(str(body?.text), "text must be a non-empty string")
        need(
          state.people.find((p) => p.handle === params.person),
          `person ${params.person}`,
        )
        const s = newSession({ person: params.person, cwd: "/", kind: "profile_manager", status: "starting" })
        // The first message starts the chat's first reply; the session answers while still starting.
        userMessage(s.id, body.text)
        for (const fn of prompts) fn(s.id, { text: body.text })
        return Response.json(servedSession(session(s.id)))
      },
    ],
    [
      "GET",
      "/profiles/:person/proposals",
      ({ params }) => {
        need(
          state.people.find((p) => p.handle === params.person),
          `person ${params.person}`,
        )
        return Response.json(Object.values(state.proposals).filter((p) => p.person === params.person))
      },
    ],
    [
      "POST",
      "/profile-proposals/:id/apply",
      ({ params }) => {
        const proposal = need(state.proposals[params.id], `profile proposal ${params.id}`)
        if (proposal.status !== "open")
          throw fail(409, "not_open", `profile proposal ${proposal.id} is ${proposal.status}`)
        const current = profile(proposal.person)
        if (current.version !== proposal.base_version) {
          updateProposal({ ...proposal, status: "stale" }, "profile_proposal.updated")
          return Response.json({ expected: proposal.base_version, current: current.version }, { status: 409 })
        }
        // The proposal is marked applied before the profile's event, as the office does.
        const commit = blobId(`commit ${blobId(proposal.text)}`)
        updateProposal({ ...proposal, status: "applied", commit }, "profile_proposal.updated")
        return Response.json(writeProfile(proposal.person, proposal.text))
      },
    ],
    [
      "GET",
      "/events",
      ({ query }) => {
        let entry: Stream
        const body = new ReadableStream<Uint8Array>({
          start(ctl) {
            entry = { ctl, session: query.get("session") ?? undefined }
            streams.add(entry)
            ctl.enqueue(encoder.encode(": connected\n\n"))
          },
          cancel() {
            streams.delete(entry)
          },
        })
        return new Response(body, {
          headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
        })
      },
    ],
  ]

  function match(pattern: string, segs: string[]) {
    const want = pattern.split("/")
    if (want.length !== segs.length) return
    const params: Record<string, string> = {}
    for (const [i, w] of want.entries()) {
      if (w.startsWith(":")) params[w.slice(1)] = decodeURIComponent(segs[i])
      else if (w !== segs[i]) return
    }
    return params
  }

  async function handle(req: Request) {
    const url = new URL(req.url)
    const raw = url.pathname + url.search
    const text = req.method === "GET" ? "" : await req.text()
    let body: unknown
    try {
      body = text ? JSON.parse(text) : undefined
    } catch {
      return Response.json({ error: "invalid_body", message: "the body is not JSON" }, { status: 422 })
    }
    const authorization = req.headers.get("authorization")
    requests.push({
      method: req.method,
      path: decodeURIComponent(url.pathname) + url.search,
      raw,
      body,
      at: Date.now(),
      ...(authorization !== null && { authorization }),
    })
    let who: { actor: string; device: string | null } = { actor: ceo(), device: null }
    // Only the liveness probe and logging in are served without a token once the office enforces them.
    const open =
      url.pathname === "/health"
        ? req.method === "GET" || req.method === "HEAD"
        : url.pathname === "/login" && req.method === "POST"
    if (!open) {
      try {
        who = authenticate(authorization)
      } catch (e) {
        if (!(e instanceof Fail)) throw e
        return Response.json({ error: e.error, message: e.message }, { status: e.status })
      }
    }
    const segs = url.pathname.split("/")
    const found = routes.flatMap(([method, pattern, h]) => {
      const params = match(pattern, segs)
      return params && !missing.has(`${method} ${pattern}`) ? [{ method, pattern, h, params }] : []
    })
    if (!found.length)
      return Response.json({ error: "no_route", message: `no route ${req.method} ${url.pathname}` }, { status: 404 })
    const route = found.find((r) => r.method === req.method)
    if (!route)
      return Response.json(
        { error: "method_not_allowed", message: `${req.method} is not allowed on ${url.pathname}` },
        { status: 405, headers: { allow: found.map((r) => r.method).join(", ") } },
      )
    const key = `${route.method} ${route.pattern}`
    await holds.get(key)
    await holds.get(`${req.method} ${url.pathname}`)
    if (broken.has(key))
      return Response.json({ error: "internal", message: `${req.method} ${url.pathname} failed` }, { status: 500 })
    if (notImplemented.has(key) || notImplemented.has(`${req.method} ${url.pathname}`))
      return Response.json(
        { error: "not_implemented", message: `${req.method} ${url.pathname} is not implemented yet` },
        { status: 501 },
      )
    let res: Response
    try {
      res = await route.h({ params: route.params, query: url.searchParams, body, path: url.pathname, ...who })
    } catch (e) {
      if (!(e instanceof Fail)) throw e
      res = Response.json({ error: e.error, message: e.message }, { status: e.status })
    }
    await replyHolds.get(key)
    return res
  }

  const server = serveUnix(handle, opts.socket)

  return {
    socket: server.socket,
    /** The office's data; tests may edit it directly (no events are sent for direct edits). */
    state,
    /**
     * Every request received, in order: `path` is decoded and keeps the query string, `raw` is as sent, and `at` is
     * when it came in (ms since the epoch).
     */
    requests,
    /** Humans' passwords by handle; set one to give a human a password. */
    passwords,
    /** HQ's settings as `hq` gave them; read on every request, so a test may change them mid-run. */
    hq: hqOpts,
    /** Route keys (`"POST /sessions/:id/prompt"`) or exact paths (`"GET /sessions/S2/messages"`) answered with 501. */
    notImplemented,
    /** Codex card ids whose answer comes back stale, as when Codex no longer waits for the card. */
    staleOnAnswer,
    /** How the office refuses the next answer to a question, by its id: once, leaving the question as it is. */
    answerRefusals,
    /** How the next moves of an unread message fail once it is taken back, in order: `back` where it was, under a new
     *  id, or `lost`, its text given back. */
    moveFailures,
    /** The images the office keeps, as base64 by their path in the run (`media/a.png`); set one for a message's file
     *  part to be read back, and leave it out for its file to be gone. */
    media,
    unreadable,
    /** Route keys (`"GET /connections"`) answered with 500, as an office that hit an error. */
    broken,
    /** How the office refuses the next `POST /connections`, in order: each is sent as a 422 with that code. */
    refusals,
    /** Why the next sign-ins fail, in order: each fails with that message on its first read. */
    loginFailures,
    /**
     * The read that brings each next sign-in its code, in order: until then it waits with no URL or code, as the
     * office's does when the provider is slow to give one.
     */
    loginCodeReads,
    /** Adds a browser session for tests; returns it. */
    addBrowser,
    /** Subscription sign-ins by id, as they are now. */
    logins: () => [...logins.values()].map((l) => l.login),
    nextId,
    emit,
    live,
    addQuestion,
    addApproval,
    /** Adds or changes a run the run reader serves, and publishes its `run.updated`. */
    putRun,
    /** The SOP threads' inboxes, by id, as `GET /sessions/{id}/inboxes` serves them and their messages and values are
     *  sent; a thread missing here has a message inbox alone. */
    inboxes,
    /** The background calls each session's run has open, by id, as `GET /sessions/{id}/background` lists them and
     *  its cancel takes them away (those it names, or every one); a session missing here has none. */
    background,
    newSession,
    addInstrument,
    instrumentOutput,
    removeInstrument,
    replyEnded,
    expire,
    setStatus,
    /** Changes a session's fields and publishes `session.updated`, as the office does. */
    updateSession: (id: string, fields: Partial<Session>) => upsertSession({ ...session(id), ...fields, updated_at: now() }),
    propose,
    /** Writes an SSE comment line (`: text`) to every stream. */
    comment: (text: string) => write(`: ${text}\n\n`),
    ping: () => write(": ping\n\n"),
    /** Tells every stream to re-read state, then closes them (the office dropped its subscribers). */
    reset() {
      write("event: reset\ndata:\n\n")
      closeAll()
    },
    /** Closes every stream without a frame. */
    dropStreams: closeAll,
    /** The number of open event streams. */
    streams: () => streams.size,
    /**
     * Delays requests to a route (`"GET /sessions"`, `"GET /sessions/:id/messages"`) or, before
     * they are handled only, to an exact path (`"GET /connections/office/models"`) until the
     * returned release is called: before they are handled, or with `"reply"`, after (so the
     * reply is what the state was when the request came in).
     */
    hold(key: string, at: "request" | "reply" = "request") {
      const map = at === "request" ? holds : replyHolds
      let release!: () => void
      map.set(key, new Promise<void>((r) => (release = r)))
      return () => {
        map.delete(key)
        release()
      }
    },
    /** Calls `fn` after an interrupt, as the reply's driver: it stops the reply and calls `replyEnded`. */
    onInterrupt(fn: (sessionId: string) => void) {
      interrupts.push(fn)
    },
    /**
     * Calls `fn` after a prompt that starts a reply is recorded and the session is set busy (not for
     * a steer), and after a new profile manager session's first message (that session stays `starting`).
     */
    onPrompt(fn: (sessionId: string, req: { text: string }) => void) {
      prompts.push(fn)
    },
    stop() {
      closeAll()
      server.stop()
    },
  }
}
