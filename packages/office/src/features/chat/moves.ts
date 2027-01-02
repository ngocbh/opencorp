/** What a chat's folder keeps for the next office start: the moves of its unread messages between its inbox and its
 *  queue that may not have finished, the run whose cost cap's cut took people's messages back that may not have gone
 *  back yet, what waits for a fresh run held at the cost cap, and whether Esc holds its background notes. */
import fs from "node:fs"
import path from "node:path"
import { stamp } from "@opencorp/protocol"
import { z } from "zod"
import { DeliveryBy, Seed } from "../../runtime/worker/job.ts"
import { replaceFile, syncFolder } from "../../util/private_files.ts"

/**
 * A move of an unread message between a chat's inbox and its queue: its run, the send's seq there, the inbox it was in
 * (`from`), the one it goes to (`to`), the person who moved it, their own message, and whether its send there failed
 * and it goes `back` instead. A move is a withdraw, then a send, which yian can't do in one step yet (yian#1831): it
 * is recorded before the withdraw, again before a send back, and dropped once the message is where it goes or back
 * where it was, so an office stop between the steps finishes or reverses it at the next start, never both.
 */
export const Move = z.strictObject({
  run_id: z.string().min(1),
  seq: z.number().int().positive(),
  from: z.string().min(1),
  to: z.string().min(1),
  by: z.string().min(1),
  back: z.boolean().default(false),
})
export type Move = z.output<typeof Move>

/** The file in a session's folder that holds its moves. */
const FILE = "moves.json"

/** The moves recorded in session folder `folder`; none when the file is missing or isn't a list of moves. */
export function readMoves(folder: string): Move[] {
  let text: string
  try {
    text = fs.readFileSync(path.join(folder, FILE), "utf8")
  } catch {
    return []
  }
  try {
    const parsed = z.array(Move).safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

/** Records `moves` in session folder `folder`, as a private file replaced at once; the actor is its only writer. */
export function writeMoves(folder: string, moves: readonly Move[]): void {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  replaceFile(folder, FILE, JSON.stringify(moves))
}

/** Whether `a` and `b` are the move of the same send. */
export function sameMove(a: Move, b: Move): boolean {
  return a.run_id === b.run_id && a.seq === b.seq
}

/** The file in a session's folder that names the run whose cap's cut took people's messages back. */
const TAKEN_BACK = "taken_back.json"

/** The run whose cost cap's cut took people's messages back and may not have sent them all again, as session folder
 *  `folder` records it; null when none does, or the file isn't a record of one. */
export function readTakenBack(folder: string): string | null {
  try {
    const parsed = z.strictObject({ run_id: z.string().min(1) }).safeParse(
      JSON.parse(fs.readFileSync(path.join(folder, TAKEN_BACK), "utf8")),
    )
    return parsed.success ? parsed.data.run_id : null
  } catch {
    return null
  }
}

/** Records in session folder `folder` that the cap's cut of run `runId` takes people's messages back, before its
 *  withdraws, so an office stop before they go back sends them at the next start; null once all went back. The actor
 *  is its only writer. */
export function writeTakenBack(folder: string, runId: string | null): void {
  if (runId === null) {
    fs.rmSync(path.join(folder, TAKEN_BACK), { force: true })
    return
  }
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  replaceFile(folder, TAKEN_BACK, JSON.stringify({ run_id: runId }))
}

/** A message that no run has: one answered `queued` over the cost cap, as the chat's run was over, or couldn't be given
 *  it, and the fresh run that takes it waits for a raise, one the cap's cut took back from its run (`SessionActor`'s
 *  `#takenBack`) included; or one, or a note, that a fresh run lacked of what it was to carry (`#restLeft`). It is when
 *  it was sent, a time no other one has (`apart`), so the id it shows under is told by it (`heldId`), and its `send`,
 *  whose `key` tells whether a run has it since, and whose images are files of the run whose log is `from`. One that
 *  Esc `stopped` from being answered waits until a person speaks, whatever else the chat's run does. */
const HeldSend = z.strictObject({
  at: z.string().min(1),
  inbox: z.string().min(1),
  event: z.unknown(),
  key: z.string().min(1),
  by: DeliveryBy.optional(),
  from: z.string().min(1),
  stopped: z.boolean().optional(),
})

/** Fresh run `run_id`, still to get some of what it carries from run `from`, by its seed's `cut`, but none of the sends
 *  there whose seqs `without` lists: their senders took them back. */
// Not strict: an older office also wrote whether the fresh run had read some of it.
const HeldSeed = z.object({
  run_id: z.string().min(1),
  from: z.string().min(1),
  // Only a held one was recorded at first, with no `hold`.
  hold: z.boolean().default(true),
  cut: Seed.shape.cut.default("keep"),
  esc: z.boolean().default(false),
  without: Seed.shape.without,
})
export type HeldSeed = z.output<typeof HeldSeed>

/** How many times in a row (`count`) the office went down with run `run_id` cut off at exactly `steps`, its nodes in
 *  flight, and `done` of its calls and nodes finished. Before the first step, `run_id` names the first admission
 *  of a thread or the run a fresh chat carries. At rest, `unread` names the first message waiting for a turn. */
const Crashes = z.strictObject({
  run_id: z.string().min(1),
  steps: z.array(z.string()),
  unread: z.int().nonnegative().optional(),
  done: z.int().nonnegative(),
  count: z.int().positive(),
})
export type Crashes = z.output<typeof Crashes>

/** What waits for a chat's run: the messages no run has (`sends`), in the order they were sent, which a fresh run held
 *  at the cost cap waits with, or which a fresh run still lacked as its worker died, and `seed`, the fresh run
 *  `run_id`, held there or not (`hold`), that is still to get what it carries from run `from`, by its seed's `cut`,
 *  null when none is: one that stops before it read any is replaced from `from` again, by the same `cut` unless Esc
 *  came since (`esc`); what one that has read some lacks joins `sends`, or, while a log keeps that from being read, it
 *  is one of `left`, whatever run took its place since.
 *  Once the chat `ended` over its cap with that fresh run held, which no run's end may say, its transcript shows what
 *  waited as never sent. `raised` says the cap was raised and what the raise starts hasn't run yet, so an office start
 *  goes on with it. `deleted` names, by their keys, those the cap's cut took back that their senders then took off
 *  `sends`: the run's log still says the cut has them. `uncancelled` names the replaced runs whose cancel failed, for
 *  the next office start to cancel. `crashes`, which an SOP thread has too, counts those that cut its run off. */
const Held = z.strictObject({
  sends: z.array(HeldSend),
  seed: HeldSeed.nullable(),
  left: z.array(HeldSeed).default([]),
  ended: z.boolean().default(false),
  raised: z.boolean().default(false),
  deleted: z.array(z.string().min(1)).default([]),
  uncancelled: z.array(z.string().min(1)).default([]),
  crashes: Crashes.nullable().default(null),
})
export type Held = z.output<typeof Held>
export type HeldSend = z.output<typeof HeldSend>

/** The file in a session's folder that holds its `Held`. */
const HELD = "held.json"

/** A record of nothing that waits. */
export function nothingHeld(): Held {
  return { sends: [], seed: null, left: [], ended: false, raised: false, deleted: [], uncancelled: [], crashes: null }
}

/** A session's `Held` file holds something else. */
export class HeldDamaged extends Error {
  override name = "HeldDamaged"
}

/** What waits for a held fresh run, as session folder `folder` records it; nothing when there is no record. Throws
 *  `HeldDamaged` when the file holds something else, and what reading it throws: the record may be whole. */
export function readHeld(folder: string): Held {
  let text: string
  try {
    text = fs.readFileSync(path.join(folder, HELD), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return nothingHeld()
    throw error
  }
  try {
    const held = Held.parse(JSON.parse(text))
    return { ...held, sends: apart(held.sends) }
  } catch {
    throw new HeldDamaged()
  }
}

/** `sends` with those of `cut`, which the cap's cut took back, each ahead of the ones sent since. */
export function withCut(sends: readonly HeldSend[], cut: readonly HeldSend[]): HeldSend[] {
  const all = [...sends]
  for (const send of cut) {
    const since = all.findIndex((held) => Date.parse(held.at) > Date.parse(send.at))
    all.splice(since < 0 ? all.length : since, 0, send)
  }
  return all
}

/** `sends`, each at a time of its own: one no later than the one before it is put a millisecond after that. */
export function apart(sends: readonly HeldSend[]): HeldSend[] {
  let last = 0
  return sends.map((send) => {
    last = Math.max(Date.parse(send.at), last + 1)
    return { ...send, at: stamp(new Date(last)) }
  })
}

/** Renames the damaged record of session folder `folder`, which may still hold people's messages, so no new one
 *  replaces it; returns its new path. Only the actor does, as the record's only writer. */
export function setHeldAside(folder: string): string {
  const file = path.join(folder, HELD)
  const aside = `${file}.${Date.now()}`
  fs.renameSync(file, aside)
  return aside
}

/** Records in session folder `folder` what waits for a held fresh run; with nothing, removes the record. The actor is
 *  its only writer. */
export function writeHeld(folder: string, held: Held): void {
  const { seed, ended, raised, crashes, ...lists } = held
  const none = Object.values(lists).every((list) => list.length === 0)
  if (none && seed === null && !ended && !raised && crashes === null) {
    fs.rmSync(path.join(folder, HELD), { force: true })
    return
  }
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  replaceFile(folder, HELD, JSON.stringify(held))
  // What it counts may take the machine down at once.
  if (crashes !== null) syncFolder(folder)
}

/** The file in a session's folder that says Esc holds its background notes, and names an Esc its run may not know. */
const NOTES_HELD = "notes_held.json"

/** Whether Esc holds the chat's background notes until a person speaks, as session folder `folder` records it: unless
 *  the file is missing, or only names an Esc. A damaged or unreadable one still holds them: the next message ends a
 *  hold too many, while one too few has the chat answer by itself. */
export function readNotesHeld(folder: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(path.join(folder, NOTES_HELD), "utf8")).held !== false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT"
  }
}

/** An Esc that run `run_id` may not have heard of yet: who pressed it, the owner when null, the id of the newest
 *  message their view showed, if it said, and whether a message waited for its reply then (`due`), which it stops too.
 *  `after` is the end of the run log when the person pressed Esc, if known. */
const UntoldEsc = z.object({
  run_id: z.string().min(1),
  by: z.string().nullable(),
  seen: z.string().nullable(),
  due: z.boolean().default(false),
  after: z.int().nonnegative().optional(),
})
export type UntoldEsc = z.infer<typeof UntoldEsc>

/** The Esc recorded in session folder `folder` that its run may not have heard of; null when none is. */
export function readUntoldEsc(folder: string): UntoldEsc | null {
  try {
    return UntoldEsc.parse(JSON.parse(fs.readFileSync(path.join(folder, NOTES_HELD), "utf8")).esc)
  } catch {
    return null
  }
}

/** Records in session folder `folder` whether Esc holds the chat's background notes, so an office stop ends no hold,
 *  and that Esc while its run may not have heard of it (`esc`). The actor is its only writer. */
export function writeNotesHeld(folder: string, held: boolean, esc: UntoldEsc | null = null): void {
  if (!held && esc === null) {
    fs.rmSync(path.join(folder, NOTES_HELD), { force: true })
    return
  }
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  replaceFile(folder, NOTES_HELD, JSON.stringify({ held, esc }))
}
