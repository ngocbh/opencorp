import { expect, test } from "bun:test"
import { MAX_ATTACHMENTS } from "@opencorp/protocol"
import { restoredPrompt } from "../../src/prompt/restore"

const png = (name: string | null = "a.png") => ({ data: "AAAA", mime: "image/png", name })

/** Each image part of `prompt` as its placeholder, where it sits, and its data URL. */
const images = (prompt: ReturnType<typeof restoredPrompt>) =>
  prompt.parts.map((part) => [part.source?.text.value, part.source?.text.start, part.source?.text.end, part.url])

test("each [Image k] of the text gets the image of its place in order, whatever number it shows", () => {
  const prompt = restoredPrompt("See [Image 2] and [Image 5]", [png(), { data: "BBBB", mime: "image/gif", name: null }], [])
  expect(prompt.input).toBe("See [Image 2] and [Image 5]")
  expect(images(prompt)).toEqual([
    ["[Image 2]", 4, 13, "data:image/png;base64,AAAA"],
    ["[Image 5]", 18, 27, "data:image/gif;base64,BBBB"],
  ])
  expect(prompt.parts.map((part) => part.filename)).toEqual(["a.png", undefined])
  expect(prompt.unattached).toBe(0)
})

test("a placeholder whose number the prompt holds already is renumbered past the highest", () => {
  const prompt = restoredPrompt("[Image 1] then [Image 3]", [png(), png()], [1, 3])
  expect(prompt.input).toBe("[Image 4] then [Image 5]")
  expect(images(prompt).map(([value, start]) => [value, start])).toEqual([
    ["[Image 4]", 0],
    ["[Image 5]", 15],
  ])
})

test("an image with no placeholder left goes at the end under a new number", () => {
  const prompt = restoredPrompt("What is this?", [png()], [2])
  expect(prompt.input).toBe("What is this? [Image 3]")
  expect(images(prompt).map(([value, start]) => [value, start])).toEqual([["[Image 3]", 14]])
  expect(restoredPrompt("", [png()], []).input).toBe("[Image 1]")
})

test("an image not restored leaves its placeholder as text, and the next image keeps its own place", () => {
  const prompt = restoredPrompt("[Image 1] [Image 2]", ["gone", png()], [])
  expect(prompt.input).toBe("[Image 1] [Image 2]")
  expect(images(prompt).map(([value, start]) => [value, start])).toEqual([["[Image 2]", 10]])
})

test("a span counts wide characters as the prompt does", () => {
  const prompt = restoredPrompt("日本 [Image 1]", [png()], [])
  expect(images(prompt).map(([, start, end]) => [start, end])).toEqual([[5, 14]])
})

test("images past the most a message takes stay out, counted", () => {
  const held = Array.from({ length: MAX_ATTACHMENTS - 1 }, (_, i) => i + 1)
  const prompt = restoredPrompt("[Image 1] [Image 2]", [png(), png()], held)
  expect(prompt.parts).toHaveLength(1)
  expect(prompt.unattached).toBe(1)
  expect(prompt.input).toBe(`[Image ${MAX_ATTACHMENTS}] [Image 2]`)
})
