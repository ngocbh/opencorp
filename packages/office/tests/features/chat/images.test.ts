/** Whether a chat may be sent images, by what Yian says of its model. */
import { expect, test } from "bun:test"
import path from "node:path"
import { ApiKeyCredentials, ConnectionStore } from "@ngocbh/yian/llm_clients"
import { imageRefusal, modelTakesImages } from "../../../src/features/chat/images.ts"
import { tempDir } from "../../helpers.ts"

/** A run on connection `name` of a fresh store holding an Anthropic key and a keyless vllm one: what
 *  `modelTakesImages` takes. */
async function onStore(name: string, model: string) {
  const store = path.join(tempDir(), "auth.json")
  const connections = new ConnectionStore(store)
  const credentials = new ApiKeyCredentials("sk-test")
  await connections.add("claude", { provider: "anthropic", credentials, model: "claude-sonnet-4-5" })
  await connections.add("local", { provider: "vllm", credentials: null, model: "stub", endpoint: "http://127.0.0.1:9/v1" })
  return { llm_config: { connection: name, model }, store }
}

test("a model Yian sends images to takes them; one it doesn't know, or a config it refuses, doesn't", async () => {
  expect(modelTakesImages(await onStore("claude", "claude-sonnet-4-5"), {})).toBe(true)
  expect(modelTakesImages(await onStore("local", "stub"), {})).toBe(false)
  expect(modelTakesImages(await onStore("gone", "x"), {})).toBe(false)
  expect(modelTakesImages({ llm_config: null, store: null }, {})).toBe(false)
})

test("images to a model that can't read them are refused naming the model; to one that can, they aren't", async () => {
  const stub = imageRefusal("stub", await onStore("local", "stub"), {})
  expect([stub?.status, stub?.code, stub?.message]).toEqual([422, "not_supported", "`stub` can't read images"])
  expect(imageRefusal("claude-sonnet-4-5", await onStore("claude", "claude-sonnet-4-5"), {})).toBeNull()
})
