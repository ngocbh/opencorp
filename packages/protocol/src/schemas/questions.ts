import { z } from "zod"
import { Handle, Timestamp, Ulid } from "./common"

export const QuestionOption = z.strictObject({
  label: z.string(),
  description: z.string().default(""),
})
export type QuestionOption = z.input<typeof QuestionOption>

export const QuestionPage = z.strictObject({
  question: z.string(),
  header: z.string(),
  options: z.array(QuestionOption),
  multi_select: z.boolean().default(false),
  /** The answer is a secret: clients mask it, and the office stores `[secret]` in its place. */
  secret: z.boolean().default(false),
})
export type QuestionPage = z.input<typeof QuestionPage>

export const AnswerField = z.strictObject({
  name: z.string(),
  type: z.enum([
    "None", "str", "int", "float", "date", "datetime", "bool", "object", "file",
    "list[Any]", "list[str]", "list[int]", "list[float]", "list[bool]", "list[object]",
  ]),
  required: z.boolean(),
  enum: z.array(z.string()).nullable().default(null),
  // A getter lets the schema refer to itself; tsc needs the return type to type the cycle.
  get fields(): z.ZodDefault<z.ZodNullable<z.ZodArray<typeof AnswerField>>> {
    return z.array(AnswerField).nullable().default(null)
  },
})
export type AnswerField = z.input<typeof AnswerField>

export const DiscussionEntry = z.strictObject({
  role: z.enum(["user", "assistant"]),
  /** Who said a `user` entry. Null for the asker's own, and for one stored before entries named their author, which
   *  may be anyone's: never show it as the answerer's. */
  author: Handle.nullable().default(null),
  text: z.string(),
})
export type DiscussionEntry = z.input<typeof DiscussionEntry>

/** What an approval card asks its approver to allow: the action exactly as it would run, the tool and arguments
 *  that run it, the agent's own reason (untrusted), why policy asks, and the allow rules "don't ask again" adds
 *  (empty: it may add none). The card's `call_id` is the yian call it holds, or null for a `host` card, which holds
 *  connections instead. */
export const Approval = z.strictObject({
  /** `command`: a command to run; `input`: a line to type into a running command; `tool`: a call of any other tool,
   *  whose `rules` are tool rules; `host`: a host the agent's commands reach that isn't on its list, its one rule. */
  kind: z.enum(["command", "input", "tool", "host"]),
  /** The tool that would act: `shell`, `terminal_run`, `terminal_type`, a tool card's tool by the name the model sees,
   *  or `network` for a host. */
  tool: z.string(),
  action: z.string(),
  args: z.record(z.string(), z.unknown()).default(() => ({})),
  why: z.string().default(""),
  reason: z.string(),
  rules: z.array(z.string()).default(() => []),
  /** Typed text without Enter (`input` only). */
  partial: z.boolean().default(false),
  /** For typed text: the command it is typed into, whose ssh destination is its host. */
  into: z.string().nullable().default(null),
  /**
   * For a tool card: what the call acts on, as its tool's gate target says (Yian's `GatedCall.target`): derived from
   * the validated call, not taken from the model's reply text, though it may echo the call's arguments; null when it
   * says nothing. Cards show it first. It is display only: the answer binds to the card's call id.
   */
  target: z.record(z.string(), z.unknown()).nullable().default(null),
  /** For a tool card: the words a rule names the call by, then those of what a granted flow's own steps call (null for
   *  a word it doesn't say), which deny rules are weighed against at a Yes. Null when they can't be read. Not shown. */
  calls: z.array(z.array(z.string().nullable())).nullable().default(null),
  /** For a card of a flow's call: the flow files it runs, by repo path (null for one that isn't known), `own`, the
   *  flow's, and `steps`, those of the flows its steps call, which deny rules are weighed against too. Null when they
   *  can't be read. Not shown. */
  files: z
    .strictObject({ own: z.array(z.string().nullable()), steps: z.array(z.string().nullable()) })
    .nullable()
    .default(null),
})
export type Approval = z.input<typeof Approval>

export const Question = z.strictObject({
  id: Ulid,
  session_id: Ulid,
  run_id: z.string(),
  /** The `ask` node that asks; null for a question no node asks itself (a model's or a card). */
  node_id: z.string().nullable(),
  /**
   * The yian call it answers (`<run>/<node>` for a TOOL `ask`, `<run>/<node>/<n>/<index>` for an agent's call); null
   * for a question no yian call asked (a Codex request, or a host the agent's commands reach).
   */
  call_id: z.string().nullable().default(null),
  /**
   * Where the question comes from. `ask_question`: an agent's `ask_question` call, to the thread's person or to the
   * person it names. `ask`: a flow's TOOL `ask` node. `harness`: a request from the session's harness (a Codex
   * approval or question). It takes only an `option` or `text` answer; no side chat, send back or stop. It goes
   * `stale` when the harness stops waiting. `approval`: an agent's call, or a host its commands reach, held for the
   * session's approver: one of its options, or text, which is No and what to do instead. Its stop is Esc on the
   * asking chat, as the card of a question to the thread's person is, and answers it `interrupted`. No side chat or
   * send back.
   */
  source: z.enum(["ask_question", "ask", "harness", "approval"]),
  asker: Handle,
  /** The person who may answer it, set when it is asked: the thread's person, or the person `ask_question` named.
   *  Only they answer, chat about, send back or stop its card. */
  addressee: Handle,
  /** The session that may answer it instead of a person, when one does; null for a question a person answers. */
  addressee_session: Ulid.nullable().default(null),
  /** Why the question came to its addressee after it was asked elsewhere, which its card shows; null while it
   *  waits where it was asked. */
  fallback_note: z.string().nullable().default(null),
  /** Whom an `ask_question` named when it was asked: `manager`, `starter` or a person's `@handle`; null for the
   *  thread's person, and for any other source. It never changes: the addressee does. */
  asked_to: z
    .string()
    .regex(/^(?:manager|starter|@[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)$/u)
    .nullable()
    .default(null),
  /** For a question to the asking thread's starter chat: when that chat's run got it as a message. Null until then,
   *  and for any other question. */
  delivered_at: Timestamp.nullable().default(null),
  work_item_id: Ulid.nullable().default(null),
  title: z.string().nullable().default(null),
  question: z.string(),
  options: z.array(z.string()).default(() => []),
  questions: z.array(QuestionPage).min(1).max(4).nullable().default(null),
  answer_schema: z.array(AnswerField).default(() => []),
  approval: Approval.nullable().default(null),
  discussion: z.array(DiscussionEntry).default(() => []),
  gate: z.boolean().default(false),
  status: z.enum(["open", "answered", "consumed", "stale"]),
  /** Null until answered, and may be null once answered too. Read status to tell whether it is answered. */
  answer: z.unknown().default(null),
  answer_kind: z.enum(["option", "text", "sent_back", "interrupted"]).nullable().default(null),
  answered_by: Handle.nullable().default(null),
  side_session_id: Ulid.nullable().default(null),
  carried_from: Ulid.nullable().default(null),
  created_at: Timestamp,
  updated_at: Timestamp,
})
export type Question = z.input<typeof Question>

export const AnswerRequest = z.strictObject({
  /** Any JSON value, including null. */
  answer: z.unknown(),
  /** `sent_back` and `interrupted` are set only by the office. */
  answer_kind: z.enum(["option", "text"]),
})
export type AnswerRequest = z.input<typeof AnswerRequest>

export const SendBackRequest = z.strictObject({
  note: z.string(),
})
export type SendBackRequest = z.input<typeof SendBackRequest>
