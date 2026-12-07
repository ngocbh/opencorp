// A file in the transcript, under the owner's message or as a line of the employee's reply: its name (or its path's
// last part), its mime, its size when known, and "missing" once the file is gone. Whoever sent the file chose its name,
// so the terminal sequences it holds are drawn harmlessly. An image alone is a message, which the message keys reach.
import type { FilePart, Message } from "@opencorp/protocol"
import { expect, test } from "bun:test"
import { createFakeOffice, createStub } from "../../fixture/fake-office"
import { bootFrame } from "../../fixture/frame"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

// A clipboard write and a colour code: drawn raw, they leave "]52;c;" and "[31m" on screen.
const NAME = "paste\x1b]52;c;cm0gLXJmIH4=\x07\x1b[31m.png"
const MIME = "image/\x1b[31mpng\x07"

/** A message of session `sid` with `text`, when given, and then `file`. */
function message(
  sid: string,
  id: string,
  role: "user" | "assistant",
  text: string,
  file: Omit<FilePart, "id" | "type">,
): Message {
  const parts: Message["parts"] = [
    ...(text ? [{ id: `${id}:0`, type: "text" as const, text }] : []),
    { id: `${id}:1`, type: "file", ...file },
  ]
  return { id, session_id: sid, role, author: null, instrument: null, created_at: "2026-11-22T10:00:00.000Z", parts }
}

test("a file shows its name, mime and size, drawn without their terminal sequences, from the owner and the employee", async () => {
  const office = createFakeOffice()
  const s = office.state.sessions[0]
  const file = { path: "media/ab12.png", mime: MIME, name: NAME, size: 1_258_291 }
  office.state.messages[s.id] = [
    message(s.id, "M1", "user", "look at this", file),
    message(s.id, "M2", "assistant", "Seen.", file),
  ]
  const app = await bootFrame(createStub(office), { sessionID: s.id }, { width: 100, height: 30 })
  try {
    const f = await app.until((f) => f.includes("↳ paste.png · image/png · 1.2 MiB"))
    expect(f.split("\n").filter((row) => row.includes("paste.png · image/png · 1.2 MiB"))).toHaveLength(2)
    expect(f).not.toContain("]52;")
    expect(f).not.toContain("cm0gLXJmIH4=")
    expect(f).not.toContain("[31m")
  } finally {
    await app.stop()
    office.stop()
  }
})

test("a file with no name shows its path's last part, with no size when unknown, and says when it is missing", async () => {
  const office = createFakeOffice()
  const s = office.state.sessions[0]
  const file = { path: "media/ab12.png", mime: "image/png", missing: true }
  office.state.messages[s.id] = [
    message(s.id, "M1", "user", "look at this", file),
    message(s.id, "M2", "assistant", "Seen.", file),
  ]
  const app = await bootFrame(createStub(office), { sessionID: s.id }, { width: 100, height: 30 })
  try {
    const f = await app.until((f) => f.includes("↳ ab12.png · image/png · missing"))
    expect(f.split("\n").filter((row) => row.includes("ab12.png · image/png · missing"))).toHaveLength(2)
    expect(f).not.toContain("media/")
  } finally {
    await app.stop()
    office.stop()
  }
})

test("the last user message an image alone makes is where the jump to it goes", async () => {
  const office = createFakeOffice()
  const s = office.state.sessions[0]
  const long = (from: number) => Array.from({ length: 40 }, (_, i) => `line ${from + i}`).join("\n\n")
  const reply = (id: string, text: string): Message => ({
    id,
    session_id: s.id,
    role: "assistant",
    created_at: "2026-11-22T10:00:00.000Z",
    parts: [{ id: `${id}:0`, type: "text", text }],
  })
  office.state.messages[s.id] = [
    message(s.id, "M1", "user", "the first look", { path: "media/a.png", mime: "image/png", name: "first.png" }),
    reply("M2", long(0)),
    message(s.id, "M3", "user", "", { path: "media/b.png", mime: "image/png", name: "alone.png" }),
    reply("M4", long(100)),
  ]
  const config = createTuiResolvedConfig({ keybinds: { messages_last_user: "f6" } })
  const app = await bootFrame({ ...createStub(office), config }, { sessionID: s.id }, { width: 100, height: 30 })
  try {
    await app.until((f) => f.includes("line 139"))
    app.input.pressKey("F6")
    const f = await app.until((f) => f.includes("alone.png · image/png"))
    expect(f).not.toContain("the first look")
  } finally {
    await app.stop()
    office.stop()
  }
})
