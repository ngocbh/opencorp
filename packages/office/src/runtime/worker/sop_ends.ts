/** The message an SOP thread's starter gets once the thread ends: the office words it, and a worker that leaves the
 *  thread's result out of a chat's history reads it back, to keep that the thread ended. */
import type { Message } from "@ngocbh/yian/run"
import { fenced } from "../../util/lines.ts"
import { keptKey } from "./background_notes.ts"

/** What ends `endText` in place of a result that was left out: the agent has no way to read it, a person does. */
const LEFT_OUT =
  "Its result was left out of this conversation, since a reply that read it failed. It stays on the thread, where " +
  "the person you talk to can read it."

/** The message that SOP thread `name` with the id `id`, `started` from here or here by someone, has `ended` or
 *  `failed`, with its `result`, fenced, so no line of it reads as another thread's end or the office's words. */
export function endText(thread: { name: string; id: string; started: string; how: string; result: string }): string {
  const { name, id, started, how, result } = thread
  return `The SOP thread ${name} (${id}), ${started}, has ${how}. Its result:\n\n${fenced(result)}`
}

const END_KEY = "sop-end:"

/** The key SOP thread `threadId`'s end is sent under: its starter's run takes it once, however often it is sent. */
export function endKey(threadId: string): string {
  return `${END_KEY}${threadId}`
}

/** A message, the key it was sent under and who sent it. */
interface Sent {
  readonly message: Message
  readonly key: string | null
  readonly by: { readonly kind: string } | null
}

/** An SOP thread's end without its result, which its `message` says is left out, with the thread's `name`, and whether
 *  it had the result (`cut`). */
export interface ShortEnd {
  readonly message: Message
  readonly name: string
  readonly cut: boolean
}

/** The short form of the message sent under `key` by `by`, first or again (`keptKey`), when it is an SOP thread's end:
 *  its key says of which thread, and only the office signs as a thread's run. Null for any other. */
export function shortSent({ message, key, by }: Sent): ShortEnd | null {
  const start = [END_KEY, keptKey(END_KEY)].find((start) => key?.startsWith(start))
  if (start === undefined || by?.kind !== "run") return null
  return short(message, "[^]+?", RegExp.escape(key!.slice(start.length)))
}

/** The short form of `message`, of a history, which has no key, when it is an SOP thread's end: signed by the name it
 *  gives the thread, so no message of anyone who quotes one is. Null for any other. */
export function shortEnd(message: Message): ShortEnd | null {
  return message.author ? short(message, RegExp.escape(message.author), "[^()\\n]+") : null
}

/** The short form of `message` when its one text is `endText`'s for a thread whose name and id match the patterns
 *  `name` and `id`, with its result or without. */
function short(message: Message, name: string, id: string): ShortEnd | null {
  const [part, ...others] = message.parts
  if (message.role !== "user" || part?.type !== "text" || others.length > 0) return null
  const head = `(The SOP thread (${name}) \\(${id}\\), started [^\\n]+, has (?:ended|failed)\\.)`
  const found = new RegExp(`^${head} Its result(:\\n\\n| was left out )`, "u").exec(part.text)
  if (found === null) return null
  const text = `${found[1]} ${LEFT_OUT}`
  return { message: { ...message, parts: [{ type: "text", text }] }, name: found[2]!, cut: found[3]!.startsWith(":") }
}
