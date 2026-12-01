/** The slots an employee's SOP threads run in: at most the company's `max_sop_threads` of one employee's threads have a
 *  run call in flight that may advance their run. One per office, its counts in memory; the store keeps only
 *  `queued`. */
import type { SessionRecord } from "../../runtime/store/store.ts"

/** Whether a session of `kind` takes a slot for each run call that may advance its run: an SOP thread. Chats and side
 *  chats never do, and are never held. */
export function takesSlot(kind: SessionRecord["kind"]): boolean {
  return kind === "sop"
}

/** Why a thread asks for a slot, in the order slots are granted: to resume, after a restart, a run whose run call was
 *  in flight when the office stopped (`resume`: it held a slot then, so these fit); to advance a run that has started
 *  (`wake`: a wake, an advance after a crash, a raise or a connection put back); or to start its run (`start`). */
export type SlotAsk = "resume" | "wake" | "start"

/** The order asks are granted in. */
const ORDER: readonly SlotAsk[] = ["resume", "wake", "start"]

/** A thread that waits for a slot: its person, why it asks, the limit its company sets, what tells it the slot is its,
 *  and when it first asked. */
interface Waiter {
  id: string
  person: string
  ask: SlotAsk
  limit: number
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
   * Takes a slot for thread `id` of `person`, asking as `ask`, where at most `limit` of `person`'s threads hold one:
   * true when it holds one now (it held one already, or one is free and no thread of `person`'s waits ahead of it).
   * Else it waits, and `grant` is called once a slot is held for it. Asking again while it waits keeps its place,
   * with the new `grant`.
   */
  take(id: string, person: string, ask: SlotAsk, limit: number, grant: () => void): boolean {
    if (this.#held.has(id)) return true
    const waiting = this.#waiting.find((w) => w.id === id)
    if (waiting !== undefined) {
      waiting.grant = grant
      return false
    }
    if (this.wouldTake(id, person, ask, limit)) {
      this.#held.set(id, person)
      return true
    }
    this.#waiting.push({ id, person, ask, limit, grant, seq: ++this.#seq })
    return false
  }

  /** Whether `take` would give thread `id` a slot now, taking none: it holds one, or one is free and no thread of
   *  `person`'s waits ahead of it. */
  wouldTake(id: string, person: string, ask: SlotAsk, limit: number): boolean {
    if (this.#held.has(id)) return true
    if (this.#paused || this.held(person) >= limit) return false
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

  /** Holds a slot for each thread of `person`'s that waits, in order, while one is free under its limit. */
  #grant(person: string): void {
    if (this.#paused) return
    for (;;) {
      const next = this.#waiting
        .filter((w) => w.person === person)
        .sort((a, b) => ORDER.indexOf(a.ask) - ORDER.indexOf(b.ask) || a.seq - b.seq)[0]
      if (next === undefined || this.held(person) >= next.limit) return
      this.#waiting = this.#waiting.filter((w) => w !== next)
      this.#held.set(next.id, person)
      next.grant()
    }
  }
}
