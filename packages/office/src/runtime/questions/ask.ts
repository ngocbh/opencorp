/** The office side of a run's questions (an agent's `ask_question`, a flow's `ask` node): one stored question per
 *  yian call, answered later, and the endings of a call that closes before its answer. */
import type { PendingCall } from "@ngocbh/yian/run"
import { pending } from "@ngocbh/yian/tools"
import { type DiscussionEntry, Question, now, validationMessage } from "@opencorp/protocol"
import { InvalidTransition, newId, type QuestionRecord, type SessionRecord, type Store, type WorkItemRecord } from "../store/store.ts"
import { groupToolName } from "../../company/naming.ts"
import { strip } from "../../util/redact.ts"
import { AskRefused, type AskRequest, errorName } from "../worker/rpc.ts"
import { formatAnswer, INTERRUPTED } from "./format.ts"
import { normalizeOptions } from "./normalize.ts"

/** Store `question` (with `workItem` and the ask thread `thread` that answers it, in the same transaction) unless a
 *  question is stored for its `call_id`; return the stored question. */
export type OnQuestion = (
  question: QuestionRecord,
  options?: { workItem?: WorkItemRecord; thread?: SessionRecord },
) => QuestionRecord

/** The discussion an answered question carries over from an earlier, expired one. */
export type Carried = (question: QuestionRecord) => Iterable<DiscussionEntry>

/** The questions an interrupted call answers `INTERRUPTED`, as Esc on their chat does: the model's, and approval
 *  cards. */
const INTERRUPTIBLE: ReadonlySet<QuestionRecord["source"]> = new Set(["ask_question", "approval"])

/** The name a model calls, and yian records, the company group's `ask_question` by when a flow grants the group. */
export const ASK_QUESTION_CALL = groupToolName("company", "ask_question")

/** Whether yian recorded `tool` for a call of `ask_question`: granted through the company group, or by its own name
 *  (the no-office host's). */
export function isAskQuestionCall(tool: string): boolean {
  return tool === ASK_QUESTION_CALL || tool === "ask_question"
}

/** Whether `question` is an `ask_question` to the manager, which filed a work item for them (`work_item_id`). */
export function toManager(question: QuestionRecord): boolean {
  return question.source === "ask_question" && question.asked_to === "manager" && question.work_item_id !== null
}

/** What a model's `ask_user` call gets: OpenCorp asks people through `ask_question`. */
export const USE_ASK_QUESTION = "ask_user isn't served here: use ask_question"

/**
 * What a question handler returns for its stored `question`: yian's `pending()` while it is open, and the formatted
 * answer (`formatAnswer` with `carried`) once it is `answered` or `consumed`, so a call re-invoked after its reply
 * was lost still gets it. Throws an `Error` naming only the question id if the question expired.
 */
export function reply(question: QuestionRecord, carried?: Carried): unknown {
  if (question.status === "open") return pending()
  if (question.status === "stale") throw new Error(`question ${question.id} expired before it was answered`)
  return formatAnswer(question, carried ? carried(question) : [])
}

/**
 * The question an `ask_question` call `callId` of `session`'s run `runId` stores: `args.question` and its options
 * (normalized; `names` are the asker's names, for dropping `Stop <name>`), asked by `session.person` of `addressee`
 * (and of session `addresseeSession`, which answers instead, when given), whom `askedTo` (the call's `to`, null for
 * none) named, on `workItemId`; `note`, when given, says why it came to `addressee` in place of whom `to` named. Throws a `RangeError` the model can act on
 * for a question that is missing, blank or not well-formed text, or options that aren't; no message quotes a value. A
 * record that doesn't parse throws a `TypeError` naming only the bad fields.
 */
export function askedQuestion(
  session: SessionRecord,
  runId: string,
  callId: string,
  args: Record<string, unknown>,
  {
    addressee,
    askedTo,
    workItemId,
    names = [],
    addresseeSession,
    note,
  }: {
    addressee: string
    askedTo: string | null
    workItemId: string | null
    names?: Iterable<string>
    addresseeSession?: string
    note?: string
  },
): QuestionRecord {
  const question = args.question
  if (typeof question !== "string" || strip(question) === "") {
    throw new RangeError("the question is blank: write the question to ask")
  }
  const options = normalizeOptions(args.options, { names })
  if (!question.isWellFormed() || !options.every((option) => option.isWellFormed())) {
    throw new RangeError("the question and its options must be valid text")
  }
  const t = now()
  const data = {
    id: newId(),
    session_id: session.id,
    run_id: runId,
    node_id: null,
    call_id: callId,
    source: "ask_question",
    asker: session.person,
    addressee,
    addressee_session: addresseeSession ?? null,
    fallback_note: note ?? null,
    asked_to: askedTo,
    work_item_id: workItemId,
    question,
    options,
    status: "open",
    created_at: t,
    updated_at: t,
  }
  const parsed = Question.safeParse(data)
  // Only validationMessage's text leaves: the ZodError and its issues can quote the call's values.
  if (!parsed.success) throw new TypeError(validationMessage(Question, parsed.error, data))
  return parsed.data
}

/**
 * Return a run's handler for yian's ask slot: the six `ASK_KEYS` and the yian call id in, `reply` out.
 *
 * One question per call id: `onQuestion` stores the first call's question, and a call again with that id reuses it,
 * so an open one replies pending and an answered one returns its answer. The answer goes back to yian by `complete`
 * on the call id, or inline when the call comes again.
 *
 * Only a flow's `ask` node (a call with a `node_id`) is served: its pages and answer schema are kept, and it gets the
 * answer value. Each page that is a plain object keeps only `question`, `header`, `options` (default `[]`),
 * `multi_select` (or yian's `multiSelect`, default `false`) and `secret`; other keys are dropped. Its question may be
 * empty, since its pages carry the text. The question is asked by `session.person` on `session.work_item_id`, of
 * `addressee`, the thread's person; with none (null), nobody may answer it, and it rejects with an `Error`. A model's
 * `ask_user` call (no `node_id`) rejects with `AskRefused` (`USE_ASK_QUESTION`), which the model reads as the call's
 * result: people are asked through `ask_question`. A request that doesn't make a valid question rejects with a
 * `TypeError` naming only the bad fields.
 */
export function makeAskUser(
  session: SessionRecord,
  runId: string,
  onQuestion: OnQuestion,
  { addressee, carried }: { addressee: string | null; carried?: Carried },
): (request: AskRequest, callId: string) => Promise<unknown> {
  return async (request, callId) => {
    const nodeId = request.node_id ?? null
    if (!nodeId) throw new AskRefused(USE_ASK_QUESTION)
    if (addressee === null) throw new Error("nobody may answer this session's questions")
    const t = now()
    const data = {
      id: newId(),
      session_id: session.id,
      run_id: runId,
      node_id: nodeId,
      call_id: callId,
      source: "ask",
      asker: session.person,
      addressee,
      work_item_id: session.work_item_id,
      title: request.title,
      question: request.question || "",
      questions: pages(request.questions),
      answer_schema: request.answer_schema ?? [],
      status: "open",
      created_at: t,
      updated_at: t,
    }
    const parsed = Question.safeParse(data)
    // Only validationMessage's text leaves: the ZodError and its issues can quote the request's values.
    if (!parsed.success) throw new TypeError(validationMessage(Question, parsed.error, data))
    return reply(onQuestion(parsed.data), carried)
  }
}

/** An `ask` node's pages in the protocol's form: yian hands them parsed, with `multiSelect`. Anything but an array
 *  of plain objects is left for validation to refuse. */
function pages(questions: unknown): unknown {
  if (!Array.isArray(questions)) return questions
  return questions.map((page: unknown) => {
    if (!isPlainObject(page)) return page
    const { question, header, options, multi_select, multiSelect, secret } = page
    const kept = { question, header, options: options ?? [], multi_select: multi_select ?? multiSelect ?? false }
    return secret === undefined ? kept : { ...kept, secret }
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Store each yian call's question once, and close it when the call closes first.
 *
 * Nothing here waits: yian holds the wait, and the answer goes back by `complete`. One store listener, kept for the
 * store's life, ends the work item an `ask_question` to the manager filed for them (`toManager`) whenever its question
 * is answered (`done`, resolved by whoever answered) or goes stale (`cancelled`), whoever stores that. An item already
 * `done` or `cancelled`, or missing, is left as it is, where Python overwrote it. The item's update is its own commit
 * after the question's, so a crash between leaves the item open; an office stop writes nothing, so the item stays open
 * too. The listener settles the item again when the question is `consumed`, which closes an item a crash left open; so
 * an item reopened by hand between the answer and `consumed` is closed again, where Python closed it once.
 */
export class Answers {
  readonly store: Store
  readonly #log: (line: string) => void

  /** `log` (default: `console.error`) gets a line when the manager's work item of an `ask_question` can't be
   *  updated, or a question can't be stored by `reconcile`. */
  constructor(store: Store, options: { log?: (line: string) => void } = {}) {
    this.store = store
    this.#log = options.log ?? ((line) => console.error(line))
    store.addListener((event) => {
      if (event.type !== "question.updated") return
      const question = event.data as QuestionRecord
      const ended = question.status === "answered" || question.status === "consumed"
      if (!ended && question.status !== "stale") return
      if (!toManager(question)) return
      try {
        const item = store.getWorkItem(question.work_item_id!)
        if (!item || item.status === "done" || item.status === "cancelled") return
        store.updateWorkItem(
          item.id,
          ended ? { status: "done", resolved_by: question.answered_by } : { status: "cancelled" },
        )
      } catch (error) {
        // Only the error's name: its message may hold paths or values.
        this.#log(`could not settle the work item of question ${question.id}: ${errorName(error)}`)
      }
    })
  }

  /**
   * Store `question` and return it, unless a question is already stored for its `call_id`: then return that one,
   * marked `consumed` if it was `answered` (its answer goes back inline), and don't store `workItem` or `thread`.
   *
   * `workItem`, if given, is stored in the same transaction as the question, and so is `thread`, the ask thread that
   * answers it: a session of kind `ask` naming the question, which names it as its addressee session. Throws a
   * `TypeError` unless the call id is of the question's own run (it starts with `${run_id}/`), if the question stored
   * for it is another run's, or if `thread` and the question don't name each other.
   */
  ask(
    question: QuestionRecord,
    { workItem, thread }: { workItem?: WorkItemRecord; thread?: SessionRecord } = {},
  ): QuestionRecord {
    const callId = question.call_id
    if (typeof callId !== "string" || !callId.startsWith(`${question.run_id}/`)) {
      throw new TypeError("a question's call id must name its run")
    }
    if (
      thread !== undefined &&
      (thread.kind !== "ask" || thread.question_id !== question.id || question.addressee_session !== thread.id)
    ) {
      throw new TypeError("an ask thread and its question must name each other")
    }
    return this.store.transaction(() => {
      const stored = this.store.getQuestionByCall(callId)
      if (stored && stored.run_id !== question.run_id) throw new TypeError("a question's call id must name its run")
      if (stored) return stored.status === "answered" ? this.store.setQuestionStatus(stored.id, "consumed") : stored
      if (workItem) this.store.createWorkItem(workItem)
      const added = this.store.addQuestion(question)
      if (thread) this.store.createSession(thread)
      return added
    })
  }

  /** The discussion of the expired question `question` carries over, if any. */
  carried(question: QuestionRecord): DiscussionEntry[] {
    const earlier = question.carried_from ? this.store.getQuestion(question.carried_from) : undefined
    return earlier ? [...earlier.discussion] : []
  }

  /**
   * Close the question of yian call `callId` of run `runId`, which closed with `reason` (`crashed`, `interrupted`,
   * `timed_out`, `cancelled` or `failed`) before it was answered; return the question.
   *
   * An `interrupted` `ask_question` or approval question is answered `INTERRUPTED` (kind `interrupted`, by
   * no one) and marked `consumed`, since no call will take the answer. Any other reason, or an interrupted flow
   * `ask`, makes it `stale`: a `timed_out` call closes its card too. A question no longer open is returned
   * unchanged. Undefined unless `callId` is of `runId` and a question of `runId` is stored for it.
   */
  closedCall(runId: string, callId: string, reason: string): QuestionRecord | undefined {
    if (!callId.startsWith(`${runId}/`)) return undefined
    return this.store.transaction(() => {
      const question = this.store.getQuestionByCall(callId)
      if (!question || question.run_id !== runId) return undefined
      if (question.status !== "open") return question
      if (reason === "interrupted" && INTERRUPTIBLE.has(question.source)) {
        this.store.answerQuestion(question.id, INTERRUPTED, "interrupted", "office")
        return this.store.setQuestionStatus(question.id, "consumed")
      }
      return this.store.setQuestionStatus(question.id, "stale")
    })
  }

  /**
   * Settle a waiting run's questions against yian's open calls (`pendingCalls(log)`): an open question whose call
   * isn't listed goes stale; a listed call with no question is stored through `handlers`, as a live call would be.
   * Call only for a `waiting` run while no worker runs it (a crashed run's questions may belong to calls yian hasn't
   * recorded yet, which a resume re-invokes). Call ids outside `${runId}/` are skipped. An `answered` question whose
   * call yian settled is left as it is: the actor sends its answer again, which settles it. Only question calls
   * (`ask`, and `ask_question` by either name, `isAskQuestionCall`) are rebuilt: a pending step names a tool, and
   * re-running any other tool from it would skip the job's grant check. A model's `ask_user` call is no question here
   * (`USE_ASK_QUESTION`).
   *
   * A TOOL `ask` call's question is rebuilt as its handler got it (`PendingCall.ask`: its title, pages and answer
   * schema), or from the node's inputs, with no title and no answer schema, when yian recorded none. An
   * `ask_question` call is made again from its arguments, so its addressee comes from the run's pinned company, never
   * from anything stored; one to an employee stores its ask thread with it, and one to its starter addresses the
   * starter chat while it lives, as a live call does. A handler that throws is logged by the call id and the error's
   * name, and the rest go on.
   */
  async reconcile(
    runId: string,
    calls: readonly PendingCall[],
    handlers: {
      askUser: (request: AskRequest, callId: string) => unknown
      askQuestion?: (args: Record<string, unknown>, callId: string) => unknown
    },
  ): Promise<void> {
    const own = calls.filter((call) => call.callId.startsWith(`${runId}/`))
    const listed = new Set(own.map((call) => call.callId))
    for (const question of this.store.listQuestions({ runId, status: "open" })) {
      if (question.call_id === null || listed.has(question.call_id)) continue
      try {
        this.store.setQuestionStatus(question.id, "stale")
      } catch (error) {
        // Answered or closed since it was listed: it is no longer open, which is all this step wants.
        if (!(error instanceof InvalidTransition)) throw error
      }
    }
    for (const call of own) {
      if (this.store.getQuestionByCall(call.callId)) continue
      const args: Record<string, unknown> = call.arguments ?? {}
      try {
        if (call.tool === "ask") {
          // yian gives the question its handler got; a call it recorded none for has only the node's inputs.
          const ask = call.ask
          await handlers.askUser(
            {
              question: ask ? ask.question : (args.prompt ?? ""),
              questions: ask ? ask.questions : (args.questions ?? args.__questions ?? null),
              answer_schema: ask ? ask.answerSchema : null,
              title: ask ? ask.title : null,
              node_id: call.node,
              options: null,
            },
            call.callId,
          )
        } else if (isAskQuestionCall(call.tool)) {
          await handlers.askQuestion?.(args, call.callId)
        }
      } catch (error) {
        // Only the error's name: its message may quote the question or its arguments.
        this.#log(`could not store the question of call ${call.callId}: ${errorName(error)}`)
      }
    }
  }
}
