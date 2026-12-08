// A fixture HQ for Playwright: the app as built into e2e/dist, served with the office's headers and static rules, and /api
// answered from in-memory state. It tests the app, not the office.
// Its security headers, the CSP among them, are the office's own, imported from HQ's guard.
import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { readAttachments } from "@opencorp/office/runtime/sessions/attachments"
import { HEADERS } from "@opencorp/office/server/hq/guard"
import { Attachment, MAX_ATTACHMENTS } from "@opencorp/protocol"
import type {
  BrowserSession, Question, RunDetail, RunEvent, RunNode, RunSummary, Session, SopForm, ThreadInboxes,
} from "@opencorp/protocol"
import { acme, session as sessionOf, source, type Data, type Source } from "./company"
import {
  detailOf, nodeDetails, nodeViews, runCalls, runLogs, runPages, summaryOf, viewOf, wholeEvents, type NodeDetails,
  type NodeViews, type RunCalls, type RunPages, type Runs,
} from "./runs"

/** The value after the command-line flag `name`, or undefined. */
function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}

/** The built app served: `--dist <dir>`, by default e2e/dist. */
const DIST = path.resolve(arg("--dist") ?? path.join(import.meta.dir, "dist"))
const port = Number(arg("--port") || 4791)
const build = JSON.parse(readFileSync(path.join(DIST, "build.json"), "utf8"))

/** `path` with its %-escapes decoded; an escape that isn't valid UTF-8 stays as it is, as uvicorn decodes paths. */
function decodePath(path: string) {
  return path.replace(/(%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
}

/** A file of the built app, index.html for a document navigation, or a plain 404, as the office serves them. */
function serveStatic(req: Request, url: URL): Response {
  // The office serves the app to GET and HEAD only.
  if (req.method !== "GET" && req.method !== "HEAD")
    return json(
      { error: "method_not_allowed", message: `${req.method} is not allowed on ${url.pathname}` },
      405,
      { allow: "GET, HEAD" },
    )
  const rel = decodePath(url.pathname).replace(/^\/+/, "")
  const file = path.join(DIST, rel)
  if (rel && !rel.split("/").includes("..") && existsSync(file) && statSync(file).isFile())
    return new Response(Bun.file(file), {
      headers: {
        ...HEADERS,
        "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      },
    })
  const dest = req.headers.get("sec-fetch-dest")
  if (rel.startsWith("assets/") || path.extname(rel) || (dest && dest !== "document"))
    return new Response("not found", { status: 404, headers: HEADERS })
  return new Response(Bun.file(path.join(DIST, "index.html")), { headers: { ...HEADERS, "cache-control": "no-cache" } })
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...HEADERS, ...headers } })

type Fixture = Data & {
  signedIn: boolean
  /** Codes that sign a browser in once, with who issued each. */
  codes: Record<string, string>
  /** Overrides for /api/health: another office key, another build, or no build at all. */
  health: { officeApi?: string; build?: string; app?: null }
  whoami: { person: string; device: string | null; ceo?: string | null }
  /** Milliseconds to hold a route's answer, by path ("/api/runs?parent" for reads of one run's children only). */
  delay: Record<string, number>
  /** A status to fail a route with (an `internal` error), or the whole error to answer, by path (as `delay`). */
  fail: Record<string, number | { status: number; error: string; message: string }>
  /** How many more times a read that replays the log answers 202 RunLoading (the office still reading it), by path. */
  loading: Record<string, number>
  /** Each human's password, by handle; an agent never has one. */
  passwords: Record<string, string>
  /** /api/login's throttle: `retryAfter` (seconds) answers every sign-in 429, `busy` answers 503. */
  login: { retryAfter: number | null; busy: boolean }
  /** The company repo, for Source. */
  source: Source
  /** Run Logs: the top-level runs and each run's children. */
  runs: Runs
  /** Each run's page (header, nodes, records), by run id. */
  runPages: RunPages
  /** The whole record GET /api/runs/{id}/events/{seq} answers, by run id and seq, where it differs from the page's. */
  wholeEvents: Record<string, Record<number, RunEvent>>
  /** What GET /api/runs/{id}/nodes/{seq} answers, by run id and seq, where it says more than the node's row. */
  nodeDetails: NodeDetails
  /** What GET /api/runs/{id}/nodes/{seq}/view answers, by run id and seq, where it says more than the node's detail. */
  nodeViews: NodeViews
  /** Agent nodes' model calls, by run id and node id. */
  calls: RunCalls
  /** An office older than Run Logs: /api/runs and everything under it answer 404 no_route. */
  noRuns: boolean
  /** Each employee's SOPs with their start's form, by handle; none when not given. */
  sops: Record<string, SopForm[]>
  /** Each SOP thread's inboxes, by session id; none when not given. */
  inboxes: Record<string, ThreadInboxes>
}
const fresh = (): Fixture => ({
  ...acme(), signedIn: false, codes: {}, health: {}, whoami: { person: "ngocbh", device: "web-abc123" }, delay: {},
  fail: {}, loading: {}, passwords: { ngocbh: "correct horse", ann: "ann's password" },
  login: { retryAfter: null, busy: false },
  source: source(),
  runs: runLogs(),
  runPages: runPages(runLogs()),
  wholeEvents: wholeEvents(),
  nodeDetails: nodeDetails(runPages(runLogs())),
  nodeViews: nodeViews(),
  calls: runCalls(),
  noRuns: false,
  sops: {},
  inboxes: {},
})
// `logins` keeps each sign-in's handle and label, never its password.
const emptyLog = () => ({ pairs: [] as unknown[], logins: [] as unknown[], logouts: 0, health: 0, costs: [] as string[], workItems: [] as string[], api: [] as string[],
  files: [] as { at: string; path: string }[], runs: [] as string[], runReads: [] as string[],
  /** A thread page's writes, each its method, path and body. */
  writes: [] as { method: string; path: string; body: unknown }[],
  /** The most reads of one run's children (`GET /api/runs?parent=`) in flight at once. */
  parentPeak: 0 })
let state = fresh()
let log = emptyLog()
let parentsInFlight = 0
let downUntil = 0

// Open event streams, written to by /__fixture/emit and ended by /__fixture/drop and /__fixture/reset.
const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
const enc = new TextEncoder()
function write(text: string) {
  for (const c of streams) {
    try {
      c.enqueue(enc.encode(text))
    } catch {
      streams.delete(c)
    }
  }
}
function closeAll() {
  for (const c of streams) {
    try {
      c.close()
    } catch {}
  }
  streams.clear()
}
setInterval(() => write(": ping\n\n"), 15_000) // as the office's 15 s ping

let seq = 0
/** A meta frame as the office writes it (`event`, `id`, `data`). */
function frame(e: { type: string; data: Record<string, unknown> }) {
  const event = { id: `E${String(++seq).padStart(25, "0")}`, at: new Date().toISOString(), subject_id: String(e.data.id ?? ""), ...e }
  return `event: meta\nid: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`
}

function health() {
  const app = state.health.app === null ? null : { build: state.health.build ?? build.build, api: build.api }
  return { ok: true, office: { api: state.health.officeApi ?? build.api }, app }
}

function events() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c
      streams.add(c)
      c.enqueue(enc.encode(": connected\n\n"))
    },
    cancel() {
      streams.delete(ctl)
    },
  })
  return new Response(body, { headers: { ...HEADERS, "content-type": "text/event-stream", "cache-control": "no-cache" } })
}

const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
const MAX_AGE = 30 * 86_400

/** A browser session as /api/pair and /api/login return it. */
function session(via: BrowserSession["via"], issued_by: string, label: string | null): BrowserSession {
  const at = new Date()
  return {
    id: "01JA1H0000000000000000000A", person: state.whoami.person, name: "web-abc123", label, via, issued_by,
    created_at: at.toISOString(), expires_at: new Date(at.getTime() + MAX_AGE * 1000).toISOString(), last_used_at: null,
  }
}

/** The session cookie the office sets on a sign-in. */
const cookie = () => ({ "set-cookie": `opencorp_hq_${port}=fixture; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MAX_AGE}` })

/** POST /api/login as the office answers it: one 401 for every failure, so nobody learns which handles exist. */
async function login(req: Request): Promise<Response> {
  const body = await req.json().catch(() => null)
  const keys = body && typeof body === "object" ? Object.keys(body) : []
  if (
    !body ||
    typeof body.handle !== "string" ||
    !HANDLE.test(body.handle) ||
    typeof body.password !== "string" ||
    !body.password ||
    keys.some((k) => !["handle", "password", "label"].includes(k)) ||
    (body.label != null && (typeof body.label !== "string" || body.label.length > 100))
  )
    return json({ error: "invalid_body", message: "the body isn't an HqLoginRequest" }, 422)
  const { handle, password, label = null } = body
  log.logins.push({ handle, label })
  if (state.login.retryAfter !== null)
    return json({ error: "too_many_attempts", message: "too many tries; wait, or run `opencorp hq --sign-in`" }, 429, {
      "retry-after": String(state.login.retryAfter),
    })
  if (state.login.busy) return json({ error: "busy", message: "the office is busy; try again" }, 503)
  const human = state.view.people.some((p) => p.handle === handle && p.kind === "human")
  if (!human || state.passwords[handle] !== password)
    return json({ error: "bad_credentials", message: "wrong handle or password" }, 401)
  state.signedIn = true
  state.whoami = { person: handle, device: "web-abc123" }
  return json(session("login", handle, label), 200, cookie())
}

/** POST /api/logout as the office's guard, then its route, answer it: ends the session and clears the cookie. */
function logout(req: Request): Response {
  if (!req.headers.get("origin")) return json({ error: "origin_not_allowed", message: "HQ's API answers only its own pages" }, 403)
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return json({ error: "json_required", message: "HQ's API takes only JSON bodies" }, 415)
  if (!state.signedIn) return json({ error: "sign_in_required", message: SIGN_IN }, 401)
  log.logouts++
  state.signedIn = false
  return json({ ok: true }, 200, { "set-cookie": `opencorp_hq_${port}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` })
}

const SIGN_IN =
  "Sign in with your handle and password, or run `opencorp hq --sign-in` on HQ's machine " +
  "(`opencorp hq NAME --sign-in` from another, NAME its destination) and open the link it prints."
const EXPIRED = "This link has expired or was already used. Run `opencorp hq --sign-in` again."

/** HQ's /api, as the office answers it, from `state`. */
async function api(req: Request, url: URL): Promise<Response> {
  const p = url.pathname
  log.api.push(p)
  if (Date.now() < downUntil) return json({ error: "office_unavailable", message: "the office is restarting" }, 503)
  // A read of one run's children also answers to the key "/api/runs?parent", so a test can hold or fail only those.
  const parentRead = p === "/api/runs" && url.searchParams.has("parent")
  const delay = (parentRead && state.delay["/api/runs?parent"]) || state.delay[p]
  if (parentRead) log.parentPeak = Math.max(log.parentPeak, ++parentsInFlight)
  try {
    if (delay) await Bun.sleep(delay)
  } finally {
    if (parentRead) parentsInFlight--
  }
  const fail = (parentRead && state.fail["/api/runs?parent"]) || state.fail[p]
  if (typeof fail === "number" && fail) return json({ error: "internal", message: `${p} failed` }, fail)
  if (typeof fail === "object") return json({ error: fail.error, message: fail.message }, fail.status)
  if (state.loading[p]) {
    state.loading[p] -= 1
    return json({ loading: true, retry_ms: 200 }, 202)
  }
  if (p === "/api/health") return log.health++, json(health())
  if (p === "/api/pair" && req.method === "POST") {
    const body = await req.json().catch(() => ({}))
    log.pairs.push(body)
    const issued_by = state.codes[body.code]
    if (!issued_by) return json({ error: "pair_code_invalid", message: EXPIRED }, 400)
    delete state.codes[body.code]
    state.signedIn = true
    return json(session("pair", issued_by, body.label ?? null), 200, cookie())
  }
  if (p === "/api/login" && req.method === "POST") return login(req)
  if (p === "/api/logout" && req.method === "POST") return logout(req)
  if (!state.signedIn) return json({ error: "sign_in_required", message: SIGN_IN }, 401)
  if (req.method === "POST") {
    const written = await threadWrite(req, p)
    if (written) return written
  }
  if (req.method !== "GET") return json({ error: "no_route", message: `no route ${req.method} ${p}` }, 404)
  if (state.noRuns && (p === "/api/runs" || p.startsWith("/api/runs/")))
    return json({ error: "no_route", message: `no route GET ${p}` }, 404)
  const workItem = /^\/api\/work-items\/([^/]+)$/.exec(p)?.[1]
  if (workItem) {
    log.workItems.push(workItem)
    const found = state.workItems[workItem]
    return found ? json(found) : json({ error: "not_found", message: `no work item ${workItem}` }, 404)
  }
  const inboxesOf = /^\/api\/sessions\/([^/]+)\/inboxes$/.exec(p)?.[1]
  if (inboxesOf) {
    const found = state.sessions.find((x) => x.id === inboxesOf)
    if (!found) return json({ error: "not_found", message: `no session ${inboxesOf}` }, 404)
    if (found.kind !== "sop") return json({ error: "not_supported", message: "only an SOP thread has inboxes to show" }, 422)
    return json(inboxesOfThread(inboxesOf))
  }
  const sopsOf = /^\/api\/people\/([^/]+)\/sops$/.exec(p)?.[1]
  if (sopsOf) return employeeRefusal(sopsOf) ?? json(state.sops[sopsOf] ?? [])
  const sessionId = /^\/api\/sessions\/([^/]+)$/.exec(p)?.[1]
  if (sessionId) {
    const found = state.sessions.find((x) => x.id === sessionId)
    return found ? json(found) : json({ error: "not_found", message: `no session ${sessionId}` }, 404)
  }
  const callPath = /^\/api\/runs\/([^/]+)\/calls(?:\/(.+)\/([^/]+))?$/.exec(p)
  if (callPath) return callRoute(url, callPath[1]!, callPath[2], callPath[3])
  const runPath = /^\/api\/runs\/([^/]+)(\/nodes|\/nodes\/([^/]+)(\/view)?|\/events|\/events\/(\d+)|\/log)?$/.exec(p)
  if (runPath) return runRoute(url, runPath[1]!, runPath[2] ?? "", runPath[5], runPath[3], !!runPath[4])
  switch (p) {
    case "/api/whoami":
      return json({ ceo: state.view.company?.ceo ?? null, ...state.whoami })
    case "/api/company":
      return json(state.view)
    case "/api/sessions": {
      const wanted = url.searchParams.getAll("status").flatMap((x) => x.split(","))
      const [kind, result] = [url.searchParams.get("kind"), url.searchParams.get("result")]
      if (result !== null && result !== "undismissed")
        return json({ error: "invalid_body", message: "result must be undismissed" }, 422)
      const waits = (x: Session) => (x.result ?? null) !== null && (x.result_dismissed_at ?? null) === null
      return json(state.sessions.filter((x) =>
        (!wanted.length || wanted.includes(x.status)) && (!kind || x.kind === kind) && (!result || waits(x))))
    }
    case "/api/questions":
      return json(state.questions.filter((q) => q.status === "open"))
    case "/api/costs": {
      const since = url.searchParams.get("since") ?? ""
      log.costs.push(since)
      return json({ since, people: state.costs })
    }
    case "/api/events":
      return events()
    case "/api/company/tree":
      return companyTree()
    case "/api/company/file":
      return companyFile(url)
    case "/api/runs":
      return listRuns(url)
  }
  // Everything else, GET /api/questions/{id} included, is off HQ's allowlist.
  return json({ error: "no_route", message: `no route GET ${p}` }, 404)
}

/** Who answers for `session`: its opener, else the CEO. */
const personOf = (session: Session) => session.opened_by ?? state.view.company?.ceo ?? null

/** A session's people, as the office has them: its opener (a thread's person) and the CEO. */
const peopleOf = (session: Session) =>
  [...new Set([personOf(session), state.view.company?.ceo ?? null])].filter((who): who is string => who !== null)

/** Who may dismiss `thread`'s result, as the office has it: its people, and those of the session it was started from. */
function dismissers(thread: Session): string[] {
  const from = thread.started_from ? state.sessions.find((x) => x.id === thread.started_from!.session_id) : undefined
  return [...new Set([...peopleOf(thread), ...(from ? peopleOf(from) : [])])]
}

/** SOP thread `id`'s inboxes: none unless a test gave them. */
const inboxesOfThread = (id: string): ThreadInboxes => state.inboxes[id] ?? { message: null, inboxes: [] }

/** Why the signed-in person may not start employee `handle`'s SOPs, in the office's order, as a response; null when
 *  they may: 404 for no such person, 422 `not_an_agent` for a human, 403 `not_allowed` for a starter who isn't a human
 *  who is the CEO or up the employee's manager chain (an agent on it passed, never counted). */
function employeeRefusal(handle: string): Response | null {
  const people = state.view.people
  const employee = people.find((x) => x.handle === handle)
  if (!employee) return json({ error: "not_found", message: `there's no @${handle} in the company` }, 404)
  if (employee.kind !== "agent") return json({ error: "not_an_agent", message: "the person has no main flow to chat with" }, 422)
  const me = state.whoami.person
  const seen = new Set<string>()
  let up = false
  for (let at = employee.manager; at !== null && !seen.has(at); ) {
    seen.add(at)
    const above = people.find((x) => x.handle === at)
    if (!above) break
    if (at === me) {
      up = above.kind === "human"
      break
    }
    at = above.manager
  }
  const human = people.find((x) => x.handle === me)?.kind === "human"
  if (!human || (me !== state.view.company?.ceo && !up)) {
    const message = `only the CEO or someone @${handle} reports to, directly or up the chain, may start @${handle}'s SOPs`
    return json({ error: "not_allowed", message }, 403)
  }
  return null
}

/** Statuses a session doesn't move on from. */
const ENDED = ["ended", "failed", "interrupted"]

/**
 * POST /api/sessions/{id}/prompt as the office answers it: text from anyone signed in, to the thread's message inbox
 * or the text inbox `inbox` names, and a value for a typed inbox from the thread's person alone; a thread that ended,
 * or whose start is queued, takes none. Images are checked as the office checks them before it resizes any, and a thread takes none.
 */
function prompt(id: string, body: any): Response {
  const text = body?.text ?? null
  const inbox = body?.inbox ?? null
  const attachments = body?.attachments ?? []
  if (
    !body || typeof body !== "object" ||
    Object.keys(body).some((k) => !["text", "inbox", "value", "attachments"].includes(k)) ||
    (text !== null && typeof text !== "string") || (inbox !== null && typeof inbox !== "string") ||
    !Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS ||
    !attachments.every((a) => Attachment.safeParse(a).success) ||
    (text === null && inbox === null && attachments.length === 0)
  )
    return json({ error: "invalid_body", message: "the body isn't a PromptRequest" }, 422)
  const thread = state.sessions.find((x) => x.id === id)
  if (!thread) return json({ error: "not_found", message: `no session ${id}` }, 404)
  if (thread.kind !== "sop") return json({ error: "not_supported", message: "HQ sends only to SOP threads" }, 422)
  try {
    readAttachments(attachments)
  } catch (error: any) {
    return json({ error: error.code, message: error.message }, error.status)
  }
  if (ENDED.includes(thread.status)) return json({ error: "not_live", message: `session ${id} has no live run` }, 409)
  if (attachments.length > 0) return json({ error: "not_supported", message: "an SOP thread takes no images" }, 422)
  if (thread.status === "queued")
    return json({ error: "queued", message: "this thread hasn't started yet: its start is queued; try again once it runs" }, 409)
  const person = personOf(thread)
  if (text === null && person !== state.whoami.person)
    return json({ error: "forbidden", message: `only @${person} may send values to this thread` }, 403)
  const name = inbox ?? inboxesOfThread(id).message
  const found = inboxesOfThread(id).inboxes.find((x) => x.name === name)
  if (!found)
    return json({ error: "no_inbox", message: `this thread's flow has ${inbox === null ? "no message inbox" : `no inbox ${inbox}`}` }, 409)
  if (text !== null && found.takes !== "text") return json({ error: "refused", message: `inbox ${name} takes values, not text` }, 422)
  if (text === null && found.takes === "text") return json({ error: "refused", message: `inbox ${name} takes messages: send it text` }, 422)
  return json({ ok: true })
}

/**
 * POST /api/people/{handle}/sops as the office answers it: a start of the SOP the employee lists, by the CEO or someone
 * up its chain, in an absolute folder that isn't `/` and the mode given (auto unless given), with only the inputs its
 * form takes and every one it requires; the new thread is queued, numbered per employee and SOP, its person the
 * signed-in person.
 */
function startSop(handle: string, body: any): Response {
  if (
    !body || typeof body !== "object" || Object.keys(body).some((k) => !["sop", "inputs", "cwd", "mode"].includes(k)) ||
    typeof body.sop !== "string" || !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(body.sop) ||
    (body.inputs !== undefined && (typeof body.inputs !== "object" || body.inputs === null || Array.isArray(body.inputs))) ||
    typeof body.cwd !== "string" || !body.cwd ||
    (body.mode !== undefined && !["auto", "default", "ask", "dontAsk"].includes(body.mode))
  )
    return json({ error: "invalid_body", message: "the body isn't a NewSopRequest" }, 422)
  const refused = employeeRefusal(handle)
  if (refused) return refused
  const { sop, cwd, mode = "auto" } = body as { sop: string; cwd: string; mode?: Session["mode"] }
  const inputs: Record<string, unknown> = body.inputs ?? {}
  if (!cwd.startsWith("/")) return json({ error: "invalid_body", message: "cwd is not an absolute path" }, 422)
  if (cwd === "/")
    return json({ error: "unsafe_workspace", message: "cwd can't be a workspace: it is the root (the office log has the paths)" }, 422)
  const form = (state.sops[handle] ?? []).find((x) => x.name === sop)
  if (!form) return json({ error: "unknown_sop", message: `@${handle} lists no SOP ${JSON.stringify(sop)}` }, 422)
  const takes = Object.keys((form.inputs.properties ?? {}) as object)
  const unknown = Object.keys(inputs).find((name) => !takes.includes(name))
  if (unknown !== undefined)
    return json({ error: "invalid_inputs", message: `the SOP ${sop} takes no input ${JSON.stringify(unknown)}` }, 422)
  const missing = ((form.inputs.required ?? []) as string[]).filter((name) => !(name in inputs))
  if (missing.length)
    return json({ error: "invalid_inputs", message: `the SOP ${sop}'s inputs don't fit: ${missing.map((name) => `${name} is required`).join("; ")}` }, 422)
  const n = state.sessions.filter((x) => x.person === handle && x.kind === "sop" && x.sop?.name === sop).length + 1
  const at = new Date().toISOString()
  const made = sessionOf(`T-${sop}-r${n}`, handle, "queued", { kind: "sop", name: `${sop} r${n}`, sop: { name: sop, inputs },
    opened_by: state.whoami.person, cwd, mode, created_at: at, updated_at: at })
  state.sessions.push(made)
  changed("session.created", made)
  return json(made)
}

/** Sends `type` for `data` on the event streams, as the office does once it changed. */
const changed = (type: string, data: Session | Question) => write(frame({ type, data: data as Record<string, unknown> }))

/**
 * A thread page's writes, as the office's guard and HQ's routes answer them, or null for any other path: Stop (only an
 * SOP or ask thread's people, kept as who stopped it), its result's dismiss (`dismissers`), an answer to an SOP thread's question that HQ
 * shows whole (only its addressee), "Answer it myself" (only the thread's person), a send to its inboxes (`prompt`),
 * and a start from a person's panel (`startSop`). Each one that acts sends its session's or question's update.
 */
async function threadWrite(req: Request, p: string): Promise<Response | null> {
  const stop = /^\/api\/sessions\/([^/]+)\/end$/.exec(p)?.[1]
  const dismiss = /^\/api\/sessions\/([^/]+)\/result\/dismiss$/.exec(p)?.[1]
  const answer = /^\/api\/questions\/([^/]+)\/answer$/.exec(p)?.[1]
  const take = /^\/api\/questions\/([^/]+)\/take$/.exec(p)?.[1]
  const send = /^\/api\/sessions\/([^/]+)\/prompt$/.exec(p)?.[1]
  const start = /^\/api\/people\/([^/]+)\/sops$/.exec(p)?.[1]
  if (!stop && !dismiss && !answer && !take && !send && !start) return null
  if (!req.headers.get("origin")) return json({ error: "origin_not_allowed", message: "HQ's API answers only its own pages" }, 403)
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return json({ error: "json_required", message: "HQ's API takes only JSON bodies" }, 415)
  const body = await req.json().catch(() => null)
  log.writes.push({ method: req.method, path: p, body })
  if (send) return prompt(send, body)
  if (start) return startSop(start, body)
  const me = state.whoami.person
  if (take) {
    const at = state.questions.findIndex((q) => q.id === take)
    const q = state.questions[at]
    if (!q) return json({ error: "not_found", message: `no question ${take}` }, 404)
    const asker = state.sessions.find((x) => x.id === q.session_id)
    if (asker?.kind !== "sop") return json({ error: "not_supported", message: "HQ acts only on an SOP thread's questions" }, 422)
    const person = personOf(asker)
    if (person !== me) return json({ error: "forbidden", message: `only @${person} may take this question` }, 403)
    if (q.status !== "open") return json({ error: "not_open", message: `question ${take} is ${q.status}` }, 409)
    const taken: Question = { ...q, addressee: me, addressee_session: null, fallback_note: `@${me} took the question`,
      updated_at: new Date().toISOString() }
    state.questions[at] = taken
    changed("question.updated", taken)
    return json(taken)
  }
  if (answer) {
    const kinds = ["option", "text"]
    if (!body || typeof body !== "object" || !("answer" in body) || !kinds.includes(body.answer_kind))
      return json({ error: "invalid_body", message: "the body isn't an AnswerRequest" }, 422)
    const at = state.questions.findIndex((q) => q.id === answer)
    const q = state.questions[at]
    if (!q) return json({ error: "not_found", message: `no question ${answer}` }, 404)
    if (state.sessions.find((x) => x.id === q.session_id)?.kind !== "sop")
      return json({ error: "not_supported", message: "HQ acts only on an SOP thread's questions" }, 422)
    if (q.source === "approval" || q.source === "harness")
      return json({ error: "not_supported", message: "answer this card in the TUI, which shows the whole call" }, 422)
    if (q.addressee !== me || q.addressee_session) return json({ error: "forbidden", message: `only @${q.addressee} may answer this question` }, 403)
    if (q.status !== "open") return json({ error: "not_open", message: "the question isn't open" }, 409)
    const done: Question = { ...q, status: "answered", answer: body.answer, answer_kind: body.answer_kind,
      answered_by: me, updated_at: new Date().toISOString() }
    state.questions[at] = done
    changed("question.updated", done)
    return json(done)
  }
  const id = (stop ?? dismiss)!
  const at = state.sessions.findIndex((x) => x.id === id)
  const session = state.sessions[at]
  if (!session) return json({ error: "not_found", message: `no session ${id}` }, 404)
  if (stop) {
    if (session.kind !== "sop" && session.kind !== "ask")
      return json({ error: "not_supported", message: "HQ stops only SOP and ask threads" }, 422)
    const may = peopleOf(session)
    if (!may.includes(me))
      return json({ error: "forbidden", message: `only ${may.map((who) => `@${who}`).join(" or ")} may stop this thread` }, 403)
    const ended: Session = { ...session, status: "ended", waiting_on: [], capped: false, updated_at: new Date().toISOString(),
      result: session.kind === "sop" ? "Stopped before it finished." : null, ended_by: me }
    state.sessions[at] = ended
    changed("session.updated", ended)
    // Its run is cancelled, which Run Logs shows as interrupted.
    const runId = session.run_ids?.at(-1)
    const page = runId === undefined ? undefined : state.runPages[runId]
    if (page) {
      page.detail = { ...page.detail, run: { ...page.detail.run, status: "interrupted", current_nodes: [] } }
      const { run_id, session_id, parent_run_id } = page.detail.run
      write(frame({ type: "run.updated", data: { run_id, session_id, parent_run_id, status: "interrupted", current_nodes: [] } }))
    }
    return json({ ok: true })
  }
  const may = dismissers(session)
  if (session.kind === "sop" && !may.includes(me)) {
    return json({ error: "forbidden", message: `only ${may.map((who) => `@${who}`).join(" or ")} may dismiss its result` }, 403)
  }
  if (session.kind !== "sop") return json({ error: "not_supported", message: "this session has no result" }, 422)
  const at2 = new Date().toISOString()
  const kept: Session = { ...session, result_dismissed_at: at2, result_dismissed_by: me, updated_at: at2 }
  state.sessions[at] = kept
  changed("session.updated", kept)
  return json(kept)
}

/** GET /api/company/tree: HEAD's listing; the office then serves files at its commit (the last 8 HEADs listed). */
function companyTree(): Response {
  const src = state.source
  const id = src.tree.commit.id
  if (src.serve) src.served = [id, ...src.served.filter((x) => x !== id)].slice(0, 8)
  return json(src.tree)
}

/** GET /api/company/file?at=&path=, with the office's three errors: 409 stale_commit, 400 bad_path, 404 no_file. */
function companyFile(url: URL): Response {
  const at = url.searchParams.get("at") ?? ""
  const path = url.searchParams.get("path") ?? ""
  log.files.push({ at, path })
  // The office's order: the path's shape, then the commit, then the listing.
  if (!path || path.startsWith("/") || path.endsWith("/") || path.split("/").some((s) => !s || s === "." || s === ".."))
    return json({ error: "bad_path", message: "the path isn't repo-relative and /-separated" }, 400)
  if (!state.source.served.includes(at))
    return json({ error: "stale_commit", message: "that commit isn't served any more; read the tree again" }, 409)
  const file = state.source.files[path]
  if (!file) return json({ error: "no_file", message: `${path} isn't a file at ${at}` }, 404)
  // Every key, as the office's model_dump(mode="json") writes them.
  return json({ path, commit: at, text: null, target: null, reason: null, rewritten: false, ...file })
}

const RUN_STATUSES = ["running", "waiting", "idle", "finished", "failed", "interrupted"]

/** GET /api/runs as the office answers it: top-level runs newest first, each with `children_total` and no children, a
 * parent shown when it or a child matches, `limit` (50) at a time from `before`; `?parent=` pages one run's children
 * that match, the same way. `status` is a comma-separated list (any matches); `since` (inclusive) and `until`
 * (exclusive) bound `launched_at`; `recent` keeps open runs (running, waiting, idle) and those launched at or after it,
 * and can't go with `since` or `until`; a bad one of these is a 422. */
function listRuns(url: URL): Response {
  const p = url.searchParams
  log.runs.push(url.search)
  const [flow, person, q] = ["flow", "person", "q"].map((k) => p.get(k))
  const statuses = p.get("status")?.split(",") ?? []
  const unknown = statuses.find((s) => !RUN_STATUSES.includes(s))
  if (unknown !== undefined) return json({ error: "invalid_body", message: `unknown status ${unknown}` }, 422)
  const [since, until, recent] = ["since", "until", "recent"].map((k) => (p.has(k) ? Date.parse(p.get(k)!) : null))
  if (Number.isNaN(since) || Number.isNaN(until) || Number.isNaN(recent))
    return json({ error: "invalid_body", message: "since, until and recent are ISO timestamps" }, 422)
  if (recent !== null && (since !== null || until !== null))
    return json({ error: "invalid_body", message: "recent can't be combined with since or until" }, 422)
  const open = (r: RunSummary) => ["running", "waiting", "idle"].includes(r.status)
  const match = (r: RunSummary) =>
    (!flow || r.flow === flow) && (!person || r.driver === person || (r.participants ?? []).includes(person)) &&
    (!statuses.length || statuses.includes(r.status)) && (!q || r.run_id.includes(q.toUpperCase())) &&
    (since === null || Date.parse(r.launched_at) >= since) && (until === null || Date.parse(r.launched_at) < until) &&
    (recent === null || open(r) || Date.parse(r.launched_at) >= recent)
  const kids = (id: string) => state.runs.children[id] ?? []
  const parent = p.get("parent")
  let shown: RunSummary[]
  if (parent) {
    if (!summaryOf(state.runs, parent)) return json({ error: "not_found", message: `no run ${parent}` }, 404)
    shown = kids(parent).filter(match)
  } else
    shown = state.runs.runs
      .filter((r) => match(r) || kids(r.run_id).some(match))
      .map((r) => ({ ...r, children: [], children_total: kids(r.run_id).length }))
  const before = p.get("before")
  const from = before ? shown.findIndex((r) => r.run_id < before) : 0
  const limit = Number(p.get("limit") ?? 50)
  const page = from < 0 ? [] : shown.slice(from, from + limit)
  const more = from >= 0 && from + limit < shown.length
  return json({ runs: page, next: more ? page[page.length - 1]!.run_id : null })
}

/** One run's routes as the office answers them, from `state.runPages`; `nodeSeq` is a node detail's start seq, its view
 *  when `view`. */
function runRoute(url: URL, id: string, rest: string, seq: string | undefined, nodeSeq?: string, view = false): Response {
  log.runReads.push(`${id}${rest}${url.search}`)
  const page = state.runPages[id]
  if (!page) return json({ error: "not_found", message: `no run ${id}` }, 404)
  const { log_state, log_message } = page.detail
  if (rest === "") return json(page.detail)
  // The download comes before the log-state checks: a log this office can't read still downloads.
  if (rest === "/log")
    return new Response(page.events.map((e) => JSON.stringify(e)).join("\n") + "\n", { headers: { ...HEADERS,
      "content-type": "application/x-ndjson", "content-disposition": `attachment; filename="${id}.jsonl"` } })
  if (log_state === "not_started" || log_state === "missing") return json({ error: "no_log", message: "this run has no log" }, 404)
  if (log_state === "unsupported_schema") return json({ error: "unsupported_schema", message: log_message }, 409)
  if (rest === "/nodes") {
    const before = url.searchParams.get("before")
    const older = page.nodes.filter((n) => before === null || n.seq < Number(before))
    const shown = older.slice(0, 8) // the office's page is 1,000; 8 here, so unfolding older pages is tested
    const low = shown.length ? shown[shown.length - 1]!.seq : 0
    return json({ nodes: shown, dividers: page.dividers.filter((d) => d.seq >= low && (before === null || d.seq < Number(before))),
                  next_before: older.length > shown.length ? low : null, dropped: false })
  }
  if (nodeSeq !== undefined && !/^[0-9]+$/.test(nodeSeq))
    return json({ error: "invalid_body", message: "seq must be an integer from 0 to 9007199254740991" }, 422)
  if (page.fail) return json({ error: page.fail, message: `${page.fail} here` }, 503)
  if (nodeSeq !== undefined) {
    const at = Number(nodeSeq)
    const found = page.nodes.find((n) => n.seq === at)
    if (!found) return json({ error: "not_found", message: `run ${id} has no node attempt at record ${at}` }, 404)
    const detail = state.nodeDetails[id]?.[at] ?? detailOf(page, found)
    return json(view ? (state.nodeViews[id]?.[at] ?? viewOf(detail)) : detail)
  }
  if (rest === "/events") {
    const after = Number(url.searchParams.get("after") ?? -1)
    const events = page.events.filter((e) => e.seq > after)
    // The office's page is 500 records; 4 here, so loading more is tested.
    return json({ events: events.slice(0, 4), next_after: events.length > 4 ? events[3]!.seq : null, cut: false })
  }
  if (seq !== undefined) {
    const found = state.wholeEvents[id]?.[Number(seq)] ?? page.events.find((e) => e.seq === Number(seq))
    return found ? json(found) : json({ error: "not_found", message: `run ${id} has no record ${seq}` }, 404)
  }
  return json({ error: "not_found", message: `no route ${url.pathname}` }, 404)
}

/** A run's model calls as the office answers them, from `state.calls`: `?node=` lists a node's, and `node` (its
 * segments as the path's, percent-encoded) with `n` (any attempt's) is one call. */
function callRoute(url: URL, id: string, node: string | undefined, n: string | undefined): Response {
  const page = state.runPages[id]
  if (!page) return json({ error: "not_found", message: `no run ${id}` }, 404)
  const { log_state, log_message } = page.detail
  if (log_state === "not_started" || log_state === "missing") return json({ error: "no_log", message: "this run has no log" }, 404)
  if (log_state === "unsupported_schema") return json({ error: "unsupported_schema", message: log_message }, 409)
  const byNode = state.calls[id] ?? {}
  if (node === undefined) {
    const wanted = url.searchParams.get("node")
    if (!wanted) return json({ error: "invalid_body", message: "node is required: the agent node whose calls to list" }, 422)
    return json({ calls: byNode[wanted]?.list ?? [] })
  }
  if (!/^[0-9]+$/.test(n!) || Number(n) < 1)
    return json({ error: "invalid_body", message: "n must be an integer from 1 to 9007199254740991" }, 422)
  const name = node.split("/").map(decodeURIComponent).join("/")
  const at = Number(n)
  const found = byNode[name]?.calls.find((call) => call.attempts.some((attempt) => attempt.n === at))
  return found ? json(found) : json({ error: "not_found", message: `run ${id} has no such model call` }, 404)
}

/** /__fixture/*: how tests set the office up and read what the app asked for. */
async function control(req: Request, url: URL): Promise<Response> {
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {}
  switch (url.pathname) {
    case "/__fixture/reset":
      state = fresh()
      log = emptyLog()
      downUntil = 0
      closeAll()
      return json({ ok: true })
    case "/__fixture/set": {
      // `view` and `source` merge into theirs; anything else replaces the key.
      const { view, source, ...rest } = body
      Object.assign(state, rest)
      if (view) state.view = { ...state.view, ...view }
      if (source) state.source = { ...state.source, ...source }
      return json({ ok: true })
    }
    case "/__fixture/code":
      state.codes[body.code] = body.issued_by ?? "ngocbh"
      return json({ ok: true })
    case "/__fixture/log":
      return json(log)
    case "/__fixture/emit":
      write(frame(body.event))
      return json({ ok: true })
    case "/__fixture/drop":
      downUntil = Date.now() + (body.ms ?? 0)
      closeAll()
      return json({ ok: true })
    case "/__fixture/run": {
      // Changes one run's page: `detail` merges into its header (`detail.run` into its summary); `add` puts newer
      // node attempts before its others; `update` replaces attempts by seq (one that ended since); `addEvents` puts
      // newer records after its others; `details` (by seq) are its nodes' details where they say more than a row, and
      // `views` their views where they say more than a detail; `fail` is an error code its record and node reads
      // answer with (null for none). A run with no page gets one from its summary.
      const summary = summaryOf(state.runs, body.id)!
      const page = (state.runPages[body.id] ??= { nodes: [], dividers: [], events: [], detail: { run: summary,
        parent: null, repo_commit: "a".repeat(40), usage: null, models: {}, log_state: "ok" } as RunDetail })
      const { run, ...rest } = body.detail ?? {}
      page.detail = { ...page.detail, ...rest, run: { ...page.detail.run, ...run } }
      if (body.add) page.nodes = [...body.add, ...page.nodes]
      if (body.update) page.nodes = page.nodes.map((n) => body.update.find((u: RunNode) => u.seq === n.seq) ?? n)
      if ("fail" in body) page.fail = body.fail
      if (body.addEvents) page.events = [...page.events, ...body.addEvents]
      if (body.details) state.nodeDetails[body.id] = { ...state.nodeDetails[body.id], ...body.details }
      if (body.views) state.nodeViews[body.id] = { ...state.nodeViews[body.id], ...body.views }
      return json({ ok: true })
    }
  }
  return json({ error: "no_route" }, 404)
}

Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 0, // event streams stay quiet for longer than Bun's 10 s default
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname.startsWith("/__fixture/")) return control(req, url)
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return api(req, url)
    return serveStatic(req, url)
  },
})
