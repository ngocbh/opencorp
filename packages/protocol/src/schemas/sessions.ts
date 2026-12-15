import { z } from "zod"
import { ConnectionName, GitId, Handle, MessageText, ModelName, Timestamp, Ulid } from "./common"
import { SopName } from "./company"
import { MAX_ATTACHMENT_NAME, MAX_ATTACHMENTS, SOP_RESULT_BYTES } from "../constants"

/**
 * A harness session's token counts as the harness reports them, on the harness's own login; the office
 * doesn't price them.
 */
export const HarnessUsage = z.strictObject({
  input_tokens: z.int().min(0),
  /** The part of input_tokens served from the cache. */
  cached_input_tokens: z.int().min(0),
  output_tokens: z.int().min(0),
})
export type HarnessUsage = z.input<typeof HarnessUsage>

/** What a session's agent may do without its approver, in Shift+Tab's order. `auto` (the start mode): rules,
 *  read-only forms, file operations inside the workspace sandbox, then Auto's check; the rest asks. `default`:
 *  rules and read-only forms; the rest asks. `ask`: only what a rule allows; the rest asks. `dontAsk`: as `auto`,
 *  but what would ask is refused. The sandbox applies in every mode. */
export const SessionMode = z.enum(["auto", "default", "ask", "dontAsk"])
export type SessionMode = z.input<typeof SessionMode>

/** How many of a session's model calls no price list priced: "none", "some" or "all". */
export const Unpriced = z.enum(["none", "some", "all"])
export type Unpriced = z.input<typeof Unpriced>

export const Session = z.strictObject({
  id: Ulid,
  person: Handle,
  harness: z.enum(["yian", "codex", "claude"]),
  office: z.string(),
  cwd: z.string(),
  repo_commit: GitId,
  /** `queued`: an SOP thread that waits for a slot to run in (`defaults.max_sop_threads`), its start not yet admitted
   *  or what woke it delivered but not yet advanced. */
  status: z.enum([
    "starting", "queued", "idle", "busy", "waiting", "ending", "debriefing", "ended", "failed", "interrupted",
  ]),
  /** `instrument`: a harness session an employee's chat drives as its instrument, a child session of that chat
   *  (`instrument_of`): an employee's Codex thread. `sop`: a thread of the employee that runs one of its SOPs
   *  (`sop`). `ask`: a thread in which the employee answers one question another thread asked them (`question_id`),
   *  read-only and offline; its person is the asking thread's, and it spends from that thread's cap tree. */
  kind: z.enum(["main", "side", "profile_manager", "instrument", "sop", "ask"]),
  /** An SOP thread's name, `<sop> r<n>`: the employee's n-th thread of that SOP. Null for every other session. */
  name: z.string().nullable().default(null),
  /** What an SOP thread runs: the SOP's name, as its employee lists it, and the inputs it was started with. Null for
   *  every other session. */
  sop: z.strictObject({ name: SopName, inputs: z.record(z.string(), z.unknown()) }).nullable().default(null),
  /**
   * The root of the cap tree this session spends from: a thread started from another thread spends from its
   * starter's root, whose cap (`cost_cap_usd`) the tree's summed key spend (`cost - subscription_cost`) counts
   * against. Null for a session with its own cap: a chat, or a thread a person started.
   */
  cap_session_id: Ulid.nullable().default(null),
  /**
   * The thread an SOP thread was started from: that session, the run it was started from and the node that started
   * it (null for a start a person typed there), and whether the start took that thread's trust (`trusted`: its
   * employee's call, or a start its approver typed). The thread's run is linked to that run once it is admitted, and
   * only a trusted start puts it below that thread for the employee's SOP tools. Null for a thread a person started on
   * the home screen, and for every other session.
   */
  started_from: z
    .strictObject({
      session_id: Ulid,
      run_id: z.string().min(1),
      node_id: z.string().min(1).nullable(),
      trusted: z.boolean().default(false),
    })
    .nullable()
    .default(null),
  /**
   * The key of an employee's start of this SOP thread: the call that started it (Yian's call id, which begins with the
   * starting run's id), unique among sessions, so the same call made again finds this thread. Null for a start a
   * person made.
   */
  start_key: z.string().min(1).nullable().default(null),
  /**
   * An SOP thread's result, stored as it ends: its run's output as text, or why it failed or was stopped, cut to
   * `SOP_RESULT_BYTES` with a note that it was cut. Its starter's message inbox gets it as one message. Null while
   * the thread runs, and for every other session.
   */
  result: z.string().max(SOP_RESULT_BYTES).nullable().default(null),
  /** When the run of the thread's starter got its result; null until then, and for good when the thread has no
   *  starter, or its starter has no message inbox or has ended. */
  result_delivered_at: Timestamp.nullable().default(null),
  /** When the thread's result was dismissed, which clients then stop showing; null until then. */
  result_dismissed_at: Timestamp.nullable().default(null),
  /** Who dismissed the thread's result: the thread's person, or one of the people of the session it was started from;
   *  null until someone did. */
  result_dismissed_by: Handle.nullable().default(null),
  /**
   * While status is waiting: who must act (answer an open question, or raise the cost cap), in the order
   * those opened. Empty otherwise.
   */
  waiting_on: z.array(Handle).default(() => []),
  /**
   * True while the session's cost is at or over its cost cap: its turns wait until someone raises the cap,
   * and its status is waiting.
   */
  capped: z.boolean().default(false),
  harness_session_id: z.string().nullable().default(null),
  work_item_id: Ulid.nullable().default(null),
  run_ids: z.array(z.string()).default(() => []),
  /** The question a side chat discusses, or the one an ask thread answers; null for every other session. */
  question_id: Ulid.nullable().default(null),
  seed: z.string().nullable().default(null),
  cost: z.number().min(0).default(0),
  /**
   * The part of `cost` its subscription's model calls make up: what the API would charge for their tokens, which the
   * subscription doesn't pay and no cost cap counts. Clients show `cost` as at API prices when it is above 0.
   */
  subscription_cost: z.number().min(0).default(0),
  /**
   * How many of its model calls no price list priced, each counted $0: "all" when `cost` says nothing about its
   * spend, and clients show a dash; "some" when `cost` is only what the priced ones cost, which clients show as a
   * floor.
   */
  unpriced: Unpriced.default("none"),
  /** Null means company.defaults.cost_cap_usd, and no cap when that is null too. */
  cost_cap_usd: z.number().min(0).nullable().default(null),
  /**
   * The human who opened the session; null for sessions from before this field or opened by the office
   * itself.
   */
  opened_by: Handle.nullable().default(null),
  /**
   * The chat's connection on its office. Null: `office`, for sessions from before this field; every new
   * session sets it.
   */
  connection: ConnectionName.nullable().default(null),
  /** Null: the connection's own model. For Azure, a deployment name. */
  model: z.string().nullable().default(null),
  /** Why the chat isn't on the model it was asked to start on, or why it moved. */
  model_note: z.string().nullable().default(null),
  /** Who last switched the chat's connection or model, `office` when the office moved it off a removed connection;
   *  null until someone did. The run hears a switch as their action. */
  model_by: Handle.nullable().default(null),
  /**
   * The model the harness runs, as it reports it (a Codex session: Codex's load response); null until the
   * harness reports it, and for yian sessions.
   */
  harness_model: z.string().nullable().default(null),
  /**
   * The harness turn running now (a Codex session's turn id); null outside a turn and for yian sessions.
   * Restore reads it to mark a turn that an office stop cut off as interrupted.
   */
  harness_turn_id: z.string().nullable().default(null),
  /**
   * This session's own token counts so far, as the harness reports them. A continued session counts only its
   * own stretch: add its parent chain's counts for the thread's total. Null until the harness reports any;
   * always null for yian sessions.
   */
  harness_usage: HarnessUsage.nullable().default(null),
  /**
   * The session this one directly continues, on the same harness thread; follow its parent_session_id for
   * earlier stretches. Null for a first stretch.
   */
  parent_session_id: Ulid.nullable().default(null),
  /**
   * The chat whose employee drives this session as an instrument: it is that chat's child session, and the
   * instrument's id in the chat's list is this session's id. Null for every session a person opened.
   */
  instrument_of: Ulid.nullable().default(null),
  /** The person who ended the chat, or stopped the thread; null while it runs, and once it ended when nobody did: it
   *  finished or failed on its own, or the office stopped it. */
  ended_by: Handle.nullable().default(null),
  /** Who last pressed Esc on the session, stopping its reply, and when; null until someone did. */
  interrupted_by: Handle.nullable().default(null),
  interrupted_at: Timestamp.nullable().default(null),
  /** Finished replies: the next fresh run's `turns` input; `0` means no reply has finished yet. */
  turns: z.int().min(0).default(0),
  /** What the agent may do without its approver; new and older sessions are in auto. Only the approver (the
   *  opener, else the CEO) switches it, and a Codex session's stays auto: Codex runs under its employee's permission
   *  and asks nothing. */
  mode: SessionMode.default("auto"),
  created_at: Timestamp,
  updated_at: Timestamp,
})
export type Session = z.input<typeof Session>

/** A transcript item's id: a ULID, or one derived from the run log record it comes from. */
const ItemId = z.string().min(1)

export const TextPart = z.strictObject({
  id: ItemId,
  type: z.literal("text"),
  text: z.string(),
})
export type TextPart = z.input<typeof TextPart>

export const FilePart = z.strictObject({
  id: ItemId,
  type: z.literal("file"),
  path: z.string(),
  mime: z.string(),
  /** The file's name as its sender gave it; null when it gave none. */
  name: z.string().nullable().default(null),
  /** The file's size in bytes; null when not known. */
  size: z.int().min(0).nullable().default(null),
  /** Whether the file is gone from where `path` points. */
  missing: z.boolean().default(false),
})
export type FilePart = z.input<typeof FilePart>

export const ToolPart = z.strictObject({
  id: ItemId,
  type: z.literal("tool"),
  /** The model's id for the call. */
  call_id: z.string(),
  tool: z.string(),
  state: z.enum(["pending", "running", "completed", "error", "interrupted"]),
  input: z.record(z.string(), z.unknown()),
  output: z.unknown().default(() => ({})),
  error: z.string().nullable().default(null),
  /** Yian's id for the call (`<run>/<node>/<n>/<index>`) once it waited on the office: the `call_id` of the card
   *  it waits on, if any. Null for a call that never waited. */
  yian_call_id: z.string().nullable().default(null),
})
export type ToolPart = z.input<typeof ToolPart>

/** A turn that failed: why, in words the owner can act on. Never holds a secret. */
export const ErrorPart = z.strictObject({
  id: ItemId,
  type: z.literal("error"),
  message: z.string(),
})
export type ErrorPart = z.input<typeof ErrorPart>

export const Part = z.discriminatedUnion("type", [TextPart, FilePart, ToolPart, ErrorPart])
export type Part = z.input<typeof Part>

export const Message = z.strictObject({
  id: ItemId,
  session_id: Ulid,
  role: z.enum(["user", "assistant"]),
  /**
   * The human who sent a user message: harness and yian sessions both name the sender. Null for assistant
   * messages, an instrument's note, and a user message whose sender wasn't recorded.
   */
  author: Handle.nullable().default(null),
  /**
   * The instrument work whose note this user message is (`isInstrumentNote`): one the run wrote to the agent about its
   * own work, such as a shell's command that ran in the background and ended, signed by that work's label (`shell 1 cmd
   * 2`, `codex 1 turn 1`), with the background call's handle as its id. Only the office sets it. Null for every other
   * message.
   */
  instrument: z.strictObject({ id: z.string().min(1), name: z.string().min(1) }).nullable().default(null),
  /**
   * A user message of a yian chat that waits in its run's inbox: no turn has taken it and the running reply hasn't
   * read it as a steer. Once the run reads it, `message.updated` sends it again with this false, under the same id.
   * False for every other message.
   */
  unread: z.boolean().default(false),
  /**
   * A user message of a yian chat that waits unread in its run's queue: the next turn takes it, and the running reply
   * never reads it as a steer; `unread` is true too. Once a turn takes it, `message.updated` sends it again with both
   * false, under the same id. False for every other message.
   */
  queued: z.boolean().default(false),
  /**
   * Why a person's message never reached the employee: its chat ended with it unread, such as "the chat ended over its
   * cost cap". `unread` and `queued` are false then. Null for every other message.
   */
  not_sent: z.string().min(1).nullable().default(null),
  parts: z.array(Part),
  created_at: Timestamp,
})
export type Message = z.input<typeof Message>

/** A page of a session's transcript (`GET /sessions/{id}/messages?limit=N&before=…`): its newest messages before the
 *  cursor `before`, or the newest of all, oldest first. */
export const MessagePage = z.strictObject({
  messages: z.array(Message),
  /** The `before` of the next, older page; null once the page holds the transcript's first message. A cursor is
   *  opaque, and stays good while newer messages arrive. */
  next: z.string().min(1).nullable().default(null),
})
export type MessagePage = z.input<typeof MessagePage>

/** `message.removed` data: a queued message the run took back before anything read it, such as one Esc held or sent
 *  again, which then shows under its new id; or one that waited for a run, which has it now. `message`, when given,
 *  is the message in its place, shown in the same step. */
export const MessageRemoved = z.strictObject({
  id: ItemId,
  session_id: Ulid,
  message: Message.nullable().default(null),
})
export type MessageRemoved = z.input<typeof MessageRemoved>

export const Permission = z.strictObject({
  id: Ulid,
  session_id: Ulid,
  tool: z.string(),
  input: z.record(z.string(), z.unknown()),
  status: z.enum(["pending", "allowed", "denied"]),
  answered_by: Handle.nullable().default(null),
  created_at: Timestamp,
})
export type Permission = z.input<typeof Permission>

export const CreateSessionRequest = z.strictObject({
  person: Handle,
  cwd: z.string(),
  harness: z.enum(["yian", "codex", "claude"]).default("yian"),
  /**
   * The human's pick of connection for the new chat, which falls back as the office decides; null leaves it
   * to the office.
   */
  connection: ConnectionName.nullable().default(null),
  /**
   * The human's pick of model for the new chat, which falls back as the office decides; null leaves it to the
   * office.
   */
  model: ModelName.nullable().default(null),
})
export type CreateSessionRequest = z.input<typeof CreateSessionRequest>

/** An image sent with a message: its bytes as padded base64, the mime its sender names, and its file name. The
 *  office reads the mime from the bytes, checks the limits (`MAX_ATTACHMENT_BYTES`, `MAX_IMAGE_PIXELS`), and shrinks
 *  an image to fit `MAX_IMAGE_SIDE` and `MAX_IMAGE_BASE64`. */
export const Attachment = z.strictObject({
  data: z.string().min(1),
  mime: z.string().min(1),
  name: z.string().min(1).max(MAX_ATTACHMENT_NAME).nullable().default(null),
})
export type Attachment = z.input<typeof Attachment>

/** A message to a session: `text`, images, or both; or for an SOP thread's typed inbox, `value`. */
export const PromptRequest = z
  .strictObject({
    /** The message's text; null when it sends `value` instead. */
    text: MessageText.nullable().default(null),
    /** The SOP thread's inbox it goes to; null for a chat, or for an SOP thread's message inbox. */
    inbox: z.string().min(1).max(128).nullable().default(null),
    /** What goes to the SOP thread's typed inbox `inbox` when `text` is null; Yian checks it against the inbox's item
     *  type. */
    value: z.unknown().default(null),
    /** Images sent with the message, in order; at least one when it has no text. */
    attachments: z.array(Attachment).max(MAX_ATTACHMENTS).default([]),
  })
  .refine((request) => request.text !== null || request.inbox !== null || request.attachments.length > 0, {
    path: ["text"],
    message: "is required, unless images are sent or a value goes to the inbox named",
  })
export type PromptRequest = z.input<typeof PromptRequest>

/** How an unread message of a chat is delivered (`PATCH /sessions/{id}/inbox/{message}`): `steer` reads it in the
 *  running reply, before its next model call, else in the next turn; `queue` keeps it for the next turn. */
export const SetDeliveryRequest = z.strictObject({
  delivery: z.enum(["steer", "queue"]),
})
export type SetDeliveryRequest = z.input<typeof SetDeliveryRequest>

/** Esc on a session (`POST /sessions/{id}/interrupt`), or a card's stop (`POST /questions/{id}/stop`): `seen` is the
 *  id of the newest message the view shows that isn't unread (`Message.id`), null when it shows none. The office stops
 *  only the turn that view showed, or one the pressing person's own message started since; a turn that ended before
 *  the press landed was the view's, and the one after it, which a message the view showed unread started, runs on. */
export const InterruptRequest = z.strictObject({
  seen: ItemId.max(256).nullable().default(null),
})
export type InterruptRequest = z.input<typeof InterruptRequest>

/** What a move of an unread message did. `moved`: it went where it was asked to, or was there already. Otherwise the
 *  run took it back but the send there failed (`why`, in words for a person): it went back where it was, under a new
 *  id, or, when that failed too, nowhere, and `text` gives it back for the prompt. */
export const DeliveryReply = z.strictObject({
  moved: z.boolean(),
  why: z.string().nullable().default(null),
  text: z.string().nullable().default(null),
})
export type DeliveryReply = z.input<typeof DeliveryReply>

/** One of a chat's background calls still open: work its employee left running while their reply goes on, such as a
 *  shell command or a Codex or Claude Code turn. `handle` is the call's id in the chat's run; `label` names the work as
 *  the chat's notes sign it (`shell 1 cmd 2`, `codex 1 turn 1`). */
export const BackgroundCall = z.strictObject({
  handle: z.string().min(1),
  label: z.string().min(1),
})
export type BackgroundCall = z.input<typeof BackgroundCall>

/** The background calls of a session's run still open (`GET /sessions/{id}/background`). */
export const BackgroundCalls = z.strictObject({
  calls: z.array(BackgroundCall),
})
export type BackgroundCalls = z.input<typeof BackgroundCalls>

/** Ctrl+X Ctrl+K's second press (`POST /sessions/{id}/background/cancel`): `handles` names the calls its first press
 *  listed (`BackgroundCall.handle`), so it cancels only those of them still open, and none that started after; null
 *  cancels every open one. */
export const CancelBackgroundRequest = z.strictObject({
  handles: z.array(z.string().min(1).max(1024)).min(1).max(64).nullable().default(null),
})
export type CancelBackgroundRequest = z.input<typeof CancelBackgroundRequest>

/** What a cancel of a session's background calls did (`POST /sessions/{id}/background/cancel`): how many it
 *  cancelled, none when none was open. */
export const CancelBackgroundReply = z.strictObject({
  cancelled: z.int().min(0),
})
export type CancelBackgroundReply = z.input<typeof CancelBackgroundReply>

export const SetModeRequest = z.strictObject({
  mode: SessionMode,
})
export type SetModeRequest = z.input<typeof SetModeRequest>

export const CostCapRequest = z.strictObject({
  cost_cap_usd: z.number().min(0),
})
export type CostCapRequest = z.input<typeof CostCapRequest>

/** An SOP thread of the session's employee to start from a chat or thread (`POST /sessions/{id}/sops`), as the
 *  request's person typing there, who must be the CEO or up the employee's manager chain: the SOP's name, as the
 *  employee lists it, and the inputs its flow takes from a start. */
export const StartSopRequest = z.strictObject({
  sop: SopName,
  inputs: z.record(z.string(), z.unknown()).default(() => ({})),
})
export type StartSopRequest = z.input<typeof StartSopRequest>

/** An SOP thread of employee `handle` to start outside a chat (`POST /people/{handle}/sops`), as the request's person,
 *  who must be the CEO or up the employee's manager chain: the SOP's name, as the employee lists it, the inputs its
 *  flow takes from a start, the folder it works in, and the mode it starts in (`auto` unless given). */
export const NewSopRequest = z.strictObject({
  sop: SopName,
  inputs: z.record(z.string(), z.unknown()).default(() => ({})),
  cwd: z.string().min(1),
  mode: SessionMode.default("auto"),
})
export type NewSopRequest = z.input<typeof NewSopRequest>

/** A JSON Schema, as the office reads it from a flow: plain JSON, its `$ref`s into its own `$defs`. */
const JsonSchema = z.record(z.string(), z.unknown())

/** An SOP a person may start, with its start's form (`GET /people/{handle}/sops`, `GET /sessions/{id}/sops`): its name
 *  as the employee lists it, what its flow says it does, and `inputs`, the JSON Schema of the inputs a start gives (the
 *  flow's inputs less its inboxes, its memories and those the office binds: a closed object). */
export const SopForm = z.strictObject({
  name: SopName,
  description: z.string().nullable().default(null),
  inputs: JsonSchema,
})
export type SopForm = z.input<typeof SopForm>

/** One inbox of an SOP thread: its name, and what it takes. An inbox of messages takes `text`; a typed one takes a
 *  `value` (`PromptRequest.value`) of the JSON Schema `items`, from the thread's person alone. */
export const ThreadInbox = z.strictObject({
  name: z.string().min(1),
  takes: z.enum(["text", "value"]),
  items: JsonSchema.nullable().default(null),
})
export type ThreadInbox = z.input<typeof ThreadInbox>

/** An SOP thread's inboxes, in its flow's order (`GET /sessions/{id}/inboxes`), and `message`, its message inbox, where
 *  text that names no inbox goes; null when it has none. A thread with no inbox can only be watched and stopped. */
export const ThreadInboxes = z.strictObject({
  message: z.string().min(1).nullable().default(null),
  inboxes: z.array(ThreadInbox),
})
export type ThreadInboxes = z.input<typeof ThreadInboxes>

export const SideChatRequest = z.strictObject({
  text: MessageText,
})
export type SideChatRequest = z.input<typeof SideChatRequest>
