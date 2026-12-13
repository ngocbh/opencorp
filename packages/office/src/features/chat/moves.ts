/** What a chat's folder keeps for the next office start: the moves of its unread messages between its inbox and its
 *  queue that may not have finished, the run whose cost cap's cut took people's messages back that may not have gone
 *  back yet, what waits for a fresh run held at the cost cap, and whether Esc holds its background notes. */
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import { DeliveryBy } from "../../runtime/worker/job.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import { replaceFile } from "../../util/private_files.ts"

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

/** A message answered `queued` before any run had it, since the fresh run that takes it is held at the cost cap: when
 *  it was sent, and its `send`, whose `key` tells whether a run has it since, and whose images are files of the run
 *  whose log is `from`. */
const HeldSend = z.strictObject({
  at: z.string().min(1),
  inbox: z.string().min(1),
  event: z.unknown(),
  key: z.string().min(1),
  by: DeliveryBy.optional(),
  from: z.string().min(1),
})

/** What waits for a fresh run held at the chat's cost cap: the messages no run has (`sends`), in the order they were
 *  sent, and `seed`, the fresh run `run_id` that is still to get what run `from` never read (`Seed.hold`), so one that
 *  stops before is replaced from `from` again, null when none is. Once the chat `ended` over its cap with that fresh
 *  run held, which no run's end may say, its transcript shows what waited as never sent. */
const Held = z.strictObject({
  sends: z.array(HeldSend),
  seed: z.strictObject({ run_id: z.string().min(1), from: z.string().min(1) }).nullable(),
  ended: z.boolean().default(false),
})
export type Held = z.output<typeof Held>
export type HeldSend = z.output<typeof HeldSend>

/** The file in a session's folder that holds its `Held`. */
const HELD = "held.json"

/** What waits for a held fresh run, as session folder `folder` records it; nothing when the file is missing. One that
 *  can't be read or isn't such a record may hold people's messages: it is set aside under another name, so no later
 *  record replaces it, `log` is told, and it reads as nothing. */
export function readHeld(folder: string, log: (line: string) => void): Held {
  const file = path.join(folder, HELD)
  try {
    return Held.parse(JSON.parse(fs.readFileSync(file, "utf8")))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const aside = `${file}.${Date.now()}`
      log(`its record of messages that wait can't be read (${errorName(error)}) and is set aside as ${aside}`)
      try {
        fs.renameSync(file, aside)
      } catch (failed) {
        // Nothing can replace it in such a folder either.
        log(`that file can't be renamed (${errorName(failed)})`)
      }
    }
  }
  return { sends: [], seed: null, ended: false }
}

/** Records in session folder `folder` what waits for a held fresh run; with nothing, removes the record. The actor is
 *  its only writer. */
export function writeHeld(folder: string, held: Held): void {
  if (held.sends.length === 0 && held.seed === null && !held.ended) {
    fs.rmSync(path.join(folder, HELD), { force: true })
    return
  }
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  replaceFile(folder, HELD, JSON.stringify(held))
}

/** The file in a session's folder that says Esc holds its background notes. */
const NOTES_HELD = "notes_held.json"

/** Whether Esc holds the chat's background notes until a person speaks, as session folder `folder` records it: unless
 *  the file is missing. A damaged or unreadable one still holds them: the next message ends a hold too many, while one
 *  too few has the chat answer by itself. */
export function readNotesHeld(folder: string): boolean {
  try {
    fs.readFileSync(path.join(folder, NOTES_HELD))
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT"
  }
}

/** Records in session folder `folder` whether Esc holds the chat's background notes, so an office stop ends no hold.
 *  The actor is its only writer. */
export function writeNotesHeld(folder: string, held: boolean): void {
  if (!held) {
    fs.rmSync(path.join(folder, NOTES_HELD), { force: true })
    return
  }
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  replaceFile(folder, NOTES_HELD, JSON.stringify({ held }))
}
