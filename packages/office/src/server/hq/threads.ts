/** What HQ's thread page does besides reading: Stop an SOP or ask thread as its person, and answer an SOP thread's
 *  question that HQ shows whole as its addressee. Each refusal comes before anything else happens; the socket's
 *  handlers they hand on to check again. */
import type { Question, Session } from "@opencorp/protocol"
import { actingPerson } from "../auth.ts"
import { HttpError, type Params } from "../http.ts"
import type { RequestContext } from "../office.ts"
import { answerQuestion } from "../routes/questions.ts"
import { end } from "../routes/sessions.ts"

/** The sessions HQ stops: the threads its pages show. A chat is stopped in the TUI, where its person talks to it. */
const STOPPED: ReadonlySet<Session["kind"]> = new Set(["sop", "ask"])

/** The questions HQ answers: an agent's `ask_question` and a flow's `ask`, whose cards it shows whole. An approval
 *  or a Codex card is answered in the TUI, which shows the whole call. */
const ANSWERED: ReadonlySet<Question["source"]> = new Set(["ask_question", "ask"])

/** Stop from HQ: ends SOP or ask thread `id`, by `cancel`, as the TUI's Stop does. 404 `not_found` without the
 *  session, 422 `not_supported` for any other kind, 403 `forbidden` for anyone but the thread's person. */
export async function stopThread(ctx: RequestContext, params: Params) {
  const by = actingPerson(ctx)
  const session = ctx.office.store.getSession(params.id!)
  if (session === undefined) throw new HttpError(404, "not_found", `no session ${params.id}`)
  if (!STOPPED.has(session.kind)) throw new HttpError(422, "not_supported", "HQ stops only SOP and ask threads")
  const person = await ctx.office.approver(session)
  if (person !== by) {
    throw new HttpError(403, "forbidden", `only ${person === null ? "the thread's person" : `@${person}`} may stop it`)
  }
  return end(ctx, params)
}

/** An answer from HQ to question `id` of an SOP thread, as the socket's answer route takes it (only its addressee,
 *  403 `forbidden`). 404 `not_found` without the question, 422 `not_supported` for a question of any other session,
 *  and for an approval or a Codex card. */
export async function answerThreadQuestion(ctx: RequestContext, params: Params, body: unknown) {
  const question = ctx.office.store.getQuestion(params.id!)
  if (question === undefined) throw new HttpError(404, "not_found", `no question ${params.id}`)
  if (ctx.office.store.getSession(question.session_id)?.kind !== "sop")
    throw new HttpError(422, "not_supported", "HQ answers only an SOP thread's questions")
  if (!ANSWERED.has(question.source))
    throw new HttpError(422, "not_supported", "answer this card in the TUI, which shows the whole call")
  return answerQuestion(ctx, params, body)
}
