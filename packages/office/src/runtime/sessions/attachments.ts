/** The images a prompt carries, checked before a session sees them: canonical base64, a kind read from the bytes,
 *  and the limits of one send. A refusal names the attachment by its number and name, never its bytes. */
import { type Attachment, MAX_ATTACHMENT_BYTES, MAX_IMAGE_BASE64 } from "@opencorp/protocol"
import { HarnessError } from "./state.ts"

/** The image kinds a send may carry. */
export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp"

/** An attachment that passed the checks: its bytes, its kind as its bytes say, and its sender's name for it. */
export interface Image {
  bytes: Uint8Array
  mime: ImageMime
  name: string | null
}

/** The box an image must fit: the most pixels on a side, and the most base64 it may take. */
export interface Limits {
  maxSide: number
  maxBase64: number
}

/** What a resizer made of an image: bytes within the limits and their kind, bytes it couldn't decode, or nothing
 *  within the limits even at its smallest size. */
export type Fitted =
  | { kind: "fitted"; bytes: Uint8Array; mime: ImageMime }
  | { kind: "undecodable" }
  | { kind: "too_large" }

/** Shrinks an image to fit `limits`; `"unavailable"` when it can't run at all. */
export interface Resizer {
  fit(bytes: Uint8Array, mime: ImageMime, limits: Limits): Promise<Fitted | "unavailable">
}

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0))

const startsWith = (data: Uint8Array, head: readonly number[], at = 0) => head.every((b, i) => data[at + i] === b)

/** `data`'s image kind from its first bytes, or null when it isn't one of `ImageMime`. */
function sniff(data: Uint8Array): ImageMime | null {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png"
  if (startsWith(data, [0xff, 0xd8, 0xff])) return "image/jpeg"
  if (startsWith(data, ascii("GIF87a")) || startsWith(data, ascii("GIF89a"))) return "image/gif"
  if (startsWith(data, ascii("RIFF")) && startsWith(data, ascii("WEBP"), 8)) return "image/webp"
  return null
}

/** How the `n`th attachment (from 1) is named in a refusal: its number, and its name with nothing a terminal would
 *  act on, cut short. */
function label(n: number, name: string | null): string {
  if (name === null) return `attachment ${n}`
  const shown = name.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")
  return `attachment ${n} (${shown.length > 64 ? `${shown.slice(0, 64)}…` : shown})`
}

/** The images of `attachments`, in order. Throws `HarnessError` 422 `too_large` for an image over `MAX_IMAGE_BASE64`
 *  of base64 or images over `MAX_ATTACHMENT_BYTES` together, and `invalid_body` for data that isn't canonical padded
 *  base64 or bytes that aren't a PNG, JPEG, GIF or WebP image. The mime a sender names is ignored. */
export function checkAttachments(attachments: readonly Attachment[]): Image[] {
  const images: Image[] = []
  let total = 0
  for (const [i, { data, name = null }] of attachments.entries()) {
    const which = label(i + 1, name)
    if (data.length > MAX_IMAGE_BASE64) {
      throw new HarnessError(422, "too_large", `${which} is over 5 MiB as base64; send a smaller image`)
    }
    const bytes = Buffer.from(data, "base64")
    // The decoder skips what isn't base64, so only a round trip shows the data was canonical.
    if (bytes.toString("base64") !== data) {
      throw new HarnessError(422, "invalid_body", `${which} isn't padded base64`)
    }
    const mime = sniff(bytes)
    if (mime === null) {
      throw new HarnessError(422, "invalid_body", `${which} isn't a PNG, JPEG, GIF or WebP image`)
    }
    total += bytes.length
    if (total > MAX_ATTACHMENT_BYTES) {
      throw new HarnessError(422, "too_large", "the images are over 20 MiB together; send fewer or smaller ones")
    }
    images.push({ bytes, mime, name })
  }
  return images
}
