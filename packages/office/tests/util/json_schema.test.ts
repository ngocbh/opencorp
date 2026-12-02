/** JSON Schemas whose `$ref`s point into their own `$defs`: the entries one reaches, and its refs renamed. */
import { expect, test } from "bun:test"
import { defKey, defRef, refs, renameRefs, withDefs } from "../../src/util/json_schema.ts"

const DEFS = {
  change: { properties: { by: { $ref: "#/$defs/person" } }, type: "object" },
  person: { properties: { name: { type: "string" } }, type: "object" },
  verdict: { type: "boolean" },
  "a/b~c": { type: "string" },
}

test("a schema keeps the entries it reaches, through each other too, and only those", () => {
  const root = { properties: { change: { $ref: "#/$defs/change" } }, type: "object" }
  expect(withDefs(root, DEFS)).toEqual({ $defs: { change: DEFS.change, person: DEFS.person }, ...root })
  expect(withDefs({ type: "string" }, DEFS)).toEqual({ type: "string" })
  // Its own $defs give way to the ones it reaches.
  expect(withDefs({ $defs: { x: {} }, type: "string" }, DEFS)).toEqual({ type: "string" })
  // A ref to no entry, or one outside $defs, reaches nothing.
  expect(withDefs({ items: { $ref: "#/$defs/none" } }, DEFS)).toEqual({ items: { $ref: "#/$defs/none" } })
  expect(refs({ items: { $ref: "#/definitions/x" }, anyOf: [{ $ref: "#/$defs/a~1b~0c" }] })).toEqual(["a/b~c"])
})

test("renamed refs name new keys, escaped as JSON pointers, and nothing else changes", () => {
  const schema = { anyOf: [{ $ref: "#/$defs/change" }, { $ref: "#/$defs/a~1b~0c" }, { $ref: "#/other" }], title: "$ref" }
  expect(renameRefs(schema, (key) => `review.${key}`)).toEqual({
    anyOf: [{ $ref: "#/$defs/review.change" }, { $ref: "#/$defs/review.a~1b~0c" }, { $ref: "#/other" }],
    title: "$ref",
  })
  expect(defKey(defRef("x/y~z"))).toBe("x/y~z")
})
