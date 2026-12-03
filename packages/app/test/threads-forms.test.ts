import { expect, test } from "bun:test"
import { formFields } from "@opencorp/client"
import type { Session } from "@opencorp/protocol"
import { blankChoice, placeholderOf, recentFolder, textPrompt } from "../src/threads/forms"
import { mayFill } from "../src/threads/threads"

const T = "2026-10-19T10:00:00.000Z"
const s = (id: string, over: Partial<Session> = {}) =>
  ({ id, person: "minh", kind: "sop", status: "busy", cwd: "/work", opened_by: "ann", updated_at: T, ...over }) as Session

test("a blank field shows its default, else a JSON field the shape it takes; a default of none shows nothing", () => {
  const [rounds, task, tags, ratio, issue] = formFields({
    properties: {
      rounds: { default: 3, type: "integer" },
      task: { type: "string" },
      tags: { items: { type: "string" }, type: "array" },
      ratio: { default: { low: 1 }, type: "object" },
      issue: { anyOf: [{ type: "integer" }, { type: "null" }], default: null },
    },
    type: "object",
  })
  expect([rounds, task, tags, ratio, issue].map((f) => placeholderOf(f!))).toEqual(
    ["Default: 3", "", '["…"]', 'Default: {"low":1}', ""])
  expect(placeholderOf(formFields({ properties: { b: { default: "main", type: "string" } }, type: "object" })[0]!)).toBe(
    "Default: main",
  )
})

test("a choice left blank: pick one when it must be filled, else its default, else none", () => {
  const fields = formFields({
    properties: {
      size: { enum: ["s", "l"], type: "string" },
      draft: { default: false, type: "boolean" },
      mode: { anyOf: [{ enum: ["a", "b"], type: "string" }, { type: "null" }] },
      kind: { anyOf: [{ enum: ["a", "b"], type: "string" }, { type: "null" }], default: null },
    },
    required: ["size"],
    type: "object",
  })
  expect(fields.map(blankChoice)).toEqual(["Pick one", "Default: false", "None", "None"])
})

test("a start's folder is the one the employee's most recently updated session works in, or none", () => {
  const sessions = [
    s("1", { cwd: "/work/old", updated_at: "2026-10-19T09:00:00.000Z" }),
    s("2", { cwd: "/work/acme", updated_at: "2026-10-19T11:00:00.000Z" }),
    s("3", { person: "kai", cwd: "/work/kai", updated_at: "2026-10-19T12:00:00.000Z" }),
  ]
  expect(recentFolder(sessions, "minh")).toBe("/work/acme")
  expect(recentFolder(sessions, "zoe")).toBe("")
})

test("text goes to the message inbox by naming none, and to any other text inbox by its name", () => {
  const inboxes = { message: "messages", inboxes: [] }
  expect(textPrompt(inboxes, "messages", "Go on.")).toEqual({ text: "Go on." })
  expect(textPrompt(inboxes, "feedback", "Shorter.")).toEqual({ text: "Shorter.", inbox: "feedback" })
})

test("only a live thread's person fills its typed inboxes: its opener, else the CEO", () => {
  expect(mayFill(s("1"), "ann", "ceo")).toBe(true)
  expect(mayFill(s("1"), "ceo", "ceo")).toBe(false)
  expect(mayFill(s("1", { opened_by: null }), "ceo", "ceo")).toBe(true)
  expect(mayFill(s("1", { status: "ended" }), "ann", "ceo")).toBe(false)
  expect(mayFill(s("1"), undefined, "ceo")).toBe(false)
})
