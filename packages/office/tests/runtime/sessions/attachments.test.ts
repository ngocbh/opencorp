/** The images a prompt carries: strict base64, a kind read from the bytes, and the limits of one send. */
import { expect, test } from "bun:test"
import { MAX_ATTACHMENT_BYTES, MAX_IMAGE_BASE64 } from "@opencorp/protocol"
import { checkAttachments } from "../../../src/runtime/sessions/attachments.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG = [0xff, 0xd8, 0xff, 0xe0]
const GIF87 = [..."GIF87a"].map((c) => c.charCodeAt(0))
const GIF89 = [..."GIF89a"].map((c) => c.charCodeAt(0))
const WEBP = [..."RIFF"].map((c) => c.charCodeAt(0)).concat([0x24, 0, 0, 0], [..."WEBP"].map((c) => c.charCodeAt(0)))

/** `head` followed by zeros up to `size` bytes. */
function bytes(head: number[], size = head.length + 8): Buffer {
  const out = Buffer.alloc(size)
  out.set(head)
  return out
}

/** An attachment of `data`'s bytes as base64. */
function attach(data: Buffer, name: string | null = null, mime = "image/png") {
  return { data: data.toString("base64"), mime, name }
}

/** The `HarnessError` `fn` throws. */
function refusal(fn: () => unknown): HarnessError {
  try {
    fn()
  } catch (error) {
    if (error instanceof HarnessError) return error
    throw error
  }
  throw new Error("nothing was refused")
}

test("each image kind is read from its bytes, whatever mime its sender names", () => {
  const sent = [
    attach(bytes(PNG), "a.png", "image/jpeg"),
    attach(bytes(JPEG), "b.jpg", "image/png"),
    attach(bytes(GIF87), null, "text/plain"),
    attach(bytes(GIF89), "d.gif"),
    attach(bytes(WEBP), "e.webp", "application/octet-stream"),
  ]
  const images = checkAttachments(sent)
  expect(images.map((i) => [i.mime, i.name])).toEqual([
    ["image/png", "a.png"],
    ["image/jpeg", "b.jpg"],
    ["image/gif", null],
    ["image/gif", "d.gif"],
    ["image/webp", "e.webp"],
  ])
  expect(Buffer.from(images[1]!.bytes).equals(bytes(JPEG))).toBe(true)
  expect(checkAttachments([])).toEqual([])
})

test("bytes that aren't a PNG, JPEG, GIF or WebP are refused, naming the attachment", () => {
  const heic = bytes([0, 0, 0, 0x18, ..."ftypheic"].map((c) => (typeof c === "string" ? c.charCodeAt(0) : c)))
  const riffWave = bytes([..."RIFF"].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0], [..."WAVE"].map((c) => c.charCodeAt(0))))
  for (const bad of [heic, riffWave, Buffer.from([0x89, 0x50, 0x4e]), bytes([..."GIF88a"].map((c) => c.charCodeAt(0)))]) {
    const error = refusal(() => checkAttachments([attach(bytes(PNG)), attach(bad, "x.heic")]))
    expect([error.status, error.code]).toEqual([422, "invalid_body"])
    expect(error.message).toContain("attachment 2 (x.heic)")
  }
})

test("only canonical padded base64 is read", () => {
  const good = bytes(PNG, 10).toString("base64")
  expect(good.endsWith("A==")).toBe(true)
  const variants = [
    good.replace(/=+$/, ""),
    `${good.slice(0, 8)}\n${good.slice(8)}`,
    ` ${good}`,
    good.replace(/\+/g, "-").replace(/\//g, "_") + "-",
    // The last byte is zero, so its final character is "A"; "B" sets a bit past the data.
    `${good.slice(0, -3)}B==`,
    "!!!!",
  ]
  for (const data of variants) {
    const error = refusal(() => checkAttachments([{ data, mime: "image/png", name: "shot.png" }]))
    expect([error.status, error.code]).toEqual([422, "invalid_body"])
    expect(error.message).toContain("attachment 1 (shot.png)")
    expect(error.message).not.toContain(data)
  }
})

test("an image over 5 MiB as base64 is refused before it is decoded; one at 5 MiB is read", () => {
  const most = (MAX_IMAGE_BASE64 / 4) * 3
  expect(checkAttachments([attach(bytes(PNG, most))])).toHaveLength(1)
  const error = refusal(() => checkAttachments([attach(bytes(PNG)), attach(bytes(PNG, most + 1), "big.png")]))
  expect([error.status, error.code]).toEqual([422, "too_large"])
  expect(error.message).toContain("attachment 2 (big.png)")
  // Over the limit even when it isn't base64 at all.
  const junk = refusal(() => checkAttachments([{ data: "!".repeat(MAX_IMAGE_BASE64 + 1), mime: "image/png", name: null }]))
  expect([junk.status, junk.code]).toEqual([422, "too_large"])
})

test("a send's images may hold 20 MiB together and not a byte more", () => {
  const each = (MAX_IMAGE_BASE64 / 4) * 3
  const fill = (last: number) => [...Array(5)].map(() => attach(bytes(PNG, each))).concat(attach(bytes(GIF89, last)))
  const rest = MAX_ATTACHMENT_BYTES - 5 * each
  expect(checkAttachments(fill(rest))).toHaveLength(6)
  const error = refusal(() => checkAttachments(fill(rest + 1)))
  expect([error.status, error.code]).toEqual([422, "too_large"])
})

test("an attachment is named by its number alone when its name is missing, and its name shows no control characters", () => {
  const plain = refusal(() => checkAttachments([attach(Buffer.from("hello"))]))
  expect(plain.message).toMatch(/^attachment 1 isn't/)
  const odd = refusal(() => checkAttachments([attach(Buffer.from("hello"), `\u001b[2Jx​.png${"y".repeat(300)}`)]))
  expect(odd.message).toContain("attachment 1 ([2Jx.png")
  expect(odd.message).not.toMatch(/[\u0000-\u001f​]/)
  expect(odd.message.length).toBeLessThan(200)
})
