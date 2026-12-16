/** Session routes: listing, reading, the current turn, and session actions; and SOP threads' starts, from a chat or
 *  the home screen, with their forms and inboxes. */
import {
  Ack,
  Attachment,
  BackgroundCalls,
  CancelBackgroundReply,
  CancelBackgroundRequest,
  CostCapRequest,
  CreateSessionRequest,
  DeliveryReply,
  type ErrorCode,
  InterruptRequest,
  Message,
  MessagePage,
  NewSopRequest,
  PromptRequest,
  Session,
  SetDeliveryRequest,
  SetModeRequest,
  SetModelRequest,
  SopForm,
  StartSopRequest,
  ThreadInboxes,
  Ulid,
} from "@opencorp/protocol"
import { z } from "zod"
import { HarnessError } from "../../runtime/sessions/state.ts"
import { checkAttachments } from "../../runtime/sessions/attachments.ts"
import { strip } from "../../util/redact.ts"
import type { SessionHarness } from "../../runtime/sessions/harness.ts"
import { checkAct, checkDismiss, checkPeople, dismissersAt, peopleAt } from "../../runtime/sessions/people.ts"
import { checkRaise } from "../../runtime/sessions/cap.ts"
import { pageOf, type TranscriptPage } from "../../features/chat/transcript.ts"
import type { SessionRecord } from "../../runtime/store/store.ts"
import { actingPerson } from "../auth.ts"
import { HttpError, type Params, PROMPT_MAX_BODY, type Route } from "../http.ts"
import type { RequestContext } from "../office.ts"

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500

/** `raw` as a page size: digits only, from 1 to MAX_LIMIT; DEFAULT_LIMIT when absent. */
function limit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : 0
  if (n < 1 || n > MAX_LIMIT)
    throw new HttpError(422, "invalid_body", `limit must be an integer from 1 to ${MAX_LIMIT}`)
  return n
}

/** Sessions, most recently updated first, optionally for one person, kind and folder, and in the given statuses.
 *
 *  `status` may repeat or be comma-separated (`?status=busy,idle`), as on `/questions`. `cwd` is a folder's resolved
 *  path, as sessions store it. `result=undismissed` keeps only the threads whose result waits to be dismissed (422 for
 *  any other value). A repeated `person`, `kind`, `cwd`, `result` or `limit` counts its last value, as Starlette's
 *  `get` reads it. */
export function listSessions(ctx: RequestContext) {
  const q = ctx.query
  const statuses = q
    .getAll("status")
    .flatMap((raw) => raw.split(","))
    .map(strip)
    .filter((s) => s !== "")
  // An empty value is passed on as Python's was (`?person=` matches no session), unlike `/questions`' empty
  // `session`.
  const last = (name: string) => q.getAll(name).at(-1)
  const result = last("result")
  if (result !== undefined && result !== "undismissed")
    throw new HttpError(422, "invalid_body", "result must be undismissed")
  return ctx.office.store.listSessions({
    person: last("person"),
    status: statuses.length > 0 ? statuses : undefined,
    kind: last("kind"),
    cwd: last("cwd"),
    undismissed: result === "undismissed",
    limit: limit(last("limit")),
  })
}

/** The stored session `id`, or 404. */
function stored(ctx: RequestContext, id: string): SessionRecord {
  const found = ctx.office.store.getSession(id)
  if (found === undefined) throw new HttpError(404, "not_found", `no session ${id}`)
  return found
}

/** One session. */
export function getSession(ctx: RequestContext, params: Params) {
  return stored(ctx, params.id!)
}

/** The office's session harness; 501 if this office runs none. The message names the route pattern because a
 *  handler can't see its request path. */
export function harness(ctx: RequestContext, route: string): SessionHarness {
  const found = ctx.office.harness
  if (found === undefined) throw new HttpError(501, "not_implemented", `${route} is not implemented yet`)
  return found
}

/** Runs a harness call; a `HarnessError` becomes an `HttpError` with its status, code and message. */
export async function harnessCall<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof HarnessError) throw new HttpError(error.status, error.code as ErrorCode, error.message)
    throw error
  }
}

/** What a client reads of a session before following its live events: a yian chat's transcript or a Codex
 *  session's current turn, whole or a page of it (`messagesReply`). 404 comes first: Python's transcript read was a
 *  store read, with no harness. */
export async function listMessages(ctx: RequestContext, params: Params) {
  const session = stored(ctx, params.id!)
  const actor = harness(ctx, "GET /sessions/:id/messages")
  const paged = actor.messagesPage?.bind(actor)
  return messagesReply(
    ctx.query,
    session.id,
    () => harnessCall(() => actor.messages(session.id)),
    paged && ((limit, before) => harnessCall(() => paged(session.id, limit, before))),
  )
}

/** The longest cursor a page gives: a message id is far shorter. */
const MAX_CURSOR = 1024

/** What a page's cursor holds: the session and the id of the message the next, older page ends before. */
const Cursor = z.strictObject({ session: Ulid, id: Message.shape.id })

/** A page's cursor: `Cursor` as base64url JSON. */
function cursor(sessionId: string, messageId: string): string {
  return Buffer.from(JSON.stringify({ session: sessionId, id: messageId })).toString("base64url")
}

/** The message id `raw`, a page's cursor, names in session `sessionId`; 400 `bad_cursor` for anything a page of this
 *  session didn't give. Its text echoes nothing of the request. */
function cursorId(raw: string, sessionId: string): string {
  const bad = () => new HttpError(400, "bad_cursor", "before isn't a cursor a page of this session's messages gave")
  if (raw.length > MAX_CURSOR || !/^[A-Za-z0-9_-]+$/.test(raw)) throw bad()
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))
  } catch {
    throw bad()
  }
  const parsed = Cursor.safeParse(value)
  if (!parsed.success) throw bad()
  if (parsed.data.session !== sessionId) {
    throw new HttpError(400, "bad_cursor", "before is a cursor of another session's messages")
  }
  return parsed.data.id
}

/**
 * Session `sessionId`'s messages as `query` asks for them, from `read`. With neither `limit` nor `before`, all of
 * them. Otherwise a page, as upstream's message list pages: the newest `limit` (from 1 to MAX_LIMIT, DEFAULT_LIMIT
 * when absent; 422 otherwise) before the message `before` names, or the newest of all, oldest first, with `next`, the
 * cursor of the page before it, null at the first message. A cursor names a message, so newer ones arriving don't
 * move it; one this session's pages didn't give, or whose message the transcript no longer has, is 400 `bad_cursor`.
 * `readPage`, when given, reads the page itself (`pageOf`'s), and `read` is cut into it otherwise. The no-office host
 * serves its session's messages through it too.
 */
export async function messagesReply(
  query: URLSearchParams,
  sessionId: string,
  read: () => Promise<Message[]>,
  readPage?: (limit: number, before: string | null) => Promise<TranscriptPage | null>,
): Promise<Message[] | MessagePage> {
  const last = (name: string) => query.getAll(name).at(-1)
  const [rawLimit, rawBefore] = [last("limit"), last("before")]
  if (rawLimit === undefined && rawBefore === undefined) return read()
  const n = limit(rawLimit)
  const before = rawBefore === undefined ? null : cursorId(rawBefore, sessionId)
  const page = readPage === undefined ? pageOf(await read(), n, before) : await readPage(n, before)
  if (page === null) {
    throw new HttpError(400, "bad_cursor", "before names a message this session's transcript no longer has")
  }
  return { messages: page.messages, next: page.next === null ? null : cursor(sessionId, page.next) }
}

/** Start a person's main chat in a folder, opened by the request's person, on the model the office chooses. */
export function createSession(ctx: RequestContext, _params: Params, body: unknown) {
  const { person, cwd, harness: kind, connection, model } = body as z.output<typeof CreateSessionRequest>
  const actor = harness(ctx, "POST /sessions")
  const openedBy = actingPerson(ctx)
  return harnessCall(() => actor.startSession(person, cwd, { harness: kind, openedBy, connection, model }))
}

/** Send a message: the next turn, an answer to the model's question, a steer, or queued. An SOP thread's goes to the
 *  inbox the request names, or its message inbox; a value goes to the typed inbox it names, from the thread's person
 *  only. */
export async function prompt(ctx: RequestContext, params: Params, body: unknown) {
  const { text, inbox, value, attachments } = body as z.output<typeof PromptRequest>
  const images = await harnessCall(() => checkAttachments(attachments, ctx.office.resizer))
  const actor = harness(ctx, "POST /sessions/:id/prompt")
  const by = actingPerson(ctx)
  if (text !== null || images.length > 0) {
    await harnessCall(() => actor.prompt(params.id!, text, { by, inbox, images }))
    return { ok: true }
  }
  if (actor.sendValue === undefined) throw new HttpError(422, "not_supported", "this office's sessions take no values")
  // The schema has a value name its inbox.
  await harnessCall(() => actor.sendValue!(params.id!, inbox!, value, { by }))
  return { ok: true }
}

/** Steer the running reply (a prompt when none is running). A message that names an inbox or sends a value, an SOP
 *  thread's, is a prompt. */
export async function steer(ctx: RequestContext, params: Params, body: unknown) {
  const { text, inbox, attachments } = body as z.output<typeof PromptRequest>
  if (inbox !== null) return prompt(ctx, params, body)
  const images = await harnessCall(() => checkAttachments(attachments, ctx.office.resizer))
  const actor = harness(ctx, "POST /sessions/:id/steer")
  const by = actingPerson(ctx)
  await harnessCall(() => actor.steer(params.id!, text, { by, images }))
  return { ok: true }
}

/** Queue a message for the next turn: the running reply never reads it. Anyone who may prompt may queue. Only a chat
 *  keeps a queue: a message that names an inbox or sends a value is refused. */
export async function queue(ctx: RequestContext, params: Params, body: unknown) {
  const { text, inbox, attachments } = body as z.output<typeof PromptRequest>
  const images = await harnessCall(() => checkAttachments(attachments, ctx.office.resizer))
  if (inbox !== null) throw new HttpError(422, "not_supported", "only a chat's messages are queued")
  const actor = harness(ctx, "POST /sessions/:id/queue")
  const by = actingPerson(ctx)
  if (actor.queue === undefined) throw new HttpError(422, "not_supported", "this office's sessions keep no queue")
  await harnessCall(() => actor.queue!(params.id!, text, { by, images }))
  return { ok: true }
}

/** Move one of the acting person's unread messages to steer the running reply or to wait for the next turn; only the
 *  chat's approver may. A send there that fails is a reply that says why, with the text when the message went back
 *  nowhere. */
export async function setDelivery(ctx: RequestContext, params: Params, body: unknown) {
  const { delivery } = body as z.output<typeof SetDeliveryRequest>
  const actor = harness(ctx, "PATCH /sessions/:id/inbox/:message")
  const by = actingPerson(ctx)
  if (actor.setDelivery === undefined) throw new HttpError(422, "not_supported", "this office's sessions keep no queue")
  return harnessCall(() => actor.setDelivery!(params.id!, params.message!, delivery, { by }))
}

/** Take back one of the acting person's unread messages, steer or queued, before the run reads it; only the chat's
 *  approver may. */
export async function withdraw(ctx: RequestContext, params: Params) {
  const actor = harness(ctx, "DELETE /sessions/:id/inbox/:message")
  const by = actingPerson(ctx)
  if (actor.withdraw === undefined) throw new HttpError(422, "not_supported", "this office's sessions keep no queue")
  await harnessCall(() => actor.withdraw!(params.id!, params.message!, { by }))
  return { ok: true }
}

/** The bytes of image `k` (from 1) of one of the acting person's messages, unread, read or taken back: 404 `not_found`
 *  for anyone else's, and `media_gone` once its file is gone. */
export async function file(ctx: RequestContext, params: Params) {
  const actor = harness(ctx, "GET /sessions/:id/messages/:message/files/:k")
  const by = actingPerson(ctx)
  const k = /^[0-9]{1,6}$/.test(params.k!) ? Number(params.k) : 0
  if (actor.file === undefined) throw new HttpError(422, "not_supported", "this office's sessions keep no images")
  return harnessCall(() => actor.file!(params.id!, params.message!, k, { by }))
}

/** Esc, as the request's person, who must be one of the session's people (`mayAct`): stop the running reply and its
 *  calls, of the turn the view that names `seen`, its newest message, showed; the session stays open. */
export async function interrupt(ctx: RequestContext, params: Params, body: unknown) {
  const { seen } = body as z.output<typeof InterruptRequest>
  const actor = harness(ctx, "POST /sessions/:id/interrupt")
  const by = actingPerson(ctx)
  await mayAct(ctx, params.id!, by, "press Esc on")
  await harnessCall(() => actor.interrupt(params.id!, { by, seen }))
  return { ok: true }
}

/** The background calls of the session's run still open, for the request's person, who must be one of the session's
 *  people (`mayAct`): what Ctrl+X Ctrl+K would cancel. */
export async function backgroundCalls(ctx: RequestContext, params: Params) {
  const actor = harness(ctx, "GET /sessions/:id/background")
  const by = actingPerson(ctx)
  await mayAct(ctx, params.id!, by, "see the background calls of")
  if (actor.backgroundCalls === undefined) throw new HttpError(422, "not_supported", NO_BACKGROUND)
  return { calls: await harnessCall(() => actor.backgroundCalls!(params.id!)) }
}

/** Ctrl+X Ctrl+K, as the request's person, who must be one of the session's people (`mayAct`): cancel the background
 *  calls of the session's run still open that the body names (those the first press listed), or every one, and say how
 *  many. The reply goes on; Esc stops it. */
export async function cancelBackground(ctx: RequestContext, params: Params, body: unknown) {
  const { handles } = body as z.output<typeof CancelBackgroundRequest>
  const actor = harness(ctx, "POST /sessions/:id/background/cancel")
  const by = actingPerson(ctx)
  await mayAct(ctx, params.id!, by, "cancel the background calls of")
  if (actor.cancelBackground === undefined) throw new HttpError(422, "not_supported", NO_BACKGROUND)
  return harnessCall(() => actor.cancelBackground!(params.id!, { by, handles }))
}

/** Why an office whose sessions leave no calls in the background refuses their routes. */
const NO_BACKGROUND = "this office's sessions run no background calls"

/**
 * Refused before anything else happens unless `by` is one of the people of session `id` (`checkAct`): a chat's
 * opener and the CEO at HEAD, the employee's approver (else 403 `not_your_chat`); an SOP or ask thread's person and the CEO (else 403
 * `forbidden`). A Codex or Claude Code session does the work of the chat or thread it is an instrument of, whose
 * people act on it. A session that doesn't exist passes, for the harness's 404; the harness checks again.
 */
async function mayAct(ctx: RequestContext, id: string, by: string, what: string): Promise<void> {
  const { store, snapshots } = ctx.office
  const session = store.getSession(id)
  if (session !== undefined) await harnessCall(() => checkAct(snapshots, store, session, by, what))
}

/** End the session as the request's person, who must be one of its people (`mayAct`), interrupting a busy reply
 *  first; a session already ending is left as it is. An SOP or ask thread's End is its Stop. */
export async function end(ctx: RequestContext, params: Params) {
  const actor = harness(ctx, "POST /sessions/:id/end")
  const by = actingPerson(ctx)
  await mayAct(ctx, params.id!, by, "end")
  await harnessCall(() => actor.end(params.id!, { by }))
  return { ok: true }
}

/** Continue an ended Codex session on its thread, as a new session opened by the request's person. */
export function continueSession(ctx: RequestContext, params: Params) {
  const actor = harness(ctx, "POST /sessions/:id/continue")
  const by = actingPerson(ctx)
  return harnessCall(() => actor.continueSession(params.id!, { by }))
}

/** Set the cost cap of the session's cap tree, its root's, as the request's person; it must be above the tree's cost so
 *  far. Held turns go on, in every thread of the tree. Only the root's approver or the manager of its person may (403
 *  `forbidden`, before anything else happens); the harness checks again. */
export async function costCap(ctx: RequestContext, params: Params, body: unknown) {
  const { cost_cap_usd } = body as z.output<typeof CostCapRequest>
  const actor = harness(ctx, "POST /sessions/:id/cost-cap")
  const by = actingPerson(ctx)
  const { git, store } = ctx.office
  const session = store.getSession(params.id!)
  // A session that doesn't exist passes, for the harness's 404.
  if (session !== undefined) await harnessCall(() => checkRaise(git, store, session, by))
  return harnessCall(() => actor.setCostCap(params.id!, cost_cap_usd, { by }))
}

/** Dismiss an ended SOP thread's result, which clients then stop showing. Only the thread's person, or one of the
 *  people of the chat or thread it was started from, may (`checkDismiss`: 403 `not_your_chat` or `forbidden`, before
 *  anything else happens); the harness and the store check again. */
export async function dismissResult(ctx: RequestContext, params: Params) {
  const actor = harness(ctx, "POST /sessions/:id/result/dismiss")
  const by = actingPerson(ctx)
  const { store, snapshots } = ctx.office
  const session = store.getSession(params.id!)
  // A session that doesn't exist passes, for the harness's 404; one that isn't a thread is its 422.
  if (session?.kind === "sop") {
    const people = await dismissersAt(snapshots, store, session)
    await harnessCall(() => checkDismiss(store, session, people, by))
  }
  if (actor.dismissResult === undefined) throw new HttpError(422, "not_supported", "this office's sessions have no results")
  return harnessCall(() => actor.dismissResult!(params.id!, { by }))
}

/** Start an SOP thread of the session's employee from it, as the request's person typing there, who must be one of its
 *  people (403 `not_your_chat`, `forbidden` for a thread's), from the session's newest run (`startSop`): the new
 *  thread, stored queued. 409 `not_live` while the session has no run to start from; the harness refuses as a start is
 *  refused, anyone but the CEO or a human up the employee's chain with 403 `not_allowed`, and inputs that don't fit
 *  the SOP's flow with 422 `invalid_inputs`. */
export async function startSop(ctx: RequestContext, params: Params, body: unknown) {
  const { sop, inputs } = body as z.output<typeof StartSopRequest>
  const actor = harness(ctx, "POST /sessions/:id/sops")
  const session = stored(ctx, params.id!)
  if (actor.startSop === undefined) throw new HttpError(422, "not_supported", "this office starts no SOP threads")
  const runId = session.run_ids.at(-1)
  if (runId === undefined) throw new HttpError(409, "not_live", `session ${session.id} has no run to start from yet`)
  const typedBy = actingPerson(ctx)
  if (typedBy !== session.opened_by) {
    const people = await peopleAt(ctx.office.snapshots, session)
    await harnessCall(() => checkPeople(session, people, typedBy, "start SOP threads from"))
  }
  return harnessCall(() => actor.startSop!(sop, inputs, { session: session.id, runId, typedBy }))
}

/** The SOPs `/sop` typed in the session by the request's person would start, from its newest run, each with its start's
 *  form (`sopForms`); refused first as that start would be: 403 `not_your_chat` (`forbidden` for a thread's) for
 *  someone who isn't one of its people, 403 `not_allowed` for anyone but the CEO or a human up the employee's chain,
 *  409 `not_live` while it has no run to start from. */
export async function sessionSops(ctx: RequestContext, params: Params) {
  const actor = harness(ctx, "GET /sessions/:id/sops")
  const session = stored(ctx, params.id!)
  if (actor.sopForms === undefined) throw new HttpError(422, "not_supported", "this office starts no SOP threads")
  const runId = session.run_ids.at(-1)
  if (runId === undefined) throw new HttpError(409, "not_live", `session ${session.id} has no run to start from yet`)
  const typedBy = actingPerson(ctx)
  if (typedBy !== session.opened_by) {
    const people = await peopleAt(ctx.office.snapshots, session)
    await harnessCall(() => checkPeople(session, people, typedBy, "start SOP threads from"))
  }
  return harnessCall(() => actor.sopForms!({ session: session.id, runId, typedBy }))
}

/** The SOPs of employee `handle` the request's person may start outside a chat, as listed at HEAD, each with its
 *  start's form (`sopForms`); 403 `not_allowed` for anyone but the CEO or a human up the employee's chain. */
export function personSops(ctx: RequestContext, params: Params) {
  const actor = harness(ctx, "GET /people/:handle/sops")
  if (actor.sopForms === undefined) throw new HttpError(422, "not_supported", "this office starts no SOP threads")
  const by = actingPerson(ctx)
  return harnessCall(() => actor.sopForms!({ by, handle: params.handle! }))
}

/** Start an SOP thread of employee `handle` outside a chat, as the request's person, in folder `cwd` and mode `mode`
 *  (`startSop`): the new thread, stored queued, its person the one who started it. Refused as a start is refused: 403
 *  `not_allowed` for anyone but the CEO or a human up the employee's chain, a folder the office can't use with 422
 *  `unsafe_workspace`, and inputs that don't fit with 422 `invalid_inputs`. */
export function newSop(ctx: RequestContext, params: Params, body: unknown) {
  const { sop, inputs, cwd, mode } = body as z.output<typeof NewSopRequest>
  const actor = harness(ctx, "POST /people/:handle/sops")
  if (actor.startSop === undefined) throw new HttpError(422, "not_supported", "this office starts no SOP threads")
  const by = actingPerson(ctx)
  return harnessCall(() => actor.startSop!(sop, inputs, { by, handle: params.handle!, cwd, mode }))
}

/** SOP thread `id`'s inboxes, as its flow declares them (`inboxes`): what each takes, a typed one's JSON Schema among
 *  them, and which is its message inbox. 422 `not_supported` for a session that isn't an SOP thread. */
export function threadInboxes(ctx: RequestContext, params: Params) {
  const actor = harness(ctx, "GET /sessions/:id/inboxes")
  if (actor.inboxes === undefined) throw new HttpError(422, "not_supported", "this office runs no SOP threads")
  return harnessCall(() => actor.inboxes!(params.id!))
}

/** Switch the session's connection and model, as the request's person, who must be one of its people (a side chat's,
 *  its question's addressee): its next turn runs on them. */
export function setModel(ctx: RequestContext, params: Params, body: unknown) {
  const { connection, model } = body as z.output<typeof SetModelRequest>
  const actor = harness(ctx, "POST /sessions/:id/model")
  const by = actingPerson(ctx)
  return harnessCall(() => actor.setModel(params.id!, connection, model, { by }))
}

/** Switch the session's mode; only its approver may. */
export function setMode(ctx: RequestContext, params: Params, body: unknown) {
  const { mode } = body as z.output<typeof SetModeRequest>
  const actor = harness(ctx, "POST /sessions/:id/mode")
  return harnessCall(() => actor.setMode(params.id!, mode, { by: actingPerson(ctx) }))
}

/** The session routes. */
export const ROUTES: readonly Route<RequestContext>[] = [
  { method: "GET", path: "/sessions", reply: z.array(Session), handler: listSessions },
  { method: "POST", path: "/sessions", body: CreateSessionRequest, reply: Session, handler: createSession },
  { method: "GET", path: "/sessions/:id", reply: Session, handler: getSession },
  {
    method: "GET",
    path: "/sessions/:id/messages",
    reply: z.union([z.array(Message), MessagePage]),
    handler: listMessages,
  },
  {
    method: "POST",
    path: "/sessions/:id/prompt",
    body: PromptRequest,
    maxBody: PROMPT_MAX_BODY,
    reply: Ack,
    handler: prompt,
  },
  {
    method: "POST",
    path: "/sessions/:id/steer",
    body: PromptRequest,
    maxBody: PROMPT_MAX_BODY,
    reply: Ack,
    handler: steer,
  },
  {
    method: "POST",
    path: "/sessions/:id/queue",
    body: PromptRequest,
    maxBody: PROMPT_MAX_BODY,
    reply: Ack,
    handler: queue,
  },
  {
    method: "PATCH",
    path: "/sessions/:id/inbox/:message",
    body: SetDeliveryRequest,
    reply: DeliveryReply,
    handler: setDelivery,
  },
  { method: "DELETE", path: "/sessions/:id/inbox/:message", reply: Ack, handler: withdraw },
  { method: "GET", path: "/sessions/:id/messages/:message/files/:k", reply: Attachment, handler: file },
  {
    method: "POST",
    path: "/sessions/:id/interrupt",
    body: InterruptRequest,
    optionalBody: true,
    reply: Ack,
    handler: interrupt,
  },
  { method: "GET", path: "/sessions/:id/background", reply: BackgroundCalls, handler: backgroundCalls },
  {
    method: "POST",
    path: "/sessions/:id/background/cancel",
    body: CancelBackgroundRequest,
    optionalBody: true,
    reply: CancelBackgroundReply,
    handler: cancelBackground,
  },
  { method: "POST", path: "/sessions/:id/end", reply: Ack, handler: end },
  { method: "POST", path: "/sessions/:id/continue", reply: Session, handler: continueSession },
  { method: "POST", path: "/sessions/:id/cost-cap", body: CostCapRequest, reply: Session, handler: costCap },
  { method: "POST", path: "/sessions/:id/result/dismiss", reply: Session, handler: dismissResult },
  { method: "GET", path: "/sessions/:id/sops", reply: z.array(SopForm), handler: sessionSops },
  { method: "POST", path: "/sessions/:id/sops", body: StartSopRequest, reply: Session, handler: startSop },
  { method: "GET", path: "/sessions/:id/inboxes", reply: ThreadInboxes, handler: threadInboxes },
  { method: "GET", path: "/people/:handle/sops", reply: z.array(SopForm), handler: personSops },
  { method: "POST", path: "/people/:handle/sops", body: NewSopRequest, reply: Session, handler: newSop },
  { method: "POST", path: "/sessions/:id/model", body: SetModelRequest, reply: Session, handler: setModel },
  { method: "POST", path: "/sessions/:id/mode", body: SetModeRequest, reply: Session, handler: setMode },
]
