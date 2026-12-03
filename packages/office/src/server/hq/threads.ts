/** What HQ's thread page does besides reading: Stop an SOP or ask thread as its person, answer an SOP thread's
 *  question that HQ shows whole as its addressee, take one addressed elsewhere as the thread's person, and send to an
 *  SOP thread's inboxes. Each refusal comes before anything else happens; the socket's handlers they hand on to check
 *  again. */
import type { Question, Session } from "@opencorp/protocol"
import type { QuestionRecord } from "../../runtime/store/store.ts"
import { actingPerson } from "../auth.ts"
import { HttpError, type Params } from "../http.ts"
import type { RequestContext } from "../office.ts"
import { answerQuestion, take } from "../routes/questions.ts"
import { end, prompt } from "../routes/sessions.ts"

/** The sessions HQ stops: the threads its pages show. A chat is stopped in the TUI, where its person talks to it. */
const STOPPED: ReadonlySet<Session["kind"]> = new Set(["sop", "ask"])

/** The questions HQ answers: an agent's `ask_question` and a flow's `ask`, whose cards it shows whole. An approval
 *  or a Codex card is answered in the TUI, which shows the whole call. */
const ANSWERED: ReadonlySet<Question["source"]> = new Set(["ask_question", "ask"])

/** Stop from HQ: ends SOP or ask thread `id`, by `cancel`, as the TUI's Stop does, as the socket's End does it: only
 *  by one of the thread's people (403 `forbidden`), who is kept as who stopped it. 404 `not_found` without the
 *  session, 422 `not_supported` for any other kind. */
export async function stopThread(ctx: RequestContext, params: Params) {
  actingPerson(ctx)
  const session = ctx.office.store.getSession(params.id!)
  if (session === undefined) throw new HttpError(404, "not_found", `no session ${params.id}`)
  if (!STOPPED.has(session.kind)) throw new HttpError(422, "not_supported", "HQ stops only SOP and ask threads")
  return end(ctx, params)
}

/** Question `id`, of an SOP thread: 404 `not_found` without it, 422 `not_supported` for a question of any other
 *  session. */
function threadQuestion(ctx: RequestContext, id: string): QuestionRecord {
  const question = ctx.office.store.getQuestion(id)
  if (question === undefined) throw new HttpError(404, "not_found", `no question ${id}`)
  if (ctx.office.store.getSession(question.session_id)?.kind !== "sop")
    throw new HttpError(422, "not_supported", "HQ acts only on an SOP thread's questions")
  return question
}

/** An answer from HQ to question `id` of an SOP thread (`threadQuestion`), as the socket's answer route takes it (only
 *  its addressee, 403 `forbidden`). 422 `not_supported` for an approval or a Codex card. */
export async function answerThreadQuestion(ctx: RequestContext, params: Params, body: unknown) {
  if (!ANSWERED.has(threadQuestion(ctx, params.id!).source))
    throw new HttpError(422, "not_supported", "answer this card in the TUI, which shows the whole call")
  return answerQuestion(ctx, params, body)
}

/** "Answer it myself" from HQ: the thread's person takes question `id` of an SOP thread (`threadQuestion`), addressed
 *  to someone else, as the socket's take does (only that person, 403 `forbidden`; 409 `not_open`). */
export async function takeThreadQuestion(ctx: RequestContext, params: Params) {
  threadQuestion(ctx, params.id!)
  return take(ctx, params)
}

/** A message from HQ to SOP thread `id`'s inbox, as the socket's prompt takes it: text from any signed-in person, a
 *  typed inbox's value from the thread's person alone (403 `forbidden`). 404 `not_found` without the session, 422
 *  `not_supported` for any other kind: a chat is talked to in the TUI. */
export async function promptThread(ctx: RequestContext, params: Params, body: unknown) {
  actingPerson(ctx)
  const session = ctx.office.store.getSession(params.id!)
  if (session === undefined) throw new HttpError(404, "not_found", `no session ${params.id}`)
  if (session.kind !== "sop") throw new HttpError(422, "not_supported", "HQ sends only to SOP threads")
  return prompt(ctx, params, body)
}
