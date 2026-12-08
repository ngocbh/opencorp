/**
 * Shrinks one image with Photon to fit a box and a base64 budget: scaled to fit the box, then JPEG at falling quality
 * and PNG, PNG first for a transparent or tiny image; when nothing fits, each side a quarter smaller, up to 32 sizes.
 * Runs on the resizer's thread, or the daemon's when that thread can't start; what it returns crosses `postMessage`.
 * Ported from OpenCode's `packages/core/src/image/photon-normalize.ts`.
 */
import { base64Size } from "@opencorp/protocol"
import wasm from "@silvia-odwyer/photon-node/photon_rs_bg.wasm" with { type: "file" }
import type { Fitted, ImageMime, Limits } from "../attachments.ts"

export type Photon = typeof import("@silvia-odwyer/photon-node")
type PhotonImage = InstanceType<Photon["PhotonImage"]>

const SMALL_PNG_MAX_PIXELS = 256 * 256
const JPEG_QUALITIES = [80, 70, 55, 40]
const MAX_SIZES = 32

/** Loads Photon, its glue pointed at the `.wasm` on disk in a checkout and embedded in the compiled binary. */
export async function loadPhoton(): Promise<Photon> {
  // The patched glue reads this instead of a path beside itself, which a compiled binary's bundle doesn't have.
  ;(globalThis as { __OPENCORP_PHOTON_WASM_PATH?: string }).__OPENCORP_PHOTON_WASM_PATH = wasm
  return await import("@silvia-odwyer/photon-node")
}

/** Whether over 5% of an evenly spaced grid of up to 64×64 of `pixels` (RGBA) is see-through. */
function hasTransparency(pixels: Uint8Array, width: number, height: number): boolean {
  const columns = Math.min(64, width)
  const rows = Math.min(64, height)
  let transparent = 0
  for (let row = 0; row < rows; row++) {
    const y = Math.floor(((row + 0.5) * height) / rows)
    for (let column = 0; column < columns; column++) {
      const x = Math.floor(((column + 0.5) * width) / columns)
      if (pixels[(y * width + x) * 4 + 3]! < 250) transparent++
    }
  }
  return transparent / (columns * rows) > 0.05
}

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

/** `bytes`, an image of kind `mime`, within `limits`: as it is when it already fits, else smaller. */
export function normalize(photon: Photon, bytes: Uint8Array, mime: ImageMime, limits: Limits): Fitted {
  let decoded: PhotonImage
  try {
    decoded = photon.PhotonImage.new_from_byteslice(bytes)
  } catch {
    return { kind: "undecodable" }
  }
  try {
    const width = decoded.get_width()
    const height = decoded.get_height()
    if (width <= limits.maxSide && height <= limits.maxSide && base64Size(bytes.length) <= limits.maxBase64) {
      return { kind: "fitted", bytes, mime }
    }
    const transparent = mime !== "image/jpeg" && hasTransparency(decoded.get_raw_pixels(), width, height)
    for (const size of sizes(width, height, limits.maxSide)) {
      const resized =
        size.width === width && size.height === height
          ? decoded
          : photon.resize(decoded, size.width, size.height, photon.SamplingFilter.Lanczos3)
      try {
        const png = { mime: "image/png", encode: () => resized.get_bytes() } as const
        const jpegs = JPEG_QUALITIES.map((quality) => ({
          mime: "image/jpeg",
          encode: () => resized.get_bytes_jpeg(quality),
        }) as const)
        const pngFirst = transparent || size.width * size.height <= SMALL_PNG_MAX_PIXELS
        for (const encoder of pngFirst ? [png, ...jpegs] : [...jpegs, png]) {
          const candidate = encoder.encode()
          if (base64Size(candidate.length) <= limits.maxBase64) {
            return { kind: "fitted", bytes: candidate, mime: encoder.mime }
          }
        }
      } finally {
        if (resized !== decoded) resized.free()
      }
    }
    return { kind: "too_large" }
  } finally {
    decoded.free()
  }
}
