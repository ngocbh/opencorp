/** Whether a chat may be sent images: its model must read them, as Yian says of the config its runs get. */
import { chatModelTakesImages } from "@ngocbh/yian/llm_clients"
import type { LlmConfig } from "../../models/provider.ts"
import { HarnessError } from "../../runtime/sessions/state.ts"

/** Whether a run given `llmConfig` and `env` sends images to its model. False when Yian can't tell: a config it
 *  refuses, a model it doesn't know, or a login it can't read. */
export function modelTakesImages(llmConfig: LlmConfig | null, env: Readonly<Record<string, string>>): boolean {
  try {
    return chatModelTakesImages(llmConfig ?? {}, { env: (name) => (Object.hasOwn(env, name) ? env[name] : undefined) })
  } catch {
    // A config Yian refuses here fails the run on its own; an image never goes to a model it can't vouch for.
    return false
  }
}

/** The refusal of a message with images to a chat on `model`, whose runs get `llmConfig` and `env`: 422
 *  `not_supported`, since the model can't read them, or since images don't reach an employee's run yet. */
export function imageRefusal(
  model: string,
  llmConfig: LlmConfig | null,
  env: Readonly<Record<string, string>>,
): HarnessError {
  if (!modelTakesImages(llmConfig, env)) return new HarnessError(422, "not_supported", `\`${model}\` can't read images`)
  return new HarnessError(422, "not_supported", "images can't be delivered to an employee yet")
}
