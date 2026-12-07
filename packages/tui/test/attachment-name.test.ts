import { expect, test } from "bun:test"
import { attachmentName } from "../src/prompt/attachment-name"

test("a name over the office's limit is cut to it, keeping its extension", () => {
  const name = attachmentName(`${"a".repeat(300)}.png`)
  expect(name.length).toBe(255)
  expect(name.endsWith(".png")).toBe(true)
})

test("a name within the limit is kept, and an over-long one without a short extension is cut plain", () => {
  expect(attachmentName("shot one.png")).toBe("shot one.png")
  expect(attachmentName("b".repeat(300))).toBe("b".repeat(255))
  expect(attachmentName(`${"c".repeat(300)}.${"d".repeat(40)}`)).toHaveLength(255)
})
