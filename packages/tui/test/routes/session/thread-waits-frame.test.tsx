// What a chat's SOP threads wait on, in the chat: a card for each of their questions to the viewer, over a prompt that
// still takes messages, each naming its thread; a line for one waiting on someone else, for a thread at its cost cap or
// paused, and for a card the open pane shows. A thread's Codex session's cards show in the chat and in the thread's pane.
import type { Question, Session } from "@opencorp/protocol"
import { expect, setDefaultTimeout, test } from "bun:test"
import { createFakeOffice, createStub, type FakeOffice } from "../../fixture/fake-office"
import { bootFrame } from "../../fixture/frame"
import { until } from "../../fixture/until"

type App = Awaited<ReturnType<typeof bootFrame>>

// A test here waits on several frames in turn, each up to 3 s.
setDefaultTimeout(30_000)

const AT = "2026-12-01T10:00:00.000Z"

/** minh's chat, at its first run. */
function office() {
  const fake = createFakeOffice()
  const chat = fake.state.sessions[0]!
  chat.run_ids = ["RCHAT"]
  chat.opened_by = "ngocbh"
  return { fake, chat }
}

let minute = 0
/** An SOP thread started from `chat`, named `name`, whose person is the CEO, waiting unless `fields` say. */
function thread(fake: FakeOffice, chat: Session, name: string, fields: Partial<Session> = {}) {
  const at = `2026-12-01T10:${String(++minute % 60).padStart(2, "0")}:00.000Z`
  return fake.newSession({
    person: "minh",
    cwd: chat.cwd,
    kind: "sop",
    name,
    sop: { name: name.split(" ")[0]!, inputs: {} },
    started_from: { session_id: chat.id, run_id: "RCHAT", node_id: null, trusted: true },
    opened_by: "ngocbh",
    status: "waiting",
    waiting_on: ["ngocbh"],
    created_at: at,
    updated_at: at,
    ...fields,
  })
}

/** An approval card on `session` for `make db`. */
const approval = (fake: FakeOffice, session: Session, fields: Partial<Question> = {}) =>
  fake.addApproval(
    session.id,
    { kind: "command", tool: "shell", action: "make db", why: "", reason: "Ask mode", rules: [] },
    fields,
  )

/** A Codex session that thread `t` drives, its listing named `codex 1`, with an open card. */
function codexCard(fake: FakeOffice, t: Session) {
  const child = fake.newSession({
    person: "minh",
    cwd: t.cwd,
    harness: "codex",
    kind: "instrument",
    instrument_of: t.id,
    opened_by: "ngocbh",
    status: "waiting",
  })
  fake.addInstrument(t.id, {
    id: child.id,
    session_id: t.id,
    kind: "codex",
    name: "codex 1",
    driver: "minh",
    profile: "harness",
    interactive: false,
    status: "waiting",
    created_at: AT,
    updated_at: AT,
  })
  return fake.addQuestion({
    session_id: child.id,
    source: "harness",
    node_id: "1",
    run_id: "turn_1",
    title: "Codex wants to run a command",
    question: "$ touch a",
    options: ["Approve", "Deny"],
  })
}

async function boot(fake: FakeOffice, sid: string, size = { width: 120, height: 40 }) {
  const app = await bootFrame(createStub(fake), { sessionID: sid }, size)
  await app.until((f) => f.includes("@minh auto ·"))
  return app
}

/** The right pane's rows, and the chat's beside it: the whole frame while no pane shows. */
function sides(f: string) {
  const rows = f.split("\n")
  const top = rows.find((r) => r.includes("┌"))
  if (!top) return { chat: f, pane: "" }
  const x = top.indexOf("┌")
  return { chat: rows.map((r) => r.slice(0, x)).join("\n"), pane: rows.map((r) => r.slice(x)).join("\n") }
}

/** The row of `f` holding `text`, its blanks at both ends cut. */
const row = (f: string, text: string) => f.split("\n").find((r) => r.includes(text))?.trim() ?? ""

/** Clicks the last `text` on screen: a thread's name in the bar, under any card that names it. */
async function clickLast(app: App, text: string) {
  const rows = app.frame().split("\n")
  const y = rows.findLastIndex((r) => r.includes(text))
  if (y < 0) throw new Error(`no ${text} on screen:\n${app.frame()}`)
  await app.setup.mockMouse.click(rows[y]!.indexOf(text), y)
}

async function leader(app: App, key: "up" | "down" | "left" | "right") {
  app.input.pressKey("x", { ctrl: true })
  await app.setup.renderOnce()
  app.input.pressArrow(key)
}

/** What was posted to `path`. */
const posted = (fake: FakeOffice, path: string) =>
  fake.requests.filter((r) => r.method === "POST" && r.path === path).map((r) => r.body)

const CHOICES = "enter confirm"

test("a thread's approval card shows in its chat, names the thread, and is answered there", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "drive r1")
  const app = await boot(fake, chat.id)
  try {
    const card = approval(fake, t)
    const f = await app.until((f) => f.includes("$ make db") && f.includes(CHOICES))
    expect(row(f, "wants to run a command")).toContain("drive r1 · @minh wants to run a command")
    // The prompt stays under it.
    expect(f).toContain("@minh auto ·")
    // Its Esc stops nothing, as in the thread's pane.
    expect(f).not.toContain("esc stop")
    app.input.pressKey("1")
    app.input.pressEnter()
    await until(() => posted(fake, `/questions/${card.id}/answer`).length === 1)
    expect(posted(fake, `/questions/${card.id}/answer`)).toEqual([{ answer: "Yes", answer_kind: "option" }])
    await app.until((f) => !f.includes("make db"))
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a thread's question is typed an answer in its chat, with no chat about it", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "ask r1")
  const q = fake.addQuestion({ session_id: t.id, question: "Which database?" })
  const app = await boot(fake, chat.id)
  try {
    const f = await app.until((f) => f.includes("Which database?") && f.includes("enter submit"))
    expect(f).toContain("ask r1 · @minh asks")
    expect(f).not.toContain("Chat about this")
    expect(f).not.toContain("esc stop")
    await app.input.typeText("Postgres")
    app.input.pressEnter()
    await until(() => posted(fake, `/questions/${q.id}/answer`).length === 1)
    expect(posted(fake, `/questions/${q.id}/answer`)).toEqual([{ answer: "Postgres", answer_kind: "text" }])
    expect(posted(fake, `/sessions/${chat.id}/prompt`)).toEqual([])
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a thread's card that opens over a draft takes none of its keys: the message goes to the chat, and ctrl+t moves the keys", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "drive r1")
  const app = await boot(fake, chat.id)
  try {
    await app.input.typeText("pick ")
    await app.until((f) => f.includes("pick"))
    const card = approval(fake, t)
    const f = await app.until((f) => f.includes("ctrl+t to answer"))
    expect(row(f, "ctrl+t to answer")).toBe("drive r1 · @minh wants to run a command · ctrl+t to answer")
    await app.input.typeText("1")
    await app.until((f) => f.includes("pick 1"))
    app.input.pressEnter()
    await until(() => posted(fake, `/sessions/${chat.id}/prompt`).length === 1)
    expect(posted(fake, `/sessions/${chat.id}/prompt`)[0]).toMatchObject({ text: "pick 1" })
    expect(posted(fake, `/questions/${card.id}/answer`)).toEqual([])
    app.input.pressKey("t", { ctrl: true })
    await app.until((f) => f.includes("$ make db") && f.includes(CHOICES))
    app.input.pressKey("t", { ctrl: true })
    await app.until((f) => !f.includes("$ make db") && f.includes("ctrl+t to answer"))
    expect(posted(fake, `/questions/${card.id}/answer`)).toEqual([])
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a thread's question to someone else is a line naming the thread", async () => {
  const { fake, chat } = office()
  fake.state.people.push({ handle: "kai", name: "Kai", kind: "agent", title: "DBA", manager: "ngocbh" })
  const t = thread(fake, chat, "ask r1", { waiting_on: ["kai"] })
  fake.addQuestion({ session_id: t.id, question: "Which database?", addressee: "kai" })
  const app = await boot(fake, chat.id)
  try {
    const f = await app.until((f) => f.includes("waiting on @kai"))
    expect(row(f, "waiting on @kai")).toStartWith("ask r1 · @minh asks: Which database? · waiting on @kai")
    expect(f).not.toContain("enter submit")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a thread at its cost cap and a paused one each have a line, gone once they go on", async () => {
  const { fake, chat } = office()
  const capped = thread(fake, chat, "capped r1", { capped: true })
  const paused = thread(fake, chat, "paused r2", { model_note: "Connection 'office' changed." })
  thread(fake, chat, "busy r3", { status: "busy" })
  const app = await boot(fake, chat.id)
  try {
    const f = await app.until((f) => f.includes("cost cap reached") && f.includes("Connection 'office' changed."))
    expect(row(f, "cost cap reached")).toBe("capped r1 · cost cap reached, waiting on you")
    expect(row(f, "Connection 'office'")).toBe("paused r2 · Connection 'office' changed.")
    expect(f).not.toContain("busy r3 ·")
    fake.updateSession(capped.id, { capped: false, status: "busy" })
    fake.updateSession(paused.id, { status: "busy" })
    await app.until((f) => !f.includes("cost cap reached") && !f.includes("Connection 'office'"))
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("with the thread's pane open its card is there, and a line in the chat", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "drive r1")
  const card = approval(fake, t)
  const app = await boot(fake, chat.id)
  try {
    await app.until((f) => f.includes("$ make db"))
    await clickLast(app, "drive r1")
    const f = await app.until((f) => sides(f).pane.includes("$ make db") && sides(f).pane.includes(CHOICES))
    expect(sides(f).chat).not.toContain("$ make db")
    expect(sides(f).chat).toContain("drive r1 · @minh wants to run a command")
    // The chat with the keys has no card to give them to.
    await leader(app, "left")
    await app.setup.renderOnce()
    app.input.pressKey("t", { ctrl: true })
    await app.input.typeText("hello 1")
    expect(sides(await app.until((f) => sides(f).chat.includes("hello 1"))).chat).not.toContain("$ make db")
    expect(posted(fake, `/questions/${card.id}/answer`)).toEqual([])
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a card of a thread's Codex session shows in the chat, naming both, and in the thread's pane, which answers it", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "fix r1")
  const card = codexCard(fake, t)
  const app = await boot(fake, chat.id)
  try {
    let f = await app.until((f) => f.includes("$ touch a"))
    expect(f).toMatch(/fix r1 · \S.* asks/)
    await clickLast(app, "fix r1")
    f = await app.until((f) => sides(f).pane.includes("$ touch a") && sides(f).pane.includes("codex 1 asks"))
    expect(sides(f).pane).not.toContain("ctrl+t")
    expect(sides(f).chat).not.toContain("$ touch a")
    expect(sides(f).chat).toContain("fix r1 · codex 1")
    app.input.pressKey("1")
    await until(() => posted(fake, `/questions/${card.id}/answer`).length === 1)
    expect(posted(fake, `/questions/${card.id}/answer`)).toEqual([{ answer: "Approve", answer_kind: "option" }])
    await app.until((f) => !f.includes("asks"))
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("cards a thread and its Codex session open while the office's stream is down show once it is back", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "drive r1")
  const app = await boot(fake, chat.id)
  try {
    await app.until((f) => f.includes("? drive r1"))
    fake.dropStreams()
    approval(fake, t)
    codexCard(fake, t)
    const f = await app.until((f) => f.includes("$ make db") && f.includes("Codex wants to run a command"), 8000)
    expect(f).toContain("drive r1 · @minh wants to run a command")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("the picker opens over a thread's card and takes its own keys; closed, the card is there, unanswered", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "drive r1")
  const card = approval(fake, t)
  const app = await boot(fake, chat.id)
  try {
    await app.until((f) => f.includes("$ make db") && f.includes(CHOICES))
    await leader(app, "down")
    await app.until((f) => f.includes("SOP: drive r1"))
    // A digit picks no choice of the card, and ctrl+t moves no keys behind the picker.
    app.input.pressKey("1")
    app.input.pressKey("t", { ctrl: true })
    await Bun.sleep(100)
    app.input.pressEscape()
    await app.until((f) => !f.includes("SOP: drive r1") && f.includes("$ make db") && f.includes(CHOICES))
    expect(posted(fake, `/questions/${card.id}/answer`)).toEqual([])
    // The card has the keys again.
    app.input.pressKey("1")
    app.input.pressEnter()
    await until(() => posted(fake, `/questions/${card.id}/answer`).length === 1)
    expect(posted(fake, `/questions/${card.id}/answer`)).toEqual([{ answer: "Yes", answer_kind: "option" }])
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a thread's card that opens behind the picker leaves the keys to the prompt once it closes; the picker opens the thread", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "drive r1")
  const app = await boot(fake, chat.id)
  try {
    await app.until((f) => f.includes("? drive r1"))
    await leader(app, "down")
    await app.until((f) => f.includes("SOP: drive r1"))
    const card = approval(fake, t)
    await until(() => fake.state.questions[card.id] !== undefined)
    await Bun.sleep(100)
    app.input.pressEscape()
    await app.until((f) => !f.includes("SOP: drive r1") && f.includes("ctrl+t to answer"))
    await app.input.typeText("note 1")
    await app.until((f) => f.includes("note 1"))
    expect(posted(fake, `/questions/${card.id}/answer`)).toEqual([])
    await leader(app, "down")
    await app.until((f) => f.includes("SOP: drive r1"))
    await app.setup.renderOnce()
    app.input.pressEnter()
    await app.until((f) => sides(f).pane.includes("$ make db"))
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a thread's approval taller than the screen hides its choices until it is read, over a prompt that stays whole", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "drive r1")
  const action = Array.from({ length: 60 }, (_, i) => `step ${i + 1}`).join("\n")
  const app = await boot(fake, chat.id, { width: 120, height: 30 })
  try {
    fake.addApproval(t.id, { kind: "command", tool: "shell", action, why: "", reason: "Ask mode", rules: [] })
    const f = await app.until((f) => f.includes("Read to the end"))
    expect(f).not.toContain(CHOICES)
    expect(f).not.toContain("step 60")
    expect(f).toContain("drive r1 · @minh wants to run a command")
    expect(f).toContain("@minh auto ·")
    expect(f).toContain("? drive r1")
    app.input.pressKey("END")
    await app.until((f) => f.includes("step 60") && f.includes(CHOICES) && f.includes("@minh auto ·"))
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a shell that waits for a password while a thread's card is open opens beside it, the card keeping the keys", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "drive r1")
  const shell = {
    id: fake.nextId(),
    session_id: chat.id,
    kind: "terminal" as const,
    name: "shell 1",
    driver: "minh",
    profile: "workspace" as const,
    interactive: true,
    status: "running" as const,
    created_at: AT,
    updated_at: AT,
  }
  fake.addInstrument(chat.id, shell)
  const card = approval(fake, t)
  const app = await boot(fake, chat.id)
  try {
    await app.until((f) => f.includes("$ make db") && f.includes(CHOICES))
    fake.addInstrument(chat.id, { ...shell, status: "waiting", waiting: "secret", updated_at: new Date().toISOString() })
    await app.until((f) => sides(f).pane !== "")
    app.input.pressKey("1")
    app.input.pressEnter()
    await until(() => posted(fake, `/questions/${card.id}/answer`).length === 1)
    expect(fake.requests.filter((r) => r.path.endsWith("/keys"))).toEqual([])
  } finally {
    await app.stop()
    fake.stop()
  }
})
