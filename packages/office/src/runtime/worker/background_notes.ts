/** What a run's background calls (yian's `background:`) leave when a fresh run replaces it, read from its yian run log:
 *  the calls that stop with it, and the notes its agent never got, in the office's words. */
import {
  type BackgroundCallInfo,
  type Message,
  owedNotes,
  type PoolCommitRecord,
  type RunInspection,
  type RunLogEntry,
} from "@ngocbh/yian/run"
import { actionOnly } from "../../company/chat_flow.ts"

/** The key of a background call's note, as yian sends it and the office moves it: the call's handle, then what the
 *  note is (its end, a lost note, a note it sent while it ran, or one sent again). */
const NOTE_KEY = /^background:([^:]+):/

/** The key of a call's end as yian sends its note, first or again. A held cancel goes again under one too, and a note it
 *  sent while it ran (`ownKey`), but as an action, where an end is a text. */
const END_KEY = /^background:[^:]+:end(:|$)/

/** The key of a note a call sent while it ran: yian numbers each, and sends one again under an end's key once a hold
 *  that kept it back is over (`ownKey`), as it does a cancel's. */
const RUNNING_KEY = /^background:[^:]+:(?:\d+|(?:end|note):again:\d+)(?::shown)?$/

/** How the key of an end's quiet note ends: one whose line the chat shows, and one whose line stays where the replaced
 *  run's agent read it, as the key of a running call's quiet note read there ends too. */
const QUIET_END = "ended"
const SHOWN_END = "shown"

/** What the key of a message a fresh run answers again begins with: the chat shows it where the replaced run read it. */
const KEPT = "kept:"

/** How the office's own words for the end of a command or a turn start: the shell or session it ran in, `(gone)` for a
 *  shell of an earlier office. They start the text its tool gives yian, so no output comes before them. */
const HEADING = /^(?:shell|codex|claude) \d+(?: \(gone\))?: /

/** A note for the fresh run's agent: the inbox it goes to, its place among the replaced run's records (`at`, a seq), its
 *  message, its key, and who sent it. */
export interface Note {
  readonly inbox: string
  readonly at: number
  readonly message: Message
  readonly key: string
  readonly by: PoolCommitRecord["by"]
}

/** What a send the replaced run leaves its fresh run says: a background call's note, or any other send, under no key or
 *  another's. */
type Carried = Pick<Note, "message" | "by"> & { readonly key: string | null }

/** The handle of the background call whose note is sent under `key`; null for any other send's key. */
export function noteHandle(key: string | null | undefined): string | null {
  return NOTE_KEY.exec(key ?? "")?.[1] ?? null
}

/** `key`, or for a call's end the one key its loud and its quiet note share. */
export function endOnce(key: string): string {
  const handle = noteHandle(key)
  const quiet = [QUIET_END, SHOWN_END].some((end) => key === noteKey(handle, end))
  return quiet || END_KEY.test(key) ? noteKey(handle, "end") : key
}

/** Whether `message`, sent under `key`, is a quiet note that a background call sent while it ran: its own words, where
 *  a cancel's, sent again under such a key, starts with the head that tells its agent which call it is (`headOf`). */
function saidRunning(message: Message, key: string | null): boolean {
  const handle = noteHandle(key)
  if (handle === null || !RUNNING_KEY.test(key!) || !actionOnly(message)) return false
  return !(message.parts[0] as { summary: string }).summary.startsWith(headOf(message.author ?? "", handle))
}

/** The key that tells `message`, sent under `key`, from every other note of its call: `key`, but that of a running
 *  call's note yian sent again once a hold ended, which reads as the call's end. */
export function ownKey(message: Message, key: string | null): string | null {
  if (key === null || !END_KEY.test(key) || !saidRunning(message, key)) return key
  const handle = noteHandle(key)
  return noteKey(handle, "note") + key.slice(noteKey(handle, "end").length)
}

/** The seq a background call's note sent under `key` was sent as before a hold took it back; null for any other. */
export function sentAs(key: string | null | undefined): number | null {
  const again = noteHandle(key) === null ? null : /:again:(\d+)$/.exec(key!)
  return again === null ? null : Number(again[1])
}

/** The key a message goes under to the fresh run that answers it again: `key`, the one it was sent under there. */
export function keptKey(key: string | number): string {
  return `${KEPT}${key}`
}

/** Whether `key` is a message's that a fresh run answers again (`keptKey`). */
export function isKept(key: string | null | undefined): boolean {
  return key?.startsWith(KEPT) === true
}

/** `message`, sent under `key`, as the chat shows it: itself, but a background call's note without the head that tells
 *  its agent which call it is (`shownText`), a quiet note of an end as the loud one it was (`quieted`), and one the call
 *  sent while it ran as what it says. Null for any other action, which is something a person or a call did, and no
 *  message, and for a message the replaced run shows already (`keptKey`, `readAgain`). */
export function shownMessage(message: Message, key: string | null): Message | null {
  if (isKept(key)) return null
  const handle = noteHandle(key)
  const quiet = actionOnly(message)
  const own = saidRunning(message, key) && !key!.endsWith(`:${SHOWN_END}`)
  if (quiet && key !== noteKey(handle, QUIET_END) && !own) return null
  if (handle === null) return message
  const shown = (text: string) => ({ type: "text" as const, text: shownText(text, message.author ?? "", handle) })
  if (quiet) return { ...message, parts: [shown((message.parts[0] as { summary: string }).summary)] }
  return { ...message, parts: message.parts.map((part) => (part.type === "text" ? shown(part.text) : part)) }
}

/** `text`, a note of background call `handle` signed `label`, as a person reads it. Yian starts it with a head for the
 *  agent: the label, the handle, and `done` for a command that failed too. An end that goes on in the office's own
 *  words (`HEADING`) is those alone; any other note only loses the handle. Text with no such head is shown as it is. */
function shownText(text: string, label: string, handle: string): string {
  const head = headOf(label, handle)
  if (!text.startsWith(head)) return text
  const rest = text.slice(head.length)
  const line = rest.indexOf("\n")
  if (rest.startsWith("ended") && rest.startsWith("\n\n", line)) {
    const words = rest.slice(line + 2)
    if (HEADING.test(words)) return words
  }
  return `${label} ${rest}`
}

/** What yian and the office start a note about background call `handle`, signed `label`, with. */
function headOf(label: string, handle: string): string {
  return `${label} (handle \`${handle}\`) `
}

/** `send`, an action or a background call's note that the replaced run's agent read there, as the fresh run gets it:
 *  quiet (`quieted`), the line of an end, or of a note the call sent while it ran, staying where that agent read it. */
export function readAgain<T extends Carried>(send: T): T {
  const quiet = quieted(send)
  const handle = noteHandle(quiet.key)
  if (quiet.key === noteKey(handle, QUIET_END)) return { ...quiet, key: noteKey(handle, SHOWN_END) }
  const shown = `:${SHOWN_END}`
  return saidRunning(quiet.message, quiet.key) && !quiet.key!.endsWith(shown) ? { ...quiet, key: quiet.key + shown } : quiet
}

/**
 * The background calls that stop when a fresh run replaces `run`: those still open, or, when it has ended (a failed
 * reply), those its end cancelled. Not one cancelled on its own, of which the agent gets a note. `records` reads the
 * run's records again, at least the `background_cancelled` ones: only once it ended with a call cancelled.
 */
export function stoppedCalls(run: RunInspection, records: () => Iterable<RunLogEntry>): BackgroundCallInfo[] {
  const open = run.background.filter((call) => call.state === "open")
  const cancelled = run.background.filter((call) => call.outcome === "cancelled")
  if (cancelled.length === 0 || ["waiting", "stopped", "crashed"].includes(run.status)) return open
  const alone = new Set<string>()
  for (const { kind, envelope } of records()) {
    if (kind !== "background_cancelled") continue
    for (const handle of fieldsOf(envelope.record).handles as string[]) alone.add(handle)
  }
  return [...open, ...cancelled.filter((call) => !alone.has(call.handle))]
}

/** The notes the replaced run at `log` owes for `calls`, its background calls, as yian gives them: each end, cancel or
 *  other note a hold (Esc's, or the cost cap's) kept from being sent or took back, and whose worker went before the
 *  hold did. Each is at its place in the log, an end's loud and a cancel's quiet. */
export function owed(log: string, calls: readonly BackgroundCallInfo[]): Note[] {
  const own = new Map(calls.map((call) => [call.handle, call]))
  return owedNotes(log, { ended: true }).flatMap(({ handle, seq, key, message }) => {
    const call = own.get(handle)
    return call === undefined ? [] : [{ ...noteOf(call, seq, key), message: message as Message }]
  })
}

/** The note of a call that stopped with its run, at `at`, which the agent's history may say still runs: only that
 *  nothing more comes of it, since it may have ended after its worker let it go. */
export function stopNote(call: BackgroundCallInfo, at: number): Note {
  const { handle, label, tool } = call
  const said =
    `${label} (handle \`${handle}\`) won't report back: the chat went on in a fresh run, which stops it if it still ` +
    "runs. Its end wasn't received, so its outcome is unknown; check before retrying."
  return { ...noteOf(call, at, noteKey(handle, "stopped")), message: actionOf(label, said, handle, tool) }
}

/** `send` as a quiet note, an action the next answered turn reads and that starts none, saying what it said, an end's
 *  under a key that says it is one (`shownMessage`); itself when it is quiet already, or is no background call's note. */
export function quieted<T extends Carried>(send: T): T {
  const handle = noteHandle(send.key)
  if (handle === null || actionOnly(send.message)) return send
  const said = send.message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  const key = END_KEY.test(send.key!) ? noteKey(handle, QUIET_END) : send.key
  return { ...send, key, message: actionOf(send.message.author!, said, handle, send.by?.name) }
}

/** `call`'s note at `at` but its message, sent as yian sends one: by the call's tool, under `key`, which a run takes
 *  once. */
function noteOf({ inbox, tool, node }: BackgroundCallInfo, at: number, key: string): Omit<Note, "message"> {
  return { inbox, at, key, by: { kind: "tool", name: tool, node } as PoolCommitRecord["by"] }
}

/** The key of background call `handle`'s note that ends in `suffix`, in the form of yian's own (`noteHandle`). */
function noteKey(handle: string | null, suffix: string): string {
  return `background:${handle}:${suffix}`
}

/** The message of a quiet note signed `label`, in the form of yian's own. */
function actionOf(label: string, summary: string, handle: string, tool: string | undefined): Message {
  return { role: "user", author: label, parts: [{ type: "action", tool: "background", summary, arguments: { handle, ...(tool ? { tool } : {}) } }] }
}

/** The fields of a record whose class yian doesn't export, read by its kind. */
function fieldsOf(record: object): Record<string, unknown> {
  return record as Record<string, unknown>
}
