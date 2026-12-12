// An image in the prompt: a clipboard image (ctrl+v) or a pasted path to a PNG, JPEG, GIF or WebP becomes an
// `[Image N]` the message carries; a PDF, another kind of image, and one past the most a message takes are refused at
// the paste, each with a toast saying why. A big image goes as it is, for the office to shrink.
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ClipboardContent } from "../src/context/clipboard"
import { Global } from "../src/core/global"
import { createFakeOffice, createStub } from "./fixture/fake-office"
import { bootFrame } from "./fixture/frame"
import { seedHistory } from "./fixture/history"
import { until } from "./fixture/until"

/** A 1x1 PNG, as base64. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

const dir = mkdtempSync(path.join(os.tmpdir(), "opencorp-tui-image-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Writes `bytes` to `name` in the test's folder; returns its path. */
function file(name: string, bytes: Uint8Array | string) {
  const at = path.join(dir, name)
  writeFileSync(at, bytes)
  return at
}

type App = Awaited<ReturnType<typeof bootFrame>>

/** Opens the palette and picks the command titled `title`. */
async function run(app: App, title: string) {
  app.input.pressKey("p", { ctrl: true })
  await app.until((f) => f.includes("Commands"))
  await Bun.sleep(50)
  app.input.typeText(title)
  await app.until((f) => f.split(title).length > 2)
  app.input.pressEnter()
}

/** Boots session 0 with a clipboard that holds what `clipboard()` gives at each read. */
async function boot(clipboard: () => ClipboardContent | undefined = () => undefined) {
  const office = createFakeOffice()
  const s = office.state.sessions[0]
  const app = await bootFrame(
    { ...createStub(office), clipboard: { read: async () => clipboard() } },
    { sessionID: s.id },
    { width: 120, height: 30 },
  )
  await app.until((f) => f.includes("@minh · idle"))
  return { office, s, app }
}

test("ctrl+v on a clipboard image puts [Image 1] in the prompt, and a pasted PNG path [Image 2], each sent by name", async () => {
  const { office, s, app } = await boot(() => ({ data: PNG, mime: "image/png" }))
  try {
    app.input.typeText("What is in these? ")
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("What is in these? [Image 1]"))
    await app.input.pasteBracketedText(file("shot one.png", Buffer.from(PNG, "base64")))
    await app.until((f) => f.includes("[Image 1] [Image 2]"))
    app.input.pressEnter()
    await app.until(() => office.requests.some((r) => r.path === `/sessions/${s.id}/prompt`))
    expect(office.requests.find((r) => r.path === `/sessions/${s.id}/prompt`)!.body).toEqual({
      text: "What is in these? [Image 1] [Image 2] ",
      attachments: [
        { data: PNG, mime: "image/png", name: "clipboard.png" },
        { data: PNG, mime: "image/png", name: "shot one.png" },
      ],
    })
  } finally {
    await app.stop()
    office.stop()
  }
})

test.each([
  ["a PDF", "notes.pdf", "PDF attachments are not supported yet"],
  ["an AVIF image", "photo.avif", "Only PNG, JPEG, GIF and WebP images can be attached"],
])("a pasted path to %s is refused with a toast, and the prompt stays empty", async (_case, name, toast) => {
  const { office, app } = await boot()
  try {
    await app.input.pasteBracketedText(file(name, "not really"))
    const f = await app.until((f) => f.includes(toast))
    expect(f).not.toContain("[Image")
    expect(f).not.toContain(name)
  } finally {
    await app.stop()
    office.stop()
  }
})

test("an image over 5 MiB as base64 goes into the prompt and is sent whole, for the office to shrink", async () => {
  const bytes = Buffer.alloc(6 * 1024 * 1024)
  Buffer.from(PNG, "base64").copy(bytes)
  const data = bytes.toString("base64")
  const { office, s, app } = await boot(() => ({ data, mime: "image/png" }))
  try {
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("[Image 1]"))
    app.input.pressEnter()
    await app.until(() => office.requests.some((r) => r.path === `/sessions/${s.id}/prompt`))
    expect(office.requests.find((r) => r.path === `/sessions/${s.id}/prompt`)!.body).toEqual({
      text: "[Image 1] ",
      attachments: [{ data, mime: "image/png", name: "clipboard.png" }],
    })
  } finally {
    await app.stop()
    office.stop()
  }
})

test("a 21st image is refused at the paste: a message takes at most 20", async () => {
  const { office, app } = await boot(() => ({ data: PNG, mime: "image/png" }))
  try {
    for (let n = 1; n <= 20; n++) {
      app.input.pressKey("v", { ctrl: true })
      await app.until((f) => f.includes(`[Image ${n}]`))
    }
    app.input.pressKey("v", { ctrl: true })
    const f = await app.until((f) => f.includes("A message takes at most 20 images"))
    expect(f).not.toContain("[Image 21]")
  } finally {
    await app.stop()
    office.stop()
  }
})

test("an image the office refuses stays in the prompt, with the toast saying why, and Enter sends it again", async () => {
  const { office, s, app } = await boot(() => ({ data: PNG, mime: "image/png" }))
  const prompts = () => office.requests.filter((r) => r.path === `/sessions/${s.id}/prompt`).map((r) => r.body)
  try {
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("[Image 1]"))
    app.input.pressEnter()
    const f = await app.until((f) => f.includes("Failed to send prompt") && f.includes("can't read images"))
    expect(f).toContain("[Image 1]")
    app.input.pressEnter()
    await app.until(() => prompts().length === 2)
    const sent = { text: "[Image 1] ", attachments: [{ data: PNG, mime: "image/png", name: "clipboard.png" }] }
    expect(prompts()).toEqual([sent, sent])
  } finally {
    await app.stop()
    office.stop()
  }
})

test("a Codex session takes the image: it is sent with the text and shows after it by name, kind and size", async () => {
  const office = createFakeOffice()
  const s = office.newSession({ person: "minh", cwd: "/tmp/proj", harness: "codex" })
  const app = await bootFrame(
    { ...createStub(office), clipboard: { read: async () => ({ data: PNG, mime: "image/png" }) } },
    { sessionID: s.id },
    { width: 120, height: 30 },
  )
  try {
    await app.until((f) => f.includes("@minh · idle"))
    app.input.typeText("Match this ")
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("Match this [Image 1]"))
    app.input.pressEnter()
    await app.until((f) => f.includes("clipboard.png · image/png · 70 B"))
    expect(office.requests.filter((r) => r.path === `/sessions/${s.id}/prompt`).map((r) => r.body)).toEqual([
      { text: "Match this [Image 1] ", attachments: [{ data: PNG, mime: "image/png", name: "clipboard.png" }] },
    ])
    expect(app.frame()).not.toContain("Failed to send prompt")
  } finally {
    await app.stop()
    office.stop()
  }
})

test("ctrl+x Enter queues the images with the text", async () => {
  const office = createFakeOffice()
  const s = office.state.sessions[0]
  s.status = "busy"
  const app = await bootFrame(
    { ...createStub(office), clipboard: { read: async () => ({ data: PNG, mime: "image/png" }) } },
    { sessionID: s.id },
    { width: 120, height: 30 },
  )
  try {
    await app.until((f) => f.includes("@minh · busy"))
    app.input.typeText("And this? ")
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("And this? [Image 1]"))
    app.input.pressKey("x", { ctrl: true })
    await app.setup.renderOnce()
    app.input.pressEnter()
    const f = await app.until((f) => f.includes("Failed to queue prompt"))
    expect(f).toContain("And this? [Image 1]")
    expect(office.requests.filter((r) => r.path === `/sessions/${s.id}/queue`).map((r) => r.body)).toEqual([
      { text: "And this? [Image 1] ", attachments: [{ data: PNG, mime: "image/png", name: "clipboard.png" }] },
    ])
  } finally {
    await app.stop()
    office.stop()
  }
})

test("images over 20 MiB together are refused before anything is sent, and stay in the prompt", async () => {
  // Three of 7 MiB each: 21 MiB together.
  const bytes = Buffer.alloc(7 * 1024 * 1024)
  Buffer.from(PNG, "base64").copy(bytes)
  const data = bytes.toString("base64")
  const { office, app } = await boot(() => ({ data, mime: "image/png" }))
  try {
    for (let n = 1; n <= 3; n++) {
      app.input.pressKey("v", { ctrl: true })
      await app.until((f) => f.includes(`[Image ${n}]`))
    }
    app.input.pressEnter()
    const f = await app.until((f) => f.includes("These images are over 20 MiB together"))
    expect(f).toContain("[Image 3]")
    expect(office.requests.filter((r) => r.method === "POST")).toEqual([])
  } finally {
    await app.stop()
    office.stop()
  }
})

test("a deleted image leaves out of the message, and the next image is numbered past the highest held", async () => {
  const { office, s, app } = await boot(() => ({ data: PNG, mime: "image/png" }))
  try {
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("[Image 1]"))
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("[Image 1] [Image 2]"))
    // Back past the last space and [Image 2]: Backspace takes the space before it, then [Image 1], out.
    for (let i = 0; i < 2; i++) app.input.pressArrow("left")
    app.input.pressBackspace()
    app.input.pressBackspace()
    await app.until((f) => !f.includes("[Image 1]") && f.includes("[Image 2]"))
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("[Image 3]"))
    app.input.pressEnter()
    await app.until(() => office.requests.some((r) => r.path === `/sessions/${s.id}/prompt`))
    const body = office.requests.find((r) => r.path === `/sessions/${s.id}/prompt`)!.body as { attachments: unknown[] }
    expect(body.attachments).toHaveLength(2)
  } finally {
    await app.stop()
    office.stop()
  }
})

test("↑ to a sent message that had an image says history keeps only its text; one with none says nothing", async () => {
  await seedHistory("Look at [Image 1] ", "Plain words")
  const { office, app } = await boot()
  try {
    app.input.pressArrow("up")
    await app.until((f) => f.includes("Plain words"))
    await Bun.sleep(100)
    expect(await app.until(() => true)).not.toContain("History keeps only text")
    app.input.pressArrow("up")
    await app.until((f) => f.includes("Look at [Image 1]") && f.includes("History keeps only text; paste the image again"))
  } finally {
    await app.stop()
    office.stop()
  }
})

test("the stash keeps a prompt's text and drops its images, and says so", async () => {
  const { office, s, app } = await boot(() => ({ data: PNG, mime: "image/png" }))
  const stashed = () => {
    const file = path.join(Global.Path.state, "prompt-stash.jsonl")
    return existsSync(file) ? readFileSync(file, "utf8") : ""
  }
  try {
    app.input.typeText("Look at ")
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("Look at [Image 1]"))
    await run(app, "Stash prompt")
    await app.until((f) => f.includes("Stashed without its images"))
    // The stash writes its file a moment after the toast.
    await until(() => stashed().includes("Look at [Image 1]"))
    expect(stashed()).not.toContain(PNG)
    // Back from the stash, it is text alone.
    await run(app, "Stash pop")
    await app.until((f) => f.includes("Look at [Image 1]"))
    app.input.pressEnter()
    await app.until(() => office.requests.some((r) => r.path === `/sessions/${s.id}/prompt`))
    const sent = office.requests.find((r) => r.path === `/sessions/${s.id}/prompt`)!
    expect(sent.body).toEqual({ text: "Look at [Image 1] " })
  } finally {
    await app.stop()
    office.stop()
  }
})

test("a session's draft keeps its images while another view is open", async () => {
  const { office, s, app } = await boot(() => ({ data: PNG, mime: "image/png" }))
  try {
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("[Image 1]"))
    await run(app, "New session")
    await app.until((f) => !f.includes("[Image 1]") && !f.includes("@minh · idle"))
    await run(app, "Switch session")
    await app.until((f) => f.includes("@minh · /tmp/proj ·"))
    app.input.pressEnter()
    await app.until((f) => f.includes("@minh · idle") && f.includes("[Image 1]"))
    app.input.pressEnter()
    await app.until(() => office.requests.some((r) => r.path === `/sessions/${s.id}/prompt`))
    expect(office.requests.find((r) => r.path === `/sessions/${s.id}/prompt`)!.body).toEqual({
      text: "[Image 1] ",
      attachments: [{ data: PNG, mime: "image/png", name: "clipboard.png" }],
    })
  } finally {
    await app.stop()
    office.stop()
  }
})
