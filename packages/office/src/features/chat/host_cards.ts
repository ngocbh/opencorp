/** A chat's host cards: a connection of its employee's commands, in their terminal or their Claude Code, to a public
 *  host that isn't on their list waits while the session's approver is asked, once per host.
 *
 *  A host's state in the chat is its newest card's row (`hostState`), so an answer lasts for the session, over an
 *  office restart and a fresh run too. The only thing kept in memory is which connections wait now. An `answered` row
 *  is one the office hasn't acted on yet, and a `consumed` one is done with. */
import { oversees } from "../../company/access.ts"
import { type CompanyGit, CompanyRepoBusy } from "../../company/git.ts"
import { loadRepo } from "../../company/loader.ts"
import { addHost, opensHost } from "../../company/network_hosts.ts"
import { RulesRefused } from "../../company/overseen.ts"
import { hostCard, hostState, nowDontAsk, readAnswer } from "../../runtime/questions/approval.ts"
import { INTERRUPTED } from "../../runtime/questions/format.ts"
import type { HostAnswer, HostWait } from "../../runtime/sandbox/proxy.ts"
import { HarnessError } from "../../runtime/sessions/state.ts"
import { InvalidTransition, type QuestionRecord, type SessionRecord, type Store } from "../../runtime/store/store.ts"
import type { DeliveryBy } from "../../runtime/worker/job.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import { publicName } from "../../util/hosts.ts"

/** The most host cards a chat has open at once: the employee's commands choose the hosts, so they choose how many
 *  cards there would be. */
export const MAX_HOST_CARDS = 5

/** What a chat's host cards need of its actor. */
export interface HostCardsHost {
  readonly store: Store
  /** The company repo, whose HEAD says which hosts are open by now and takes an "always". */
  readonly git: CompanyGit
  /** The session, as stored now. */
  session(): SessionRecord
  /** The run a new card belongs to; null when none may ask (finished, ending or closed). */
  liveRun(): string | null
  /** Who answers the session's cards; null when nobody may. */
  approver(): string | null
  /** Stores `card` as a new question of the session's run. */
  raise(card: QuestionRecord): void
  /** Sends `text` to the session's message inbox under `signed.key`, signed `signed.by`: true once its run has it, false
   *  when it has no such inbox. Throws when it can't take it now. It waits for the actor's queue. */
  tell(text: string, signed: { key: string; by: DeliveryBy }): Promise<boolean>
  /** Shows `text` in the chat as the office's notice to the people watching it. */
  notice(text: string): void
  /** Runs `job` on the actor's serial queue after the jobs before it; skipped once the actor closed. */
  post(label: string, job: () => unknown): void
  /** Writes the session's run state again; `when` names the step for the log. */
  settle(when: string): void
  log(line: string): void
}

/** The host cards of one chat (see the module). */
export class HostCards {
  readonly #host: HostCardsHost
  /** The connections that wait now, by card: each settles with its card's answer. */
  readonly #waiting = new Map<string, Set<(answer: HostAnswer) => void>>()
  /** The cards whose late allow is on its way to the employee. */
  readonly #telling = new Set<string>()

  constructor(host: HostCardsHost) {
    this.#host = host
  }

  /** Whether the chat's commands may reach `host`: as its card was answered in this chat, or as the employee's list at
   *  HEAD says, else as the approver answers within `waitMs`, on the one card every connection to the host shares,
   *  which `onCard` hears of before the wait.
   *  `unasked` when it isn't a public name, the mode is `dontAsk`, `MAX_HOST_CARDS` are open, or nobody may answer;
   *  `closed` when its card closes meanwhile with no person's answer.
   *  Never rejects: what can't be read or stored is refused, as unasked. */
  async ask(host: string, { signal, waitMs, onCard }: HostWait): Promise<HostAnswer> {
    const name = publicName(host)
    if (name === null) return "unasked"
    try {
      let state = this.#state(name)
      let offer = { always: false, claude: false }
      if (state.kind === "unasked") {
        const { git } = this.#host
        const repo = loadRepo(await git.pin(await git.readHead()))
        const { person, repo_commit } = this.#host.session()
        if (opensHost(repo.people.get(person), name)) return "allowed"
        const approver = this.#host.approver()
        // Their chat runs at its own commit, and an "always" holds for the chats HEAD starts.
        const chat = loadRepo(await git.pin(repo_commit))
        offer = {
          always: approver !== null && oversees(repo, approver, person),
          claude: [chat, repo].some((at) => at.people.get(person)?.tools.includes("claude")),
        }
        // Nothing waits from this read until the card is joined or raised, so two connections never raise two.
        state = this.#state(name)
      }
      if (state.kind === "allowed" || state.kind === "refused") return state.kind
      if (this.#host.session().mode === "dontAsk" || signal.aborted) return "unasked"
      const card = state.kind === "open" ? state.card : this.#raise(name, offer)
      if (card === null) return "unasked"
      try {
        onCard?.({ id: card.id, addressee: card.addressee, since: card.created_at })
      } catch (error) {
        this.#log(`a caller didn't take the host card it waits on (${errorName(error)})`)
      }
      return await this.#answer(card.id, { signal, waitMs })
    } catch (error) {
      this.#log(`a host can't be asked about (${errorName(error)})`)
      return "unasked"
    }
  }

  /** Host card `card` changed, as committed. Once it is closed, the connections that wait for it settle at once, so an
   *  allow connects them before anything is saved; then, on the actor's queue, the office acts on its answer. */
  changed(card: QuestionRecord): void {
    if (card.status === "open") return
    const { kind } = hostState(card)
    const waiting = [...(this.#waiting.get(card.id) ?? [])]
    for (const settle of waiting) settle(kind === "allowed" || kind === "refused" ? kind : "closed")
    if (card.status === "answered") this.#act(card.id, { late: waiting.length === 0 })
  }

  /** Closes the chat's open host cards as no one's answer, so the next connection asks again: Esc (`interrupted`), or a
   *  switch to `dontAsk`. */
  closeOpen(why: "interrupted" | "dontAsk"): void {
    const { store } = this.#host
    for (const card of store.hostCards(this.#host.session().id, { status: "open" })) {
      try {
        if (why === "interrupted") store.answerQuestion(card.id, INTERRUPTED, "interrupted", "office")
        else store.answerQuestion(card.id, nowDontAsk(card), "text", "office")
      } catch (error) {
        // Answered meanwhile, by a listener of another card's close. Any other failure leaves the card to its person.
        if (!(error instanceof InvalidTransition)) this.#log(`a host card can't be closed (${errorName(error)})`)
      }
    }
  }

  /** At restore: acts on each card whose answer the last office took and hadn't acted on. Its connections went with
   *  that office, so an allow is late. */
  resume(): void {
    const { store } = this.#host
    for (const card of store.hostCards(this.#host.session().id, { status: "answered" })) this.#act(card.id, { late: true })
  }

  #state(host: string) {
    return hostState(this.#host.store.hostCards(this.#host.session().id, { host })[0])
  }

  /** A new card on `host`, offering "always" when `always`, and warning of Claude Code when `claude`; null when none may
   *  be made. */
  #raise(host: string, offer: { always: boolean; claude: boolean }): QuestionRecord | null {
    const { store } = this.#host
    const session = this.#host.session()
    const runId = this.#host.liveRun()
    const addressee = this.#host.approver()
    if (runId === null || addressee === null) return null
    if (store.hostCards(session.id, { status: "open" }).length >= MAX_HOST_CARDS) return null
    const card = hostCard(session, runId, host, { ...offer, addressee })
    this.#host.raise(card)
    return card
  }

  /** The answer of open card `cardId`; `unanswered` after `waitMs`, or once `signal` aborts, with the card left open. */
  #answer(cardId: string, { signal, waitMs }: HostWait): Promise<HostAnswer> {
    return new Promise((resolve) => {
      const waiting = this.#waiting.get(cardId) ?? new Set()
      this.#waiting.set(cardId, waiting)
      const settle = (answer: HostAnswer) => {
        clearTimeout(timer)
        signal.removeEventListener("abort", gaveUp)
        waiting.delete(settle)
        if (waiting.size === 0) this.#waiting.delete(cardId)
        resolve(answer)
      }
      const gaveUp = () => settle("unanswered")
      const timer = setTimeout(gaveUp, waitMs)
      signal.addEventListener("abort", gaveUp)
      waiting.add(settle)
    })
  }

  /** On the actor's queue, acts on card `cardId` while it is `answered`: saves an "always", and tells the employee of an
   *  allow no connection waited for (`late`). It is consumed then. */
  #act(cardId: string, { late }: { late: boolean }): void {
    this.#host.post("a host card's answer", async () => {
      const { store } = this.#host
      const card = store.getQuestion(cardId)
      if (card?.status !== "answered") return
      if (hostState(card).kind === "allowed") {
        if (readAnswer(card).answer === "always") await this.#save(card)
        // Not awaited: the message goes through the queue this job holds.
        if (late) return void this.#tell(card)
      }
      store.setQuestionStatus(cardId, "consumed")
      // One the office closed itself (Esc) leaves a chat at rest waiting on nobody.
      this.#host.settle("after a host card")
    })
  }

  /** Commits `card`'s host to the employee's list as its approver's. One that can't be saved stays allowed in this chat,
   *  and a notice in the chat says why. */
  async #save(card: QuestionRecord): Promise<void> {
    const host = card.approval!.action
    const { person } = this.#host.session()
    try {
      await addHost(this.#host.git, person, host, card.answered_by!)
    } catch (error) {
      // Their messages are fixed text, naming no absolute path; any other error's could quote git's output.
      const known = error instanceof RulesRefused || error instanceof CompanyRepoBusy
      const why = known ? error.message : `the company repo couldn't take the commit (${errorName(error)})`
      const later = `it isn't saved for @${person}'s later sessions`
      this.#host.notice(`${JSON.stringify(host)} applies to this session only; ${later}: ${why}`)
      this.#log(`an "always" host stays in this session only: ${why}`)
    }
  }

  /** Tells the employee that `card`'s host is allowed now, once, then consumes the card. A thread with no message inbox
   *  can't be told, so its people are. When it can't be told now, the card stays `answered`, for the next start. */
  async #tell(card: QuestionRecord): Promise<void> {
    if (this.#telling.has(card.id)) return
    this.#telling.add(card.id)
    try {
      const text =
        `@${card.answered_by} allowed ${JSON.stringify(card.approval!.action)} for this session. ` +
        "If a command failed because it couldn't reach it, run it again."
      const told = await this.#host.tell(text, { key: `host:${card.id}`, by: { kind: "host", name: "office" } })
      if (!told) this.#host.notice(text)
      this.#host.store.setQuestionStatus(card.id, "consumed")
    } catch (error) {
      if (!(error instanceof HarnessError)) this.#log(`a late allow can't be told (${errorName(error)})`)
    } finally {
      this.#telling.delete(card.id)
    }
  }

  #log(line: string): void {
    this.#host.log(`session ${this.#host.session().id}: ${line}`)
  }
}
