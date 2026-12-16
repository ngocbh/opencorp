/** What a run's background calls (yian's `background:`) leave when a fresh run replaces it, read from its yian run log:
 *  the calls that stop with it, and the notes its agent never got, in the office's words. */
import {
  type BackgroundCallInfo,
  type Message,
  PoolCommitRecord,
  type RunInspection,
  type RunLogEntry,
} from "@ngocbh/yian/run"
import { actionOnly } from "../../company/chat_flow.ts"
import { fenced } from "../../util/lines.ts"

/** The key of a background call's note, as yian sends it and the office moves it: the call's handle, then what the
 *  note is (its end, a lost note, a note it sent while it ran, or one sent again). */
const NOTE_KEY = /^background:([^:]+):/

/** The key of a call's end as yian sends its note, first or again. A held cancel goes again under one too, but as an
 *  action, where an end is a text. */
const END_KEY = /^background:[^:]+:end(:|$)/

/** How the key of an end's quiet note ends: one whose line the chat shows, and one whose line stays where the replaced
 *  run's agent read it. */
const QUIET_END = "ended"
const SHOWN_END = "shown"

/** What the key of a message a fresh run answers again begins with: the chat shows it where the replaced run read it. */
const KEPT = "kept:"

/** How the office's own words for the end of a command or a turn start: the shell or session it ran in, `(gone)` for a
 *  shell of an earlier office. They start the text its tool gives yian, so no output comes before them. */
const HEADING = /^(?:shell|codex|claude) \d+(?: \(gone\))?: /

/** What the office's own end note (`endNote`) says before it quotes the call's result. */
const QUOTES = "It ended with:\n\n"

/** The most characters of a call's result a note holds, as many as yian's own end notes (`YIAN_BACKGROUND_NOTE_CHARS`). */
const RESULT_CHARS = 16_000

const CHECK = "its outcome is unknown; check before retrying."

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

/** The key a message goes under to the fresh run that answers it again: `key`, the one it was sent under there. */
export function keptKey(key: string | number): string {
  return `${KEPT}${key}`
}

/** Whether `key` is a message's that a fresh run answers again (`keptKey`). */
export function isKept(key: string | null | undefined): boolean {
  return key?.startsWith(KEPT) === true
}

/** `message`, sent under `key`, as the chat shows it: itself, but a background call's note without the head that tells
 *  its agent which call it is (`shownText`), a quiet note of an end as the loud one it was (`quieted`). Null for any
 *  other action, which is something a person or a call did, and no message, and for a message the replaced run shows
 *  already (`keptKey`). */
export function shownMessage(message: Message, key: string | null): Message | null {
  if (isKept(key)) return null
  const handle = noteHandle(key)
  const quiet = actionOnly(message)
  if (quiet && key !== noteKey(handle, QUIET_END)) return null
  if (handle === null) return message
  const shown = (text: string) => ({ type: "text" as const, text: shownText(text, message.author ?? "", handle) })
  if (quiet) return { ...message, parts: [shown((message.parts[0] as { summary: string }).summary)] }
  return { ...message, parts: message.parts.map((part) => (part.type === "text" ? shown(part.text) : part)) }
}

/** `text`, a note of background call `handle` signed `label`, as a person reads it. Yian starts it with a head for the
 *  agent: the label, the handle, and `done` for a command that failed too. An end that goes on in the office's own
 *  words (`HEADING`), quoted or not, is those alone; any other note only loses the handle. Text with no such head is
 *  shown as it is. */
function shownText(text: string, label: string, handle: string): string {
  const head = `${label} (handle \`${handle}\`) `
  if (!text.startsWith(head)) return text
  const rest = text.slice(head.length)
  const line = rest.indexOf("\n")
  if (rest.startsWith("ended") && rest.startsWith("\n\n", line)) {
    const words = unquoted(rest.slice(line + 2))
    if (HEADING.test(words)) return words
  }
  return `${label} ${rest}`
}

/** The result `words` quote as the office's own end note does (`endNote`); `words` when they quote none so. */
function unquoted(words: string): string {
  if (!words.startsWith(QUOTES)) return words
  const result = words.slice(QUOTES.length).split("\n").slice(1, -1).join("\n")
  return words === `${QUOTES}${fenced(result)}` ? result : words
}

/** `send`, an action or a background call's note that the replaced run's agent read there, as the fresh run gets it:
 *  quiet (`quieted`), an end's line staying where that agent read it. */
export function readAgain<T extends Carried>(send: T): T {
  const quiet = quieted(send)
  const handle = noteHandle(quiet.key)
  return quiet.key === noteKey(handle, QUIET_END) ? { ...quiet, key: noteKey(handle, SHOWN_END) } : quiet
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

/**
 * The notes the replaced run owes for `calls`, its background calls, that no record of it, `entries`, sent: a call that
 * ended, or was cancelled, while a hold kept its notes (Esc's, or the cost cap's) and whose worker went before the hold
 * did. Each is at its place in the log, an end's loud and any other's quiet. A note sent and then taken back by a hold
 * is in the records, so it isn't one of these.
 *
 * Yian's own `owedNotes` lists none for a run that ended, so it can't replace this read of the records, whose classes
 * yian doesn't export, and these words. The office's interrupts cancel no background call, so it looks for no cancel in
 * an `interrupted` record.
 */
export function owedNotes(entries: Iterable<RunLogEntry>, calls: readonly BackgroundCallInfo[]): Note[] {
  // `held` is a run that ended, whose notes can never go now.
  const owed = calls.filter(({ state }) => state === "owed" || state === "held")
  const owing = new Map(owed.map((call) => [call.handle, call]))
  const notes = new Map<string, Note>()
  if (owing.size === 0) return []
  for (const { seq, kind, envelope } of entries) {
    const record = envelope.record
    if (record instanceof PoolCommitRecord) {
      const sent = record.background
      if (sent !== null && "again" in sent && notes.get(sent.handle)?.at === sent.again) notes.delete(sent.handle)
    } else if (kind === "background_settled") {
      const settled = fieldsOf(record) as { handle: string; outcome: string; delivered: string; result: string | null }
      const { handle, outcome, delivered, result } = settled
      const call = delivered === "held" ? owing.get(handle) : undefined
      if (call === undefined) continue
      notes.set(handle, outcome === "lost" ? lostNote(call, seq) : endNote(call, seq, outcome, result ?? ""))
    } else if (kind === "background_cancelled") {
      const { handles, by, why } = fieldsOf(record) as { handles: string[]; by: PoolCommitRecord["by"]; why: string }
      const who = by?.kind === "user" ? `@${by.name} cancelled it` : null
      // The model's own cancel told it so.
      for (const handle of why === "model" ? [] : handles) {
        const call = owing.get(handle)
        if (call !== undefined) notes.set(handle, cancelNote(call, seq, who))
      }
    }
  }
  return [...notes.values()]
}

/** The note of a call that stopped with its run, at `at`, which the agent's history may say still runs: only that
 *  nothing more comes of it, since it may have ended after its worker let it go. */
export function stopNote(call: BackgroundCallInfo, at: number): Note {
  const why = `the chat went on in a fresh run, which stops it if it still runs. Its end wasn't received, so ${CHECK}`
  return quietNote(call, at, "stopped", `won't report back: ${why}`)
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

function endNote(call: BackgroundCallInfo, at: number, outcome: string, result: string): Note {
  const chars = [...result]
  const over = chars.length > RESULT_CHARS
  const cut = over ? `${chars.slice(0, RESULT_CHARS).join("")}\n… cut at ${RESULT_CHARS} characters` : result
  const said = cut === "" ? "It said nothing." : `${QUOTES}${fenced(cut)}`
  const text = `${call.label} (handle \`${call.handle}\`) ended: ${outcome}.\n\n${said}`
  return { ...noteOf(call, at, "end"), message: { role: "user", author: call.label, parts: [{ type: "text", text }] } }
}

function cancelNote(call: BackgroundCallInfo, at: number, who: string | null): Note {
  return quietNote(call, at, "cancelled", who === null ? "was cancelled." : `was cancelled: ${who}.`)
}

function lostNote(call: BackgroundCallInfo, at: number): Note {
  return quietNote(call, at, "lost", `is run by no process any more: ${CHECK}`)
}

function quietNote(call: BackgroundCallInfo, at: number, suffix: string, said: string): Note {
  const summary = `${call.label} (handle \`${call.handle}\`) ${said}`
  return { ...noteOf(call, at, suffix), message: actionOf(call.label, summary, call.handle, call.tool) }
}

/** `call`'s note but its message, sent as yian sends one: by the call's tool, under a key a run takes once. */
function noteOf({ handle, inbox, tool, node }: BackgroundCallInfo, at: number, suffix: string): Omit<Note, "message"> {
  const by = { kind: "tool", name: tool, node } as PoolCommitRecord["by"]
  return { inbox, at, key: noteKey(handle, suffix), by }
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
