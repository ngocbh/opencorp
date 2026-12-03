// Starting SOP threads in the TUI. `/sop` in a chat reads the SOPs its person may start there; a picker shows each with
// what it does, then a form takes its inputs: what doesn't fit shows under its field and sends nothing, and the
// office's refusal shows under the form, keeping what was typed. The started thread opens in the chat's right pane. On
// the home screen `/sop` starts one of the picked employee's SOPs, in a folder and a mode it asks for first, and a toast
// names the thread and where to find it. A list that can't be read, or is empty, says so in a toast, as does the
// office's refusal of someone neither the CEO nor up the employee's chain, in a chat or on the home screen.
import type { Session, SopForm } from "@opencorp/protocol"
import { expect, setDefaultTimeout, test } from "bun:test"
import { createFakeOffice, createStub, type FakeOffice } from "../../fixture/fake-office"
import { bootFrame } from "../../fixture/frame"
import { typeInto } from "../picker/type"

type App = Awaited<ReturnType<typeof bootFrame>>

setDefaultTimeout(30_000)

/** Reviews a change: a text, an int with a default and a floor the office checks, and a choice. */
const REVIEW: SopForm = {
  name: "review",
  description: "Reviews a change and says what it finds.",
  inputs: {
    additionalProperties: false,
    properties: {
      change: { description: "The branch to review.", title: "Change", type: "string" },
      rounds: { default: 2, minimum: 1, title: "Rounds", type: "integer" },
      depth: { enum: ["quick", "deep"], title: "Depth", type: "string" },
    },
    required: ["change", "depth"],
    type: "object",
  },
}
/** Sums up the week: no inputs. */
const SUMMARY: SopForm = {
  name: "summary",
  description: "Sums up the week.",
  inputs: { additionalProperties: false, properties: {}, required: [], type: "object" },
}

/** minh's chat, at its first run, opened by the CEO, with minh listing `sops`. */
function office(sops: SopForm[] = [REVIEW, SUMMARY]) {
  const fake = createFakeOffice()
  const chat = fake.state.sessions[0]!
  chat.run_ids = ["RCHAT"]
  chat.opened_by = "ngocbh"
  fake.state.sops = { minh: sops }
  return { fake, chat }
}

const posts = (fake: FakeOffice, path: string) => fake.requests.filter((r) => r.method === "POST" && r.path === path)
const reads = (fake: FakeOffice, path: string) => fake.requests.filter((r) => r.method === "GET" && r.path === path)

/** The right pane's rows, inside its box, their trailing blanks cut; empty when no pane shows. */
function pane(f: string) {
  const rows = f.split("\n")
  const y = rows.findIndex((r) => r.includes("┌"))
  if (y < 0) return ""
  const x = rows[y]!.indexOf("┌")
  return rows
    .slice(y + 1)
    .map((r) => r.slice(x + 1).replace(/[│┘└─]*\s*$/, "").trimEnd())
    .join("\n")
}

/** Clicks the first cell of `text` on screen. */
async function click(app: App, text: string) {
  const rows = app.frame().split("\n")
  const y = rows.findIndex((r) => r.includes(text))
  if (y < 0) throw new Error(`no ${text} on screen:\n${app.frame()}`)
  await app.setup.mockMouse.click(rows[y]!.indexOf(text), y)
}

/** Types `/sop` in the prompt and picks it from the slash list. */
async function slashSop(app: App) {
  await app.input.typeText("/sop")
  await app.until((f) => f.includes("Start an SOP thread"))
  app.input.pressEnter()
}

/** Presses ctrl+`key`, giving the renderer a frame first. */
async function ctrl(app: App, key: string) {
  await app.setup.renderOnce()
  app.input.pressKey(key, { ctrl: true })
}

test("/sop in a chat picks an SOP, fills its form, and opens the started thread in the pane", async () => {
  const { fake, chat } = office()
  const app = await bootFrame(createStub(fake), { sessionID: chat.id }, { width: 140, height: 40 })
  try {
    await app.until((f) => f.includes("@minh auto ·"))
    await slashSop(app)
    let f = await app.until((f) => f.includes("Start an SOP thread of @minh") && f.includes("summary"))
    expect(reads(fake, `/sessions/${chat.id}/sops`)).toHaveLength(1)
    expect(f).toContain("Reviews a change and says what it finds.")
    expect(f).toContain("Sums up the week.")
    app.input.pressEnter()
    f = await app.until((f) => f.includes("Start review") && f.includes("Depth"))
    expect(f).toContain("Reviews a change and says what it finds.")
    expect(f).toContain("Change * · The branch to review.")
    expect(f).toContain("a whole number · default 2")
    expect(f).toContain("quick | deep")
    // Nothing typed: the required fields say so, and nothing is sent.
    await ctrl(app, "s")
    f = await app.until((f) => f.split("\n").filter((r) => r.trim() === "required").length === 2)
    expect(posts(fake, `/sessions/${chat.id}/sops`)).toEqual([])
    await typeInto(app, "feature/x")
    app.input.pressTab()
    await app.setup.renderOnce()
    await app.input.typeText("0")
    app.input.pressEnter()
    await app.setup.renderOnce()
    await app.input.typeText("deep")
    // Enter on the last field sends; the office refuses a round under one, and the form keeps what was typed.
    app.input.pressEnter()
    f = await app.until((f) => f.includes("rounds: must be at least 1"))
    expect(f).toContain("the SOP review's inputs don't fit")
    expect(f).toContain("feature/x")
    expect(f).toContain("deep")
    expect(posts(fake, `/sessions/${chat.id}/sops`)).toHaveLength(1)
    app.input.pressTab({ shift: true })
    await app.setup.renderOnce()
    app.input.pressBackspace()
    await app.input.typeText("3")
    await ctrl(app, "s")
    f = await app.until((f) => !f.includes("Start review") && pane(f).includes("review r1"))
    expect(posts(fake, `/sessions/${chat.id}/sops`)[1]!.body).toEqual({
      sop: "review",
      inputs: { change: "feature/x", rounds: 3, depth: "deep" },
    })
    expect(pane(f)).toContain("@minh · review r1 · queued")
    // It is the chat's thread: the bar under the prompt lists it.
    expect(f).toContain("○ review r1")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("/sop in a chat says in a toast when no SOP can be started there: none listed, not the viewer's chat, no run yet", async () => {
  const cases: [string, (fake: FakeOffice, chat: Session) => void, string][] = [
    ["none listed", (fake) => (fake.state.sops = { minh: [] }), "@minh lists no SOPs"],
    [
      "not the viewer's chat",
      (fake, chat) => {
        fake.state.people.push({ handle: "lan", name: "Lan", kind: "human", title: "COO", manager: "ngocbh" })
        fake.state.headCeo = "lan"
        chat.opened_by = "lan"
      },
      "only @lan may start SOP threads from this chat",
    ],
    ["no run yet", (_, chat) => (chat.run_ids = []), "has no run to start"],
  ]
  for (const [, arrange, says] of cases) {
    const { fake, chat } = office()
    arrange(fake, chat)
    const app = await bootFrame(createStub(fake), { sessionID: chat.id }, { width: 140, height: 40 })
    try {
      await app.until((f) => f.includes("@minh") && f.includes("ctrl+p"))
      await slashSop(app)
      const f = await app.until((f) => f.includes(says))
      expect(f).not.toContain("Start an SOP thread of")
    } finally {
      await app.stop()
      fake.stop()
    }
  }
})

test("/sop in a chat says in a toast why the office refuses its opener, neither the CEO nor up the employee's chain", async () => {
  const { fake, chat } = office()
  // Lan heads the company now and manages minh; the one using the TUI opened the chat, but is neither.
  fake.state.people.push({ handle: "lan", name: "Lan", kind: "human", title: "CEO", manager: null })
  fake.state.people.find((p) => p.handle === "minh")!.manager = "lan"
  fake.state.headCeo = "lan"
  const app = await bootFrame(createStub(fake), { sessionID: chat.id }, { width: 140, height: 40 })
  try {
    await app.until((f) => f.includes("@minh") && f.includes("ctrl+p"))
    await slashSop(app)
    const f = await app.until((f) => f.includes("No SOP thread can start here"))
    // The toast wraps its message inside its border.
    const text = f.replace(/[┃\s]+/g, " ")
    expect(text).toContain("only the CEO or someone @minh reports to, directly or up the chain, may start @minh's SOPs")
    expect(f).not.toContain("Start an SOP thread of")
    expect(reads(fake, `/sessions/${chat.id}/sops`)).toHaveLength(1)
    expect(posts(fake, `/sessions/${chat.id}/sops`)).toEqual([])
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("the palette starts an SOP thread from the thread in the pane, which then shows the new one", async () => {
  const { fake, chat } = office()
  const t = fake.newSession({
    person: "minh",
    cwd: chat.cwd,
    kind: "sop",
    name: "review r1",
    sop: { name: "review", inputs: {} },
    started_from: { session_id: chat.id, run_id: "RCHAT", node_id: null, trusted: true },
    opened_by: "ngocbh",
    status: "busy",
    run_ids: ["R1"],
  })
  fake.putRun("R1", t.id)
  const app = await bootFrame(createStub(fake), { sessionID: chat.id }, { width: 140, height: 40 })
  try {
    await app.until((f) => f.includes("● review r1"))
    await click(app, "review r1")
    await app.until((f) => pane(f).includes("@minh · review r1 · running"))
    app.input.pressKey("p", { ctrl: true })
    await app.until((f) => f.includes("Commands"))
    // The search box takes focus a moment after it renders.
    await Bun.sleep(50)
    app.input.typeText("Start an SOP thread from review r1")
    await app.until((f) => f.split("Start an SOP thread from review r1").length > 2)
    app.input.pressEnter()
    await app.until((f) => f.includes("Start an SOP thread of @minh") && f.includes("summary"))
    expect(reads(fake, `/sessions/${t.id}/sops`)).toHaveLength(1)
    app.input.pressArrow("down")
    await app.setup.renderOnce()
    app.input.pressEnter()
    await app.until((f) => f.includes("Start summary"))
    app.input.pressEnter()
    const f = await app.until((f) => pane(f).includes("@minh · summary r1 · queued"))
    expect(posts(fake, `/sessions/${t.id}/sops`).map((r) => r.body)).toEqual([{ sop: "summary", inputs: {} }])
    expect(f).not.toContain("Start summary")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("/sop on the home screen starts one of the picked employee's SOPs in the folder and mode asked for, and a toast names it", async () => {
  const { fake } = office()
  const app = await bootFrame(createStub(fake), {}, { width: 140, height: 40 })
  try {
    await app.until((f) => f.includes("@minh") && f.includes("Software engineer"))
    await slashSop(app)
    let f = await app.until((f) => f.includes("Start an SOP thread of @minh") && f.includes("summary"))
    expect(reads(fake, "/people/minh/sops")).toHaveLength(1)
    app.input.pressArrow("down")
    await app.setup.renderOnce()
    app.input.pressEnter()
    // The folder, the home screen's to begin with.
    f = await app.until((f) => f.includes("Folder for summary") && f.includes("/tmp/proj"))
    app.input.pressEnter()
    // The mode, auto to begin with, each saying what it lets the agent do.
    f = await app.until((f) => f.includes("Mode for summary") && f.includes("dontAsk"))
    expect(f).toContain("Auto's check judges the rest")
    expect(f).toContain("Runs read-only commands; asks before anything else")
    app.input.pressArrow("down")
    await app.setup.renderOnce()
    app.input.pressEnter()
    f = await app.until((f) => f.includes("Start summary") && f.includes("It takes no inputs."))
    app.input.pressEnter()
    f = await app.until((f) => f.includes("summary r1"))
    const started = posts(fake, "/people/minh/sops").map((r) => r.body)
    expect(started).toEqual([{ sop: "summary", inputs: {}, cwd: "/tmp/proj", mode: "default" }])
    expect(fake.state.sessions.find((x) => x.name === "summary r1")?.mode).toBe("default")
    expect(f).not.toContain("Start summary")
    expect(f).toContain("Find it in the picker of a chat with @minh")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("/sop on the home screen says in a toast why the office refuses someone neither the CEO nor up the employee's chain", async () => {
  const { fake } = office()
  // Lan heads the company now and manages minh; the one using the TUI is neither.
  fake.state.people.push({ handle: "lan", name: "Lan", kind: "human", title: "CEO", manager: null })
  fake.state.people.find((p) => p.handle === "minh")!.manager = "lan"
  fake.state.headCeo = "lan"
  const app = await bootFrame(createStub(fake), {}, { width: 140, height: 40 })
  try {
    await app.until((f) => f.includes("@minh") && f.includes("Software engineer"))
    await slashSop(app)
    const f = await app.until((f) => f.includes("No SOP thread can start here"))
    // The toast wraps its message inside its border.
    const text = f.replace(/[┃\s]+/g, " ")
    expect(text).toContain("only the CEO or someone @minh reports to, directly or up the chain, may start @minh's SOPs")
    expect(f).not.toContain("Start an SOP thread of")
    expect(posts(fake, "/people/minh/sops")).toEqual([])
  } finally {
    await app.stop()
    fake.stop()
  }
})
