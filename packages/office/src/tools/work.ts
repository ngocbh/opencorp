/** Company tools every person has, bound to the caller: ask_question, answer_question, create_work_item, comment. */
import { Comment, WorkItem, now, validationMessage } from "@opencorp/protocol"
import type { z } from "zod"
import type { CompanyRepo } from "../company/loader.ts"
import { repr, strip } from "../util/redact.ts"
import { mayAnswer, starterChat, starterTakesNone } from "../runtime/questions/addressee.ts"
import { askedQuestion, type Carried, type OnQuestion, reply } from "../runtime/questions/ask.ts"
import { formatAnswer, MAX_ANSWER_BYTES } from "../runtime/questions/format.ts"
import { approverOf } from "../runtime/sessions/harness.ts"
import {
  InvalidTransition,
  newId,
  NotAddressed,
  type QuestionRecord,
  type SessionRecord,
  type Store,
  type WorkItemRecord,
} from "../runtime/store/store.ts"
import type { ToolCallOptions } from "../runtime/worker/rpc.ts"
import type { ToolContext } from "./context.ts"
import { workItemVisibility } from "./work_items.ts"

/** Code points of the question the manager's work item of an `ask_question` keeps as its title. */
export const TITLE_CHARS = 80

/**
 * What `ask_question` asks of the office when it asks an employee, who answers in an ask thread. The office binds it,
 * never the model.
 */
export interface AskHost {
  /** The ask thread, not yet stored, in which employee `question.addressee` answers `question`, asked by a call of
   *  session `question.session_id`: a queued session of kind `ask` naming the question. `onQuestion` stores it with
   *  the question. Throws an error the model reads when it can't be made. */
  thread(question: QuestionRecord): Promise<SessionRecord>
  /** Admits stored ask thread `threadId` in turn, as a queued thread's start is admitted. Never throws. */
  admit(threadId: string): void
}

/** A model-facing company tool: its description and JSON Schema, and a call that returns text (or yian's pending
 *  marker). */
export interface CompanyTool {
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly resumable?: boolean
  call(args: Record<string, unknown>, options?: ToolCallOptions): unknown
}

const ASK =
  "Ask a person a question and wait for the answer.\n\n" +
  "Leave `to` out to ask the person you work with here. `to` may name someone else:\n" +
  "`manager` for your manager (it files a work item for them), `starter` for the chat\n" +
  "that started this thread, or `@handle` for a person in the company. Put the context\n" +
  "they need in one or two sentences."
const ANSWER =
  "Answer a question a thread you started asked you, by the question id its message gives.\n\n" +
  "Your answer goes back to that thread as you write it."
const CREATE =
  "Create a work item (a task) under the one you are working on.\n\n" +
  "`assignee` is a person's handle, without the @; leave it out to leave the task unassigned."
const COMMENT = "Add a comment to a work item."

/** Python's whitespace for `str.split()`. */
const SPACES = /[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/

/**
 * The `company` tool group for `session.person`'s run `runId`.
 *
 * `repo` is the run's pinned company repo (for the thread's person, the caller's manager, the people it may ask and
 * valid assignees). `ask_question` hands `onQuestion` its question, stored once per yian call id (a call without one is
 * refused), and replies pending until its addressee answers; then the same call gets the formatted answer. Its
 * addressee is who `to` names in `repo`: with none, the thread's person (the session's approver); `manager`, the
 * caller's manager, with a work item for them stored in the same transaction; `@handle`, that person. An employee (an
 * agent with a main flow) answers in an ask thread, which `asks` makes and `onQuestion` stores with the question, as
 * its addressee session, in the same transaction; `asks` then admits it. `starter` asks the chat the thread was
 * started from (`starterChat`), addressed to that session, which answers with `answer_question`; a starter that takes
 * no question (an SOP thread, one that ended) gives the thread's person a card, with a note saying why. Refused at
 * once: an unknown handle, the caller itself, `starter` from a thread with no starter, any other `to`, a thread nobody
 * may answer for, and an employee when no `asks` is bound. The item is closed (or cancelled) when the answer (or the
 * expiry) is stored, not here. `answer_question` answers a question addressed to the session (`answerAsked`).
 * `comment` reaches only the work items the caller can see, by the work_items tools' rule around the session's work
 * item; any other id is "no work item", as an unknown one is. A tool's error reaches the model as `error: <message>`.
 */
export function companyTools(
  store: Store,
  repo: CompanyRepo,
  session: SessionRecord,
  runId: string,
  onQuestion: OnQuestion,
  { carried, asks }: { carried?: Carried; asks?: AskHost } = {},
): Record<string, CompanyTool> {
  const caller = repo.people.get(session.person)
  const names = caller ? [caller.handle, caller.name] : [session.person]

  return {
    ask_question: {
      description: ASK,
      // The call id keys its question: a call sent again gets that question, not a second one.
      resumable: true,
      parameters: {
        description: ASK,
        properties: {
          question: { title: "Question", type: "string" },
          to: {
            anyOf: [{ type: "string" }, { type: "null" }],
            default: null,
            description:
              "Who to ask: leave it out for the person you work with here, `manager`, `starter`, or `@handle`.",
            title: "To",
          },
          options: {
            default: null,
            description: "Optional 2-4 short answer choices. They can always type a different answer.",
            title: "Options",
          },
        },
        required: ["question"],
        title: "ask_question",
        type: "object",
      },
      call: async (args, options) => {
        const callId = options?.callId
        if (callId === undefined) throw new TypeError("ask_question needs its call id")
        const { addressee, askedTo, workItem, addresseeSession, note } = addressed(
          store, repo, session, caller, args.question, args.to,
        )
        const question = askedQuestion(session, runId, callId, args, {
          addressee,
          askedTo,
          workItemId: workItem?.id ?? session.work_item_id,
          names,
          addresseeSession,
          note,
        })
        const given = workItem === undefined ? {} : { workItem }
        // An employee named by `to` answers in an ask thread, made once: the call again finds its question as stored.
        const inThread = askedTo !== null && askedTo !== "starter" && isEmployee(repo.people.get(addressee))
        if (!inThread || store.getQuestionByCall(callId) !== undefined) return reply(onQuestion(question, given), carried)
        if (asks === undefined) throw new RangeError(`@${addressee} can't be asked from here: no one runs their answer`)
        const thread = await asks.thread(question)
        const asked = { ...question, addressee_session: thread.id }
        const stored = onQuestion(asked, { ...given, thread })
        if (stored.id === asked.id) asks.admit(thread.id)
        return reply(stored, carried)
      },
    },
    answer_question: {
      description: ANSWER,
      // A call sent again after a crash finds the answer it stored, and gets the same reply.
      resumable: true,
      parameters: {
        description: ANSWER,
        properties: {
          question_id: { title: "Question Id", type: "string" },
          answer: { title: "Answer", type: "string" },
        },
        required: ["question_id", "answer"],
        title: "answer_question",
        type: "object",
      },
      call: async (args) => answerAsked(store, session, args.question_id, args.answer, carried),
    },
    create_work_item: {
      description: CREATE,
      parameters: {
        description: CREATE,
        properties: {
          title: { title: "Title", type: "string" },
          summary: { anyOf: [{ type: "string" }, { type: "null" }], default: null, title: "Summary" },
          assignee: { anyOf: [{ type: "string" }, { type: "null" }], default: null, title: "Assignee" },
        },
        required: ["title"],
        title: "create_work_item",
        type: "object",
      },
      call: (args) => {
        const assignee = args.assignee ?? null
        if (assignee !== null && (typeof assignee !== "string" || !repo.people.has(assignee))) {
          throw new RangeError(`no person ${repr(String(assignee))}`)
        }
        const item = store.createWorkItem(
          record(WorkItem, {
            ...stamped(),
            title: args.title,
            kind: "task",
            requester: session.person,
            assignee,
            parent_id: session.work_item_id,
            summary: args.summary ?? null,
          }),
        )
        return `created work item ${item.id}`
      },
    },
    comment: {
      description: COMMENT,
      parameters: {
        description: COMMENT,
        properties: {
          work_item_id: { title: "Work Item Id", type: "string" },
          body: { title: "Body", type: "string" },
        },
        required: ["work_item_id", "body"],
        title: "comment",
        type: "object",
      },
      call: (args) => {
        const id = args.work_item_id
        // Only a string reaches the store: SQLite binds an object as named parameters and an array as positional ones.
        const item = typeof id === "string" ? store.getWorkItem(id) : undefined
        // A hidden id answers as an unknown one, so the reply doesn't tell whether it exists. The chain is read per
        // call, so an item made since the tools were built counts.
        if (item === undefined || !workItemVisibility(store, session.person, [session.work_item_id])(item)) {
          throw new RangeError(`no work item ${repr(String(id))}`)
        }
        const comment = { id: newId(), work_item_id: id, author: session.person, body: args.body, created_at: now() }
        store.addComment(record(Comment, comment))
        return `commented on ${id}`
      },
    },
  }
}

/** Whom an `ask_question` call asks: its addressee (and the session that answers instead, if one does), the `to` it
 *  was asked with (null for none), the manager's work item to file when it asks the manager, and the note its card
 *  shows when it came to the thread's person in place of whom `to` named. */
interface Addressed {
  addressee: string
  askedTo: string | null
  workItem?: WorkItemRecord
  addresseeSession?: string
  note?: string
}

/**
 * Who an `ask_question` call with `to` asks, from the pinned `repo` and, for `starter`, the starter's row in `store`:
 * its addressee, the `to` it was asked with (null for none), and the manager's work item to file, titled by
 * `question`, when it asks the manager. Throws a `RangeError` the model can act on for a `to` it can't ask.
 */
function addressed(
  store: Store,
  repo: CompanyRepo,
  session: SessionRecord,
  caller: { readonly manager: string | null } | undefined,
  question: unknown,
  to: unknown,
): Addressed {
  const person = () => {
    const approver = approverOf(session, repo.company?.ceo ?? null)
    if (approver === null) throw new RangeError("nobody here can answer a question")
    return approver
  }
  if (to === undefined || to === null || to === "") return { addressee: person(), askedTo: null }
  if (to === "starter") {
    const from = session.started_from
    if (from === null) throw new RangeError("this thread has no starter: leave `to` out to ask the person you work with")
    const chat = starterChat(store, session)
    if (chat !== undefined) return { addressee: chat.person, askedTo: "starter", addresseeSession: chat.id }
    return { addressee: person(), askedTo: "starter", note: starterTakesNone(store.getSession(from.session_id)) }
  }
  if (to === "manager") {
    const manager = caller?.manager ?? null
    if (manager === null) throw new RangeError("you have no manager to ask")
    if (!repo.people.has(manager)) throw new RangeError(`your manager @${manager} isn't a person in the company`)
    const text = typeof question === "string" ? question : ""
    const title = [...text.split(SPACES).filter(Boolean).join(" ")].slice(0, TITLE_CHARS).join("") || "Question"
    const workItem = record(WorkItem, {
      ...stamped(),
      title,
      kind: "question",
      requester: session.person,
      assignee: manager,
      parent_id: session.work_item_id,
    })
    return { addressee: manager, askedTo: "manager", workItem }
  }
  if (typeof to !== "string" || !to.startsWith("@")) {
    throw new RangeError(
      `\`to\` must be "manager", "starter" or a person's "@handle"; leave it out to ask the person you work with`,
    )
  }
  const handle = to.slice(1)
  if (handle === session.person) throw new RangeError("you can't ask yourself")
  if (!repo.people.has(handle)) throw new RangeError(`no person ${repr(to)}`)
  return { addressee: handle, askedTo: to }
}

/**
 * `answer` from `session` to question `id`, which a thread `session` started asked it (`ask_question` to its
 * starter), stored as answered by `session`, its addressee session (`mayAnswer`, which the store checks again); and
 * the reply. An answer that is one of the question's options is that option. The same answer again to a question
 * `session` answered, as a call sent again after a crash, gets the same reply. Throws a `RangeError` the model reads
 * when no question by that id was asked of `session` (one asked of anyone else answers as an unknown one), it went to
 * a person (a fallback, or a take: "the question went to @handle"), it closed unanswered, another answer is stored,
 * or the answer is blank, not valid text or too long. Nothing is stored then.
 */
function answerAsked(
  store: Store,
  session: SessionRecord,
  id: unknown,
  answer: unknown,
  carried: Carried | undefined,
): string {
  // Only a string reaches the store: SQLite binds an object as named parameters and an array as positional ones.
  const question = typeof id === "string" ? store.getQuestion(id) : undefined
  if (question === undefined || !askedOf(store, question, session)) {
    throw new RangeError(`no question ${repr(String(id))} is asked of you`)
  }
  if (typeof answer !== "string" || strip(answer) === "") throw new RangeError("the answer is blank: write your answer")
  if (!answer.isWellFormed()) throw new RangeError("the answer must be valid text")
  const by = { session: session.id }
  if (!mayAnswer(question, by)) throw new RangeError(`the question went to @${question.addressee}`)
  const done = `answered question ${question.id}`
  const given = question.answer_kind === "text" || question.answer_kind === "option"
  if ((question.status === "answered" || question.status === "consumed") && given) {
    if (question.answer === answer) return done
    throw new RangeError(`question ${question.id} is already answered`)
  }
  if (question.status !== "open") {
    throw new RangeError(`question ${question.id} was closed before it was answered: the thread that asked no longer waits`)
  }
  const kind: "option" | "text" = question.options.includes(answer) ? "option" : "text"
  const answered = { ...question, status: "answered" as const, answer, answer_kind: kind, answered_by: session.person }
  // The thread that asked takes it by Yian's `complete`, which refuses a result over this.
  if (Buffer.byteLength(JSON.stringify(formatAnswer(answered, carried?.(question) ?? [])) ?? "") > MAX_ANSWER_BYTES) {
    throw new RangeError("the answer is too long: shorten it")
  }
  try {
    store.answerQuestion(question.id, answer, kind, by)
  } catch (error) {
    // Taken, answered or closed since it was read: reply as it stands now.
    if (error instanceof NotAddressed || error instanceof InvalidTransition) {
      return answerAsked(store, session, id, answer, carried)
    }
    throw error
  }
  return done
}

/** Whether `question` was asked of `session`: it is addressed to that session, or was asked of the starter of its
 *  asking thread, which `session` is. */
function askedOf(store: Store, question: QuestionRecord, session: SessionRecord): boolean {
  if (question.addressee_session === session.id) return true
  if (question.asked_to !== "starter") return false
  return store.getSession(question.session_id)?.started_from?.session_id === session.id
}

/** Whether `person` is an employee, who answers in an ask thread: an agent with a main flow. */
function isEmployee(person: { readonly kind: string; readonly main: string | null } | undefined): boolean {
  return person !== undefined && person.kind === "agent" && person.main !== null
}

/** A new open record's id and times. */
function stamped(): Record<string, unknown> {
  const t = now()
  return { id: newId(), status: "open", created_at: t, updated_at: t }
}

/** `data` parsed by `schema`; a failure is a `TypeError` naming only the bad fields. */
function record<S extends z.ZodType>(schema: S, data: Record<string, unknown>): z.output<S> {
  const parsed = schema.safeParse(data)
  // Only validationMessage's text leaves: the ZodError and its issues can quote the args' values.
  if (!parsed.success) throw new TypeError(validationMessage(schema, parsed.error, data))
  return parsed.data
}

/** Refuses as `BaseHandlers.askUser` does: a run with no one to ask. */
const noAnswer: OnQuestion = () => {
  throw new Error("nobody is here to answer")
}

/** `companyTools` for `ctx`'s run; none without its store, repo, session and run id. */
export function tools(ctx: ToolContext): Record<string, CompanyTool> {
  if (ctx.store === undefined || ctx.repo === undefined || ctx.session === undefined || ctx.runId == null) return {}
  return companyTools(ctx.store, ctx.repo, ctx.session, ctx.runId, ctx.onQuestion ?? noAnswer, {
    carried: ctx.carried,
    asks: ctx.asks,
  })
}
