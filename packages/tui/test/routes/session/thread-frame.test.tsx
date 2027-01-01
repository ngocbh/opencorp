// A chat's SOP and ask threads in the TUI. The picker (↓) lists them after the chat's Codex and Claude Code sessions,
// each with how it stands: queued, running, waiting on you (a paused one with its note), and under ctrl+a done, failed
// and stopped; an SOP thread at work offers ctrl+d, its Esc, an ask thread none. The bar under the chat's prompt marks
// each (● ? ✓ ✗ ○ ■) and keeps a finished SOP thread until its result is dismissed; a click opens one in the right pane.
// The pane shows the run reader's view of its run, its questions (a card for the viewer's, with no chat about it and no
// Esc stop; a line for one waiting on someone
// else, which ctrl+t takes), a box for its inbox of messages (none for an ask thread, nor for one whose inboxes, read
// once as it opens, have none), a form for each of its typed inboxes, its person's alone (ctrl+o), Stop (ctrl+s, then
// y), and its result, which ctrl+r dismisses. It never offers to move or take back a message.
import type { RunNode, RunNodeView, Session, ThreadInboxes } from "@opencorp/protocol"
import { expect, setDefaultTimeout, test } from "bun:test"
import { newToken, tokenSha256 } from "@opencorp/client/node"
import { createFakeOffice, createStub, type FakeOffice } from "../../fixture/fake-office"
import { bootFrame } from "../../fixture/frame"
import { until } from "../../fixture/until"
import { typeInto } from "../picker/type"

type App = Awaited<ReturnType<typeof bootFrame>>

// A test here waits on several frames in turn, each up to 3 s.
setDefaultTimeout(30_000)

const AT = "2026-12-01T10:00:00.000Z"
const PAUSE = "Connection 'office' changed since this thread's run started."

/** minh's chat, at its first run, and kai, an employee minh's chat may ask. */
function office() {
  const fake = createFakeOffice()
  const chat = fake.state.sessions[0]!
  chat.run_ids = ["RCHAT"]
  chat.opened_by = "ngocbh"
  fake.state.people.push({ handle: "kai", name: "Kai", kind: "agent", title: "DBA", manager: "ngocbh" })
  return { fake, chat }
}

let minute = 0
/** An SOP thread of minh's started from `chat`, named `name`, whose person is the CEO, as `fields` say. */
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
    status: "busy",
    created_at: at,
    updated_at: at,
    ...fields,
  })
}

/** Kai's ask thread, answering chat `chat`'s question "Which db?", which waits on it. */
function askThread(fake: FakeOffice, chat: Session, fields: Partial<Session> = {}) {
  const question = "01JB0000000000000000QASK01"
  const ask = fake.newSession({ person: "kai", cwd: chat.cwd, kind: "ask", question_id: question, status: "busy", ...fields })
  fake.addQuestion({ id: question, session_id: chat.id, question: "Which db?", addressee: "kai", addressee_session: ask.id })
  return ask
}

/** Gives thread `t` its run `run`, ended as `status` says. */
function ended(fake: FakeOffice, t: Session, run: string, status: "finished" | "interrupted" | "failed") {
  fake.updateSession(t.id, { run_ids: [run] })
  fake.putRun(run, t.id, { summary: { status } })
}

async function boot(fake: FakeOffice, sid: string, width = 120) {
  const app = await bootFrame(createStub(fake), { sessionID: sid }, { width, height: 34 })
  await app.until((f) => f.includes("@minh auto ·"))
  // The bar reads the employee's threads as the chat opens; once they are in, it holds still.
  await until(() => fake.requests.some((r) => r.path.includes("kind=sop")))
  await Bun.sleep(50)
  await app.setup.renderOnce()
  return app
}

/** Presses the leader, then `key`: an arrow by name. */
async function leader(app: App, key: "up" | "down" | "left" | "right") {
  app.input.pressKey("x", { ctrl: true })
  await app.setup.renderOnce()
  app.input.pressArrow(key)
  await app.setup.renderOnce()
}

/** Presses `key` (an arrow by name), giving the renderer a frame first. */
async function press(app: App, key: "up" | "down" | "left" | "right") {
  await app.setup.renderOnce()
  app.input.pressArrow(key)
}

/** The row of `f` holding `text`, its trailing blanks cut. */
const row = (f: string, text: string) => f.split("\n").find((r) => r.includes(text))?.trimEnd() ?? ""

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

/** Clicks waiting thread `name` in the bar: the chat's card of its question names it too. */
const clickWaiting = async (app: App, name: string) => {
  await app.until((f) => f.includes(`? ${name}`))
  await click(app, `? ${name}`)
}

const posts = (fake: FakeOffice, path: string) => fake.requests.filter((r) => r.method === "POST" && r.path === path)

test("the picker lists the chat's threads with how each stands, a paused one with its note; ctrl+a shows the finished ones; an SOP thread at work takes ctrl+d", async () => {
  const { fake, chat } = office()
  thread(fake, chat, "queue r1", { status: "queued" })
  const run = thread(fake, chat, "run r2", { run_ids: ["R2"] })
  thread(fake, chat, "wait r3", { status: "waiting", waiting_on: ["ngocbh"], run_ids: ["R3"] })
  thread(fake, chat, "pause r4", { status: "waiting", waiting_on: ["ngocbh"], model_note: PAUSE, run_ids: ["R4"] })
  askThread(fake, chat)
  ended(fake, thread(fake, chat, "done r5", { status: "ended", result: "Done." }), "R5", "finished")
  thread(fake, chat, "fail r6", { status: "failed", result: "Failed: it broke.", run_ids: ["R6"] })
  ended(fake, thread(fake, chat, "stop r7", { status: "ended", result: "Stopped before it finished." }), "R7", "interrupted")
  const app = await boot(fake, chat.id)
  try {
    await press(app, "down")
    let f = await app.until((f) => f.includes("SOP: queue r1") && f.includes("Ask: @kai"))
    expect(row(f, "SOP: queue r1")).toMatch(/SOP: queue r1 +Queued$/)
    expect(row(f, "SOP: run r2")).toMatch(/SOP: run r2 +Running/)
    expect(row(f, "SOP: wait r3")).toMatch(/SOP: wait r3 +Waiting on you/)
    expect(row(f, "SOP: pause r4")).toMatch(/SOP: pause r4 · Connection 'office' changed.* Waiting on you/)
    expect(row(f, "Ask: @kai")).toMatch(/Ask: @kai +Running/)
    expect(f).not.toContain("SOP: done r5")
    // A queued thread isn't at work: its row offers no interrupt, and ctrl+d sends none.
    f = await app.until((f) => f.includes("show inactive ctrl+a"))
    expect(f).not.toContain("interrupt ctrl+d")
    app.input.pressKey("d", { ctrl: true })
    await Bun.sleep(100)
    expect(fake.requests.filter((r) => r.path.endsWith("/interrupt"))).toEqual([])
    // A running SOP thread takes Esc from its row; its pane shows no transcript, so the Esc names no message.
    await press(app, "down")
    f = await app.until((f) => f.includes("interrupt ctrl+d"))
    app.input.pressKey("d", { ctrl: true })
    await until(() => fake.requests.some((r) => r.path.endsWith("/interrupt")))
    const [esc] = fake.requests.filter((r) => r.path.endsWith("/interrupt"))
    expect([esc!.path, esc!.body]).toEqual([`/sessions/${run.id}/interrupt`, { seen: null }])
    // An ask thread has no steer inbox to stop: its row offers none.
    for (let i = 0; i < 3; i++) await press(app, "down")
    f = await app.until((f) => f.includes("show inactive ctrl+a") && !f.includes("interrupt ctrl+d"))
    app.input.pressKey("a", { ctrl: true })
    f = await app.until((f) => f.includes("SOP: done r5") && f.includes("SOP: stop r7"))
    expect(row(f, "SOP: done r5")).toMatch(/SOP: done r5 +Done/)
    expect(row(f, "SOP: fail r6")).toMatch(/SOP: fail r6 +Failed/)
    expect(row(f, "SOP: stop r7")).toMatch(/SOP: stop r7 +Stopped/)
    expect(f).not.toContain("SOP: run r2")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("the picker lists every SOP and ask thread of the chat's employee, those its threads started too, and opens one in the pane; the bar keeps the chat's own", async () => {
  const { fake, chat } = office()
  const own = thread(fake, chat, "own r1", { run_ids: ["R1"] })
  const from = { session_id: own.id, run_id: "R1", node_id: "work", trusted: true }
  const nested = thread(fake, chat, "nested r2", { started_from: from, run_ids: ["R2"] })
  fake.putRun("R2", nested.id)
  // Minh answering a question that his own thread asked.
  const question = "01JB0000000000000000QASK02"
  fake.newSession({ person: "minh", cwd: chat.cwd, kind: "ask", question_id: question, status: "busy" })
  fake.addQuestion({ id: question, session_id: own.id, question: "Which branch?", addressee: "minh" })
  // A thread that waits on its question, with a note about its model: it isn't paused.
  const asking = thread(fake, chat, "asks r3", {
    started_from: from,
    status: "waiting",
    waiting_on: ["ngocbh"],
    model_note: "Not on gpt-5: it isn't offered.",
    run_ids: ["R3"],
  })
  fake.addQuestion({ session_id: asking.id, question: "Merge it?", addressee: "ngocbh" })
  // Another employee's thread isn't minh's.
  fake.newSession({ person: "kai", cwd: chat.cwd, kind: "sop", name: "kai r1", status: "busy" })
  const app = await boot(fake, chat.id)
  try {
    let f = await app.until((f) => f.includes("● own r1"))
    expect(f).not.toContain("nested r2")
    await press(app, "down")
    f = await app.until((f) => f.includes("SOP: nested r2") && f.includes("Ask: @minh") && f.includes("SOP: asks r3"))
    expect(row(f, "SOP: own r1")).toMatch(/SOP: own r1 +Running/)
    expect(row(f, "SOP: asks r3")).toMatch(/SOP: asks r3 +Waiting on you$/)
    expect(f).not.toContain("kai r1")
    // Oldest first: own r1 is selected, nested r2 next.
    await press(app, "down")
    await app.setup.renderOnce()
    app.input.pressEnter()
    f = await app.until((f) => pane(f).includes("@minh · nested r2 · running"))
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("the bar under the prompt marks each thread, keeps a finished one with its result until it is dismissed, and a click opens one in the pane", async () => {
  const { fake, chat } = office()
  thread(fake, chat, "queue r1", { status: "queued" })
  thread(fake, chat, "run r2", { run_ids: ["R2"] })
  thread(fake, chat, "wait r3", { status: "waiting", waiting_on: ["ngocbh"], run_ids: ["R3"] })
  const done = thread(fake, chat, "done r5", { status: "ended", result: "Merged PR 7." })
  ended(fake, done, "R5", "finished")
  thread(fake, chat, "fail r6", { status: "failed", result: "Failed: it broke.", run_ids: ["R6"] })
  ended(fake, thread(fake, chat, "stop r7", { status: "ended", result: "Stopped before it finished." }), "R7", "interrupted")
  thread(fake, chat, "gone r8", { status: "ended", result: "Old.", result_dismissed_at: AT, run_ids: ["R8"] })
  // A thread of another chat isn't this chat's.
  thread(fake, chat, "other r9", { started_from: { session_id: "01JB00000000000000000THER0", run_id: "RX", node_id: null, trusted: true } })
  const app = await boot(fake, chat.id)
  try {
    let f = await app.until((f) => f.includes("✓ done r5") && f.includes("■ stop r7"))
    const bar = row(f, "✓ done r5")
    for (const item of ["○ queue r1", "● run r2", "? wait r3", "✓ done r5", "✗ fail r6", "■ stop r7"])
      expect(bar).toContain(item)
    expect(f).not.toContain("gone r8")
    expect(f).not.toContain("other r9")
    await click(app, "done r5")
    f = await app.until((f) => pane(f).includes("Merged PR 7."))
    expect(pane(f)).toContain("@minh · done r5 · done")
    expect(pane(f)).toContain("Result")
    expect(pane(f)).toContain("ctrl+r dismiss")
    expect(pane(f)).not.toContain("ctrl+s stop")
    app.input.pressKey("r", { ctrl: true })
    f = await app.until((f) => !f.includes("✓ done r5") && pane(f).includes("Result · dismissed"))
    expect(posts(fake, `/sessions/${done.id}/result/dismiss`)).toHaveLength(1)
    expect(pane(f)).not.toContain("ctrl+r dismiss")
    expect(row(f, "■ stop r7")).toContain("● run r2")
    // ctrl+x f shows it full screen and beside the chat again (the choice is kept on disk for the next pane), and
    // ctrl+x ↑ closes it.
    for (const full of [true, false]) {
      app.input.pressKey("x", { ctrl: true })
      await app.setup.renderOnce()
      app.input.pressKey("f")
      f = await app.until((f) => f.split("\n").some((r) => r.startsWith("┌")) === full)
      expect(pane(f)).toContain("@minh · done r5 · done")
    }
    await leader(app, "up")
    await app.until((f) => pane(f) === "" && f.includes("■ stop r7"))
  } finally {
    await app.stop()
    fake.stop()
  }
})

/** A run of three node attempts: plan (an agent, done), route (a case, routed) and work (an agent, open), with their
 *  views and model calls. */
const NODES: RunNode[] = [
  { seq: 1, end_seq: 4, node_id: "plan", kind: "agent", status: "succeeded" },
  { seq: 5, end_seq: 6, node_id: "route", kind: "case", status: "routed", handle: "fix" },
  { seq: 7, node_id: "work", kind: "agent", status: "open" },
]
const VIEWS: Record<number, RunNodeView> = {
  1: {
    kind: "agent",
    inputs: [{ name: "task", type: "str", value: "Fix the login bug" }],
    outputs: [{ name: "output", type: "str", value: "Patch auth.ts" }],
  },
  5: { kind: "case", inputs: [], outputs: [] },
  7: { kind: "agent", inputs: [{ name: "plan", type: "str", value: "Patch auth.ts" }], outputs: [] },
  9: { kind: "agent", inputs: [{ name: "done", type: "bool", value: true }], outputs: [] },
}
const call = (node: string, model: string, tools: { name: string; outcome: string }[], finish: string) => ({
  node_id: node,
  n: 1,
  purpose: "chat",
  model,
  started_at: AT,
  attempts: 1,
  finish,
  tool_calls: tools.map((t, i) => ({ ...t, call_id: `c${i}` })),
})

test("the pane shows the thread's run: its nodes, the open and newest ones' inputs and outputs, an agent's model and tool calls, a click on an older one, and nodes as they run", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "fix r1", { run_ids: ["R1"] })
  fake.putRun("R1", t.id, {
    nodes: NODES,
    views: VIEWS,
    calls: {
      plan: [call("plan", "gpt-4o", [], "stop")],
      work: [call("work", "gpt-4o-mini", [{ name: "terminal_run", outcome: "held" }], "tool_calls")],
    },
  })
  const app = await boot(fake, chat.id)
  try {
    await click(app, "fix r1")
    let f = await app.until((f) => pane(f).includes("call 1: gpt-4o-mini · terminal_run held"))
    const p = pane(f)
    expect(p).toContain("@minh · fix r1 · running")
    expect(p).toContain("✓ plan agent")
    expect(p).toContain("↪ route case → fix")
    expect(p).toContain("● work agent")
    expect(p).toContain("in plan (str): Patch auth.ts")
    // An older node's detail waits for a click.
    expect(p).not.toContain("in task (str)")
    await click(app, "plan agent")
    f = await app.until((f) => pane(f).includes("in task (str): Fix the login bug"))
    expect(pane(f)).toContain("out output (str): Patch auth.ts")
    expect(pane(f)).toContain("call 1: gpt-4o · stop")
    // The run goes on: work ends and check starts.
    fake.putRun("R1", t.id, {
      nodes: [
        ...NODES.slice(0, 2),
        { ...NODES[2]!, status: "succeeded", end_seq: 8 },
        { seq: 9, node_id: "check", kind: "agent", status: "open" },
      ],
    })
    f = await app.until((f) => pane(f).includes("● check agent") && pane(f).includes("✓ work agent"))
    expect(pane(f)).toContain("in done (bool): true")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("only the thread's person or the CEO gets Stop: anyone else's view shows none, and ctrl+s stops nothing", async () => {
  const { fake, chat } = office()
  fake.state.people.push({ handle: "ava", name: "Ava", kind: "human", title: "R", manager: "ngocbh" })
  const token = newToken()
  fake.state.people.push({
    handle: "bo",
    name: "Bo",
    kind: "human",
    title: "R",
    manager: "ngocbh",
    devices: [{ name: "pc", token_sha256: tokenSha256(token) }],
  })
  const t = thread(fake, chat, "hers r1", { opened_by: "ava", run_ids: ["R1"] })
  fake.putRun("R1", t.id)
  const app = await bootFrame({ ...createStub(fake), person: "bo", token }, { sessionID: chat.id }, { width: 120, height: 34 })
  try {
    await app.until((f) => f.includes("@minh auto ·") && f.includes("hers r1"))
    await click(app, "hers r1")
    let f = await app.until((f) => pane(f).includes("@minh · hers r1 · running"))
    expect(pane(f)).not.toContain("ctrl+s stop")
    app.input.pressKey("s", { ctrl: true })
    await Bun.sleep(150)
    await app.setup.renderOnce()
    f = app.frame()
    expect(pane(f)).not.toContain("Stop hers r1?")
    expect(posts(fake, `/sessions/${t.id}/end`)).toEqual([])
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("the CEO the office names at HEAD gets Stop, whoever tops the org chart", async () => {
  const { fake, chat } = office()
  const token = newToken()
  // Ava reports to ngocbh, yet HEAD names her the CEO.
  fake.state.people.push({
    handle: "ava",
    name: "Ava",
    kind: "human",
    title: "CEO",
    manager: "ngocbh",
    devices: [{ name: "pc", token_sha256: tokenSha256(token) }],
  })
  fake.state.people.push({ handle: "bo", name: "Bo", kind: "human", title: "R", manager: "ngocbh" })
  fake.state.headCeo = "ava"
  const t = thread(fake, chat, "his r1", { opened_by: "bo", run_ids: ["R1"] })
  fake.putRun("R1", t.id)
  const app = await bootFrame({ ...createStub(fake), person: "ava", token }, { sessionID: chat.id }, { width: 120, height: 34 })
  try {
    await app.until((f) => f.includes("@minh auto ·") && f.includes("his r1"))
    await click(app, "his r1")
    const f = await app.until((f) => pane(f).includes("@minh · his r1 · running"))
    expect(pane(f)).toContain("ctrl+s stop")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("the CEO stops a thread whose person is someone else, and the pane says who stopped it", async () => {
  const { fake, chat } = office()
  fake.state.people.push({ handle: "ava", name: "Ava", kind: "human", title: "R", manager: "ngocbh" })
  const t = thread(fake, chat, "hers r1", { opened_by: "ava", run_ids: ["R1"] })
  fake.putRun("R1", t.id)
  const app = await boot(fake, chat.id)
  try {
    await click(app, "hers r1")
    let f = await app.until((f) => pane(f).includes("@minh · hers r1 · running"))
    expect(pane(f)).toContain("ctrl+s stop")
    app.input.pressKey("s", { ctrl: true })
    await app.until((f) => pane(f).includes("Stop hers r1?"))
    app.input.pressKey("y")
    f = await app.until((f) => pane(f).includes("@minh · hers r1 · stopped by you"))
    expect(posts(fake, `/sessions/${t.id}/end`)).toHaveLength(1)
    // Its person reads who stopped it.
    expect(fake.state.sessions.find((s) => s.id === t.id)!.ended_by).toBe("ngocbh")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("the chat's opener dismisses the result of a thread the CEO started there, and who did is kept", async () => {
  const { fake, chat } = office()
  const token = newToken()
  fake.state.people.push({
    handle: "ava",
    name: "Ava",
    kind: "human",
    title: "R",
    manager: "ngocbh",
    devices: [{ name: "pc", token_sha256: tokenSha256(token) }],
  })
  chat.opened_by = "ava"
  // The CEO's start in ava's chat: the thread answers to the CEO.
  const from = { session_id: chat.id, run_id: "RCHAT", node_id: null, trusted: false }
  const done = thread(fake, chat, "done r5", { status: "ended", result: "Merged PR 7.", started_from: from })
  ended(fake, done, "R5", "finished")
  const app = await bootFrame({ ...createStub(fake), person: "ava", token }, { sessionID: chat.id }, { width: 120, height: 34 })
  try {
    await app.until((f) => f.includes("@minh auto ·") && f.includes("✓ done r5"))
    await click(app, "done r5")
    let f = await app.until((f) => pane(f).includes("Merged PR 7."))
    expect(pane(f)).toContain("ctrl+r dismiss")
    app.input.pressKey("r", { ctrl: true })
    f = await app.until((f) => pane(f).includes("Result · dismissed"))
    expect(fake.state.sessions.find((s) => s.id === done.id)!.result_dismissed_by).toBe("ava")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a node whose view or model calls can't be read says why in its place, and the TUI goes on", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "fix r1", { run_ids: ["R1"] })
  // No view of the open node, as when its attempt is gone; and its calls answer with an error.
  fake.putRun("R1", t.id, { nodes: [{ seq: 1, node_id: "work", kind: "agent", status: "open" }], views: {} })
  fake.broken.add("GET /runs/:id/calls")
  const app = await boot(fake, chat.id)
  try {
    await click(app, "fix r1")
    const f = await app.until((f) => pane(f).includes("no node attempt 1"))
    expect(pane(f)).toContain("● work agent")
    expect(f).not.toContain("crashed")
    // The calls' failure says so too.
    expect(pane(f)).toMatch(/calls: .*failed/)
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a question to the viewer shows as its card in the pane, with no chat about it and no Esc stop; one waiting on @kai says so, and ctrl+t answers it myself", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "ask r1", { status: "waiting", waiting_on: ["kai"], run_ids: ["R1"] })
  fake.putRun("R1", t.id, { nodes: [{ seq: 1, node_id: "work", kind: "agent", status: "open" }], views: { 1: VIEWS[9]! } })
  const q = fake.addQuestion({ session_id: t.id, question: "Which database?", addressee: "kai", addressee_session: "01JB0000000000000000ASKT00" })
  const app = await boot(fake, chat.id)
  try {
    await clickWaiting(app, "ask r1")
    let f = await app.until((f) => pane(f).includes("@minh asks: Which database? · waiting on @kai"))
    expect(pane(f)).toContain("ctrl+t answer it myself")
    // Nothing for the viewer to answer yet: the box takes messages.
    expect(pane(f)).toContain("Message ask r1")
    app.input.pressKey("t", { ctrl: true })
    f = await app.until((f) => pane(f).includes("enter submit"))
    expect(posts(fake, `/questions/${q.id}/take`)).toHaveLength(1)
    expect(pane(f)).toContain("Which database?")
    expect(pane(f)).not.toContain("Chat about this")
    expect(pane(f)).not.toContain("esc stop")
    expect(pane(f)).not.toContain("Which database? · waiting on @kai")
    expect(pane(f)).toContain("@ngocbh took the question")
    // The card has the box's place.
    expect(pane(f)).not.toContain("Message ask r1")
    app.input.pressEscape()
    await Bun.sleep(150)
    await app.setup.renderOnce()
    expect(app.frame()).not.toContain("Stop @minh?")
    expect(posts(fake, `/questions/${q.id}/stop`)).toEqual([])
    app.input.typeText("Postgres")
    app.input.pressEnter()
    await until(() => fake.state.questions[q.id]!.status === "answered")
    expect(fake.state.questions[q.id]!.answer).toBe("Postgres")
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a thread's card keeps what was typed and selected on it as the office comes back, and the keys pressed then", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "ask r1", { status: "waiting", waiting_on: ["ngocbh"] })
  const q = fake.addQuestion({ session_id: t.id, question: "Which database?" })
  const answers = (id: string) => posts(fake, `/questions/${id}/answer`).map((r) => r.body)
  const app = await boot(fake, chat.id)
  try {
    await clickWaiting(app, "ask r1")
    await app.until((f) => pane(f).includes("enter submit"))
    await app.input.typeText("Post")
    await app.until((f) => pane(f).includes("Post"))
    await app.undrawn(async () => {
      await fake.reconnect()
      await app.input.typeText("gres")
      app.input.pressEnter()
      await until(() => answers(q.id).length > 0)
    })
    expect(answers(q.id)).toEqual([{ answer: "Postgres", answer_kind: "text" }])

    const held = fake.addApproval(t.id, { kind: "command", tool: "shell", action: "make db", why: "", reason: "Ask mode", rules: [] })
    await app.until((f) => pane(f).includes("$ make db") && pane(f).includes("enter confirm"))
    app.input.pressKey("1")
    await app.undrawn(async () => {
      await fake.reconnect()
      app.input.pressEnter()
      await until(() => answers(held.id).length > 0)
    })
    expect(answers(held.id)).toEqual([{ answer: "Yes", answer_kind: "option" }])
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("the box sends to the thread's inbox with no take-back; ctrl+s asks, then stops it; one whose flow has no inbox of messages has no box; an ask thread has none", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "run r1", { run_ids: ["R1"] })
  fake.putRun("R1", t.id)
  const plain = thread(fake, chat, "plain r2", { run_ids: ["R2"] })
  fake.putRun("R2", plain.id)
  fake.inboxes.set(plain.id, { message: null, inboxes: [] })
  const ask = askThread(fake, chat, { run_ids: ["R3"] })
  fake.putRun("R3", ask.id)
  const app = await boot(fake, chat.id)
  try {
    // An ask thread takes no messages, and Esc closes its pane.
    await click(app, "ask @kai")
    let f = await app.until((f) => pane(f).includes("@kai · ask thread · running"))
    expect(pane(f)).toContain("Answers @minh's question: Which db?")
    expect(pane(f)).not.toContain("Message")
    expect(pane(f)).toContain("esc close")
    app.input.pressEscape()
    await app.until((f) => pane(f) === "")
    await click(app, "run r1")
    f = await app.until((f) => pane(f).includes("Message run r1"))
    app.input.typeText("Use the staging db")
    app.input.pressEnter()
    await until(() => posts(fake, `/sessions/${t.id}/prompt`).length === 1)
    expect(posts(fake, `/sessions/${t.id}/prompt`)[0]!.body).toEqual({ text: "Use the staging db" })
    f = await app.until((f) => !pane(f).includes("Use the staging db"))
    // ↑ in the box takes nothing back.
    await press(app, "up")
    await Bun.sleep(100)
    expect(fake.requests.filter((r) => r.path.includes("/inbox/"))).toEqual([])
    // Stop asks first; n keeps it.
    app.input.pressKey("s", { ctrl: true })
    f = await app.until((f) => pane(f).includes("Stop run r1? y/N"))
    app.input.pressKey("n")
    f = await app.until((f) => pane(f).includes("ctrl+s stop"))
    expect(posts(fake, `/sessions/${t.id}/end`)).toEqual([])
    app.input.pressKey("s", { ctrl: true })
    await app.until((f) => pane(f).includes("Stop run r1? y/N"))
    app.input.pressKey("y")
    f = await app.until((f) => pane(f).includes("@minh · run r1 · stopped"))
    expect(posts(fake, `/sessions/${t.id}/end`)).toHaveLength(1)
    expect(pane(f)).toContain("Stopped before it finished.")
    expect(pane(f)).not.toContain("Message run r1")
    expect(pane(f)).not.toContain("ctrl+s stop")
    // A thread whose flow has no inbox of messages, as its inboxes say: no box, and Esc closes its pane. A click in the
    // chat while the pane has the keys gives them back first.
    await leader(app, "left")
    await click(app, "plain r2")
    f = await app.until((f) => pane(f).includes("@minh · plain r2 · running") && pane(f).includes("esc close"))
    expect(fake.requests.filter((r) => r.path === `/sessions/${plain.id}/inboxes`)).toHaveLength(1)
    expect(pane(f)).not.toContain("Message plain r2")
    app.input.pressEscape()
    await app.until((f) => pane(f) === "")
  } finally {
    await app.stop()
    fake.stop()
  }
})

/** An inbox of messages, a record's typed inbox and a number's. */
const TYPED: ThreadInboxes = {
  message: "messages",
  inboxes: [
    { name: "messages", takes: "text", items: null },
    {
      name: "decision",
      takes: "value",
      items: {
        properties: {
          approve: { title: "Approve", type: "boolean" },
          note: { anyOf: [{ type: "string" }, { type: "null" }], title: "Note" },
        },
        required: ["approve"],
        type: "object",
      },
    },
    { name: "budget", takes: "value", items: { minimum: 1, type: "integer" } },
  ],
}

test("its person sends a value to each typed inbox through its form, which keeps what the office refuses; anyone else gets no form", async () => {
  const { fake, chat } = office()
  fake.state.people.push({ handle: "lan", name: "Lan", kind: "human", title: "COO", manager: "ngocbh" })
  const t = thread(fake, chat, "run r1", { run_ids: ["R1"] })
  fake.putRun("R1", t.id)
  fake.inboxes.set(t.id, TYPED)
  const theirs = thread(fake, chat, "lan r2", { run_ids: ["R2"], opened_by: "lan" })
  fake.putRun("R2", theirs.id)
  fake.inboxes.set(theirs.id, TYPED)
  const app = await boot(fake, chat.id)
  try {
    await click(app, "run r1")
    let f = await app.until((f) => pane(f).includes("Message run r1") && pane(f).includes("ctrl+o send to decision"))
    expect(pane(f)).toContain("ctrl+o send to decision, budget")
    // Two typed inboxes: ctrl+o asks which.
    app.input.pressKey("o", { ctrl: true })
    f = await app.until((f) => f.includes("Send to an inbox of run r1") && f.includes("budget"))
    app.input.pressEnter()
    f = await app.until((f) => f.includes("Send to decision") && f.includes("Approve *"))
    expect(f).toContain("true | false")
    expect(f).toContain("Note")
    app.input.pressKey("s", { ctrl: true })
    // On a row of its own, the pane's edge aside.
    await app.until((f) => /^ *required *│? *$/m.test(f))
    await typeInto(app, "yes")
    app.input.pressKey("s", { ctrl: true })
    await app.until((f) => f.includes("must be true or false"))
    expect(posts(fake, `/sessions/${t.id}/prompt`)).toEqual([])
    for (const _ of "yes") app.input.pressBackspace()
    await app.input.typeText("true")
    app.input.pressKey("s", { ctrl: true })
    await app.until((f) => !f.includes("Send to decision"))
    const sent = posts(fake, `/sessions/${t.id}/prompt`).map((r) => r.body)
    expect(sent).toEqual([{ inbox: "decision", value: { approve: true } }])
    // A number's inbox takes one field; the office refuses one under its floor, and the form keeps it.
    app.input.pressKey("o", { ctrl: true })
    await app.until((f) => f.includes("Send to an inbox of run r1") && f.includes("budget"))
    await press(app, "down")
    await app.setup.renderOnce()
    app.input.pressEnter()
    f = await app.until((f) => f.includes("Send to budget") && f.includes("budget *"))
    await typeInto(app, "0")
    app.input.pressEnter()
    f = await app.until((f) => f.includes("the run refused it (invalid_value)"))
    expect(f).toContain("Send to budget")
    app.input.pressBackspace()
    await app.input.typeText("5")
    app.input.pressEnter()
    await app.until((f) => !f.includes("Send to budget"))
    expect(posts(fake, `/sessions/${t.id}/prompt`).map((r) => r.body).at(-1)).toEqual({ inbox: "budget", value: 5 })
    // Lan's thread: anyone may type to its inbox of messages, but only lan sends it values.
    await leader(app, "left")
    await click(app, "lan r2")
    f = await app.until((f) => pane(f).includes("@minh · lan r2") && pane(f).includes("Message lan r2"))
    expect(pane(f)).not.toContain("ctrl+o")
    app.input.pressKey("o", { ctrl: true })
    await Bun.sleep(100)
    f = await app.until(() => true)
    expect(f).not.toContain("Send to")
    expect(posts(fake, `/sessions/${theirs.id}/prompt`)).toEqual([])
  } finally {
    await app.stop()
    fake.stop()
  }
})

test("a thread whose inboxes can't be read has the box; a message its flow has no inbox for keeps what was typed and says why", async () => {
  const { fake, chat } = office()
  const t = thread(fake, chat, "run r1", { run_ids: ["R1"] })
  fake.putRun("R1", t.id)
  fake.inboxes.set(t.id, { message: null, inboxes: [] })
  fake.broken.add("GET /sessions/:id/inboxes")
  const app = await boot(fake, chat.id)
  try {
    await click(app, "run r1")
    await app.until((f) => pane(f).includes("Message run r1"))
    app.input.typeText("Hello")
    app.input.pressEnter()
    const f = await app.until((f) => f.includes("run r1 takes no messages"))
    expect(pane(f)).toContain("Hello")
    expect(posts(fake, `/sessions/${t.id}/prompt`)).toHaveLength(1)
  } finally {
    await app.stop()
    fake.stop()
  }
})
