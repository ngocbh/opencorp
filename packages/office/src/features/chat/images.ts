/** Images in a chat: whether it may be sent them, as Yian says of the config its runs get, and the label that names a
 *  message's images to the chat's model, so the employee can pass one on to Codex or Claude Code by its id. */
import { createHash } from "node:crypto"
import { chatModelTakesImages } from "@ngocbh/yian/llm_clients"
import { ownConnections } from "../../models/connections.ts"
import type { Provider } from "../../models/provider.ts"
import { HarnessError } from "../../runtime/sessions/state.ts"

/** Whether a run on `provider` (its `llm_config`, on the connections of its store) in `env` sends images to its model.
 *  False when Yian can't tell: a config it refuses, a model it doesn't know, or a store it can't read. */
export function modelTakesImages(
  provider: Pick<Provider, "llm_config" | "store">,
  env: Readonly<Record<string, string>>,
): boolean {
  try {
    return chatModelTakesImages(provider.llm_config ?? {}, {
      env: (name) => (Object.hasOwn(env, name) ? env[name] : undefined),
      connections: provider.store ?? false,
      allow: ownConnections(provider),
    })
  } catch {
    // A config Yian refuses here fails the run on its own; an image never goes to a model it can't vouch for.
    return false
  }
}

/** The refusal of a message with images to a chat on `model`, whose runs go to `provider` in `env`: 422
 *  `not_supported` when the model can't read them, else null. */
export function imageRefusal(
  model: string,
  provider: Pick<Provider, "llm_config" | "store">,
  env: Readonly<Record<string, string>>,
): HarnessError | null {
  if (!modelTakesImages(provider, env)) return new HarnessError(422, "not_supported", `\`${model}\` can't read images`)
  return null
}

/** The id an image goes by in its chat: the first 12 hex digits of its bytes' SHA-256, the start of its file's name in
 *  the run, where Yian names a media file by its content's hash. */
export function imageId(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 12)
}

/** One line of a label: `[image <id>: <name>]`, or `[image <id>]` for an image with no name. */
const LABEL_LINE = /^\[image [0-9a-f]{12}(?:: [^\n]*)?\]$/

/** The text part that names a message's images to the chat's model, one line per image in order: `[image <id>:
 *  <name>]`, or `[image <id>]` for one with no name. A name's line breaks read as spaces. */
export function imagesLabel(images: readonly { bytes: Uint8Array; name: string | null }[]): string {
  return images
    .map(({ bytes, name }) => {
      const named = name === null ? "" : `: ${name.replace(/\s*[\r\n]+\s*/g, " ")}`
      return `[image ${imageId(bytes)}${named}]`
    })
    .join("\n")
}

/** The text a person wrote of a message's `parts`: its last text part, skipping the label of its images, which a
 *  message of images alone ends with. */
export function writtenText(parts: readonly { type: string; text?: unknown }[]): { text: string } | undefined {
  const images = parts.some((part) => part.type === "media")
  return parts.findLast(
    (part) =>
      part.type === "text" &&
      !(images && typeof part.text === "string" && part.text.split("\n").every((line) => LABEL_LINE.test(line))),
  ) as { text: string } | undefined
}
