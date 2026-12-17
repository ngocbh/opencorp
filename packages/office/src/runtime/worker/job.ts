/** The job the office hands a worker, the worker's environment type, and helpers that describe office-side tools. */
import path from "node:path"
import { validationMessage } from "@opencorp/protocol"
import { z } from "zod"

/** The reason a `stop` frame stops the run with; the worker's `error` frame then reads `Error: <reason>`. */
export const STOP_REASON = "the office stopped the run"

const emptyParameters = (): Record<string, unknown> => ({ type: "object", properties: {} })

/** How a tool's calls may move to the background, in seconds, as yian's `background:` option takes it: how long a
 *  call runs before it moves unless it asks (`wait`), the longest it may ask (`max_wait`), and the longest it runs
 *  (`time_limit`, null for none). */
export const ToolBackground = z.strictObject({
  wait: z.number().min(0),
  max_wait: z.number().positive(),
  time_limit: z.number().positive().nullable(),
})
export type ToolBackground = z.output<typeof ToolBackground>

/** A tool the office serves over the channel, as the model sees it; `resumable` when a call sent again with its call
 *  id can't act twice, so yian may resend one a crash or stop cut off, or re-attach one an exited worker left in the
 *  background; `background` when an agent that sets `background_tools` may move its calls to the background. */
export const ToolSpec = z.strictObject({
  name: z.string(),
  description: z.string().default(""),
  parameters: z.record(z.string(), z.unknown()).default(emptyParameters),
  resumable: z.boolean().optional(),
  background: ToolBackground.optional(),
})
export type ToolSpec = z.output<typeof ToolSpec>

// validationMessage replaces these messages with a fixed phrase; they only say what each check means.
const absolute = z.string().refine((p) => path.posix.isAbsolute(p), "must be an absolute path")

const deliveryId = z.string().min(1)
const present = z.custom<unknown>((value) => value !== undefined, "is required")

/** Who makes a host call, as yian's run log records it (`by`, yian's `Author`): the office passes the person whose
 *  message, answer or approval it is. No model reads it. */
export const DeliveryBy = z.strictObject({
  kind: z.enum(["user", "agent", "tool", "host", "run"]),
  name: z.string().min(1),
  run: z.string().min(1).optional(),
  node: z.string().min(1).optional(),
})
export type DeliveryBy = z.output<typeof DeliveryBy>

/** `{by}` naming person `handle`, to spread into a delivery; nothing when there is none. */
export function byPerson(handle: string | null | undefined): { by?: DeliveryBy } {
  return handle ? { by: { kind: "user", name: handle } } : {}
}

/** One yian host call the worker makes on the run, with the id its `deliver_reply` answers, and `by`, who makes it,
 *  for a send, a complete, a release, a withdraw or an interrupt. A `send` with a `key` appends nothing when the run already has a
 *  send with that key, value and `by`, so a send retried or sent again by a new worker isn't doubled. A `send`'s
 *  message may hold media parts with `data`, base64 bytes the worker writes into the run's `media` folder, or with
 *  `file`, a file of the run whose log is `from` (the run's own when none is given), which the worker copies in; its
 *  reply lists each media part's file in the run (`files`). A `withdraw`
 *  takes back every send of the inbox nothing has read yet, or with `events` those of the sends it names that `by`
 *  made and nothing has read yet, and its reply lists them (`withdrawn`: each one's seq and value), in send order;
 *  with `events`, it also lists those already read (`already_read`) and those an earlier withdraw took back
 *  (`already_withdrawn`), and a seq that is no send of `by`'s to the inbox is refused `unknown_send`. A `release` runs a
 *  call the office's gate held, once, with `note` kept in the run log; a second release of it appends nothing
 *  (`seq: null`). An `interrupt` is yian's: `until: "turn"` cuts the agents reading `inbox`, or with none the first to
 *  open it before the run's next take, and `until: "now"` only those reading it now. `seen`, when given, is the seq of
 *  the last record the person's view showed, raised to their own newest send after it (`by`'s): when a take came
 *  after it, the turn they meant is over, only its agents still reading are cut, and with none nothing is appended
 *  (`seq: null`, `turn_over`). A `cancel_background` cancels the background calls of `inbox` that `handles` names,
 *  else every open one (yian's `cancelBackground`), and its reply lists those it cancelled (`handles`). */
export const Delivery = z.discriminatedUnion("op", [
  z.strictObject({
    id: deliveryId,
    op: z.literal("send"),
    inbox: z.string(),
    event: present,
    key: z.string().min(1).optional(),
    by: DeliveryBy.optional(),
    from: absolute.optional(),
  }),
  z.strictObject({
    id: deliveryId,
    op: z.literal("complete"),
    call_id: z.string(),
    result: z.union([z.strictObject({ output: present }), z.strictObject({ error: z.string() })]),
    by: DeliveryBy.optional(),
  }),
  z.strictObject({
    id: deliveryId,
    op: z.literal("release"),
    call_id: z.string(),
    note: z.string().min(1).optional(),
    by: DeliveryBy.optional(),
  }),
  z.strictObject({ id: deliveryId, op: z.literal("close"), inbox: z.string() }),
  z.strictObject({
    id: deliveryId,
    op: z.literal("withdraw"),
    inbox: z.string(),
    events: z.array(z.number().int().positive()).min(1).readonly().optional(),
    by: DeliveryBy.optional(),
  }),
  z.strictObject({
    id: deliveryId,
    op: z.literal("interrupt"),
    inbox: z.string(),
    until: z.enum(["turn", "now"]),
    seen: z.number().int().min(0).optional(),
    by: DeliveryBy.optional(),
  }),
  z.strictObject({ id: deliveryId, op: z.literal("cancel") }),
  z.strictObject({
    id: deliveryId,
    op: z.literal("cancel_background"),
    inbox: z.string(),
    handles: z.array(z.string().min(1)).min(1).readonly().optional(),
    by: DeliveryBy.optional(),
  }),
])
export type Delivery = z.output<typeof Delivery>

/** Whom a run's background calls may not sign as (yian's `background` option): the `people` a label may not read as,
 *  the label stems kept for the tools named (`reserved`, by stem), and the labels others sign the run's inboxes with
 *  as the job starts (`signers`: the SOP threads started from its session that may still send it their end or a
 *  question), which a `signers` frame replaces while the worker runs or is parked. */
export const BackgroundLabels = z.strictObject({
  people: z.array(z.string().min(1)),
  reserved: z.record(z.string().min(1), z.array(z.string().min(1))),
  signers: z.array(z.string().min(1)),
})
export type BackgroundLabels = z.output<typeof BackgroundLabels>

/** The office's frame that gives a worker the labels others sign its run's inboxes with now, in place of its job's
 *  `background.signers`. */
export const SignersFrame = z.strictObject({ type: z.literal("signers"), labels: BackgroundLabels.shape.signers })

/** The run of the same session a fresh `chat` run replaces: its log, the env that run had, whether to cancel it,
 *  whether to `hold` what it never read (the chat is over its cost cap): the fresh run gets it only once it rests at
 *  its turn, so the next advance answers it; and what becomes of the messages of a turn `cut` off with it: the fresh
 *  run answers them by itself (it couldn't go on, though nothing failed), each once, or `again` when the turn's reply
 *  never started; keeps them in its history; or drops them. Of a run that failed, its log decides in its place
 *  (`readSeed`). None of the sends whose seqs `without` lists goes to it: their senders took them back. */
export const Seed = z.strictObject({
  log: absolute,
  env: z.record(z.string(), z.string()),
  cancel: z.boolean(),
  hold: z.boolean(),
  cut: z.enum(["answer", "again", "keep", "drop"]),
  without: z.array(z.number().int().positive()).optional(),
})
export type Seed = z.output<typeof Seed>

/** The event a worker sends once it moved one of the replaced run's unread messages into the fresh run: its data is
 *  `{run_id, from, seq}`, the replaced run, the message's seq there, and its seq in the fresh run (null when it
 *  couldn't be delivered). */
export const MESSAGE_MOVED = "message_moved"

/** The event a worker sends once the fresh run's log has all it was to carry from the replaced one, its start (the
 *  history) and each moved message; its data says whether the replaced run's cancel failed (`uncancelled`). */
export const SEED_GIVEN = "seed_given"

/**
 * What one worker runs: a flow from a pinned company worktree, and how to run it.
 *
 * `kind` is `chat` (runs the flow afresh), `advance` (moves the run `run_id` on from its log with yian's
 * `advance`, which uses the recorded flow, inputs and worker bound, so `flow`, `inputs` and `num_workers` are
 * ignored), `check` (runs the office's one-reply model check (`models/flows/check_model.yaml`) on
 * `llm_config`, and reads no other field but `session_id`, `connections` and `allow_connections`), or `classify` (runs
 * Auto's check
 * (`runtime/permissions/flows/classify_command.yaml`) on the command in `inputs` with `llm_config`, its run log at
 * `log` under the id `run_id`). `flow` is relative to `pin`. `deliver` lists host calls
 * applied to the run in order, each answered by one `deliver_reply`; `advance: false` applies them without moving
 * the run. `seed` names the run of the same session a fresh `chat` run replaces (its log, the env that run had,
 * whether to cancel it); the worker seeds the flow's `summary` and `history` inputs from it and moves its unread
 * messages. A job names no parent: which run started which is the office's record (its run links), not the run's.
 * `memory` names the flow's memory inputs the office keeps: the worker binds each, by that name, to the office's
 * memory of the name, on the run call and every `advance`; `writable` names those of them whose changes and undos the
 * worker sends to the office, which takes them only for a memory it bound writable. With `keep`, a worker whose run
 * call comes back `waiting` stays up for the run's next `advance` job (`serve` says how); a `check` or `classify` job
 * never keeps. `background` names whom the run's background calls may not sign as, the labels others sign its inboxes
 * with as it starts among them; the worker then tells the office of each background note that lands (a `background`
 * frame). With `hold_notes`, the worker holds the run's background
 * notes (yian's `holdNotes`) before its run call, until a `release_notes` frame. A `Job` holds no secret: `llm_config`
 * names a saved connection, whose login stays in the Yian store at `connections` (null for a run that calls no model,
 * which then gets none), and `allow_connections` names the only connections of it the run may use. Every run call
 * passes both, so no run falls back to the logins of the user's own Yian store. `rebind` (an `advance` only) is
 * yian's: by a name the run asks for whose login was removed and added again, the connection that takes its place.
 */
export const Job = z
  .strictObject({
    kind: z.enum(["chat", "advance", "check", "classify"]),
    session_id: z.string(),
    run_id: z.string(),
    person: z.string(),
    pin: absolute,
    flow: z.string().refine((p) => !path.posix.isAbsolute(p), "must be relative to pin"),
    log: absolute,
    inputs: z.record(z.string(), z.unknown()).default(() => ({})),
    llm_config: z.record(z.string(), z.unknown()).nullable().default(null),
    connections: absolute.nullable(),
    allow_connections: z.array(z.string()),
    skills: z.array(z.string()).default(() => []),
    num_workers: z.number().int().default(8),
    groups: z
      .record(z.string(), z.array(ToolSpec))
      .refine(
        (groups) => !Object.hasOwn(groups, "ask") && !Object.hasOwn(groups, "ask_user"),
        "ask and ask_user are the worker's own tools, not groups",
      )
      .default(() => ({})),
    memory: z.array(z.string()).default(() => []),
    writable: z.array(z.string()).default(() => []),
    deliver: z.array(Delivery).default(() => []),
    advance: z.boolean().default(true),
    seed: Seed.nullable().default(null),
    keep: z.boolean().default(false),
    background: BackgroundLabels.nullable().default(null),
    hold_notes: z.boolean().default(false),
    rebind: z.record(z.string(), z.string()).default(() => ({})),
  })
  .refine((job) => job.advance || job.kind === "advance", {
    message: "advance false needs kind advance",
    path: ["advance"],
  })
  .refine((job) => job.seed === null || job.kind === "chat", { message: "a seed needs kind chat", path: ["seed"] })
  .refine((job) => Object.keys(job.rebind).length === 0 || job.kind === "advance", {
    message: "a rebind needs kind advance",
    path: ["rebind"],
  })
  .refine((job) => job.writable.every((name) => job.memory.includes(name)), {
    message: "a writable memory must be one of memory",
    path: ["writable"],
  })
  .refine((job) => !job.keep || (job.kind !== "check" && job.kind !== "classify"), {
    message: "a check or classify job never keeps",
    path: ["keep"],
  })
export type Job = z.output<typeof Job>
export type JobInput = z.input<typeof Job>

/** The worker's environment, passed in explicitly. */
export type WorkerEnv = Readonly<Record<string, string | undefined>>

/** A job failed validation; the message names fields only, never a value. */
export class JobError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "JobError"
  }
}

/** A job's `connections` and `allow_connections` for a run on `llmConfig` in the store at `store`, or on none for
 *  null: the store, and the connections of it the run may use, `allow` when given (a chat's: every one its person may
 *  switch to), else only the one `llmConfig` names, the run's own. An agent of the flow that names another, or another
 *  provider, fails rather than spend on a key its person may not use; a config that names none gets none. Each call
 *  counts at the prices of the connection it ran on. */
export function connectionFields(
  store: string | null,
  llmConfig: Readonly<Record<string, unknown>> | null,
  allow?: readonly string[],
): { connections: string | null; allow_connections: string[] } {
  if (store === null) return { connections: null, allow_connections: [] }
  if (allow !== undefined) return { connections: store, allow_connections: [...allow] }
  const own = llmConfig?.connection
  return { connections: store, allow_connections: typeof own === "string" ? [own] : [] }
}

/** `data` as a `Job`. Throws a `JobError` with value-free text and no cause, since `data` holds a run's inputs. */
export function parseJob(data: unknown): Job {
  const result = Job.safeParse(data)
  if (!result.success) throw new JobError(validationMessage(Job, result.error, data))
  return result.data
}

/** The pin-relative path of a person's main flow (`main` is relative to the person directory). */
export function personFlow(handle: string, main: string): string {
  return `people/${handle}/${main}`
}

/** What an office tool declares about itself: for the model, `resumable` when its call id keys what it does, and
 *  `background` when its calls may move to the background. */
export interface DeclaredTool {
  readonly description?: string
  readonly parameters?: Record<string, unknown>
  readonly resumable?: boolean
  readonly background?: ToolBackground
}

/** The spec a worker needs to offer `tool` under `name`: the declared description and JSON Schema, unchanged, and
 *  `resumable` and `background` when it has them. */
export function toolSpec(name: string, tool: DeclaredTool): ToolSpec {
  const spec = { name, description: tool.description ?? "", parameters: tool.parameters ?? emptyParameters() }
  return {
    ...spec,
    ...(tool.resumable === true ? { resumable: true } : {}),
    ...(tool.background === undefined ? {} : { background: { ...tool.background } }),
  }
}

/** `Job.groups` for office tool groups given as `{group: {tool name: tool}}`, in key order. */
export function groupSpecs(groups: Record<string, Record<string, DeclaredTool>>): Record<string, ToolSpec[]> {
  return Object.fromEntries(
    Object.entries(groups).map(([group, tools]) => [
      group,
      Object.entries(tools).map(([name, tool]) => toolSpec(name, tool)),
    ]),
  )
}
