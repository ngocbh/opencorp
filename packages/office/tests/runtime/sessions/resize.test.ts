/** The image resizer: Bun's image codec shrinking an image to fit a box and a base64 budget, one image at a time.
 *  Each image here is built in the test, and read back with `Bun.Image`. */
import { expect, setDefaultTimeout, test } from "bun:test"
import crypto from "node:crypto"
import zlib from "node:zlib"
import type { Limits } from "../../../src/runtime/sessions/attachments.ts"
import { ImageResizer } from "../../../src/runtime/sessions/resize.ts"
import type { ImageCodec } from "../../../src/platform.ts"

setDefaultTimeout(60_000)

const LIMITS: Limits = { maxSide: 2000, maxBase64: 5 * 1024 * 1024 }
const base64Length = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64").length

/** A PNG chunk of `type` holding `data`. */
function chunk(type: string, data: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(typed))
  return Buffer.concat([length, typed, crc])
}

/** A `width`×`height` RGBA PNG of `pixels`, each row unfiltered. */
function png(width: number, height: number, pixels: Uint8Array): Buffer {
  const rows = Buffer.alloc((width * 4 + 1) * height)
  for (let row = 0; row < height; row++) {
    rows.set(pixels.subarray(row * width * 4, (row + 1) * width * 4), row * (width * 4 + 1) + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

/** A `width`×`height` PNG of random opaque pixels. */
function noise(width: number, height: number): Buffer {
  const pixels = crypto.randomFillSync(new Uint8Array(width * height * 4))
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255
  return png(width, height, pixels)
}

/** The width and height `Bun.Image` reads from `bytes`. */
async function sizeOf(bytes: Uint8Array) {
  const { width, height } = await new Bun.Image(bytes).metadata()
  return { width, height }
}

/** A PNG's colour type and its pixel bytes, each row's filter byte dropped. */
function pngPixels(bytes: Uint8Array) {
  const data = Buffer.from(bytes)
  const idat: Buffer[] = []
  let colorType = -1
  let width = 0
  for (let at = 8; at < data.length; ) {
    const length = data.readUInt32BE(at)
    const type = data.toString("ascii", at + 4, at + 8)
    if (type === "IHDR") {
      width = data.readUInt32BE(at + 8)
      colorType = data[at + 17]!
    }
    if (type === "IDAT") idat.push(data.subarray(at + 8, at + 8 + length))
    at += 12 + length
  }
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * 4 + 1
  return { colorType, pixels: raw.filter((_, i) => i % stride !== 0) }
}

/** A resizer on `codec`, Bun's own when not given, whose log lines go to `lines`. */
function resizer(codec?: ImageCodec | null) {
  const lines: string[] = []
  return { resizer: new ImageResizer({ codec, log: (line) => lines.push(line) }), lines }
}

test("a noisy 3000×2000 photo over 5 MiB comes back as a JPEG within 2000 px a side and 5 MiB of base64", async () => {
  const jpeg = await new Bun.Image(noise(3000, 2000)).jpeg({ quality: 95 }).bytes()
  expect(base64Length(jpeg)).toBeGreaterThan(LIMITS.maxBase64)
  const { resizer: imageResizer, lines } = resizer()
  const fitted = await imageResizer.fit(jpeg, "image/jpeg", LIMITS)
  if (fitted === "unavailable" || fitted.kind !== "fitted") throw new Error(`not fitted: ${JSON.stringify(fitted)}`)
  expect(fitted.mime).toBe("image/jpeg")
  expect(base64Length(fitted.bytes)).toBeLessThanOrEqual(LIMITS.maxBase64)
  const { width, height } = await sizeOf(fitted.bytes)
  expect(Math.max(width, height)).toBeLessThanOrEqual(2000)
  expect(width / height).toBeCloseTo(1.5, 1)
  expect(lines).toEqual([])
})

test("a transparent PNG over 2000 px stays a PNG with its alpha, shrunk to fit", async () => {
  const { resizer: imageResizer } = resizer()
  const fitted = await imageResizer.fit(png(3000, 1000, new Uint8Array(3000 * 1000 * 4)), "image/png", LIMITS)
  if (fitted === "unavailable" || fitted.kind !== "fitted") throw new Error(`not fitted: ${JSON.stringify(fitted)}`)
  expect(fitted.mime).toBe("image/png")
  expect(await sizeOf(fitted.bytes)).toEqual({ width: 2000, height: 667 })
  const { colorType, pixels } = pngPixels(fitted.bytes)
  expect(colorType, "RGBA").toBe(6)
  expect(pixels.every((byte) => byte === 0), "every pixel still see-through").toBe(true)
})

test("an image over 2000 px but small as base64 is scaled down to 2000 px on its longer side", async () => {
  const pixels = new Uint8Array(4000 * 100 * 4).fill(200)
  const { resizer: imageResizer } = resizer()
  const fitted = await imageResizer.fit(png(4000, 100, pixels), "image/png", LIMITS)
  if (fitted === "unavailable" || fitted.kind !== "fitted") throw new Error(`not fitted: ${JSON.stringify(fitted)}`)
  expect(await sizeOf(fitted.bytes)).toEqual({ width: 2000, height: 50 })
})

test("an image that fits nowhere within the budget, even shrunk, is too large", async () => {
  const { resizer: imageResizer } = resizer()
  expect(await imageResizer.fit(noise(400, 400), "image/png", { maxSide: 300, maxBase64: 8 })).toEqual({
    kind: "too_large",
  })
})

test("a PNG cut short after its header, and bytes of no image kind, are undecodable", async () => {
  const { resizer: imageResizer } = resizer()
  const cut = noise(3000, 100).subarray(0, 200)
  expect(await imageResizer.fit(cut, "image/png", LIMITS)).toEqual({ kind: "undecodable" })
  expect(await imageResizer.fit(Buffer.from("not an image at all"), "image/png", LIMITS)).toEqual({ kind: "undecodable" })
})

test("with no codec every image is unavailable, with one warning", async () => {
  const { resizer: imageResizer, lines } = resizer(null)
  for (const _ of [1, 2, 3]) expect(await imageResizer.fit(noise(10, 10), "image/png", LIMITS)).toBe("unavailable")
  expect(lines).toHaveLength(1)
})

test("images sent together are resized one at a time", async () => {
  let running = 0
  let most = 0
  const codec: ImageCodec = {
    size: async () => {
      most = Math.max(most, ++running)
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { width: 4000, height: 10 }
    },
    encode: async () => {
      running--
      return new Uint8Array(4)
    },
  }
  const { resizer: imageResizer } = resizer(codec)
  const results = await Promise.all([1, 2, 3].map(() => imageResizer.fit(new Uint8Array(4), "image/png", LIMITS)))
  expect(results.map((fitted) => fitted !== "unavailable" && fitted.kind)).toEqual(["fitted", "fitted", "fitted"])
  expect(most).toBe(1)
})
