// A chat's people, its opener and the CEO, alone press Esc on it and end it. Anyone else's Esc is refused: the view
// thaws, so the reply goes on showing, and the TUI says whose chat it is. Someone else's Esc, and who ended the chat,
// show where the viewer sees them.
import type { Message } from "@opencorp/protocol"
import { newToken, tokenSha256 } from "@opencorp/client/node"
import { expect, test } from "bun:test"
import { createFakeOffice, createStub, type FakeOffice } from "../../fixture/fake-office"
import { bootFrame } from "../../fixture/frame"
import { until } from "../../fixture/until"

const AT = "2026-12-02T10:00:00.000Z"

/** A message of session `sid` from ngocbh (a user message) or the employee. */
function message(sid: string, id: string, role: "user" | "assistant", text: string): Message {
  return {
    id,
    session_id: sid,
    role,
    author: role === "user" ? "ngocbh" : null,
    created_at: AT,
    parts: [{ id: `${id}:0`, type: "text", text }],
  }
}

/** Ava, a person of the company with this device's token. */
function ava(fake: FakeOffice): string {
  const token = newToken()
  fake.state.people.push({
    handle: "ava",
    name: "Ava",
    kind: "human",
    title: "Designer",
    manager: "ngocbh",
    devices: [{ name: "pc", token_sha256: tokenSha256(token) }],
  })
  return token
}

/** Boots minh's chat, opened by the CEO and replying, as `viewer` with `token` (the CEO when none). */
async function boot(fake: FakeOffice, viewer?: { person: string; token: string }) {
  const s = fake.state.sessions[0]!
  Object.assign(s, { status: "busy", opened_by: "ngocbh" })
  fake.state.messages[s.id] = [message(s.id, "M1", "user", "Plan the trip."), message(s.id, "M2", "assistant", "Looking at flights.")]
  const app = await bootFrame({ ...createStub(fake), ...viewer }, { sessionID: s.id }, { width: 100, height: 30 })
  await app.until((f) => f.includes("Looking at flights.") && f.includes("@minh · busy"))
  return { s, app }
}

test("Esc by someone who isn't one of the chat's people is refused: the TUI says whose chat it is, and the reply goes on showing", async () => {
  const fake = createFakeOffice()
  const token = ava(fake)
  const { s, app } = await boot(fake, { person: "ava", token })
  try {
    await app.until((f) => f.includes("esc to interrupt"))
    app.input.pressEscape()
    const f = await app.until((f) => f.includes("Not your chat"))
    expect(f).toContain("only @ngocbh may press Esc on this chat")
    expect(fake.requests.filter((r) => r.path === `/sessions/${s.id}/interrupt`)).toHaveLength(1)
    expect(fake.state.sessions[0]!.interrupted_by ?? null).toBeNull()
    // The view isn't frozen: the reply's next words show.
    const more = { ...message(s.id, "M2", "assistant", "Looking at flights. Found two."), created_at: AT }
    fake.live({ type: "message.updated", session_id: s.id, data: more })
    await app.until((f) => f.includes("Found two."))
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("someone else's Esc on the chat says who pressed it; the viewer's own says nothing", async () => {
  const fake = createFakeOffice()
  const { s, app } = await boot(fake)
  try {
    await app.until((f) => f.includes("esc to interrupt"))
    fake.updateSession(s.id, { interrupted_by: "lan", interrupted_at: "2026-12-02T10:01:00.000Z" })
    await app.until((f) => f.includes("@lan pressed Esc: the reply stopped"))
    // The CEO's own Esc is no news to the CEO.
    app.input.pressEscape()
    await until(() => (fake.state.sessions[0]!.interrupted_by ?? null) === "ngocbh")
    await Bun.sleep(100)
    await app.setup.renderOnce()
    expect(app.frame()).not.toContain("@ngocbh pressed Esc")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a chat someone ended says who did", async () => {
  const fake = createFakeOffice()
  const { s, app } = await boot(fake)
  try {
    fake.updateSession(s.id, { status: "ended", ended_by: "lan" })
    await app.until((f) => f.includes("This chat was ended by @lan."))
  } finally {
    await app.stop()
    fake.stop()
  }
})
