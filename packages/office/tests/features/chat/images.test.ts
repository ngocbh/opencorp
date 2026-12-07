/** Whether a chat may be sent images, by what Yian says of its model. */
import { expect, test } from "bun:test"
import { imageRefusal, modelTakesImages } from "../../../src/features/chat/images.ts"
import { LLM_CONFIG } from "../../../src/testing/fake_llm.ts"
import { tempDir } from "../../helpers.ts"

/** A run's env with an Anthropic key, on a home of its own: Yian reads the saved logins there. */
const keyed = () => ({ ANTHROPIC_API_KEY: "sk-test", HOME: tempDir() })

test("a model Yian sends images to takes them; one it doesn't know, or a config it refuses, doesn't", () => {
  const KEY = keyed()
  expect(modelTakesImages({ provider: "anthropic", model: "claude-sonnet-4-5" }, KEY)).toBe(true)
  expect(modelTakesImages({ ...LLM_CONFIG }, KEY)).toBe(false)
  expect(modelTakesImages({ provider: "nobody", model: "x" }, KEY)).toBe(false)
  expect(modelTakesImages(null, KEY)).toBe(false)
})

test("images to a model that can't read them are refused naming the model; to one that can, until they reach a run", () => {
  const KEY = keyed()
  const stub = imageRefusal("stub", { ...LLM_CONFIG }, KEY)
  expect([stub.status, stub.code, stub.message]).toEqual([422, "not_supported", "`stub` can't read images"])
  const claude = imageRefusal("claude-sonnet-4-5", { provider: "anthropic", model: "claude-sonnet-4-5" }, KEY)
  expect([claude.status, claude.code]).toEqual([422, "not_supported"])
  expect(claude.message).not.toContain("can't read images")
})
