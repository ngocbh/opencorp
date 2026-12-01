/** What an employee's SOP tools ask of the office (`SopHost`): the SOPs it may start, and the threads it started. */
import type { SessionRecord } from "../runtime/store/store.ts"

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
  /** The SOPs the employee may start from the calling thread. */
  list(caller: SopCaller): Promise<SopListing[]>
  /** Starts SOP `sop` with `inputs` as the employee's call `callId`; the same call again returns the same thread. */
  start(caller: SopCaller, callId: string, sop: string, inputs: Record<string, unknown>): Promise<ThreadView>
  /** The threads started from the calling thread, newest first, or one of them. */
  status(caller: SopCaller, thread?: string | null): Promise<ThreadView | ThreadView[]>
  /** Sends `text` to a thread's message inbox, signed as the employee, once per call `callId`. */
  message(caller: SopCaller, callId: string, thread: string, text: string): Promise<MessageSent>
  /** Stops a thread; stopping one already stopped says so. */
  stop(caller: SopCaller, thread: string): Promise<Stopped>
}
