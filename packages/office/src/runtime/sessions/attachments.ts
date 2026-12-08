/** The images a prompt carries, checked before a session sees them: canonical base64, a kind and a size read from the
 *  bytes, and the limits of one send, a big image shrunk to fit. A refusal names the attachment by its number and
 *  name, never its bytes. */
import {
  type Attachment,
  base64Size,
  MAX_ATTACHMENT_BYTES,
  MAX_IMAGE_BASE64,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_SIDE,
} from "@opencorp/protocol"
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

/** The box a resized image fits. */
const LIMITS: Limits = { maxSide: MAX_IMAGE_SIDE, maxBase64: MAX_IMAGE_BASE64 }

const u16le = (data: Uint8Array, at: number) => data[at]! | (data[at + 1]! << 8)
const u16be = (data: Uint8Array, at: number) => (data[at]! << 8) | data[at + 1]!
const u24le = (data: Uint8Array, at: number) => u16le(data, at) | (data[at + 2]! << 16)
const u32be = (data: Uint8Array, at: number) => u16be(data, at) * 0x10000 + u16be(data, at + 2)

type Size = { width: number; height: number }

/** `width`×`height`, or null when a side is zero. */
const sized = (width: number, height: number): Size | null => (width > 0 && height > 0 ? { width, height } : null)

/** The width and height a `mime` image's header gives (PNG's IHDR, GIF's logical screen, JPEG's frame header, WebP's
 *  VP8, VP8L or VP8X chunk); null when the header is cut short or gives a side of zero. */
function headerSize(data: Uint8Array, mime: ImageMime): Size | null {
  switch (mime) {
    case "image/png":
      return data.length >= 24 && startsWith(data, ascii("IHDR"), 12) ? sized(u32be(data, 16), u32be(data, 20)) : null
    case "image/gif":
      return data.length >= 10 ? sized(u16le(data, 6), u16le(data, 8)) : null
    case "image/jpeg":
      return jpegSize(data)
    case "image/webp":
      return webpSize(data)
  }
}

/** A JPEG's size from its first frame header (SOF0 to SOF15, but DHT, JPG and DAC), walking the segments before it. */
function jpegSize(data: Uint8Array): Size | null {
  let at = 2
  while (at + 1 < data.length) {
    if (data[at] !== 0xff) return null
    const marker = data[at + 1]!
    // A fill byte, or a marker with no length (TEM, RSTn).
    if (marker === 0xff) {
      at += 1
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2
      continue
    }
    if (marker === 0xda || marker === 0xd9 || at + 3 >= data.length) return null
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return at + 8 < data.length ? sized(u16be(data, at + 7), u16be(data, at + 5)) : null
    }
    at += 2 + u16be(data, at + 2)
  }
  return null
}

/** A WebP's size from its first chunk: a lossy frame, a lossless one, or the extended format's canvas. */
function webpSize(data: Uint8Array): Size | null {
  if (startsWith(data, ascii("VP8 "), 12)) {
    if (data.length < 30 || !startsWith(data, [0x9d, 0x01, 0x2a], 23)) return null
    return sized(u16le(data, 26) & 0x3fff, u16le(data, 28) & 0x3fff)
  }
  if (startsWith(data, ascii("VP8L"), 12)) {
    if (data.length < 25 || data[20] !== 0x2f) return null
    const bits = (data[21]! | (data[22]! << 8) | (data[23]! << 16) | (data[24]! << 24)) >>> 0
    return sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
  }
  if (startsWith(data, ascii("VP8X"), 12)) {
    return data.length < 30 ? null : sized(u24le(data, 24) + 1, u24le(data, 27) + 1)
  }
  return null
}

/** The images of `attachments`, in order, as sent. Throws `HarnessError` 422 `invalid_body` for data that isn't
 *  canonical padded base64, bytes that aren't a PNG, JPEG, GIF or WebP image, or a header that gives no size;
 *  `too_large` for images over `MAX_ATTACHMENT_BYTES` together or one over `MAX_IMAGE_PIXELS`. The mime a sender
 *  names is ignored. */
export function readAttachments(attachments: readonly Attachment[]): Image[] {
  const images: Image[] = []
  let total = 0
  for (const [i, { data, name = null }] of attachments.entries()) {
    const which = label(i + 1, name)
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
    const size = headerSize(bytes, mime)
    if (size === null) throw new HarnessError(422, "invalid_body", `${which} has a header that gives no size`)
    if (size.width * size.height > MAX_IMAGE_PIXELS) {
      throw new HarnessError(422, "too_large", `${which} is over 50 megapixels; send a smaller image`)
    }
    images.push({ bytes, mime, name })
  }
  return images
}

/** Whether `image`, which `readAttachments` passed, is within `MAX_IMAGE_SIDE` a side and `MAX_IMAGE_BASE64`. */
function fits({ bytes, mime }: Image): boolean {
  const { width, height } = headerSize(bytes, mime)!
  return width <= MAX_IMAGE_SIDE && height <= MAX_IMAGE_SIDE && base64Size(bytes.length) <= MAX_IMAGE_BASE64
}

/** The images of `attachments` (`readAttachments`), each within `MAX_IMAGE_SIDE` a side and `MAX_IMAGE_BASE64`: one
 *  over either is shrunk by `resizer`, and passed as it is when only its sides are over and `resizer` can't run.
 *  Every image is read before any is resized. Throws as `readAttachments` does, and `HarnessError` 422 `invalid_body`
 *  for an image the resizer can't decode, `too_large` for one it can't fit, or one over `MAX_IMAGE_BASE64` when it
 *  can't run. */
export async function checkAttachments(attachments: readonly Attachment[], resizer: Resizer): Promise<Image[]> {
  const images: Image[] = []
  // One at a time: the resizer serves one image at a time anyway.
  for (const [i, image] of readAttachments(attachments).entries()) {
    if (fits(image)) {
      images.push(image)
      continue
    }
    const which = label(i + 1, image.name)
    const fitted = await resizer.fit(image.bytes, image.mime, LIMITS)
    if (fitted === "unavailable") {
      if (base64Size(image.bytes.length) > MAX_IMAGE_BASE64) {
        throw new HarnessError(422, "too_large", `${which} is over 5 MiB as base64; send a smaller image`)
      }
      images.push(image)
    } else if (fitted.kind === "undecodable") {
      throw new HarnessError(422, "invalid_body", `${which} can't be decoded`)
    } else if (fitted.kind === "too_large") {
      throw new HarnessError(422, "too_large", `${which} doesn't fit 5 MiB as base64 even shrunk; send a smaller image`)
    } else {
      images.push({ bytes: fitted.bytes, mime: fitted.mime, name: image.name })
    }
  }
  return images
}

/** A resizer that never runs: `checkAttachments` then refuses an image over `MAX_IMAGE_BASE64` and passes one over
 *  only `MAX_IMAGE_SIDE` as it is. */
export const noResizer: Resizer = { fit: async () => "unavailable" }
