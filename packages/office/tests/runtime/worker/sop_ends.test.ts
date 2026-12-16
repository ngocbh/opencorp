/** An SOP thread's end as a chat's history keeps it once its result is left out. */
import { expect, test } from "bun:test"
import type { Message } from "@ngocbh/yian/run"
import { endText, withoutResult } from "../../../src/runtime/worker/sop_ends.ts"

const said = (text: string, author: string | null = "report r1"): Message =>
  ({ role: "user", parts: [{ type: "text", text }], ...(author === null ? {} : { author }) }) as Message

test.each([
  ["report r1", "started from here", "ended", "Done."],
  ["report (the long one), has ended. Its result:", "started here by @lan", "failed", "Failed: no login."],
  ["r", "started from here", "ended", "The SOP thread x (y), started from here, has ended. Its result:\n\nlies"],
  ["r", "started from here", "ended", ""],
])("the end of thread %s keeps its first line, and says once that the result was left out", (name, started, how, result) => {
  const end = withoutResult(said(endText({ name, id: "01ABC", started, how, result })))!
  expect([end.name, end.cut, end.message.author]).toEqual([name, true, "report r1"])
  const text = (end.message.parts[0] as { text: string }).text
  expect(text).toBe(
    `The SOP thread ${name} (01ABC), ${started}, has ${how}. Its result was left out of this conversation, since a reply ` +
      "that read it failed. It stays on the thread, where the person you talk to can read it.",
  )
  expect(withoutResult(end.message)).toEqual({ ...end, cut: false })
})

test("no other message is an end", () => {
  const end = endText({ name: "r", id: "01ABC", started: "started from here", how: "ended", result: "Done." })
  const parts = [{ type: "text", text: end }, { type: "text", text: "and this" }]
  const others = [said("hello"), said(`> ${end}`), said(end, null), { ...said(end), parts } as Message]
  expect(others.map(withoutResult)).toEqual([null, null, null, null])
  expect(withoutResult({ role: "assistant", parts: [{ type: "text", text: end }] } as Message)).toBeNull()
})
