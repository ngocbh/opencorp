/** The slots an employee's SOP threads run in: at most the company's `max_sop_threads` at HEAD of one employee's
 *  threads have a run call in flight that may advance their run. One per office, its counts in memory; the store keeps
 *  only `queued`. */
import { CompanyDefaults } from "@opencorp/protocol"
import type { SessionRecord } from "../../runtime/store/store.ts"

/** Whether a session of `kind` takes a slot for each run call that may advance its run: an SOP thread, or an ask
 *  thread, which counts toward the asked employee's threads. Chats and side chats never do, and are never held. */
export function takesSlot(kind: SessionRecord["kind"]): boolean {
  return kind === "sop" || kind === "ask"
}

/** Why a thread asks for a slot, in the order slots are granted: to resume, after a restart, a run its log shows in
 *  flight or cut off by a crash (`resume`: it held a slot then, so these fit); to advance a run that has started
 *  (`wake`: a wake, an advance after a crash, a raise or a connection put back); or to start its run (`start`). */
export type SlotAsk = "resume" | "wake" | "start"

/** The order asks are granted in. */
const ORDER: readonly SlotAsk[] = ["resume", "wake", "start"]

/** A thread that waits for a slot: its person, why it asks, what tells it the slot is its, and when it first asked. */
interface Waiter {
  id: string
  person: string
  ask: SlotAsk
  grant: () => void
  seq: number
}

/**
 * Each employee's slots: which threads hold one, and which wait, in the order of their asks (`SlotAsk`), each oldest
 * first.
 * A thread holds its slot until it frees it (`release`): at a rest, the cap, a pause or its end. A slot freed goes to
 * the next thread that waits of its employee, held for it at once; one that can't use it frees it again.
 */
export class SopSlots {
  /** Who holds a slot, by thread: the thread's person. */
  readonly #held = new Map<string, string>()
  #waiting: Waiter[] = []
  #seq = 0
  #paused = false
  #limit: number
  readonly #read: (() => Promise<number | null>) | undefined
  /** How many reads `refresh` has begun: only the newest one's result counts. */
  #reads = 0

  /** Slots where at most `limit` of one employee's threads hold one (the company's default unless given); `read`
   *  reads the limit again for `refresh`, the company's at HEAD in the office, or null when it can't be read. */
  constructor({
    limit = CompanyDefaults.parse({}).max_sop_threads,
    read,
  }: { limit?: number; read?: () => Promise<number | null> } = {}) {
    this.#limit = limit
    this.#read = read
  }

  /** How many of one employee's threads may hold a slot at once. */
  get limit(): number {
    return this.#limit
  }

  /** Sets the limit for every employee. Threads that hold a slot keep it under a lower one, and the next grants wait
   *  until enough are freed; under a higher one, the threads that wait get the slots now free, in order. */
  setLimit(limit: number): void {
    this.#limit = limit
    for (const person of new Set(this.#waiting.map((w) => w.person))) this.#grant(person)
  }

  /** Reads the limit again and sets it (`setLimit`), unless the read says nothing (the last limit stays) or a newer
   *  read began meanwhile (it read a HEAD at least as new); nothing without a reader. */
  async refresh(): Promise<void> {
    if (this.#read === undefined) return
    const read = ++this.#reads
    const limit = await this.#read()
    if (limit !== null && read === this.#reads) this.setLimit(limit)
  }

  /** Whether thread `id` holds a slot. */
  holds(id: string): boolean {
    return this.#held.has(id)
  }

  /** Whether thread `id` waits for a slot. */
  waits(id: string): boolean {
    return this.#waiting.some((w) => w.id === id)
  }

  /** How many of `person`'s threads hold a slot. */
  held(person: string): number {
    let n = 0
    for (const holder of this.#held.values()) if (holder === person) n += 1
    return n
  }

  /**
   * Takes a slot for thread `id` of `person`, asking as `ask`: true when it holds one now (it held one already, or one
   * is free and no thread of `person`'s waits ahead of it). Else it waits, and `grant` is called once a slot is held
   * for it. Asking again while it waits keeps its place, with the new `grant`.
   */
  take(id: string, person: string, ask: SlotAsk, grant: () => void): boolean {
    if (this.#held.has(id)) return true
    const waiting = this.#waiting.find((w) => w.id === id)
    if (waiting !== undefined) {
      waiting.grant = grant
      return false
    }
    if (this.wouldTake(id, person, ask)) {
      this.#held.set(id, person)
      return true
    }
    this.#waiting.push({ id, person, ask, grant, seq: ++this.#seq })
    return false
  }

  /** Whether `take` would give thread `id` a slot now, taking none: it holds one, or one is free and no thread of
   *  `person`'s waits ahead of it. */
  wouldTake(id: string, person: string, ask: SlotAsk): boolean {
    if (this.#held.has(id)) return true
    if (this.#paused || this.held(person) >= this.#limit) return false
    // A thread waits ahead of each whose ask comes after its own, and of each that asks as it did, after it.
    return !this.#waiting.some((w) => w.person === person && ORDER.indexOf(w.ask) <= ORDER.indexOf(ask))
  }

  /** Frees thread `id`'s slot, if it holds one, and withdraws its wait, if it waits; the slots free then go to the
   *  threads of its person that wait, in order. */
  release(id: string): void {
    const person = this.#held.get(id) ?? this.#waiting.find((w) => w.id === id)?.person
    this.#held.delete(id)
    this.#waiting = this.#waiting.filter((w) => w.id !== id)
    if (person !== undefined) this.#grant(person)
  }

  /** Grants nothing until `resume`: after a restart the threads ask in turn, and only then do the slots go out. */
  pause(): void {
    this.#paused = true
  }

  /** Grants the slots free to the threads that wait, in order. */
  resume(): void {
    this.#paused = false
    for (const person of new Set(this.#waiting.map((w) => w.person))) this.#grant(person)
  }

  /** Holds a slot for each thread of `person`'s that waits, in order, while one is free under the limit. */
  #grant(person: string): void {
    if (this.#paused) return
    for (;;) {
      const next = this.#waiting
        .filter((w) => w.person === person)
        .sort((a, b) => ORDER.indexOf(a.ask) - ORDER.indexOf(b.ask) || a.seq - b.seq)[0]
      if (next === undefined || this.held(person) >= this.#limit) return
      this.#waiting = this.#waiting.filter((w) => w !== next)
      this.#held.set(next.id, person)
      next.grant()
    }
  }
}
