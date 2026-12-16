/** The message an SOP thread's starter gets once the thread ends: the office words it, and a worker that leaves the
 *  thread's result out of a chat's history reads it back, to keep that the thread ended. */
import type { Message } from "@ngocbh/yian/run"
import { fenced } from "../../util/lines.ts"

/** What ends `endText` in place of a result that was left out: the agent has no way to read it, a person does. */
const LEFT_OUT =
  "Its result was left out of this conversation, since a reply that read it failed. It stays on the thread, where " +
  "the person you talk to can read it."

/** How an end starts: what `endText` says of the thread, with its name, then its result or that it was left out. */
const END = /^(The SOP thread ([^\n]+) \([^()\n]+\), started [^\n]+, has (?:ended|failed)\.) Its result(:\n\n| was left out )/u

/** The message that SOP thread `name` with the id `id`, `started` from here or here by someone, has `ended` or
 *  `failed`, with its `result`, fenced, so no line of it reads as another thread's end or the office's words. */
export function endText(thread: { name: string; id: string; started: string; how: string; result: string }): string {
  const { name, id, started, how, result } = thread
  return `The SOP thread ${name} (${id}), ${started}, has ${how}. Its result:\n\n${fenced(result)}`
}

/** `message`, an SOP thread's end, without its result, which it says is left out, with the thread's name and whether it
 *  had it (`cut`); null for any other message. */
export function withoutResult(message: Message): { message: Message; name: string; cut: boolean } | null {
  const [part, ...others] = message.parts
  if (message.role !== "user" || !message.author || part?.type !== "text" || others.length > 0) return null
  const [, head, name, then] = END.exec(part.text) ?? []
  if (head === undefined) return null
  const text = `${head} ${LEFT_OUT}`
  return { message: { ...message, parts: [{ type: "text", text }] }, name: name!, cut: then!.startsWith(":") }
}
