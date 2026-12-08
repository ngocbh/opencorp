/** The image resizer: Photon on its own thread, one image at a time, shrinking an image to fit a box and a base64
 *  budget. Each image here is made with Photon itself. */
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import crypto from "node:crypto"
import { Worker } from "node:worker_threads"
import { threadEntry } from "../../../../src/platform.ts"
import type { Limits } from "../../../../src/runtime/sessions/attachments.ts"
import { loadPhoton, type Photon } from "../../../../src/runtime/sessions/resize/normalize.ts"
import { PhotonResizer } from "../../../../src/runtime/sessions/resize/photon.ts"

setDefaultTimeout(60_000)

const photon: Photon = await loadPhoton()
const LIMITS: Limits = { maxSide: 2000, maxBase64: 5 * 1024 * 1024 }
const base64Length = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64").length

/** A `width`×`height` Photon image of `pixels` (RGBA), freed when the test ends. */
function image(pixels: Uint8Array, width: number, height: number) {
  const made = new photon.PhotonImage(pixels, width, height)
  onTestFinished(() => made.free())
  return made
}

/** A `width`×`height` image of random opaque pixels. */
function noise(width: number, height: number) {
  const pixels = crypto.randomFillSync(new Uint8Array(width * height * 4))
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255
  return image(pixels, width, height)
}

/** The width and height Photon reads from `bytes`. */
function sizeOf(bytes: Uint8Array) {
  const image = photon.PhotonImage.new_from_byteslice(bytes)
  try {
    return { width: image.get_width(), height: image.get_height() }
  } finally {
    image.free()
  }
}

/** A resizer whose threads are the real resizer thread's, each one kept in `threads`; its log lines go to `lines`. */
function resizer(options: Partial<ConstructorParameters<typeof PhotonResizer>[0]> = {}) {
  const threads: Worker[] = []
  const lines: string[] = []
  const made = new PhotonResizer({
    spawn: () => {
      const thread = new Worker(threadEntry("image_resizer"))
      threads.push(thread)
      return thread
    },
    log: (line) => lines.push(line),
    ...options,
  })
  onTestFinished(() => Promise.all(threads.map((thread) => thread.terminate())))
  return { resizer: made, threads, lines }
}

/** Resolves once `thread` has exited. */
const exited = (thread: Worker) => new Promise((resolve) => thread.once("exit", resolve))

test("a 6000×4000 photo over 5 MiB comes back as a JPEG within 2000 px a side and 5 MiB of base64", async () => {
  const jpeg = noise(6000, 4000).get_bytes_jpeg(95)
  expect(base64Length(jpeg)).toBeGreaterThan(LIMITS.maxBase64)
  const { resizer: photonResizer, lines } = resizer()
  const fitted = await photonResizer.fit(jpeg, "image/jpeg", LIMITS)
  if (fitted === "unavailable" || fitted.kind !== "fitted") throw new Error(`not fitted: ${JSON.stringify(fitted)}`)
  expect(fitted.mime).toBe("image/jpeg")
  expect(base64Length(fitted.bytes)).toBeLessThanOrEqual(LIMITS.maxBase64)
  const { width, height } = sizeOf(fitted.bytes)
  expect(Math.max(width, height)).toBeLessThanOrEqual(2000)
  expect(width / height).toBeCloseTo(1.5, 2)
  expect(lines).toEqual([])
})

test("a transparent PNG over 2000 px stays a PNG, shrunk to fit", async () => {
  const png = image(new Uint8Array(3000 * 1000 * 4), 3000, 1000).get_bytes()
  const { resizer: photonResizer } = resizer()
  const fitted = await photonResizer.fit(png, "image/png", LIMITS)
  if (fitted === "unavailable" || fitted.kind !== "fitted") throw new Error(`not fitted: ${JSON.stringify(fitted)}`)
  expect(fitted.mime).toBe("image/png")
  expect(sizeOf(fitted.bytes)).toEqual({ width: 2000, height: 667 })
})

test("an image that fits nowhere within the budget, even shrunk, is too large", async () => {
  const png = noise(400, 400).get_bytes()
  const { resizer: photonResizer } = resizer()
  expect(await photonResizer.fit(png, "image/png", { maxSide: 300, maxBase64: 8 })).toEqual({ kind: "too_large" })
})

test("bytes Photon can't decode are undecodable", async () => {
  const garbage = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)])
  const { resizer: photonResizer } = resizer()
  expect(await photonResizer.fit(garbage, "image/png", LIMITS)).toEqual({ kind: "undecodable" })
})

test("a thread that dies mid-image fails that image as unavailable, and the next image gets a fresh thread", async () => {
  const png = noise(3000, 2000).get_bytes()
  const { resizer: photonResizer, threads, lines } = resizer()
  expect(await photonResizer.fit(noise(10, 10).get_bytes(), "image/png", { ...LIMITS, maxSide: 5 })).toMatchObject({
    kind: "fitted",
  })
  const pending = photonResizer.fit(png, "image/png", LIMITS)
  await new Promise((resolve) => setTimeout(resolve, 20))
  await threads[0]!.terminate()
  expect(await pending).toBe("unavailable")
  expect(lines).toHaveLength(1)
  const fitted = await photonResizer.fit(png, "image/png", LIMITS)
  expect(fitted).toMatchObject({ kind: "fitted", mime: "image/jpeg" })
  expect(threads).toHaveLength(2)
})

test("images sent together are resized one at a time on one thread", async () => {
  const { resizer: photonResizer, threads } = resizer()
  const small = { ...LIMITS, maxSide: 50 }
  const results = await Promise.all([1, 2, 3].map((n) => photonResizer.fit(noise(100 * n, 100).get_bytes(), "image/png", small)))
  expect(results.map((r) => r !== "unavailable" && r.kind === "fitted" && sizeOf(r.bytes))).toEqual([
    { width: 50, height: 50 },
    { width: 50, height: 25 },
    { width: 50, height: 17 },
  ])
  expect(threads).toHaveLength(1)
})

test("an idle thread ends after its idle time, and the next image starts another", async () => {
  const { resizer: photonResizer, threads } = resizer({ idleMs: 50 })
  const small = { ...LIMITS, maxSide: 50 }
  expect(await photonResizer.fit(noise(100, 100).get_bytes(), "image/png", small)).toMatchObject({ kind: "fitted" })
  await exited(threads[0]!)
  expect(await photonResizer.fit(noise(100, 100).get_bytes(), "image/png", small)).toMatchObject({ kind: "fitted" })
  expect(threads).toHaveLength(2)
})

test("when the thread can't start, images are resized on the daemon's thread, with one warning", async () => {
  const { resizer: photonResizer, lines } = resizer({
    spawn: () => new Worker(new URL("file:///nowhere/image_resizer.ts")),
  })
  const small = { ...LIMITS, maxSide: 50 }
  for (const n of [1, 2]) {
    const fitted = await photonResizer.fit(noise(100 * n, 100).get_bytes(), "image/png", small)
    expect(fitted).toMatchObject({ kind: "fitted", mime: "image/png" })
  }
  expect(lines).toHaveLength(1)
})

test("when Photon can't load, every image is unavailable, with one warning", async () => {
  const { resizer: photonResizer, lines } = resizer({
    spawn: () => new Worker(new URL("file:///nowhere/image_resizer.ts")),
    load: () => Promise.reject(new Error("no wasm")),
  })
  const png = noise(100, 100).get_bytes()
  for (const _ of [1, 2, 3]) expect(await photonResizer.fit(png, "image/png", { ...LIMITS, maxSide: 50 })).toBe("unavailable")
  expect(lines.filter((line) => line.includes("Photon"))).toHaveLength(1)
})
