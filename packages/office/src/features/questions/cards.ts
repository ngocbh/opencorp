/** Question-card actions (answer, chat about this, send back, stop) and the side chats they open. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { Scheduler } from "@ngocbh/yian/platform"
import { Comment, CompanyDefaults, OFFICE, Session, now } from "@opencorp/protocol"
import type { RunSpec } from "../chat/run_spec.ts"
import { HarnessError, SETTLED, notWaiting } from "../../runtime/sessions/state.ts"
import type { Transcript } from "../chat/transcript.ts"
import type { CompanyGit } from "../../company/git.ts"
import { loadRepo } from "../../company/loader.ts"
import { strip } from "../../util/redact.ts"
import { CARD_CLOSED, OFFICE_STOPPED, SIDE_OPEN_FAILED } from "../../runtime/runs/outcomes.ts"
import { type AnswerKind, type CardActor, approverAt } from "../../runtime/sessions/harness.ts"
import { InvalidTransition, LIVE, type QuestionRecord, type SessionRecord, type Store, newId } from "../../runtime/store/store.ts"
import type { OfficePaths } from "../../util/home.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import { fallBack, mayAnswer } from "../../runtime/questions/addressee.ts"
import { type Answers, toManager } from "../../runtime/questions/ask.ts"
import { InvalidAnswer, checkAnswer } from "../../runtime/questions/checker.ts"
import { INTERRUPTED } from "../../runtime/questions/format.ts"
import { buildSeed, FIRST_MESSAGE, runEvents, type ThreadRuns } from "./seed.ts"
import { BACK_HINT, EXIT_WORDS, discussion, isLive, readSeed, writeSeed } from "./side.ts"

/** What side chats ask of the session actor besides the card actions: the chat harness has it; a stand-in or the
 *  Codex sessions don't, and their cards have no "Chat about this". */
export interface SideActor extends CardActor {
  /** The office's transcript, which the side chats' discussions and seeds are read from. */
  readonly transcript: Pick<Transcript, "messages" | "authors" | "runningReply" | "refresh">
  /** The answers, for the discussion a card carries from an expired one. */
  readonly answers: Pick<Answers, "carried">
  /** The run spec of `session`; throws `HarnessError` (422) for a missing flow or a refused folder. */
  spec(session: SessionRecord): Promise<RunSpec>
  /** Starts a new run of stored `starting` session `sessionId`; returns its run id. */
  startRun(sessionId: string): Promise<string>
  /** A message from `by` to live session `sessionId`. */
  prompt(sessionId: string, text: string, options?: { by?: string | null }): Promise<string>
  /** Ends live session `sessionId`. */
  end(sessionId: string): Promise<void>
  /** Ends live session `sessionId` with its run's office end reason `why`, when End can't reach it. */
  abandon(sessionId: string, why: string): Promise<void>
  /** Where the side chats' warnings go. */
  readonly log: (line: string) => void
  /** The timers the side chat opens wait on. */
  readonly scheduler: Pick<Scheduler, "sleep">
}

/** `actor` as a `SideActor`, or undefined when it can't run side chats. */
function sideActor(actor: CardActor): SideActor | undefined {
  const a = actor as Partial<SideActor>
  const can =
    a.transcript !== undefined &&
    a.answers !== undefined &&
    a.scheduler !== undefined &&
    [a.spec, a.startRun, a.prompt, a.end, a.abandon, a.log].every((fn) => typeof fn === "function")
  return can ? (actor as SideActor) : undefined
}

/** How long a side chat open waits for its side chat's end before answering 409 `ending`. */
export const SIDE_END_WAIT_MS = 30_000

const HARNESS_ONLY_ANSWER = "a Codex card takes only an answer; press Esc in the chat to interrupt Codex's turn"
const APPROVAL_ONLY_ANSWER = "An approval card takes only Yes or what the agent should do instead."

/** What the cards use of the office: its paths, the company git and the store, and the run reader an SOP thread's
 *  side chat is seeded from (without it, the seed holds none of the thread's work). */
export interface CardOffice {
  readonly paths: OfficePaths
  readonly git: CompanyGit
  readonly store: Store
  readonly runs?: ThreadRuns
}

/**
 * What a question card can do, and the side chats behind "Chat about this". `register` wires its hook methods into
 * the actor's hooks.
 *
 * Only a question's addressee acts on its card (`mayAnswer`): `by` null stands for its session's approver. Anyone else
 * is refused `403 forbidden` before anything happens.
 *
 * A side chat is a `kind: side` session of the person who asked, in the asker's folder at the asker's pinned
 * commit. Its messages get the seed (kept in its session dir, not on the session) before them until a reply
 * finishes. Its discussion is copied onto the question each time its worker exits, and once when the question is
 * answered, whatever answered it (a card, a typed answer in the asking chat, Esc or End there): the copy is made as
 * the answer is stored, before the asker's result is built from the record, and never after. A send-back copies
 * before it adds its note and isn't copied over. It ends when its question leaves `open`.
 */
export class Cards {
  readonly office: CardOffice
  readonly actor: CardActor
  readonly store: Store
  /** Send-backs and the copies after a side worker exits, one at a time, so a copy can't replace a send-back's note
   *  before the answer lands. The copy made at an answer runs in the store listener, not on this queue. */
  #discussion: Promise<unknown> = Promise.resolve()
  /** The questions whose discussion was copied at their answer, while they stay `answered`: one copy per answer.
   *  In memory only: after a restart no writer touches a question still `answered` before `Answers.ask` consumes
   *  it, so no second copy is made. */
  readonly #copied = new Set<string>()
  /** Side chat opens, one at a time per question, so a question gets one side session; by question id. Its own
   *  queues: an open waits on the harness (a reopen on its last run's cancel), which a copy or another card's open
   *  must not wait behind. */
  readonly #sides = new Map<string, Promise<unknown>>()
  /** Side chat ends, one at a time. Its own queue: an end waits on the harness, which a send-back or an open may be
   *  waiting on too. */
  #closing: Promise<unknown> = Promise.resolve()
  /** The side chat opens waiting for an end, each aborted when the cards close. */
  readonly #waits = new Set<AbortController>()
  /** Set once the cards close, so an open that reaches a wait for an end afterwards doesn't start one. */
  #closed = false
  readonly #unlisten: () => void
  /** The questions a stop is under way for: a second stop of one is refused. */
  readonly #stopping = new Set<string>()

  constructor(office: CardOffice, actor: CardActor) {
    this.office = office
    this.actor = actor
    this.store = office.store
    // A store listener must not wait: the copy only reads the transcript and writes the store, and the end goes on
    // the closing queue.
    this.#unlisten = this.store.addListener((event) => {
      if (event.type !== "question.updated") return
      const question = event.data as QuestionRecord
      if (question.status !== "answered") this.#copied.delete(question.id)
      else if (question.side_session_id && question.answer_kind !== "sent_back") this.#copyOnce(question.id)
      if (question.side_session_id && question.status !== "open") this.#close(question.side_session_id, question)
    })
  }

  /** Answer a card as `by`: check and convert the answer, then answer it through the actor. */
  async answer(
    questionId: string,
    answer: unknown,
    kind: "option" | "text",
    { by = null }: { by?: string | null } = {},
  ): Promise<QuestionRecord> {
    const question = this.#open(questionId)
    await this.#answerer(question, by)
    let value: unknown
    try {
      value = checkAnswer(question, answer, kind)
    } catch (error) {
      if (error instanceof InvalidAnswer) throw new HarnessError(422, "invalid_answer", error.message)
      throw error
    }
    return this.actor.answer(questionId, value, kind, { by })
  }

  /**
   * "Chat about this": sends `text` from `by` to the question's side session, starting it if it has none and
   * starting a new run of it if it ended or failed (whoever reopens it is in it now). A side chat that is ending is
   * waited for, up to `SIDE_END_WAIT_MS`, then started again. When the first message of a run this open started is
   * refused, or can't reach the run, that run is ended and the error passed on: the next open starts a fresh run,
   * and the seed still goes. A side chat that was already live is left as it is. Answers 501 when the actor can't
   * run side chats, 422 `refused` for the exit command, 422 for a missing flow or a refused folder (nothing is
   * stored), 409 `not_open` when the question closed while the side chat started (the side chat is ended), 409
   * `ending` when the end takes longer than the wait, and 503 `stopping` when the office stops during the wait.
   */
  async openSide(questionId: string, text: string, { by = null }: { by?: string | null } = {}): Promise<SessionRecord> {
    const question = this.#open(questionId)
    await this.#answerer(question, by)
    this.#offers(question, "side chat")
    const actor = sideActor(this.actor)
    if (actor === undefined) throw new HarnessError(501, "not_implemented", "this office has no side chats")
    const refusal = this.refuseExit(undefined, text)
    if (refusal) throw new HarnessError(422, "refused", refusal)
    const { side, sent } = await this.#serialSide(questionId, async () => {
      let current = this.#open(questionId)
      let stored = current.side_session_id ? this.store.getSession(current.side_session_id) : undefined
      if (stored?.status === "ending") {
        await this.#untilEnded(actor, stored.id)
        current = this.#open(questionId)
        stored = this.store.getSession(stored.id)!
      }
      if (stored !== undefined && isLive(stored)) return { side: stored, sent: false }
      let side: SessionRecord
      if (stored === undefined) {
        side = await this.#createSide(actor, current, by)
      } else {
        const reopened = { ...stored, opened_by: by ?? stored.opened_by }
        // Refuses a missing flow or folder before anything is stored.
        await actor.spec(reopened)
        this.store.updateSession(stored.id, { ...notWaiting("starting"), opened_by: reopened.opened_by })
        await actor.startRun(stored.id)
        side = stored
      }
      // On this queue, so an open behind it finds the run ended if the message fails, and starts a fresh one.
      await this.#firstMessage(actor, questionId, side.id, text, by)
      return { side, sent: true }
    })
    if (!sent) {
      if (this.store.getQuestion(questionId)!.status !== "open") await this.#notOpen(actor, questionId, side.id)
      await actor.prompt(side.id, text, { by })
    }
    return this.store.getSession(side.id)!
  }

  /** Sends `text` from `by` to side session `sideId`, whose run this open of question `questionId` started. A
   *  message that fails ends that run (a 409 `not_open` when the question closed meanwhile) and passes its error
   *  on. */
  async #firstMessage(actor: SideActor, questionId: string, sideId: string, text: string, by: string | null) {
    if (this.store.getQuestion(questionId)!.status !== "open") await this.#notOpen(actor, questionId, sideId)
    try {
      await actor.prompt(sideId, text, { by })
    } catch (error) {
      if (error instanceof HarnessError && this.store.getQuestion(questionId)!.status !== "open") {
        await this.#notOpen(actor, questionId, sideId)
      }
      await this.#endSide(actor, sideId, SIDE_OPEN_FAILED).catch((failure) => {
        actor.log(`side session ${sideId} can't be ended (${errorName(failure)})`)
      })
      throw error
    }
  }

  /** Ends side session `sideId`, whose question `questionId` closed while it opened, and throws 409 `not_open`. */
  async #notOpen(actor: SideActor, questionId: string, sideId: string): Promise<never> {
    try {
      await actor.end(sideId)
    } catch (error) {
      // Its run is already gone.
      if (!(error instanceof HarnessError)) throw error
    }
    throw new HarnessError(409, "not_open", `question ${questionId} is no longer open`)
  }

  /** Send the discussion back undecided as `by`; a non-blank `note` is the human's last message in it. A note that
   *  isn't well-formed text is refused `422 invalid_answer`: the discussion goes to the run with the answer. */
  async sendBack(
    questionId: string,
    note: string,
    { by = null }: { by?: string | null } = {},
  ): Promise<QuestionRecord> {
    const question = this.#open(questionId)
    this.#offers(question, "send back")
    if (question.source === "ask") {
      throw new HarnessError(422, "cannot_send_back", "a flow's own question can't be sent back")
    }
    if (!note.isWellFormed()) throw new HarnessError(422, "invalid_answer", "the note must be valid text")
    // Queued at once, so a close waits for it; refused before anything is written.
    return this.#serial(async () => {
      const author = await this.#answerer(this.#open(questionId), by)
      const current = this.snapshot(this.#open(questionId))
      if (current.discussion.length === 0 && !current.carried_from) {
        throw new HarnessError(422, "no_discussion", "chat about the question before sending it back")
      }
      if (strip(note)) {
        const said = { role: "user" as const, author, text: note }
        this.store.updateQuestion(questionId, { discussion: [...current.discussion, said] })
      }
      return this.actor.answer(questionId, null, "sent_back", { by })
    })
  }

  /**
   * Stop the asker from the card: it gets `[interrupted by the user]` with the discussion.
   *
   * An approval card, or a model question asked with no `to` (its live main chat's person's), is Esc on that chat (the
   * reply stops too), and is credited to no one when the interrupt closes it; when the interrupt leaves it open
   * (nothing ran to close it), or the chat has no run to interrupt, it is answered `interrupted` as for any other model
   * question: as `by`, and its run carries on. An SOP thread's card is only answered so: the thread's Esc is its own. A question asked of someone else never stops the chat, taken or not: it
   * is answered `interrupted` so. Refused 409 `not_open` while another stop of it, an answer that came first or another
   * Esc is under way, and 409 `ending` while its chat ends. `seen`, the newest message the stopping view shows, fences
   * the Esc as it fences Esc on the chat.
   */
  async stop(
    questionId: string,
    { by = null, seen = null }: { by?: string | null; seen?: string | null } = {},
  ): Promise<QuestionRecord> {
    const question = this.#open(questionId)
    await this.#answerer(question, by)
    this.#offers(question, "stop")
    if (question.source === "ask") throw new HarnessError(422, "cannot_stop", "a flow's own question can't be stopped")
    if (this.#stopping.has(questionId)) {
      throw new HarnessError(409, "not_open", `question ${questionId} is being stopped`)
    }
    this.#stopping.add(questionId)
    try {
      const asker = this.store.getSession(question.session_id)
      const main = asker !== undefined && asker.kind === "main" && LIVE.includes(asker.status)
      // Esc on the chat is for its person's own question: one asked of anyone else is only answered, taken or not.
      const own = question.source === "approval" || (question.source === "ask_question" && question.asked_to === null)
      if (main && own) {
        try {
          await this.actor.interrupt(asker.id, { question: questionId, by, seen })
        } catch (error) {
          // Its run is gone: answer the question alone. An answer or End that came first wins.
          if (!(error instanceof HarnessError) || error.code === "not_open" || error.code === "ending") throw error
        }
        const current = this.store.getQuestion(questionId)!
        if (current.status !== "open") {
          if (current.answer_kind === "interrupted" && current.status !== "stale") return current
          throw new HarnessError(409, "not_open", `question ${questionId} is ${current.status}`)
        }
      }
      return await this.actor.answer(questionId, INTERRUPTED, "interrupted", { by })
    } finally {
      this.#stopping.delete(questionId)
    }
  }

  /**
   * "Answer it myself": hands open question `questionId`, addressed to someone else, to `by`, its session's approver,
   * with a note on its card that they took it (`fallBack`); `by` then answers it as its addressee. A question to the
   * manager gets a comment on the manager's work item saying so, in the same transaction. A question already theirs is
   * returned as it is, so a repeat does nothing. Refused `404 not_found`, `403 forbidden` for anyone but the approver,
   * and `409 not_open` when it isn't open.
   */
  async take(questionId: string, { by }: { by: string }): Promise<QuestionRecord> {
    const question = this.store.getQuestion(questionId)
    if (question === undefined) throw new HarnessError(404, "not_found", `no question ${questionId}`)
    const asker = this.store.getSession(question.session_id)
    const approver = asker === undefined ? null : await approverAt(this.office.git, asker)
    if (approver === null) throw new HarnessError(403, "forbidden", "nobody may take this question")
    if (by !== approver) throw new HarnessError(403, "forbidden", `only @${approver} may take this question`)
    const taken = this.store.transaction(() => {
      // Read with the move, after the wait above: the comment names whom it was taken from.
      const from = this.store.getQuestion(questionId)?.addressee
      const fell = fallBack(this.store, questionId, by, `@${by} took the question`)
      const moved = fell.question
      if (fell.moved && moved !== undefined && toManager(moved)) {
        const body = `@${by} took this question from @${from} and answers it.`
        const comment = { id: newId(), work_item_id: moved.work_item_id, author: by, body, created_at: now() }
        this.store.addComment(Comment.parse(comment))
      }
      return moved
    })
    if (taken === undefined || taken.status !== "open") {
      throw new HarnessError(409, "not_open", `question ${questionId} is ${taken?.status ?? "gone"}`)
    }
    return taken
  }

  /** Stop carrying an expired question's discussion into this card and its answer, as `by` (its session's approver
   *  when null), who must be its addressee (`403 forbidden`). */
  async dismissCarried(questionId: string, { by = null }: { by?: string | null } = {}): Promise<QuestionRecord> {
    await this.#answerer(this.#open(questionId), by)
    this.#open(questionId)
    return this.store.updateQuestion(questionId, { carried_from: null })
  }

  /** Copies the side session's discussion onto `question`; returns the question as stored. */
  snapshot(question: QuestionRecord): QuestionRecord {
    const actor = sideActor(this.actor)
    if (!question.side_session_id || actor === undefined) return question
    const entries = discussion(this.store, actor.transcript, question.side_session_id)
    if (isDeepStrictEqual(entries, question.discussion)) return question
    return this.store.updateQuestion(question.id, { discussion: entries })
  }

  /** Copies answered question `questionId`'s discussion, unless it was copied since it was answered; an error is
   *  logged by its type, so the side chat still ends. Runs inside the store listener, so a caller that re-reads the
   *  question right after `answerQuestion` sees the copy; not when `answerQuestion` is called from a store listener
   *  or inside an outer `store.transaction()`, which hold the events back until later. */
  #copyOnce(questionId: string): void {
    if (this.#copied.has(questionId)) return
    this.#copied.add(questionId)
    try {
      const current = this.store.getQuestion(questionId)
      if (current !== undefined) this.snapshot(current)
    } catch (error) {
      sideActor(this.actor)?.log(`question ${questionId}'s discussion can't be copied (${errorName(error)})`)
    }
  }

  /** Stops reacting to question changes, ends the side chat opens' waits for an end (they answer 503 `stopping`),
   *  and waits for queued card work (send-backs, discussion copies, side chat opens and ends) to finish. */
  async close(): Promise<void> {
    this.#closed = true
    this.#unlisten()
    for (const wait of this.#waits) wait.abort()
    await Promise.all([this.#discussion, ...this.#sides.values(), this.#closing])
  }

  /** `answerCheck`: refuse an answer that doesn't fit its card. */
  check(question: QuestionRecord, answer: unknown, kind: AnswerKind): string | null {
    try {
      checkAnswer(question, answer, kind)
    } catch (error) {
      if (error instanceof InvalidAnswer) return error.message
      throw error
    }
    return null
  }

  /** `promptCheck`: only the office ends a side chat (`session` undefined is one being opened). */
  refuseExit(session: SessionRecord | undefined, text: string): string | null {
    if ((session === undefined || session.kind === "side") && EXIT_WORDS.has(text.trim().toLowerCase())) {
      return BACK_HINT
    }
    return null
  }

  /**
   * `turnContext`: a side session's message gets the seed before it unless a turn of its conversation has it (`has`):
   * so one after a first message that was left out brings it again, and one in a reopened side chat doesn't.
   */
  seedFirst(session: SessionRecord, _text: string, { has }: { has: (context: string) => boolean }): string | null {
    if (session.kind !== "side") return null
    const seed = readSeed(this.office.paths.sessionDir(session.id))
    if (seed === null) return null
    // The context and the message go as two text parts (Ollama joins them with "\n"), so the heading ends one
    // newline short and the joined text is `firstMessage(seed, text)`.
    const context = `${seed}\n\n${FIRST_MESSAGE.slice(0, -1)}`
    return has(context) ? null : context
  }

  /** `callEnded`: after each run call of a side session, its open card copies the discussion. */
  sideCallEnded(session: SessionRecord): Promise<void> | undefined {
    const questionId = session.kind === "side" ? session.question_id : null
    if (!questionId) return undefined
    return this.#serial(async () => {
      const question = this.store.getQuestion(questionId)
      if (question?.status === "open") this.snapshot(question)
    })
  }

  /** `questionStored`: a new card carries the discussion of the card before it in its session if that one expired. */
  stored(question: QuestionRecord): void {
    const session = this.store.getSession(question.session_id)
    // A side run asks nothing.
    if (session === undefined || session.kind === "side") return
    const earlier = this.store
      .listQuestions({ sessionId: question.session_id })
      .filter((q) => q.id !== question.id && q.created_at <= question.created_at)
    const last = earlier.at(-1)
    // Only between cards of one addressee: a discussion never reaches a card put to someone else.
    const same = last?.addressee === question.addressee && last?.addressee_session === question.addressee_session
    if (last !== undefined && same && last.status === "stale" && last.discussion.length > 0) {
      this.store.updateQuestion(question.id, { carried_from: last.id })
    }
  }

  /** `sessionEnded`: an ended or failed run answers nothing more, so its open questions expire. */
  ended(session: SessionRecord): void {
    for (const q of this.store.listQuestions({ sessionId: session.id, status: "open" })) {
      try {
        this.store.setQuestionStatus(q.id, "stale")
      } catch (error) {
        // A store listener may have answered it during this loop.
        if (!(error instanceof InvalidTransition)) throw error
      }
    }
  }

  /**
   * At start, after the actor resumed what it could: expire open questions of sessions with no live run, and end
   * side sessions whose question is closed. A side session still `starting` is ended at once, in the store: no
   * `openSide` runs at start, so an office stop came inside its start, before its run showed a turn, a question or a
   * reply (one whose first reply was seen running is busy, and restore resumed it). Restore may still have resumed
   * its run: it reads `starting` until the resumed run shows one. Its run, when stored with no log (its worker never
   * started it), ends as the office stopped, with no end time. A side session of an open card that no human message
   * reached is ended too, for the same reason: an office stop came inside its open. The check reads every run of the
   * session, so a reopened side chat whose new run's first message died in an office stop is kept: its history has a
   * message, and the next open prompts it.
   */
  sweep(): void {
    for (const q of this.store.listQuestions({ status: "open" })) {
      const session = this.store.getSession(q.session_id)
      if (session !== undefined && !LIVE.includes(session.status)) this.ended(session)
    }
    for (const side of this.store.listSessions({ kind: "side", status: [...SETTLED] })) {
      const question = side.question_id ? this.store.getQuestion(side.question_id) : undefined
      if (side.status === "starting") {
        if (question?.status === "stale") this.snapshot(question)
        this.ended(this.store.updateSession(side.id, notWaiting("ended")))
        const runId = side.run_ids.at(-1)
        // A run with a log keeps whatever yian made of it: an office end reason would hide yian's outcome.
        if (runId !== undefined && !fs.existsSync(path.join(this.office.paths.runs, runId, "log.jsonl"))) {
          this.store.sweepRuns([runId], OFFICE_STOPPED)
        }
      } else if (question === undefined || question.status !== "open") {
        this.#close(side.id, question)
      } else if (!this.#heard(side)) {
        this.#close(side.id, question, SIDE_OPEN_FAILED)
      }
    }
  }

  /** Whether side session `side`'s log has a human message; true when it can't be read (the error is logged by its
   *  type), so the session is kept. */
  #heard(side: SessionRecord): boolean {
    const actor = sideActor(this.actor)
    if (actor === undefined) return true
    try {
      return actor.transcript.messages(side.id, side.run_ids).some((message) => message.role === "user")
    } catch (error) {
      actor.log(`side session ${side.id}'s log can't be read (${errorName(error)})`)
      return true
    }
  }

  /** Runs `body` on the discussion queue, after every body queued before it, failed or not, so one send-back's
   *  re-check, note and answer never interleave with another's or with a discussion copy. */
  #serial<T>(body: () => Promise<T>): Promise<T> {
    const run = this.#discussion.then(() => body())
    this.#discussion = run.catch(() => undefined)
    return run
  }

  /** Ends side session `sideId` of `question` (undefined when it is gone) on the closing queue, with `why` as its
   *  run's end reason when End can't reach it; an error that isn't the harness's refusal is logged by its type. */
  #close(sideId: string, question: QuestionRecord | undefined, why = CARD_CLOSED): void {
    const actor = sideActor(this.actor)
    if (actor === undefined) return
    this.#closing = this.#closing.then(() =>
      this.#closeSide(actor, sideId, question, why).catch((error) => {
        actor.log(`side session ${sideId} can't be ended (${errorName(error)})`)
      }),
    )
  }

  /** Ends side session `sideId` because `question` closed (`#endSide`, with `why`); an expired card keeps its
   *  discussion. */
  async #closeSide(
    actor: SideActor,
    sideId: string,
    question: QuestionRecord | undefined,
    why = CARD_CLOSED,
  ): Promise<void> {
    if (question?.status === "stale") {
      const current = this.store.getQuestion(question.id)
      if (current !== undefined) this.snapshot(current)
    }
    await this.#endSide(actor, sideId, why)
  }

  /**
   * Ends side session `sideId` when it is live: End reaches a live run, and when it can't, the session ends with its
   * run's end reason `why`. End on a side chat still `starting` waits behind its start and ends the new run; one the
   * harness holds no start of answers 409 and is left alone, as is one a stopping office refuses to end.
   */
  async #endSide(actor: SideActor, sideId: string, why: string): Promise<void> {
    const side = this.store.getSession(sideId)
    if (!isLive(side)) return
    try {
      await actor.end(sideId)
    } catch (error) {
      if (!(error instanceof HarnessError)) throw error
      // A stopping office leaves it to the next start's sweep; a failed wake for the end has failed it; a run that
      // finished on its own stored its end; a session `starting` with no start in this harness has no run to end.
      const current = this.store.getSession(sideId)
      if (error.code === "stopping" || !isLive(current) || current!.status === "starting") return
      actor.log(`side session ${sideId} has no live run to end`)
      try {
        await actor.abandon(sideId, why)
      } catch (failure) {
        // It ended or stopped meanwhile.
        if (!(failure instanceof HarnessError)) throw failure
      }
    }
  }

  /** Resolves once side session `sideId` is gone or no longer live. Throws `HarnessError` 409 `ending` after
   *  `SIDE_END_WAIT_MS`, and 503 `stopping` when the cards close first or have closed. */
  async #untilEnded(actor: SideActor, sideId: string): Promise<void> {
    // An open queued behind another reaches here after `close()` aborted the waits it knew of.
    if (this.#closed) throw new HarnessError(503, "stopping", "the office is stopping")
    const wait = new AbortController()
    let unlisten = () => {}
    const ended = new Promise<"ended">((resolve) => {
      // A store listener must not wait: it only settles the promise.
      unlisten = this.store.addListener((event) => {
        if (event.type === "session.updated" && event.subject_id === sideId && !isLive(event.data as SessionRecord)) {
          resolve("ended")
        }
      })
    })
    this.#waits.add(wait)
    try {
      if (!isLive(this.store.getSession(sideId))) return
      const timer = actor.scheduler.sleep(SIDE_END_WAIT_MS, wait.signal).then(
        () => "timeout" as const,
        () => "stopping" as const,
      )
      const outcome = await Promise.race([ended, timer])
      if (outcome === "timeout") throw new HarnessError(409, "ending", `side session ${sideId} is ending`)
      if (outcome === "stopping") throw new HarnessError(503, "stopping", "the office is stopping")
    } finally {
      unlisten()
      wait.abort()
      this.#waits.delete(wait)
    }
  }

  /** Runs `body` on question `questionId`'s side chat queue, after every body queued on it before, failed or not. */
  #serialSide<T>(questionId: string, body: () => Promise<T>): Promise<T> {
    const run = (this.#sides.get(questionId) ?? Promise.resolve()).then(() => body())
    const tail = run.catch(() => undefined)
    this.#sides.set(questionId, tail)
    // Dropped once idle, so the map holds only questions with an open queued or running.
    void tail.then(() => {
      if (this.#sides.get(questionId) === tail) this.#sides.delete(questionId)
    })
    return run
  }

  /** Stores `question`'s side session, opened by `by`, with its seed, and starts it. Refused 409 `not_open` when
   *  the question has no session; its spec is built before anything is stored, so a missing flow or a refused
   *  folder stores nothing. A refused spec, or a seed or session that can't be stored, removes the session dir. */
  async #createSide(actor: SideActor, question: QuestionRecord, by: string | null): Promise<SessionRecord> {
    const asker = this.store.getSession(question.session_id)
    if (asker === undefined) throw new HarnessError(409, "not_open", `question ${question.id} has no session`)
    const repo = loadRepo(await this.office.git.pin(asker.repo_commit))
    const defaults = repo.company?.defaults ?? CompanyDefaults.parse({})
    // An SOP thread has no transcript: what it did is its runs, as the run reader shows them.
    const runs = this.office.runs
    const events =
      asker.kind !== "sop"
        ? undefined
        : runs === undefined
          ? []
          : await runEvents(runs, asker.run_ids, question.created_at, actor.scheduler)
    // Read on first without holding the event loop, so the seed's synchronous read takes only what was added since.
    if (events === undefined) await actor.transcript.refresh(asker.run_ids)
    const seed = buildSeed(this.store, actor.transcript, repo, question, {
      maxChars: defaults.side_seed_max_chars,
      carried: actor.answers.carried(question),
      ...(events === undefined ? {} : { events }),
    })
    const t = now()
    const side = Session.parse({
      id: newId(),
      person: question.asker,
      harness: "yian",
      office: os.hostname(),
      cwd: asker.cwd,
      repo_commit: asker.repo_commit,
      status: "starting",
      kind: "side",
      question_id: question.id,
      work_item_id: null,
      cost_cap_usd: defaults.side_chat_cost_cap_usd,
      opened_by: by,
      connection: asker.connection ?? OFFICE,
      model: asker.model,
      model_note: null,
      harness_session_id: null,
      parent_session_id: null,
      created_at: t,
      updated_at: t,
    })
    const dir = this.office.paths.sessionDir(side.id)
    let created: SessionRecord
    try {
      await actor.spec(side)
      writeSeed(dir, seed)
      created = this.store.createSession(side)
    } catch (error) {
      // The spec made its tmp dir there, and the seed may be in it; the id is new, so nothing else uses the dir.
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch (failure) {
        actor.log(`side session ${side.id}'s folder can't be removed (${errorName(failure)})`)
      }
      throw error
    }
    this.store.updateQuestion(question.id, { side_session_id: side.id })
    await actor.startRun(side.id)
    return created
  }

  /** Who acts on `question`'s card: `by`, else its session's approver. Refuses `403 forbidden` unless they may
   *  (`mayAnswer`). */
  async #answerer(question: QuestionRecord, by: string | null): Promise<string> {
    const session = by === null ? this.store.getSession(question.session_id) : undefined
    const who = by ?? (session === undefined ? null : await approverAt(this.office.git, session))
    if (who === null || !mayAnswer(question, { person: who })) {
      throw new HarnessError(403, "forbidden", `only @${question.addressee} may answer this question`)
    }
    return who
  }

  #open(questionId: string): QuestionRecord {
    const question = this.store.getQuestion(questionId)
    if (question === undefined) throw new HarnessError(404, "not_found", `no question ${questionId}`)
    if (question.status !== "open") {
      throw new HarnessError(409, "not_open", `question ${questionId} is ${question.status}`)
    }
    return question
  }

  /** Throws unless `question`'s card offers `action`: `422 harness_card` for a harness card, which offers none of
   *  them, and `422 approval_card` for an approval card's side chat or send back (it offers only a stop). */
  #offers(question: QuestionRecord, action: "side chat" | "send back" | "stop"): void {
    if (question.source === "harness") throw new HarnessError(422, "harness_card", HARNESS_ONLY_ANSWER)
    if (question.source === "approval" && action !== "stop") {
      throw new HarnessError(422, "approval_card", APPROVAL_ONLY_ANSWER)
    }
  }
}
