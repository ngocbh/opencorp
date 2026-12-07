// A file in the transcript, under the owner's message or as a line of the employee's reply: its path and its mime.
// Whoever pasted the file chose its name, so the terminal sequences it holds are drawn harmlessly.
import type { Message } from "@opencorp/protocol"
import { expect, test } from "bun:test"
import { createFakeOffice, createStub } from "../../fixture/fake-office"
import { bootFrame } from "../../fixture/frame"

// A clipboard write and a colour code: drawn raw, they leave "]52;c;" and "[31m" on screen.
const PATH = "shots/paste\x1b]52;c;cm0gLXJmIH4=\x07\x1b[31m.png"
const MIME = "image/\x1b[31mpng\x07"

/** A message of session `sid` with `text` and then a file. */
function message(sid: string, id: string, role: "user" | "assistant", text: string): Message {
  const parts: Message["parts"] = [
    { id: `${id}:0`, type: "text", text },
    { id: `${id}:1`, type: "file", path: PATH, mime: MIME },
  ]
  return { id, session_id: sid, role, author: null, instrument: null, created_at: "2026-11-22T10:00:00.000Z", parts }
}

test("a file's path and mime are drawn without their terminal sequences, from the owner and the employee", async () => {
  const office = createFakeOffice()
  const s = office.state.sessions[0]
  office.state.messages[s.id] = [message(s.id, "M1", "user", "look at this"), message(s.id, "M2", "assistant", "Seen.")]
  const app = await bootFrame(createStub(office), { sessionID: s.id }, { width: 100, height: 30 })
  try {
    const f = await app.until((f) => f.includes("↳ shots/paste.png (image/png)"))
    expect(f.split("\n").filter((row) => row.includes("shots/paste.png (image/png)"))).toHaveLength(2)
    expect(f).not.toContain("]52;")
    expect(f).not.toContain("cm0gLXJmIH4=")
    expect(f).not.toContain("[31m")
  } finally {
    await app.stop()
    office.stop()
  }
})
