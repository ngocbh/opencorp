import { expect, test } from "bun:test"
import { formFields } from "@opencorp/client"
import { fieldHint } from "../../src/component/dialog-form"

test("a field's hint says what it takes, and what a blank gives: its default, or nothing when it is optional", () => {
  const fields = formFields({
    properties: {
      task: { type: "string" },
      note: { anyOf: [{ type: "string" }, { type: "null" }] },
      rounds: { default: 3, type: "integer" },
      ratio: { type: "number" },
      size: { default: "small", enum: ["small", "large"], type: "string" },
      draft: { type: "boolean" },
      change: { properties: { title: { type: "string" } }, type: "object" },
    },
    required: ["task", "ratio", "draft", "change"],
    type: "object",
  })
  expect(fields.map(fieldHint)).toEqual([
    "",
    "optional",
    "a whole number · default 3",
    "a number",
    "small | large · default small",
    "true | false",
    '{"title": "…"}',
  ])
})
