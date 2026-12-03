/** An employee's SOP tools (the `sop` group: `sop_list`, `sop_start`, `sop_status`, `sop_message`, `sop_stop`), and
 *  what they ask of the office (`SopHost`): the SOPs it may start, and the threads it started. */
import type { SopForm } from "@opencorp/protocol"
import type { SessionRecord } from "../runtime/store/store.ts"
import type { OfficeTool, ToolCallOptions } from "../runtime/worker/rpc.ts"
import { strip } from "../util/redact.ts"
import { renameRefs } from "../util/json_schema.ts"
import type { ToolContext } from "./context.ts"

/** The thread that calls: its session, and its run that makes the call. The office binds both, never the model. */
export interface SopCaller {
  readonly session: string
  readonly runId: string
}

/** An SOP the employee may start from the calling thread, and what its flow says it does. */
export interface SopListing {
  readonly sop: string
  readonly description: string | null
}

/** The SOPs the employee may start from the calling thread; when none starts for the person it acts for there, why
 *  (`note`), saying who may. */
export interface SopList {
  readonly sops: readonly SopListing[]
  readonly note?: string
}

/** A thread as the employee reads it: its id, name and SOP, how it stands (`status`, who it waits on, why it is paused
 *  when it is), and its run as its log says, once it has one (its status, the nodes it is at, why it failed). */
export interface ThreadView {
  readonly thread: string
  readonly name: string | null
  readonly sop: string
  readonly status: SessionRecord["status"]
  readonly waiting_on: readonly string[]
  readonly note: string | null
  readonly run: { readonly status: string; readonly at: readonly string[]; readonly failure: string | null } | null
}

/** What a message to a thread did: it went to the thread's message inbox, as a turn or a steer of what runs; or it
 *  wasn't sent, and why (the thread is queued, paused or ended). */
export type MessageSent =
  | { readonly thread: string; readonly sent: true; readonly as: string }
  | { readonly thread: string; readonly sent: false; readonly why: string }

/** What a stop did: the thread stopped now, or had already stopped, and how it ended. */
export interface Stopped {
  readonly thread: string
  readonly stopped: boolean
  readonly why: string | null
}

/**
 * The office's side of an employee's SOP tools, as a thread calls them: each call names the calling thread and, where
 * a repeat must act once, its Yian call id. A thread the calling thread didn't start (itself or through threads it
 * started) answers as one that doesn't exist. Each throws a `HarnessError` whose message the model reads.
 */
export interface SopHost {
  /** The SOPs the employee may start from the calling thread, and why none starts there when none does. */
  list(caller: SopCaller): Promise<SopList>
  /** Starts SOP `sop` with `inputs` as the employee's call `callId`; the same call again returns the same thread. */
  start(caller: SopCaller, callId: string, sop: string, inputs: Record<string, unknown>): Promise<ThreadView>
  /** The threads started from the calling thread, newest first, or one of them. */
  status(caller: SopCaller, thread?: string | null): Promise<ThreadView | ThreadView[]>
  /** Sends `text` to a thread's message inbox, signed as the employee, once per call `callId`. */
  message(caller: SopCaller, callId: string, thread: string, text: string): Promise<MessageSent>
  /** Stops a thread; stopping one already stopped says so. */
  stop(caller: SopCaller, thread: string): Promise<Stopped>
}

const LIST = "List the SOPs you may start from here, with what each does."
const START =
  "Start one of your SOPs: it runs as a thread of its own, beside you, on the inputs you give it.\n\n" +
  "`inputs` takes the schema titled with the SOP's name. You get the thread back at once; when it ends,\n" +
  "its result comes to you here as a message. Follow it with sop_status."
const STATUS =
  "See how the threads you started from here stand: one, by its id, or with none named, all of them,\n" +
  "newest first."
const MESSAGE = "Send a message to a thread you started from here; it reads it as it works."
const STOP = "Stop a thread you started from here."

/** A thread id parameter, as the model fills it. */
const THREAD = { description: "The thread's id, as sop_start or sop_status gave it.", title: "Thread", type: "string" }

/**
 * The `sop` group's tools for `caller`, a thread, over `host`: `list`, `start`, `status`, `message` and `stop`, which a
 * model calls `sop_list` and so on. `start` takes `{sop, inputs}`: `sop` one of `forms`' names, `inputs` of that SOP's
 * schema (`startParameters`). `start`, `message` and `stop` are resumable: a call sent again after a crash acts once,
 * by its call id (`start` and `message`) or because stopping again says so (`stop`). Arguments of the wrong shape are
 * refused before the host hears of them; the host's own refusals reach the model as the call's error.
 */
export function sopTools(host: SopHost, caller: SopCaller, forms: readonly SopForm[]): Record<string, OfficeTool> {
  return {
    list: {
      description: LIST,
      parameters: { description: LIST, properties: {}, title: "sop_list", type: "object" },
      call: () => host.list(caller),
    },
    start: {
      description: START,
      // The call id keys its thread: a call sent again gets that thread, not a second one.
      resumable: true,
      parameters: startParameters(forms),
      call: (args, options) => {
        const sop = args.sop
        if (typeof sop !== "string") throw new RangeError("`sop` must be the name of one of your SOPs")
        const inputs = args.inputs ?? {}
        if (typeof inputs !== "object" || inputs === null || Array.isArray(inputs)) {
          throw new RangeError("`inputs` must be an object of the SOP's inputs")
        }
        return host.start(caller, callIdOf(options, "sop_start"), sop, inputs as Record<string, unknown>)
      },
    },
    status: {
      description: STATUS,
      parameters: {
        description: STATUS,
        properties: {
          thread: {
            anyOf: [{ type: "string" }, { type: "null" }],
            default: null,
            description: "The thread's id, as sop_start gave it; leave it out for all of them.",
            title: "Thread",
          },
        },
        title: "sop_status",
        type: "object",
      },
      call: (args) => host.status(caller, args.thread == null ? null : threadOf(args)),
    },
    message: {
      description: MESSAGE,
      // The call id keys its send: a call sent again appends nothing.
      resumable: true,
      parameters: {
        description: MESSAGE,
        properties: { thread: THREAD, text: { title: "Text", type: "string" } },
        required: ["thread", "text"],
        title: "sop_message",
        type: "object",
      },
      call: (args, options) => {
        const thread = threadOf(args)
        const text = args.text
        if (typeof text !== "string" || strip(text) === "") throw new RangeError("`text` is blank: write the message")
        return host.message(caller, callIdOf(options, "sop_message"), thread, text)
      },
    },
    stop: {
      description: STOP,
      // Stopping a thread again says it had already stopped.
      resumable: true,
      parameters: {
        description: STOP,
        properties: { thread: THREAD },
        required: ["thread"],
        title: "sop_stop",
        type: "object",
      },
      call: (args) => host.stop(caller, threadOf(args)),
    },
  }
}

/**
 * `sop_start`'s JSON Schema, from `forms`, the SOPs the calling thread's employee lists at its commit: an object of
 * `sop`, an enum of their names, and `inputs`, an `anyOf` of each one's input schema titled by its name. Each schema's
 * `$defs` move to the root under keys of its own (`<sop>.<key>`; an SOP name holds no dot), and its refs follow them,
 * so the root stays one object a model reads whole.
 */
export function startParameters(forms: readonly SopForm[]): Record<string, unknown> {
  const defs: Record<string, unknown> = {}
  const branches = forms.map((form) => {
    const rename = (key: string) => `${form.name}.${key}`
    const { $defs, ...schema } = form.inputs as { $defs?: Record<string, unknown> }
    for (const [key, def] of Object.entries($defs ?? {})) defs[rename(key)] = renameRefs(def, rename)
    return { ...(renameRefs(schema, rename) as Record<string, unknown>), title: form.name }
  })
  return {
    ...(Object.keys(defs).length > 0 ? { $defs: defs } : {}),
    additionalProperties: false,
    description: START,
    properties: {
      sop: {
        description: "The SOP to start, by its name.",
        enum: forms.map((form) => form.name),
        title: "Sop",
        type: "string",
      },
      inputs: {
        anyOf: branches,
        description: "The SOP's inputs: an object of the schema titled with its name.",
        title: "Inputs",
      },
    },
    required: ["sop", "inputs"],
    title: "sop_start",
    type: "object",
  }
}

/** The call id of a call of `tool`, which keys what it does: a call without one is refused. */
function callIdOf(options: ToolCallOptions | undefined, tool: string): string {
  const callId = options?.callId
  if (callId === undefined) throw new TypeError(`${tool} needs its call id`)
  return callId
}

/** The thread `args` name, as an id: refused unless it is non-empty text. */
function threadOf(args: Record<string, unknown>): string {
  const thread = args.thread
  if (typeof thread !== "string" || thread === "") throw new RangeError("`thread` must be a thread's id")
  return thread
}

/** The `sop` group for `ctx`'s run: `sopTools` over its host, as its session and run, with the forms of the SOPs its
 *  employee lists at its commit; none without them, or with no SOP to start. */
export function tools(ctx: ToolContext): Record<string, OfficeTool> {
  const forms = ctx.sopForms ?? []
  if (ctx.sops === undefined || ctx.session === undefined || ctx.runId == null || forms.length === 0) return {}
  return sopTools(ctx.sops, { session: ctx.session.id, runId: ctx.runId }, forms)
}
