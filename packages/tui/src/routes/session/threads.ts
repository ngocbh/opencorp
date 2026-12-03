import {
  type FormField,
  formFields,
  isThread,
  type OfficeClient,
  type OfficeState,
  openQuestions,
  threadLabel,
  threadNote,
  threadState,
  type ThreadState,
} from "@opencorp/client"
import type { Person, Question, RunSummary, Session } from "@opencorp/protocol"
import { createStore } from "solid-js/store"
import { display } from "../../util/printable"
import { personLabel } from "../../util/transcript"

export { threadState, type ThreadState }

/** The bar's mark of each state. */
export const THREAD_MARK: Record<ThreadState, string> = {
  queued: "○",
  running: "●",
  waiting: "?",
  // Ended, its run's end not read yet.
  ended: "·",
  done: "✓",
  failed: "✗",
  stopped: "■",
}

/** Whether a thread in `state` is still going, so it takes messages, Stop, and a place among the picker's live rows. */
export const liveThread = (state: ThreadState) => state === "queued" || state === "running" || state === "waiting"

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
    .toSorted(byAge)
}

/** Oldest first, as the picker and the bar list threads. */
const byAge = (a: Session, b: Session) =>
  a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1

/**
 * The threads the picker of chat `chatId` lists, oldest first: every SOP and ask thread of the chat's employee, those
 * its threads started and the ones answering its threads' questions among them, and the threads started from the chat
 * (`threadsFrom`), another employee's ask thread answering the chat among them. Each opens in the chat's pane.
 */
export function pickerThreads(state: Pick<OfficeState, "sessions" | "questions">, chatId: string): Session[] {
  const person = state.sessions.find((s) => s.id === chatId)?.person
  const own = threadsFrom(state, chatId)
  const listed = new Set(own.map((s) => s.id))
  const theirs = state.sessions.filter((s) => isThread(s) && s.person === person && !listed.has(s.id))
  return [...own, ...theirs].toSorted(byAge)
}

/** The most of an employee's threads of each kind a chat reads as it opens, past the snapshot's newest sessions. */
const BACKFILL = 500

/**
 * Reads into the state, as chat `chatId` opens, its employee's SOP and ask threads the snapshot didn't hold, so the
 * picker lists them and the bar an older one that still holds a result; and the open questions of those that wait with
 * a model note, which tell a pause from a question (`pauseNote`). A read that fails leaves out only those.
 */
export async function readThreads(
  office: {
    client: Pick<OfficeClient, "sessions" | "questions">
    state: Pick<OfficeState, "sessions">
    putSessions(sessions: readonly Session[]): Promise<void>
    putQuestion(question: Question): Promise<void>
  },
  chatId: string,
): Promise<void> {
  const person = office.state.sessions.find((s) => s.id === chatId)?.person
  if (!person) return
  const kinds = ["sop", "ask"] as const
  const lists = await Promise.all(
    kinds.map((kind) => office.client.sessions.list({ person, kind, limit: BACKFILL }).catch(() => [] as Session[])),
  )
  const threads = lists.flat()
  await office.putSessions(threads)
  const noted = threads.filter((t) => t.status === "waiting" && t.model_note)
  const asked = await Promise.all(
    noted.map((t) => office.client.questions.list({ session: t.id, status: "open" }).catch(() => [] as Question[])),
  )
  for (const question of asked.flat()) await office.putQuestion(question)
}

/** The threads the bar under chat `chatId`'s prompt lists: an SOP thread until its person dismisses its result, and an
 *  ask thread while it runs, since it keeps no result: its answer goes to the chat's question. */
export function barThreads(state: Pick<OfficeState, "sessions" | "questions">, chatId: string): Session[] {
  return threadsFrom(state, chatId).filter((s) =>
    s.kind === "sop" ? (s.result_dismissed_at ?? null) === null : !ENDED.includes(s.status),
  )
}

const ENDED: readonly Session["status"][] = ["ended", "failed", "interrupted"]

/** Why thread `session` is paused (`threadNote`), shown as text: null unless it waits with no open question that the
 *  state holds, under its cap. */
export function pauseNote(state: Pick<OfficeState, "questions">, session: Session): string | null {
  const note = threadNote(session, openQuestions(state as OfficeState, session.id).length > 0)
  return note === null ? null : display(note)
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
  ENDED.includes(session.status) ? (ends(session.run_ids?.at(-1)) ?? undefined) : undefined

/** How thread `session` stands, its run's end read with `ends` once it has ended. */
export function stateOf(session: Session, ends: RunEnds): ThreadState {
  return threadState(session, endOf(session, ends))
}

/** What thread `session`'s status says to `me` (`threadLabel`), its run's end read with `ends` once it has ended. */
export function statusOf(session: Session, me: string | undefined, ends: RunEnds): string {
  return threadLabel(session, me, endOf(session, ends))
}

/**
 * The form of a value for a thread's typed inbox `name`, whose items have JSON Schema `items`: a record takes a field
 * per property and sends the record; any other value takes one field, labelled by its title or the inbox's name, and
 * sends what it holds. `toValue` turns the form's value (`formValue`) into the one the inbox takes.
 */
export function inboxForm(
  name: string,
  items: Record<string, unknown>,
): { fields: FormField[]; toValue: (filled: Record<string, unknown>) => unknown } {
  const properties = items.properties
  if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
    return { fields: formFields(items), toValue: (filled) => filled }
  }
  const { $defs, ...item } = items
  const wrapped = { type: "object", properties: { [name]: item }, required: [name], ...($defs ? { $defs } : {}) }
  return { fields: formFields(wrapped), toValue: (filled) => filled[name] }
}
