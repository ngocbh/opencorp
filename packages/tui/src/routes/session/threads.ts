import type { OfficeClient, OfficeState } from "@opencorp/client"
import type { Person, RunSummary, Session } from "@opencorp/protocol"
import { createStore } from "solid-js/store"
import { display } from "../../util/printable"
import { personLabel } from "../../util/transcript"

/** How a thread stands, as the picker, the bar and the pane say it. */
export type ThreadState = "queued" | "running" | "waiting" | "done" | "failed" | "stopped"

/** The bar's mark of each state. */
export const THREAD_MARK: Record<ThreadState, string> = {
  queued: "○",
  running: "●",
  waiting: "?",
  done: "✓",
  failed: "✗",
  stopped: "■",
}

/** Whether `session` is a thread of an employee: an SOP thread, or an ask thread answering one question. */
export const isThread = (session: Pick<Session, "kind"> | undefined) => session?.kind === "sop" || session?.kind === "ask"

/** Whether a thread in `state` is still going, so it takes messages, Stop, and a place among the picker's live rows. */
export const liveThread = (state: ThreadState | null) => state === "queued" || state === "running" || state === "waiting"

/**
 * The threads started from chat `chatId`, oldest first: its SOP threads (`started_from`), and the ask threads that
 * answer its questions (`question_id`), which have no starter of their own. The state holds an ask thread's question
 * while the chat is synced and the question open, so an ask thread shows here while it answers.
 */
export function threadsFrom(state: Pick<OfficeState, "sessions" | "questions">, chatId: string): Session[] {
  return state.sessions
    .filter((s) =>
      s.kind === "sop"
        ? s.started_from?.session_id === chatId
        : s.kind === "ask" && !!s.question_id && state.questions[s.question_id]?.session_id === chatId,
    )
    .toSorted((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1))
}

/** The threads the bar under chat `chatId`'s prompt lists: an SOP thread until its person dismisses its result, and an
 *  ask thread while it runs, since it keeps no result: its answer goes to the chat's question. */
export function barThreads(state: Pick<OfficeState, "sessions" | "questions">, chatId: string): Session[] {
  return threadsFrom(state, chatId).filter((s) =>
    s.kind === "sop" ? (s.result_dismissed_at ?? null) === null : !ENDED.includes(s.status),
  )
}

const ENDED: readonly Session["status"][] = ["ended", "failed", "interrupted"]

/**
 * How thread `session` stands. An ended one is done or stopped by how its run ended (`ended`, its run summary's status,
 * as `useRunEnds` reads it): null until that is read. One that ended before its run started was stopped.
 */
export function threadState(session: Session, ended?: RunSummary["status"] | null): ThreadState | null {
  switch (session.status) {
    case "queued":
      return "queued"
    case "waiting":
      return "waiting"
    case "failed":
      return "failed"
    case "ended":
    case "interrupted":
    case "debriefing":
      if ((session.run_ids ?? []).length === 0) return "stopped"
      if (ended === "finished") return "done"
      if (ended === "interrupted") return "stopped"
      if (ended === "failed") return "failed"
      return null
    default:
      return "running"
  }
}

/** What a thread's status says: its state, a waiting one naming whom it waits on (`you` for `me`), and an ended one
 *  whose run's end isn't read yet `ended`. */
export function threadStatus(session: Session, me: string | undefined, ended?: RunSummary["status"] | null): string {
  const state = threadState(session, ended)
  if (state === null) return "ended"
  if (state !== "waiting") return state
  const who = (session.waiting_on ?? []).map((h) => (h === me ? "you" : `@${h}`))
  const on = who.length ? `waiting on ${who.join(", ")}` : "waiting"
  return session.capped ? `cost cap reached, ${on}` : on
}

/** A waiting thread's note: why it is paused, as its model note says. Null for any other. */
export function threadNote(session: Session): string | null {
  return session.status === "waiting" && session.model_note ? display(session.model_note) : null
}

/** A thread's name: an SOP thread's (`review r1`), or the employee an ask thread asks (`ask @kai`). */
export function threadName(session: Session, people: readonly Pick<Person, "handle">[]): string {
  if (session.kind === "ask") return `ask ${personLabel(people, session.person)}`
  return display(session.name ?? session.sop?.name ?? "SOP thread")
}

/** How each ended run ended, as `useRunEnds` reads it: undefined while it is read, null when it can't be. */
export type RunEnds = (runId: string | undefined) => RunSummary["status"] | null | undefined

/** The run ends `useRunEnds` holds, per office. */
const RUN_ENDS = new WeakMap<object, RunEnds>()

/** A run status that is an end. */
const TERMINAL: readonly RunSummary["status"][] = ["finished", "failed", "interrupted"]

/** What `useRunEnds` reads: the office's client, and its events once they are applied. */
type RunReader = {
  client: Pick<OfficeClient, "runs">
  on(type: "run.updated", fn: (e: { subject_id?: string | null; data: Record<string, unknown> }) => void): () => void
}

/**
 * How each ended run ended, read once from the run reader (`GET /runs/{id}`), or from a `run.updated` that says it, and
 * kept, since an ended run's end never changes: `undefined` while it is read, null when it can't be. A read that finds
 * the run not yet ended is made again the next time it is asked. One per office, shared by every view of it.
 */
export function useRunEnds(office: RunReader): RunEnds {
  let ends = RUN_ENDS.get(office)
  if (ends) return ends
  const [store, setStore] = createStore<Record<string, RunSummary["status"] | null>>({})
  const asked = new Set<string>()
  office.on("run.updated", (e) => {
    const status = e.data.status as RunSummary["status"]
    if (typeof e.subject_id === "string" && TERMINAL.includes(status)) setStore(e.subject_id, status)
  })
  ends = (runId) => {
    if (runId === undefined) return undefined
    if (!asked.has(runId) && store[runId] === undefined) {
      asked.add(runId)
      office.client.runs
        .get(runId)
        .then((detail) => {
          if (TERMINAL.includes(detail.run.status)) setStore(runId, detail.run.status)
          else asked.delete(runId)
        })
        .catch(() => setStore(runId, null))
    }
    return store[runId]
  }
  RUN_ENDS.set(office, ends)
  return ends
}

/** How thread `session`'s run ended, read with `ends` once the thread has ended; undefined before. */
const endOf = (session: Session, ends: RunEnds) =>
  ENDED.includes(session.status) ? ends(session.run_ids?.at(-1)) : undefined

/** How thread `session` stands, its run's end read with `ends` once it has ended. */
export function stateOf(session: Session, ends: RunEnds): ThreadState | null {
  return threadState(session, endOf(session, ends))
}

/** What thread `session`'s status says to `me` (`threadStatus`), its run's end read with `ends` once it has ended. */
export function statusOf(session: Session, me: string | undefined, ends: RunEnds): string {
  return threadStatus(session, me, endOf(session, ends))
}
