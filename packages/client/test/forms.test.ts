import { expect, test } from "bun:test"
import { formFields, formValue, inboxForm } from "../src/forms"

/** A start's form as the office sends it: a record type by `$ref`, an int with a default, an Optional, a literal, a
 *  bool and a list. */
const START = {
  $defs: {
    change: {
      additionalProperties: false,
      properties: { title: { title: "Title", type: "string" } },
      required: ["title"],
      title: "change",
      type: "object",
    },
  },
  additionalProperties: false,
  properties: {
    task: { title: "Task", type: "string", description: "What to sum up." },
    rounds: { default: 3, title: "Rounds", type: "integer" },
    ratio: { title: "Ratio", type: "number" },
    note: { anyOf: [{ type: "string" }, { type: "null" }], title: "Note" },
    size: { enum: ["small", "large"], title: "Size", type: "string" },
    draft: { title: "Draft", type: "boolean" },
    change: { $ref: "#/$defs/change" },
    tags: { items: { type: "string" }, title: "Tags", type: "array" },
  },
  required: ["task", "ratio", "size", "draft", "change", "tags"],
  type: "object",
}

test("a form has a field per property, in order, each taking what its schema takes", () => {
  const fields = formFields(START)
  expect(fields.map((f) => [f.name, f.label, f.kind, f.required, f.nullable])).toEqual([
    ["task", "Task", "text", true, false],
    ["rounds", "Rounds", "integer", false, false],
    ["ratio", "Ratio", "number", true, false],
    ["note", "Note", "text", false, true],
    ["size", "Size", "choice", true, false],
    ["draft", "Draft", "boolean", true, false],
    ["change", "change", "json", true, false],
    ["tags", "Tags", "json", true, false],
  ])
  expect(fields[0]!.description).toBe("What to sum up.")
  expect(fields[1]!.default).toBe(3)
  expect(fields[4]!.choices).toEqual(["small", "large"])
  // A record's field shows its shape, resolved from $defs, as the JSON to fill in.
  expect(fields[6]!.hint).toBe('{"title": "…"}')
  expect(fields[7]!.hint).toBe('["…"]')
  expect(formFields({ type: "object" })).toEqual([])
})

test("what was typed becomes the value: text as it is, numbers and booleans parsed, JSON read, blanks left out", () => {
  const fields = formFields(START)
  const typed = {
    task: "Sum up the week.",
    rounds: "",
    ratio: "0.5",
    note: "",
    size: "large",
    draft: "true",
    change: '{"title": "PR 1"}',
    tags: '["a", "b"]',
  }
  expect(formValue(fields, typed)).toEqual({
    value: { task: "Sum up the week.", ratio: 0.5, size: "large", draft: true, change: { title: "PR 1" }, tags: ["a", "b"] },
    errors: {},
  })
  expect(formValue(fields, { ...typed, rounds: "4", note: "short" }).value).toMatchObject({ rounds: 4, note: "short" })
  // Text that must be filled is what was typed, empty too: only a field never filled in is missing.
  expect(formValue(fields, { ...typed, task: "" })).toMatchObject({ value: { task: "" }, errors: {} })
  expect(formValue(fields, { ...typed, task: "  " }).value).toMatchObject({ task: "  " })
})

test("what doesn't fit is named by field, and nothing is sent for it", () => {
  const fields = formFields(START)
  const { errors } = formValue(fields, {
    rounds: "1.5",
    ratio: "half",
    size: "medium",
    draft: "maybe",
    change: "{title",
    tags: '"a"',
  })
  expect(errors).toEqual({
    task: "required",
    rounds: "must be a whole number",
    ratio: "must be a number",
    size: "must be one of small, large",
    draft: "must be true or false",
    change: "must be JSON",
    tags: "must be a JSON list",
  })
  // A record must be an object, and a whole number past what JSON numbers hold exactly is refused.
  expect(formValue(fields, { change: "[1]" }).errors.change).toBe("must be a JSON object")
  expect(formValue(fields, { rounds: "9007199254740993" }).errors.rounds).toBe("must be a whole number")
})

test("a typed inbox's item schema is its form: a record's fields", () => {
  const verdict = {
    additionalProperties: false,
    properties: { approve: { title: "Approve", type: "boolean" }, note: { title: "Note", type: "string" } },
    required: ["approve", "note"],
    title: "verdicts",
    type: "object",
  }
  const fields = formFields(verdict)
  expect(fields.map((f) => [f.name, f.kind])).toEqual([["approve", "boolean"], ["note", "text"]])
  expect(formValue(fields, { approve: "false", note: "fine" })).toEqual({ value: { approve: false, note: "fine" }, errors: {} })
  expect(formValue(fields, { approve: "false" }).errors).toEqual({ note: "required" })
})

test("a typed inbox of records is a form of its fields, and sends the record they make", () => {
  const items = {
    properties: { approve: { title: "Approve", type: "boolean" }, note: { title: "Note", type: "string" } },
    required: ["approve"],
    type: "object",
  }
  const form = inboxForm({ name: "verdicts", items })
  expect(form.fields.map((f) => [f.name, f.kind, f.required])).toEqual([["approve", "boolean", true], ["note", "text", false]])
  expect(form.item(formValue(form.fields, { approve: "true", note: "" }).value)).toEqual({ approve: true })
  // A record with no fields still sends one.
  const ping = inboxForm({ name: "pings", items: { properties: {}, type: "object" } })
  expect([ping.fields, ping.item(formValue(ping.fields, {}).value)]).toEqual([[], {}])
})

test("any other item is one field named by its inbox, labelled by its title, whose value is the item", () => {
  const counts = inboxForm({ name: "counts", items: { type: "integer", title: "Count" } })
  expect(counts.fields.map((f) => [f.name, f.label, f.kind, f.required])).toEqual([["counts", "Count", "integer", true]])
  expect(counts.item(formValue(counts.fields, { counts: "4" }).value)).toBe(4)
  expect(formValue(counts.fields, { counts: "" }).errors).toEqual({ counts: "required" })
  const budget = inboxForm({ name: "budget", items: { minimum: 1, type: "integer" } })
  expect(budget.fields.map((f) => f.label)).toEqual(["budget"])
  // A list of records, its refs into the inbox's $defs kept: JSON, with the shape to fill in.
  const defs = { change: { properties: { title: { type: "string" } }, required: ["title"], type: "object" } }
  const changes = inboxForm({ name: "changes", items: { $defs: defs, items: { $ref: "#/$defs/change" }, type: "array" } })
  expect(changes.fields.map((f) => [f.label, f.kind, f.hint])).toEqual([["changes", "json", '[{"title": "…"}]']])
  expect(changes.item(formValue(changes.fields, { changes: '[{"title": "PR 1"}]' }).value)).toEqual([{ title: "PR 1" }])
})
