/**
 * The office's image resizer, on Bun's image codec. It steps down as the upstream TUI's resizer does: the largest size
 * within the box, then each side a quarter smaller, up to 32 sizes, trying JPEG at falling quality and PNG at each. A
 * JPEG tries its JPEGs first; a PNG, GIF or WebP tries PNG first, since it may have alpha, or be a screenshot whose
 * text a JPEG blurs.
 */
import { base64Size } from "@opencorp/protocol"
import { type ImageCodec, type ImageFormat, imageCodec } from "../../platform.ts"
import { errorName } from "../worker/rpc.ts"
import type { Fitted, ImageMime, Limits, Resizer } from "./attachments.ts"

const JPEG_QUALITIES = [80, 70, 55, 40]
const MAX_SIZES = 32

/** The sizes to try for a `width`×`height` image: the largest that fits a `side` box, then each a quarter smaller, no
 *  side under 1 and none twice. */
function sizes(width: number, height: number, side: number): { width: number; height: number }[] {
  const scale = Math.min(1, side / width, side / height)
  const out = [{ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }]
  while (out.length < MAX_SIZES) {
    const last = out.at(-1)!
    const next = { width: Math.max(1, Math.floor(last.width * 0.75)), height: Math.max(1, Math.floor(last.height * 0.75)) }
    if (next.width === last.width && next.height === last.height) break
    out.push(next)
  }
  return out
}

/** Shrinks images with the codec, one at a time per office, so images sent together don't decode at once. With no
 *  codec, or one that fails, an image is `"unavailable"`; a missing codec is logged once. */
export class ImageResizer implements Resizer {
  readonly #codec: ImageCodec | null
  readonly #log: (line: string) => void
  #turn: Promise<unknown> = Promise.resolve()
  #warned = false

  constructor({ codec = imageCodec(), log }: { codec?: ImageCodec | null; log: (line: string) => void }) {
    this.#codec = codec
    this.#log = log
  }

  fit(bytes: Uint8Array, mime: ImageMime, limits: Limits): Promise<Fitted | "unavailable"> {
    const run = this.#turn.then(() => this.#fit(bytes, mime, limits))
    this.#turn = run.catch(() => {})
    return run
  }

  async #fit(bytes: Uint8Array, mime: ImageMime, limits: Limits): Promise<Fitted | "unavailable"> {
    const codec = this.#codec
    if (codec === null) {
      if (!this.#warned) this.#log("this runtime has no image codec; images over the limits aren't resized")
      this.#warned = true
      return "unavailable"
    }
    const jpegs: ImageFormat[] = JPEG_QUALITIES.map((quality) => ({ kind: "jpeg", quality }))
    const formats: ImageFormat[] = mime === "image/jpeg" ? [...jpegs, { kind: "png" }] : [{ kind: "png" }, ...jpegs]
    try {
      const size = await codec.size(bytes)
      if (size === null) return { kind: "undecodable" }
      for (const { width, height } of sizes(size.width, size.height, limits.maxSide)) {
        for (const format of formats) {
          const encoded = await codec.encode(bytes, width, height, format)
          if (encoded === null) return { kind: "undecodable" }
          if (base64Size(encoded.length) <= limits.maxBase64) {
            return { kind: "fitted", bytes: encoded, mime: format.kind === "png" ? "image/png" : "image/jpeg" }
          }
        }
      }
      return { kind: "too_large" }
    } catch (error) {
      this.#log(`the image codec failed an image (${errorName(error)})`)
      return "unavailable"
    }
  }
}
