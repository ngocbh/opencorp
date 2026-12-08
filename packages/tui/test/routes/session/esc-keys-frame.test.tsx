// Esc, Ctrl+C and ↑ in a chat, as Claude Code's: while the employee works, Esc and Ctrl+C interrupt them and keep the
// draft, and the person's unread and queued messages stay for the next turn; idle, Esc does nothing on one press and
// Esc Esc clears the draft into the history, and Ctrl+C clears the draft, or on an empty prompt asks to be pressed
// again to leave. ↑ at the top of the prompt takes the person's unread messages back into it, the newest first, and
// with none left it walks the history as before.
import type { Message, Session } from "@opencorp/protocol"
import { expect, test } from "bun:test"
import type { ClipboardContent } from "../../../src/context/clipboard"
import { createFakeOffice, createStub } from "../../fixture/fake-office"
import { bootFrame } from "../../fixture/frame"
import { until } from "../../fixture/until"

const AT = "2026-11-26T10:00:00.000Z"

/** A message of session `sid` from the owner (a user message) or the employee, unread or queued as `waits` says. */
function message(
  sid: string,
  id: string,
  role: "user" | "assistant",
  text: string,
  waits: Pick<Message, "unread" | "queued"> = {},
): Message {
  return {
    id,
    session_id: sid,
    role,
    author: role === "user" ? "ngocbh" : null,
    created_at: AT,
    parts: [{ id: `${id}:0`, type: "text", text }],
    ...waits,
  }
}

/** A 1x1 PNG, as base64. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

/** Boots session 0 in `status`, on the owner's message and the employee's reply so far, with `more` after them, and a
 *  clipboard that holds `clipboard`. */
async function boot(
  status: Session["status"],
  more: (sid: string) => Message[] = () => [],
  clipboard?: ClipboardContent,
) {
  const office = createFakeOffice()
  const s = office.state.sessions[0]
  Object.assign(s, { status })
  office.state.messages[s.id] = [
    message(s.id, "M1", "user", "Plan the trip."),
    message(s.id, "M2", "assistant", "Looking at flights."),
    ...more(s.id),
  ]
  const stub = { ...createStub(office), clipboard: { read: async () => clipboard } }
  const app = await bootFrame(stub, { sessionID: s.id }, { width: 100, height: 30 })
  await app.until((f) => f.includes("Looking at flights.") && f.includes(`@minh · ${status}`))
  const interrupts = () => office.requests.filter((r) => r.path === `/sessions/${s.id}/interrupt`).length
  /** The requests that take one of the session's messages back or move it. */
  const takes = () =>
    office.requests.filter((r) => r.path.startsWith(`/sessions/${s.id}/inbox/`)).map((r) => [r.method, r.path])
  return { office, app, s, interrupts, takes }
}

/** Unread message `id` of session `sid`, "What is in this?", with an image of its own for each of `images` after its
 *  text, as the office numbers a message's file parts. */
function withImages(sid: string, id: string, images: { path: string; missing?: boolean }[]): Message {
  const m = message(sid, id, "user", "What is in this?", { unread: true })
  const files = images.map((image, k) => ({
    id: `${id}:${k + 1}`,
    type: "file" as const,
    mime: "image/png",
    name: image.path.slice("media/".length),
    ...image,
  }))
  return { ...m, parts: [...m.parts, ...files] }
}

/** The image reads, take-backs and sends of session `s` that `office` got, in order. */
const traffic = (office: ReturnType<typeof createFakeOffice>, s: Session) =>
  office.requests
    .filter((r) => /\/(files|inbox|prompt)\b/.test(r.path) && r.path.startsWith(`/sessions/${s.id}/`))
    .map((r) => [r.method, r.path.slice(`/sessions/${s.id}`.length)])

/** How many rows of `f` hold `text`. */
const rowsWith = (f: string, text: string) => f.split("\n").filter((row) => row.includes(text)).length

test("working, with a draft: Esc interrupts the turn and keeps the draft", async () => {
  const { office, app, interrupts } = await boot("busy")
  try {
    await app.until((f) => f.includes("esc to interrupt"))
    await app.input.typeText("half a thought")
    await app.until((f) => f.includes("half a thought"))
    app.input.pressEscape()
    await until(() => interrupts() === 1)
    await Bun.sleep(100)
    await app.setup.renderOnce()
    expect(app.frame()).toContain("half a thought")
    // Typing goes on after it.
    await app.input.typeText(" and more")
    await app.until((f) => f.includes("half a thought and more"))
  } finally {
    await app.stop()
    office.stop()
  }
})

test("working, with unread and queued messages: Esc interrupts, and they stay for the next turn, not taken back", async () => {
  const { office, app, s, interrupts, takes } = await boot("busy", (sid) => [
    message(sid, "M3", "user", "Also mention Rome.", { unread: true }),
    message(sid, "Q1", "user", "Then book the hotel.", { unread: true, queued: true }),
  ])
  try {
    await app.until((f) => f.includes("Also mention Rome.") && f.includes("1 queued · Then book the hotel."))
    app.input.pressEscape()
    await until(() => interrupts() === 1)
    await Bun.sleep(100)
    const f = await app.until(() => true)
    expect(takes()).toEqual([])
    // Both still wait: the steer in the transcript, the queued one in the dock; the prompt stays empty.
    expect(f).toContain("Also mention Rome.")
    expect(f).toContain("1 queued · Then book the hotel.")
    // The next turn reads them.
    office.replyEnded(s.id)
    await app.until((f) => !f.includes("queued ·") && f.includes("Then book the hotel."))
    expect(takes()).toEqual([])
  } finally {
    await app.stop()
    office.stop()
  }
})

test("working, nothing typed: Esc interrupts", async () => {
  const { office, app, interrupts } = await boot("busy")
  try {
    await app.until((f) => f.includes("esc to interrupt"))
    app.input.pressEscape()
    await until(() => interrupts() === 1)
  } finally {
    await app.stop()
    office.stop()
  }
})

test("idle, with a draft: one Esc keeps it and says esc again to clear; Esc Esc clears it into the history", async () => {
  const { office, app, interrupts } = await boot("idle")
  try {
    await app.input.typeText("an idle draft to keep")
    await app.until((f) => f.includes("an idle draft to keep"))
    app.input.pressEscape()
    let f = await app.until((f) => f.includes("esc again to clear"))
    expect(f).toContain("an idle draft to keep")
    // Typing after it starts over: the next Esc only asks again.
    await app.input.typeText("!")
    await app.until((f) => f.includes("an idle draft to keep!") && !f.includes("esc again to clear"))
    app.input.pressEscape()
    await app.until((f) => f.includes("esc again to clear"))
    app.input.pressEscape()
    f = await app.until((f) => !f.includes("an idle draft to keep!"))
    expect(f).not.toContain("esc again to clear")
    expect(interrupts()).toBe(0)
    // ↑ brings it back from the history.
    app.input.pressArrow("up")
    await app.until((f) => f.includes("an idle draft to keep!"))
  } finally {
    await app.stop()
    office.stop()
  }
})

test("idle, with a draft: the hint goes once the second Esc is too late, and the draft stays", async () => {
  const { office, app } = await boot("idle")
  try {
    await app.input.typeText("a slow draft")
    await app.until((f) => f.includes("a slow draft"))
    app.input.pressEscape()
    await app.until((f) => f.includes("esc again to clear"))
    await app.until((f) => !f.includes("esc again to clear"), 3000)
    app.input.pressEscape()
    const f = await app.until((f) => f.includes("esc again to clear"))
    expect(f).toContain("a slow draft")
  } finally {
    await app.stop()
    office.stop()
  }
})

test("idle, the prompt empty: Esc and Esc Esc do nothing", async () => {
  const { office, app, interrupts } = await boot("idle")
  try {
    app.input.pressEscape()
    app.input.pressEscape()
    await Bun.sleep(150)
    const f = await app.until(() => true)
    expect(interrupts()).toBe(0)
    expect(f).not.toContain("esc again to clear")
    expect(f).not.toContain("Press again to leave")
    expect(app.setup.renderer.isDestroyed).toBe(false)
  } finally {
    await app.stop()
    office.stop()
  }
})

test("working, with a draft: Ctrl+C interrupts the turn and keeps the draft", async () => {
  const { office, app, interrupts } = await boot("busy")
  try {
    await app.until((f) => f.includes("esc to interrupt"))
    await app.input.typeText("hold this")
    await app.until((f) => f.includes("hold this"))
    app.input.pressKey("c", { ctrl: true })
    await until(() => interrupts() === 1)
    await Bun.sleep(100)
    await app.setup.renderOnce()
    expect(app.frame()).toContain("hold this")
    expect(app.frame()).not.toContain("Press again to leave")
  } finally {
    await app.stop()
    office.stop()
  }
})

test("working, the prompt empty: Ctrl+C interrupts and never counts toward leaving", async () => {
  const { office, app, s, interrupts } = await boot("busy")
  try {
    await app.until((f) => f.includes("esc to interrupt"))
    app.input.pressKey("c", { ctrl: true })
    await until(() => interrupts() === 1)
    app.input.pressKey("c", { ctrl: true })
    await until(() => interrupts() === 2)
    await Bun.sleep(100)
    await app.setup.renderOnce()
    expect(app.frame()).not.toContain("Press again to leave")
    expect(app.setup.renderer.isDestroyed).toBe(false)
    // Once the employee rests, Ctrl+C asks to be pressed again, and the second leaves.
    office.setStatus(s.id, "idle")
    await app.until((f) => f.includes("@minh · idle"))
    app.input.pressKey("c", { ctrl: true })
    await app.until((f) => f.includes("Press again to leave"))
    app.input.pressKey("c", { ctrl: true })
    await app.until(() => app.setup.renderer.isDestroyed)
    expect(interrupts()).toBe(2)
  } finally {
    await app.stop()
    office.stop()
  }
})

test("idle, with a draft: Ctrl+C clears it into the history, and ↑ brings it back", async () => {
  const { office, app, interrupts } = await boot("idle")
  try {
    await app.input.typeText("short one")
    await app.until((f) => f.includes("short one"))
    app.input.pressKey("c", { ctrl: true })
    await app.until((f) => !f.includes("short one"))
    expect(interrupts()).toBe(0)
    app.input.pressArrow("up")
    await app.until((f) => f.includes("short one"))
  } finally {
    await app.stop()
    office.stop()
  }
})

test("↑ on the empty prompt takes back the newest unread message, then the one before it, ahead of it", async () => {
  const { office, app, s, takes } = await boot("busy", (sid) => [
    message(sid, "M3", "user", "Also mention Rome.", { unread: true }),
    message(sid, "Q1", "user", "Then book the hotel.", { unread: true, queued: true }),
  ])
  try {
    let f = await app.until((f) => f.includes("1 queued · Then book the hotel."))
    expect(f).toContain("Press ↑ to edit unread messages")
    // The newest first: the queued one leaves the dock for the prompt.
    app.input.pressArrow("up")
    f = await app.until((f) => !f.includes("queued ·") && rowsWith(f, "Then book the hotel.") === 1)
    expect(takes()).toEqual([["DELETE", `/sessions/${s.id}/inbox/Q1`]])
    // The next goes ahead of it, on a line of its own, and leaves the transcript.
    app.input.pressArrow("up")
    await until(() => takes().length === 2)
    f = await app.until((f) => {
      const rows = f.split("\n")
      const rome = rows.findIndex((r) => r.includes("Also mention Rome."))
      const hotel = rows.findIndex((r) => r.includes("Then book the hotel."))
      return rome > -1 && hotel === rome + 1 && rowsWith(f, "Also mention Rome.") === 1
    })
    expect(takes()).toEqual([
      ["DELETE", `/sessions/${s.id}/inbox/Q1`],
      ["DELETE", `/sessions/${s.id}/inbox/M3`],
    ])
    expect(f).not.toContain("Press ↑ to edit unread messages")
    // Enter sends what was taken back as one message.
    app.input.pressEnter()
    await until(() => office.requests.some((r) => r.path === `/sessions/${s.id}/prompt`))
    const sent = office.requests.find((r) => r.path === `/sessions/${s.id}/prompt`)!
    expect(sent.body).toEqual({ text: "Also mention Rome.\nThen book the hotel." })
  } finally {
    await app.stop()
    office.stop()
  }
})

test("↑ takes back an unread message with its image, read before it is taken back, and both go out again", async () => {
  const { office, app, s } = await boot("busy", (sid) => [withImages(sid, "M3", [{ path: "media/a.png" }])])
  office.media["media/a.png"] = PNG
  try {
    await app.until((f) => f.includes("Press ↑ to edit unread messages"))
    app.input.pressArrow("up")
    await app.until((f) => f.includes("What is in this? [Image 1]") && rowsWith(f, "What is in this?") === 1)
    expect(app.frame()).not.toContain("no longer stored")
    app.input.pressEnter()
    await until(() => office.requests.some((r) => r.path === `/sessions/${s.id}/prompt`))
    expect(traffic(office, s)).toEqual([
      ["GET", "/messages/M3/files/1"],
      ["DELETE", "/inbox/M3"],
      ["POST", "/prompt"],
    ])
    expect(office.requests.find((r) => r.path === `/sessions/${s.id}/prompt`)!.body).toEqual({
      text: "What is in this? [Image 1]",
      attachments: [{ data: PNG, mime: "image/png", name: "a.png" }],
    })
  } finally {
    await app.stop()
    office.stop()
  }
})

test("↑ takes back a message whose images are no longer stored, leaves them out, and says so", async () => {
  const { office, app, s } = await boot("busy", (sid) => [
    withImages(sid, "M3", [{ path: "media/gone.png", missing: true }, { path: "media/deleted.png" }]),
  ])
  try {
    await app.until((f) => f.includes("Press ↑ to edit unread messages"))
    app.input.pressArrow("up")
    await app.until((f) => f.includes("2 images in this message are no longer stored, so they") && f.includes("can't be restored."))
    await app.until((f) => rowsWith(f, "What is in this?") === 1)
    expect(app.frame()).not.toContain("[Image")
    // The one the office said was missing isn't asked for.
    expect(traffic(office, s)).toEqual([
      ["GET", "/messages/M3/files/2"],
      ["DELETE", "/inbox/M3"],
    ])
  } finally {
    await app.stop()
    office.stop()
  }
})

test("↑ takes back a message one of whose images is gone, says so, and puts back the rest", async () => {
  const { office, app } = await boot("busy", (sid) => [
    withImages(sid, "M3", [{ path: "media/deleted.png" }, { path: "media/a.png" }]),
  ])
  office.media["media/a.png"] = PNG
  try {
    await app.until((f) => f.includes("Press ↑ to edit unread messages"))
    app.input.pressArrow("up")
    const f = await app.until((f) => f.includes("An image in this message is no longer stored, so it") && f.includes("can't be restored."))
    expect(f).toContain("What is in this? [Image 1]")
  } finally {
    await app.stop()
    office.stop()
  }
})

test("↑ takes nothing back when an image can't be read, and says why", async () => {
  const { office, app, s } = await boot("busy", (sid) => [withImages(sid, "M3", [{ path: "media/a.png" }])])
  office.broken.add("GET /sessions/:id/messages/:message/files/:k")
  try {
    await app.until((f) => f.includes("Press ↑ to edit unread messages"))
    app.input.pressArrow("up")
    const f = await app.until((f) => f.includes("Failed to undo pending prompt"))
    expect(traffic(office, s)).toEqual([["GET", "/messages/M3/files/1"]])
    expect(rowsWith(f, "What is in this?")).toBe(1)
    expect(f).toContain("Press ↑ to edit unread messages")
  } finally {
    await app.stop()
    office.stop()
  }
})

test("↑ puts a message's image ahead of the [Image 1] the prompt holds, renumbered, and both go out", async () => {
  const { office, app, s } = await boot("busy", (sid) => [withImages(sid, "M3", [{ path: "media/a.png" }])], {
    data: PNG,
    mime: "image/png",
  })
  office.media["media/a.png"] = PNG
  try {
    await app.until((f) => f.includes("Press ↑ to edit unread messages"))
    app.input.typeText("Look: ")
    app.input.pressKey("v", { ctrl: true })
    await app.until((f) => f.includes("Look: [Image 1]"))
    // The first ↑ goes to the prompt's start; the next takes the message back.
    app.input.pressArrow("up")
    app.input.pressArrow("up")
    await app.until((f) => {
      const rows = f.split("\n")
      const taken = rows.findIndex((r) => r.includes("What is in this? [Image 2]"))
      return taken > -1 && rows[taken + 1]!.includes("Look: [Image 1]")
    })
    app.input.pressEnter()
    await until(() => office.requests.some((r) => r.path === `/sessions/${s.id}/prompt`))
    expect(office.requests.find((r) => r.path === `/sessions/${s.id}/prompt`)!.body).toEqual({
      text: "What is in this? [Image 2]\nLook: [Image 1] ",
      attachments: [
        { data: PNG, mime: "image/png", name: "a.png" },
        { data: PNG, mime: "image/png", name: "clipboard.png" },
      ],
    })
  } finally {
    await app.stop()
    office.stop()
  }
})

test("↑ on a message the run read meanwhile, as a turn a crash cut has it still, takes nothing back and goes on to the one before it", async () => {
  const { office, app, s, takes } = await boot("busy", (sid) => [
    message(sid, "M3", "user", "Also mention Rome.", { unread: true }),
    message(sid, "Q1", "user", "Then book the hotel.", { unread: true, queued: true }),
  ])
  try {
    await app.until((f) => f.includes("1 queued · Then book the hotel."))
    // The run has read it, though the office hasn't said so yet: the withdraw is refused `already_read`.
    office.state.messages[s.id] = office.state.messages[s.id]!.map((m) => (m.id === "Q1" ? { ...m, unread: false } : m))
    app.input.pressArrow("up")
    let f = await app.until((f) => f.includes("Already read"))
    expect(takes()).toEqual([["DELETE", `/sessions/${s.id}/inbox/Q1`]])
    expect(f).not.toContain("Failed")
    // Not in the prompt: it is the run's.
    expect(rowsWith(f, "Then book the hotel.")).toBe(1)
    // The next ↑ takes back the one before it, alone.
    app.input.pressArrow("up")
    await until(() => takes().length === 2)
    f = await app.until((f) => rowsWith(f, "Also mention Rome.") === 1 && !f.includes("Press ↑ to edit unread messages"))
    expect(takes()).toEqual([
      ["DELETE", `/sessions/${s.id}/inbox/Q1`],
      ["DELETE", `/sessions/${s.id}/inbox/M3`],
    ])
    app.input.pressEnter()
    await until(() => office.requests.some((r) => r.path === `/sessions/${s.id}/prompt`))
    const sent = office.requests.find((r) => r.path === `/sessions/${s.id}/prompt`)!
    expect(sent.body).toEqual({ text: "Also mention Rome." })
  } finally {
    await app.stop()
    office.stop()
  }
})

test("↑ takes back only the viewer's own unread messages, and with none it walks the history", async () => {
  const text = "Sent before, recalled after."
  const { office, app, s, takes } = await boot("busy", (sid) => [
    { ...message(sid, "M3", "user", "Someone else's steer.", { unread: true }), author: "lan" },
  ])
  try {
    await app.until((f) => f.includes("Someone else's steer."))
    await app.input.typeText(text)
    app.input.pressEnter()
    await until(() => (office.state.messages[s.id] ?? []).some((m) => JSON.stringify(m.parts).includes(text)))
    // Shown once, in the transcript: the prompt is clear.
    await Bun.sleep(200)
    const f = await app.until((f) => rowsWith(f, text) === 1)
    expect(f).not.toContain("Press ↑ to edit unread messages")
    app.input.pressArrow("up")
    await app.until((f) => rowsWith(f, text) === 2)
    expect(takes()).toEqual([])
  } finally {
    await app.stop()
    office.stop()
  }
})
