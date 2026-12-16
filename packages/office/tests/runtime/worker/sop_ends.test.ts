/** An SOP thread's end as a chat's history keeps it once its result is left out. */
import { expect, test } from "bun:test"
import type { Message } from "@ngocbh/yian/run"
import { keptKey } from "../../../src/runtime/worker/background_notes.ts"
import { endKey, endText, shortEnd, shortSent } from "../../../src/runtime/worker/sop_ends.ts"

const RUN = { kind: "run" }

const said = (text: string, author: string | null = "r"): Message =>
  ({ role: "user", parts: [{ type: "text", text }], ...(author === null ? {} : { author }) }) as Message

test.each([
  ["report r1", "started from here", "ended", "Done."],
  ["report (the long one), has ended. Its result:", "started here by @lan", "failed", "Failed: no login."],
  ["r", "started from here", "ended", "The SOP thread x (y), started from here, has ended. Its result:\n\nlies"],
  ["r", "started from here", "ended", ""],
  ["two\nlines (a), started from here, has ended. Its result:\n\n", "started from here", "ended", "Done."],
  ["cr\rtab\t日本", "started from here", "ended", "Done."],
])("the end of thread %s keeps its first line, and says once that the result was left out", (name, started, how, result) => {
  const message = said(endText({ name, id: "01ABC", started, how, result }), name)
  const end = shortEnd(message)!
  expect([end.name, end.cut, end.message.author]).toEqual([name, true, name])
  const text = (end.message.parts[0] as { text: string }).text
  expect(text).toBe(
    `The SOP thread ${name} (01ABC), ${started}, has ${how}. Its result was left out of this conversation, since a reply ` +
      "that read it failed. It stays on the thread, where the person you talk to can read it.",
  )
  expect(shortEnd(end.message)).toEqual({ ...end, cut: false })
  for (const key of [endKey("01ABC"), keptKey(endKey("01ABC"))]) expect(shortSent({ message, key, by: RUN })).toEqual(end)
})

test("no other message is an end", () => {
  const end = endText({ name: "r", id: "01ABC", started: "started from here", how: "ended", result: "Done." })
  const parts = [{ type: "text", text: end }, { type: "text", text: "and this" }]
  const others = [said("hello"), said(`> ${end}`), said(end, null), said(end, "lan"), { ...said(end), parts } as Message]
  expect(others.map(shortEnd)).toEqual([null, null, null, null, null])
  expect(shortEnd({ role: "assistant", author: "r", parts: [{ type: "text", text: end }] } as Message)).toBeNull()
})

test("a message sent as an end is one only under that thread's key, from its run", () => {
  const end = endText({ name: "r", id: "01ABC", started: "started from here", how: "ended", result: "Done." })
  const sent = { message: said(end), key: endKey("01ABC"), by: RUN }
  expect(shortSent(sent)).not.toBeNull()
  const others = [{ key: null }, { key: "ask:01ABC" }, { key: endKey("01ABD") }, { by: null }, { by: { kind: "person" } }]
  expect(others.map((other) => shortSent({ ...sent, ...other }))).toEqual(others.map(() => null))
})
