/** The images a prompt carries: strict base64, a kind and a size read from the bytes, the limits of one send, and a
 *  big image shrunk to fit. */
import { expect, test } from "bun:test"
import { MAX_ATTACHMENT_BYTES, MAX_IMAGE_BASE64, MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE } from "@opencorp/protocol"
import {
  checkAttachments,
  type Fitted,
  type ImageMime,
  type Limits,
  type Resizer,
} from "../../../src/runtime/sessions/attachments.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0))
const u16le = (n: number) => [n & 0xff, n >> 8]
const u16be = (n: number) => [n >> 8, n & 0xff]
const u24le = (n: number) => [n & 0xff, (n >> 8) & 0xff, n >> 16]
const u32be = (n: number) => [n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]

/** `head` followed by zeros up to `size` bytes. */
function pad(head: number[], size = head.length + 8): Buffer {
  const out = Buffer.alloc(Math.max(size, head.length))
  out.set(head)
  return out
}

/** The first bytes of a `width`×`height` image of each kind, as its header says. */
const HEADS = {
  png: (w: number, h: number) => [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...u32be(13), ...ascii("IHDR"), ...u32be(w), ...u32be(h), 8, 6, 0, 0, 0,
  ],
  gif87: (w: number, h: number) => [...ascii("GIF87a"), ...u16le(w), ...u16le(h), 0, 0, 0],
  gif89: (w: number, h: number) => [...ascii("GIF89a"), ...u16le(w), ...u16le(h), 0, 0, 0],
  // An APP0 segment, then a DQT, before the baseline frame header.
  jpeg: (w: number, h: number) => [
    0xff, 0xd8, 0xff, 0xe0, ...u16be(16), ...ascii("JFIF"), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xdb, ...u16be(4), 0, 0,
    0xff, 0xc0, ...u16be(11), 8, ...u16be(h), ...u16be(w), 1, 1, 0x11, 0,
  ],
  // A progressive frame header.
  jpegProgressive: (w: number, h: number) => [0xff, 0xd8, 0xff, 0xc2, ...u16be(11), 8, ...u16be(h), ...u16be(w), 1, 1, 0x11, 0],
  webpLossy: (w: number, h: number) => [
    ...ascii("RIFF"), 0x24, 0, 0, 0, ...ascii("WEBPVP8 "), 0x18, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(w), ...u16le(h),
  ],
  webpLossless: (w: number, h: number) => {
    const bits = (w - 1) | ((h - 1) << 14)
    const packed = [bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >>> 24) & 0xff]
    return [...ascii("RIFF"), 0x24, 0, 0, 0, ...ascii("WEBPVP8L"), 0x0a, 0, 0, 0, 0x2f, ...packed]
  },
  webpExtended: (w: number, h: number) => [
    ...ascii("RIFF"), 0x24, 0, 0, 0, ...ascii("WEBPVP8X"), 0x0a, 0, 0, 0, 0x10, 0, 0, 0, ...u24le(w - 1), ...u24le(h - 1),
  ],
}

/** A `width`×`height` PNG of `size` bytes: its header, then zeros. */
const png = (width = 1, height = 1, size?: number) => pad(HEADS.png(width, height), size)

/** An attachment of `data`'s bytes as base64. */
function attach(data: Buffer, name: string | null = null, mime = "image/png") {
  return { data: data.toString("base64"), mime, name }
}

/** A resizer that answers `answer` and keeps what it was asked. */
function fakeResizer(answer: Fitted | "unavailable" | ((bytes: Uint8Array) => Fitted) = { kind: "too_large" }) {
  const asked: { bytes: Uint8Array; mime: ImageMime; limits: Limits }[] = []
  const resizer: Resizer = {
    fit: async (bytes, mime, limits) => {
      asked.push({ bytes, mime, limits })
      return typeof answer === "function" ? answer(bytes) : answer
    },
  }
  return { resizer, asked }
}

/** A resizer that must never be asked. */
const untouched: Resizer = {
  fit: () => {
    throw new Error("the resizer was asked")
  },
}

/** The `HarnessError` `fn` rejects with. */
async function refusal(fn: () => Promise<unknown>): Promise<HarnessError> {
  try {
    await fn()
  } catch (error) {
    if (error instanceof HarnessError) return error
    throw error
  }
  throw new Error("nothing was refused")
}

test("each image kind is read from its bytes, whatever mime its sender names", async () => {
  const sent = [
    attach(png(), "a.png", "image/jpeg"),
    attach(pad(HEADS.jpeg(1, 1)), "b.jpg", "image/png"),
    attach(pad(HEADS.gif87(1, 1)), null, "text/plain"),
    attach(pad(HEADS.gif89(1, 1)), "d.gif"),
    attach(pad(HEADS.webpLossy(1, 1)), "e.webp", "application/octet-stream"),
  ]
  const images = await checkAttachments(sent, untouched)
  expect(images.map((i) => [i.mime, i.name])).toEqual([
    ["image/png", "a.png"],
    ["image/jpeg", "b.jpg"],
    ["image/gif", null],
    ["image/gif", "d.gif"],
    ["image/webp", "e.webp"],
  ])
  expect(Buffer.from(images[1]!.bytes).equals(pad(HEADS.jpeg(1, 1)))).toBe(true)
  expect(await checkAttachments([], untouched)).toEqual([])
})

test("bytes that aren't a PNG, JPEG, GIF or WebP are refused, naming the attachment", async () => {
  const heic = pad([0, 0, 0, 0x18, ...ascii("ftypheic")])
  const riffWave = pad([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WAVE")])
  for (const bad of [heic, riffWave, Buffer.from([0x89, 0x50, 0x4e]), pad(ascii("GIF88a"))]) {
    const error = await refusal(() => checkAttachments([attach(png()), attach(bad, "x.heic")], untouched))
    expect([error.status, error.code]).toEqual([422, "invalid_body"])
    expect(error.message).toContain("attachment 2 (x.heic)")
  }
})

test("an image whose size its header doesn't say is refused, naming the attachment", async () => {
  const unreadable = [
    pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    png(0, 10),
    pad(ascii("GIF89a")).subarray(0, 8),
    pad([0xff, 0xd8, 0xff, 0xda, 0, 2]),
    pad(HEADS.jpeg(10, 10)).subarray(0, 30),
    pad([...ascii("RIFF"), 0x24, 0, 0, 0, ...ascii("WEBPVP8 "), 0x18, 0, 0, 0, 0, 0, 0, 1, 2, 3, 0, 1, 0, 1]),
    pad([...ascii("RIFF"), 0x24, 0, 0, 0, ...ascii("WEBPALPH")]),
  ]
  for (const bad of unreadable) {
    const error = await refusal(() => checkAttachments([attach(png()), attach(bad, "odd.img")], untouched))
    expect([error.status, error.code]).toEqual([422, "invalid_body"])
    expect(error.message).toContain("attachment 2 (odd.img)")
  }
})

test("only canonical padded base64 is read", async () => {
  const good = png(1, 1, 34).toString("base64")
  expect(good.endsWith("A==")).toBe(true)
  const variants = [
    good.replace(/=+$/, ""),
    `${good.slice(0, 8)}\n${good.slice(8)}`,
    ` ${good}`,
    good.replace(/\+/g, "-").replace(/\//g, "_") + "-",
    // The last byte is zero, so its final character is "A"; "B" sets a bit past the data.
    `${good.slice(0, -3)}B==`,
    "!!!!",
    "!".repeat(MAX_IMAGE_BASE64 + 1),
  ]
  for (const data of variants) {
    const error = await refusal(() => checkAttachments([{ data, mime: "image/png", name: "shot.png" }], untouched))
    expect([error.status, error.code]).toEqual([422, "invalid_body"])
    expect(error.message).toContain("attachment 1 (shot.png)")
    expect(error.message).not.toContain(data)
  }
})

test("an image within 2000 px a side and 5 MiB as base64 never reaches the resizer", async () => {
  const most = (MAX_IMAGE_BASE64 / 4) * 3
  const kinds = Object.values(HEADS).map((head) => pad(head(MAX_IMAGE_SIDE, MAX_IMAGE_SIDE)))
  const images = await checkAttachments([...kinds, png(MAX_IMAGE_SIDE, 1, most)].map((data) => attach(data)), untouched)
  expect(images).toHaveLength(kinds.length + 1)
  expect(images.at(-1)!.bytes.length).toBe(most)
})

test("an image over 2000 px on a side, of any kind, is resized to fit 2000 px and 5 MiB, keeping its name", async () => {
  const small = png(2000, 1500, 64)
  for (const head of Object.values(HEADS)) {
    for (const [width, height] of [[MAX_IMAGE_SIDE + 1, 10], [10, MAX_IMAGE_SIDE + 1]] as const) {
      const sent = pad(head(width, height))
      const { resizer, asked } = fakeResizer({ kind: "fitted", bytes: small, mime: "image/png" })
      const [image] = await checkAttachments([attach(sent, "wide.img")], resizer)
      expect(Buffer.from(image!.bytes).equals(small)).toBe(true)
      expect([image!.mime, image!.name]).toEqual(["image/png", "wide.img"])
      expect(asked).toHaveLength(1)
      expect(Buffer.from(asked[0]!.bytes).equals(sent)).toBe(true)
      expect(asked[0]!.limits).toEqual({ maxSide: 2000, maxBase64: 5 * 1024 * 1024 })
    }
  }
})

test("an image over 5 MiB as base64 is resized, and comes back as the smaller image the resizer made", async () => {
  const most = (MAX_IMAGE_BASE64 / 4) * 3
  const jpeg = pad(HEADS.jpeg(1600, 1200), 900_000)
  const { resizer, asked } = fakeResizer({ kind: "fitted", bytes: jpeg, mime: "image/jpeg" })
  const images = await checkAttachments([attach(png(), "a.png"), attach(png(1000, 800, most + 1), "big.png")], resizer)
  expect(images.map((i) => [i.mime, i.name, i.bytes.length])).toEqual([
    ["image/png", "a.png", png().length],
    ["image/jpeg", "big.png", 900_000],
  ])
  expect(asked.map((a) => [a.mime, a.bytes.length])).toEqual([["image/png", most + 1]])
})

test("an image the resizer can't decode is refused as a bad body, naming it", async () => {
  const { resizer } = fakeResizer({ kind: "undecodable" })
  const error = await refusal(() => checkAttachments([attach(png(3000, 3000), "broken.png")], resizer))
  expect([error.status, error.code]).toEqual([422, "invalid_body"])
  expect(error.message).toContain("attachment 1 (broken.png)")
})

test("an image the resizer can't fit at any size is refused as too large, naming it", async () => {
  const { resizer } = fakeResizer({ kind: "too_large" })
  const error = await refusal(() => checkAttachments([attach(png(3000, 3000), "huge.png")], resizer))
  expect([error.status, error.code]).toEqual([422, "too_large"])
  expect(error.message).toContain("attachment 1 (huge.png)")
})

test("with no resizer, an image over 5 MiB as base64 is refused and one over only 2000 px passes as it is", async () => {
  const most = (MAX_IMAGE_BASE64 / 4) * 3
  const { resizer } = fakeResizer("unavailable")
  const error = await refusal(() => checkAttachments([attach(png()), attach(png(100, 100, most + 1), "big.png")], resizer))
  expect([error.status, error.code]).toEqual([422, "too_large"])
  expect(error.message).toContain("attachment 2 (big.png)")
  const wide = png(4000, 3000, 1000)
  const [image] = await checkAttachments([attach(wide, "wide.png")], resizer)
  expect(Buffer.from(image!.bytes).equals(wide)).toBe(true)
  expect(image!.mime).toBe("image/png")
})

test("an image over 50 megapixels is refused before it reaches the resizer; one at 50 is resized", async () => {
  expect(MAX_IMAGE_PIXELS).toBe(10_000 * 5000)
  for (const [width, height] of [[10_000, 5001], [40_000, 40_000], [50_000_001, 1]]) {
    const error = await refusal(() => checkAttachments([attach(png(width, height), "vast.png")], untouched))
    expect([error.status, error.code]).toEqual([422, "too_large"])
    expect(error.message).toContain("attachment 1 (vast.png)")
  }
  const { resizer, asked } = fakeResizer({ kind: "fitted", bytes: png(2000, 1000), mime: "image/png" })
  await checkAttachments([attach(png(10_000, 5000))], resizer)
  expect(asked).toHaveLength(1)
})

test("a send's images are checked before any is resized, so a bad one refuses the send without a resize", async () => {
  const error = await refusal(() => checkAttachments([attach(png(3000, 3000)), attach(Buffer.from("hello"), "x")], untouched))
  expect([error.status, error.code]).toEqual([422, "invalid_body"])
})

test("a send's images may hold 20 MiB together, counted as sent, and not a byte more", async () => {
  const each = (MAX_IMAGE_BASE64 / 4) * 3
  const fill = (last: number) => [...Array(5)].map(() => attach(png(1, 1, each))).concat(attach(pad(HEADS.gif89(1, 1), last)))
  const rest = MAX_ATTACHMENT_BYTES - 5 * each
  expect(await checkAttachments(fill(rest), untouched)).toHaveLength(6)
  const error = await refusal(() => checkAttachments(fill(rest + 1), untouched))
  expect([error.status, error.code]).toEqual([422, "too_large"])
  const { resizer } = fakeResizer({ kind: "fitted", bytes: png(), mime: "image/png" })
  const big = [attach(png(100, 100, MAX_ATTACHMENT_BYTES / 2)), attach(png(100, 100, MAX_ATTACHMENT_BYTES / 2 + 1))]
  expect((await refusal(() => checkAttachments(big, resizer))).code).toBe("too_large")
})

test("an attachment is named by its number alone when its name is missing, and its name shows no control characters", async () => {
  const plain = await refusal(() => checkAttachments([attach(Buffer.from("hello"))], untouched))
  expect(plain.message).toMatch(/^attachment 1 isn't/)
  const odd = await refusal(() =>
    checkAttachments([attach(Buffer.from("hello"), `\u001b[2Jx​.png${"y".repeat(300)}`)], untouched),
  )
  expect(odd.message).toContain("attachment 1 ([2Jx.png")
  expect(odd.message).not.toMatch(/[\u0000-\u001f​]/)
  expect(odd.message.length).toBeLessThan(200)
})
