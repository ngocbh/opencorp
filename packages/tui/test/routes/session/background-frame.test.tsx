// ctrl+x ctrl+k in an employee's chat, as Claude Code's: the first press says what runs in the background and cancels
// nothing; a second within 3 seconds cancels it. Esc stops only the turn.
import { expect, test } from "bun:test"
import { createFakeOffice, createStub, type FakeOffice } from "../../fixture/fake-office"
import { bootFrame } from "../../fixture/frame"

type App = Awaited<ReturnType<typeof bootFrame>>

/** Boots the fake office's first chat, with `calls` open in the background. */
async function boot(calls: { handle: string; label: string }[]) {
  const office = createFakeOffice()
  const s = office.state.sessions[0]!
  if (calls.length > 0) office.background.set(s.id, calls)
  const app = await bootFrame(createStub(office), { sessionID: s.id })
  await app.until((f) => f.includes("@minh auto ·"))
  return { office, s, app }
}

/** Presses ctrl+x, then ctrl+k. */
async function press(app: App) {
  app.input.pressKey("x", { ctrl: true })
  await app.setup.renderOnce()
  app.input.pressKey("k", { ctrl: true })
}

/** The frame with each line's border and padding gone, so a wrapped toast reads whole. */
const flat = (f: string) => f.replace(/\s*┃\s*/g, " ").replace(/\s+/g, " ")

/** The requests that read or cancel session `id`'s background calls, in order. */
const asked = (office: FakeOffice, id: string) =>
  office.requests
    .filter((r) => r.path.startsWith(`/sessions/${id}/background`))
    .map((r) => `${r.method} ${r.path.slice(`/sessions/${id}`.length)}`)

const CALLS = [
  { handle: "R1:bg:1", label: "shell 1 cmd 1" },
  { handle: "R1:bg:2", label: "codex 1 turn 1" },
]

test("ctrl+x ctrl+k once says what a second press would cancel, and cancels nothing; a second within 3 s cancels it", async () => {
  const { office, s, app } = await boot(CALLS)
  try {
    await press(app)
    const hint = await app.until((f) => flat(f).includes("codex 1 turn 1)"))
    expect(flat(hint)).toContain(
      "Press ctrl+x ctrl+k again to cancel @minh's 2 background calls (shell 1 cmd 1, codex 1 turn 1)",
    )
    expect(asked(office, s.id)).toEqual(["GET /background"])
    expect(office.background.get(s.id)).toEqual(CALLS)
    await press(app)
    await app.until((f) => flat(f).includes("Cancelled 2 background calls"))
    expect(asked(office, s.id)).toEqual(["GET /background", "POST /background/cancel"])
    expect(office.background.get(s.id)).toBeUndefined()
    // Esc's interrupt was never asked for: the turn is another key's.
    expect(office.requests.some((r) => r.path.endsWith("/interrupt"))).toBe(false)
  } finally {
    await app.stop()
    office.stop()
  }
})

test("the second press cancels only the calls the first listed: one started between the presses runs on", async () => {
  const { office, s, app } = await boot(CALLS)
  try {
    await press(app)
    await app.until((f) => flat(f).includes("codex 1 turn 1)"))
    // Between the presses the shell's command ends and a new one starts.
    const later = { handle: "R1:bg:3", label: "shell 1 cmd 2" }
    office.background.set(s.id, [CALLS[1]!, later])
    await press(app)
    await app.until((f) => flat(f).includes("Cancelled 1 background call"))
    const cancel = office.requests.filter((r) => r.path === `/sessions/${s.id}/background/cancel`)
    expect(cancel.map((r) => r.body)).toEqual([{ handles: ["R1:bg:1", "R1:bg:2"] }])
    expect(office.background.get(s.id)).toEqual([later])
  } finally {
    await app.stop()
    office.stop()
  }
})

test("a second press more than 3 s after the first is a first press again, and cancels nothing", async () => {
  const { office, s, app } = await boot(CALLS.slice(0, 1))
  try {
    await press(app)
    await app.until((f) => flat(f).includes("again to cancel @minh's background call (shell 1 cmd 1)"))
    await Bun.sleep(3200)
    await press(app)
    await app.until(() => asked(office, s.id).length === 2)
    await app.until((f) => flat(f).includes("again to cancel @minh's background call (shell 1 cmd 1)"))
    expect(asked(office, s.id)).toEqual(["GET /background", "GET /background"])
    expect(office.background.get(s.id)).toEqual(CALLS.slice(0, 1))
  } finally {
    await app.stop()
    office.stop()
  }
})

test("with nothing in the background, ctrl+x ctrl+k says so, and a second press cancels nothing", async () => {
  const { office, s, app } = await boot([])
  try {
    await press(app)
    await app.until((f) => flat(f).includes("@minh has no background calls running"))
    await press(app)
    await app.until(() => asked(office, s.id).length === 2)
    expect(asked(office, s.id)).toEqual(["GET /background", "GET /background"])
  } finally {
    await app.stop()
    office.stop()
  }
})

test("the palette lists the cancel with its key, and running it is a first press", async () => {
  const { office, s, app } = await boot(CALLS)
  try {
    app.input.pressKey("p", { ctrl: true })
    await app.until((f) => f.includes("Commands"))
    // The search box takes focus a moment after it renders.
    await Bun.sleep(50)
    app.input.typeText("background")
    const listed = await app.until((f) => f.includes("Cancel background calls"))
    expect(listed.split("\n").find((line) => line.includes("Cancel background calls"))).toContain("ctrl+x ctrl+k")
    app.input.pressEnter()
    await app.until((f) => flat(f).includes("again to cancel @minh's 2 background calls"))
    expect(asked(office, s.id)).toEqual(["GET /background"])
  } finally {
    await app.stop()
    office.stop()
  }
})
