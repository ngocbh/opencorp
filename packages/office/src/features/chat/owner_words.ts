/** What a chat's person asked for in their own messages, read from its run's log, for the check of a change on GitHub
 *  they may have asked for already (`owner_asked.yaml`). */
import { iterRunRecords, type Message, PoolCommitRecord, TypedValue } from "@ngocbh/yian/run"
import { MAIN_CHAT } from "../../company/chat_flow.ts"
import type { Asked } from "../../runtime/permissions/policy.ts"
import { LINE_CAP } from "../../runtime/runs/reader.ts"
import { isKept } from "../../runtime/worker/background_notes.ts"
import { START } from "../../runtime/worker/unread_sends.ts"
import { oneLine } from "../../util/lines.ts"

/** The most UTF-8 bytes of a person's messages the check reads, the newest first, each whole. */
export const MAX_SAID_BYTES = 16_000
const KINDS = ["pool_commit", "node_step", "inbox_withdrawn", "interrupted"]
const SENDS: ReadonlySet<string> = new Set([MAIN_CHAT.inbox, MAIN_CHAT.queue].map((inbox) => `${START}.${inbox}`))
/** How the note of a change released on its person's words starts, the change after it. */
const ASKED = "asked for in the chat: "
const MAX_LINE_CHARS = 500
const RUN = / \(run [^()]*\)$/

/** A change on GitHub in one line, as its card's `target` says it: what it does, and to what. */
export function changeLine(target: Readonly<Record<string, unknown>>): string {
  const at = target.request ?? `${String(target.repository)} ${String(target.branch)}`
  return oneLine(`${String(target.action)}: ${String(at)}`, MAX_LINE_CHARS)
}

/** What tells whether two changes (`changeLine`) are the same, however the repository or a query is written. */
function same(a: string | null, b: string): boolean {
  const key = (change: string) => change.replace(/\?.*$/, "").toLowerCase()
  return a !== null && key(a) === key(b)
}

/** The note of a change released on its person's words, by the check's run `run`. */
export function askedNote(change: string, run: string | undefined): string {
  return `${ASKED}${change}${run === undefined ? "" : ` (run ${run})`}`
}

/** A card of a change that was answered: when, and the change for a Yes, null for a No. */
export interface AnsweredChange {
  readonly at: string
  readonly change: string | null
}

/**
 * What `by` said in the chat whose run is logged at `log`, for the check of `change`; null when nothing they said can
 * stand for a Yes, or the log can't be read. Only messages the office recorded as sent by them count (`by`, which no
 * model writes), read by the employee or not, and only their text. Left out are those taken back, those before their
 * last Esc or last No to a change (`cards`), those a fresh run answers again, and, for a `risky` change, those before
 * the last time that change was made: one request clears it once. `done` is what was changed since the oldest message
 * kept.
 */
export function ownerWords(
  log: string,
  by: string,
  { change, risky, cards }: { change: string; risky: boolean; cards: readonly AnsweredChange[] },
): Asked | null {
  const said = new Map<number, { at: number; text: string }>()
  const done = cards.map(({ at, change }) => ({ at: Date.parse(at), change }))
  let after = Math.max(-Infinity, ...done.filter((card) => card.change === null).map(({ at }) => at))
  try {
    for (const entry of iterRunRecords(log, { kinds: KINDS, maxLineBytes: LINE_CAP })) {
      const at = Date.parse(entry.at)
      const record = entry.envelope?.record
      if (record instanceof PoolCommitRecord) {
        if (record.nodeId !== START || !SENDS.has(record.key) || record.value === null || isKept(record.sendKey)) continue
        if (record.by?.kind !== "user" || record.by.name !== by) continue
        const { parts } = TypedValue.fromWire(record.value).toObject() as Message
        const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        if (text.trim() !== "") said.set(entry.seq, { at, text })
      } else if (entry.kind === "inbox_withdrawn") {
        for (const seq of (record as { events?: readonly unknown[] }).events ?? []) said.delete(Number(seq))
      } else if (entry.kind === "interrupted") {
        after = Math.max(after, at)
      } else {
        const step = (record as { step?: Record<string, unknown> } | undefined)?.step
        if (step?.kind !== "released" || typeof step.note !== "string" || !step.note.startsWith(ASKED)) continue
        done.push({ at, change: step.note.slice(ASKED.length).replace(RUN, "") })
      }
    }
  } catch {
    return null
  }
  if (risky) after = Math.max(after, ...done.filter((made) => same(made.change, change)).map(({ at }) => at))
  const kept: { at: number; text: string }[] = []
  let size = 0
  for (const message of [...said.values()].reverse()) {
    size += Buffer.byteLength(message.text)
    // A time that can't be read is no proof that it came after.
    if (!(message.at > after) || size > MAX_SAID_BYTES) break
    kept.unshift(message)
  }
  if (kept.length === 0) return null
  const made = done.filter(({ at, change }) => change !== null && at >= kept[0]!.at).sort((a, b) => a.at - b.at)
  return { risky, said: kept.map(({ text }) => text), done: made.map(({ change }) => change!) }
}
