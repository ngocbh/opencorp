/** A main chat's Claude Code instrument: the employee drives Claude Code sessions, each the chat's child session
 *  under the employee's permission, listed as the chat's instrument with its record in the chat's `claude/` folder;
 *  the owner's messages to Claude Code reach the employee's next reply; Esc and a stopped run reach a running turn;
 *  after an office restart, a session goes on from its record with `--resume`; on the fake Claude Code. */
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { isInstrumentNote } from "@opencorp/protocol"
import { EmployeeClaude } from "../../../src/features/chat/claude.ts"
import { Transcript } from "../../../src/features/chat/transcript.ts"
import { speakers } from "../../../src/runtime/sessions/speakers.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { readClaudeRecord } from "../../../src/tools/claude/instrument.ts"
import type { FakeClaudeScript } from "../../../src/testing/fake_claude.ts"
import type { ScriptedReply } from "../../../src/testing/fake_llm.ts"
import type { Image } from "../../../src/runtime/sessions/attachments.ts"
import { waitFor } from "../../helpers.ts"
import { fakeLlm, makeHarness, resave, running } from "./helpers.ts"
import type { SessionRecord } from "../../../src/runtime/store/store.ts"
import { type Claude, allGone, chatOf, makeClaude, reopened } from "../claude/helpers.ts"

setDefaultTimeout(30_000)
afterAll(allGone)

/** minh's main chat in `h.workspace`, opened by ngocbh, and its Claude Code instrument. */
async function employee(h: Claude) {
  const chat = await chatOf(h)
  return { chat, ...(await instrumentOf(h, chat)) }
}

/** `chat`'s Claude Code instrument on `h`'s sessions, and a call of its tools. */
async function instrumentOf(h: Claude, chat: SessionRecord) {
  const repo = loadRepo(await h.office.git.pin(chat.repo_commit))
  const claude = new EmployeeClaude({
    chat,
    sessions: h.sessions,
    folder: h.office.paths.sessionDir(chat.id),
    instruments: h.office.instruments,
    speakers: speakers(repo, chat),
    runs: { folder: h.office.paths.runs, transcript: new Transcript(h.office.paths.runs) },
  })
  const tools = claude.tools()
  const call = async (name: keyof typeof tools, args: Record<string, unknown>, options = {}) =>
    JSON.parse(String(await tools[name].call(args, options))) as Record<string, any>
  return { claude, call }
}

/** The office's stop and its next start, as the daemon runs them: the Claude Code sessions stop, then the chat's
 *  instrument keeps them; the next office's sessions (`options` changed) restore theirs, and the chat's new instrument
 *  takes its calls. */
async function restart(h: Claude, claude: EmployeeClaude, chat: SessionRecord, options = {}) {
  await h.sessions.closeAll()
  await claude.suspend()
  const r = reopened(h, options)
  await r.sessions.restore()
  return { r, ...(await instrumentOf(r, chat)) }
}

/** The fake's starts, in order. */
const starts = (h: Claude) => h.fake.log().filter((e) => e.dir === "start")

const OWNER = "Hong Ngoc Bui (owner)"

test("the employee starts Claude Code as the chat's instrument, a child session, and reads its answer", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "The build is fixed." }]] } })
  const { chat, call } = await employee(h)
  const reply = await call("start", { message: "Fix the build." })
  expect(reply).toMatchObject({ claude: "claude 1", status: "idle" })
  expect(reply.output).toEqual([
    { author: "@minh", text: "Fix the build." },
    { author: "claude", text: "The build is fixed." },
  ])
  const [listed] = h.office.instruments.list(chat.id)
  expect(listed).toMatchObject({ kind: "claude", profile: "harness", name: "claude 1", driver: "minh", status: "idle" })
  // The instrument's id is its child session's.
  expect(h.store.getSession(listed!.id)).toMatchObject({ kind: "instrument", instrument_of: chat.id, harness: "claude" })
  const dir = path.join(h.office.paths.sessionDir(chat.id), "claude", listed!.id)
  expect(fs.readFileSync(path.join(dir, "conversation.log"), "utf8")).toContain("The build is fixed.")
  expect(fs.statSync(path.join(h.office.paths.sessionDir(chat.id), "claude")).mode & 0o777).toBe(0o700)
})

test("the owner's message mid-turn goes as next, joins the turn, and reaches the employee's reply", async () => {
  const script: FakeClaudeScript = { turns: [[{ say: "Looking." }, { sleep: 1 }, { say: "Using staging." }]] }
  const h = makeClaude({ script })
  const { chat, call } = await employee(h)
  const starting = call("start", { message: "Set up the database.", wait: 30 })
  const listed = await waitFor(() => h.office.instruments.list(chat.id)[0], { what: "the listing" })
  await waitFor(() => h.fake.log().some((e) => e.dir === "out" && e.msg?.message?.content?.[0]?.text === "Looking."), {
    what: "Claude Code's first words",
  })
  // The owner writes to Claude Code in the child session, as the TUI sends it.
  await h.office.claude!.prompt(listed.id, "Use the staging database.", { by: "ngocbh" })
  const reply = await starting
  expect(reply.output).toEqual([
    { author: "@minh", text: "Set up the database." },
    { author: "claude", text: "Looking." },
    { author: OWNER, text: "Use the staging database." },
    { author: "claude", text: "Using staging." },
  ])
  const owners = h.fake.log().find((e) => e.dir === "in" && e.msg?.message?.content?.[0]?.text?.includes("staging database"))
  expect(owners!.msg!.priority).toBe("next")
})

test("a turn the owner started is theirs: the employee can't interrupt or stop it", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "Started." }], [{ say: "On it." }, { sleep: 30 }]] } })
  const { chat, call } = await employee(h)
  await call("start", { message: "Look around." })
  const [listed] = h.office.instruments.list(chat.id)
  await h.office.claude!.prompt(listed!.id, "Run the long check.", { by: "ngocbh" })
  await waitFor(() => h.office.instruments.list(chat.id)[0]?.status === "running", { what: "the owner's turn" })
  expect((await call("interrupt", { claude: "claude 1" })).refused).toContain("owner")
  expect((await call("stop", { claude: "claude 1" })).refused).toContain("owner")
  expect(h.fake.log().some((e) => e.dir === "in" && e.msg?.request?.subtype === "interrupt")).toBe(false)
})

test("a start whose sandbox can't run tells the employee what to fix, and the listing shows it failed", async () => {
  const h = makeClaude({ script: { sandbox_unavailable: true } })
  const { chat, call } = await employee(h)
  const reply = await call("start", { message: "Hi." })
  expect(reply).toMatchObject({ claude: "claude 1", status: "failed" })
  expect(reply.error).toContain("install bubblewrap and socat")
  const [listed] = h.office.instruments.list(chat.id)
  expect(listed).toMatchObject({ status: "failed", error: expect.stringContaining("sandbox can't start") })
  expect(h.store.getSession(listed!.id)!.status).toBe("failed")
})

test("close ends every Claude Code session of the chat and takes its listing out; the record says it ended", async () => {
  const h = makeClaude()
  const { chat, claude, call } = await employee(h)
  await call("start", { message: "Look around." })
  const [listed] = h.office.instruments.list(chat.id)
  await claude.close()
  await waitFor(() => h.store.getSession(listed!.id)?.status === "ended", { what: "the session's end" })
  expect(h.office.instruments.list(chat.id)).toEqual([])
  const dir = path.join(h.office.paths.sessionDir(chat.id), "claude", listed!.id)
  await waitFor(() => readClaudeRecord(dir)?.state === "ended", { what: "the record's end" })
})

test("a run that stops while Claude Code resumes for the employee's message stops that message's turn", async () => {
  const script: FakeClaudeScript = {
    slow_start: 0.5,
    turns: [[{ say: "Started." }], [{ sleep: 1 }, { say: "Ran anyway." }]],
  }
  const h = makeClaude({ idleMs: 200, script })
  const { chat, claude, call } = await employee(h)
  await call("start", { message: "Look around." })
  const [listed] = h.office.instruments.list(chat.id)
  await waitFor(() => h.sessions.get(listed!.id)?.proc === null, { what: "the idle stop" })
  const sending = call("send", { claude: "claude 1", message: "Now the build.", wait: 30 })
  await waitFor(() => h.fake.log().filter((e) => e.dir === "start").length === 2, { what: "the resume" })
  claude.cutCalls()
  const reply = await sending
  expect(reply.note).toContain("run stopped")
  const interrupts = h.fake.log().filter((e) => e.dir === "in" && e.msg?.request?.subtype === "interrupt")
  expect(interrupts.map((e) => e.msg!.request)).toEqual([{ subtype: "interrupt", cancel_queued: true }])
  await Bun.sleep(1500)
  const said = h.fake.log().filter((e) => e.dir === "out" && e.msg?.type === "assistant")
  expect(said.map((e) => e.msg!.message.content[0].text)).toEqual(["Started."])
})

/** minh's chat, its reply calling claude_start, and Claude Code's turn running until stopped. */
async function claudeTurn() {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "claude_start", arguments: { message: "Fix the build.", wait: 120 } }] })
  const h = await makeHarness(fake, { claude: true })
  h.claude!.fake.set({ version: "2.1.325", turns: [[{ say: "Reading the build files." }, { sleep: 30 }]] })
  const s = await h.harness.startSession("minh", h.folder, { openedBy: "ngocbh" })
  await waitFor(() => h.store.getSession(s.id)?.status === "idle", { what: "the chat's first turn" })
  await h.harness.prompt(s.id, "Hand the build to Claude Code.", { by: "ngocbh" })
  const listed = await waitFor(() => h.office.instruments.list(s.id).find((i) => i.status === "running"), {
    what: "Claude Code's turn",
  })
  await waitFor(() => h.claude!.fake.log().some((e) => e.dir === "out" && e.msg?.type === "assistant"), {
    what: "Claude Code's words",
  })
  return { fake, h, s, listed }
}

/** Whether the fake was asked to interrupt. */
const interrupted = (h: Awaited<ReturnType<typeof claudeTurn>>["h"]) =>
  h.claude!.fake.log().some((e) => e.dir === "in" && e.msg?.request?.subtype === "interrupt")

test("Esc in the chat moves a running Claude Code turn's call to the background, and the turn goes on", async () => {
  const { fake, h, s, listed } = await claudeTurn()
  await h.harness.interrupt(s.id)
  await waitFor(() => h.store.getSession(s.id)?.status === "idle", { what: "the chat's turn to end" })
  const log = fs.readFileSync(path.join(h.office.paths.runs, h.store.getSession(s.id)!.run_ids.at(-1)!, "log.jsonl"), "utf8")
  // The call moved, signed by its session's turns, and the agent ended interrupted.
  expect(log).toContain("Still running in the background as `claude 1 turn 1`")
  expect(interrupted(h)).toBe(false)
  expect(h.office.instruments.list(s.id).find((i) => i.id === listed.id)?.status).toBe("running")
  expect(fake.requests()).toHaveLength(1)
})

test("a worker that dies while the employee waits on Claude Code lets its call go: the turn goes on", async () => {
  const { h, s } = await claudeTurn()
  h.registry.get(s.id)!.kill()
  // The run resumes, and its call, sent again under its id, takes up the same turn: nothing is sent twice.
  await waitFor(() => h.registry.get(s.id) !== undefined, { what: "the resumed worker" })
  await Bun.sleep(500)
  expect(interrupted(h)).toBe(false)
  expect(h.office.instruments.list(s.id)[0]?.status).toBe("running")
  expect(starts(h.claude!)).toHaveLength(1)
})

test("after an office restart, history reads the Claude Code session's record, and send resumes it", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "The build is fixed." }], [{ say: "The tests pass too." }]] } })
  const { chat, claude, call } = await employee(h)
  await call("start", { message: "Fix the build." })
  const [listed] = h.office.instruments.list(chat.id)
  const session = h.store.getSession(listed!.id)!
  const dir = path.join(h.office.paths.sessionDir(chat.id), "claude", listed!.id)
  const { r, call: next } = await restart(h, claude, chat)
  expect(r.store.getSession(listed!.id)!.status).toBe("ended")
  expect(h.office.instruments.list(chat.id)).toMatchObject([{ id: listed!.id, name: "claude 1", status: "idle" }])
  expect(readClaudeRecord(dir)).toMatchObject({ state: "interrupted", harnessSessionId: session.harness_session_id })
  expect((await next("history", { claude: "claude 1", from: 0 })).output).toEqual([
    { author: "@minh", text: "Fix the build." },
    { author: "claude", text: "The build is fixed." },
  ])
  const reply = await next("send", { claude: "claude 1", message: "Run the tests." })
  expect(reply).toMatchObject({ claude: "claude 1", status: "idle" })
  expect(reply.output).toEqual([
    { author: "@minh", text: "Run the tests." },
    { author: "claude", text: "The tests pass too." },
  ])
  // The same Claude Code session, resumed by the start's own path, with the speakers' instructions.
  const [, resumed] = starts(h)
  expect(resumed!.flags!.resume).toBe(session.harness_session_id)
  expect(resumed!.flags!["session-id"]).toBeUndefined()
  expect(resumed!.appended).toContain("Two people write to you in this session")
  expect(resumed!.env!.TMPDIR).toBe(path.join(r.sessions.root(), listed!.id))
  expect(r.store.getSession(listed!.id)).toMatchObject({ status: "idle", instrument_of: chat.id })
  expect(h.office.instruments.list(chat.id)).toMatchObject([{ id: listed!.id, name: "claude 1", status: "idle" }])
  expect(readClaudeRecord(dir)!.state).toBe("running")
})

test("a Claude Code turn an office restart cut off is marked interrupted in the record, naming whose it was", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "Started." }], [{ say: "Working." }, { sleep: 30 }], [{ say: "Back." }]] } })
  const { chat, claude, call } = await employee(h)
  await call("start", { message: "Look around." })
  const [listed] = h.office.instruments.list(chat.id)
  // The owner's turn, from the session's own chat.
  await h.sessions.prompt(listed!.id, "Run the long check.", { by: "ngocbh" })
  await waitFor(() => h.fake.log().some((e) => e.dir === "out" && e.msg?.message?.content?.[0]?.text === "Working."), {
    what: "Claude Code's words",
  })
  const { call: next } = await restart(h, claude, chat)
  const read = await next("history", { claude: "claude 1" })
  const said = (read.output as { author: string; text: string }[]).map((e) => [e.author, e.text])
  expect(said[0]).toEqual([OWNER, "Run the long check."])
  expect(said.at(-1)![1]).toContain(`The office restarted while Claude Code worked on a turn ${OWNER} started`)
  const reply = await next("send", { claude: "claude 1", message: "Go on." })
  expect(reply.output.at(-1)).toEqual({ author: "claude", text: "Back." })
})

test("a resume goes through a start's checks: with no socat for the sandbox, it fails the session, saying how to fix it", async () => {
  const h = makeClaude({ platform: "linux", script: { turns: [[{ say: "The build is fixed." }]] } })
  const { chat, claude, call } = await employee(h)
  await call("start", { message: "Fix the build." })
  const [listed] = h.office.instruments.list(chat.id)
  const { r, call: next } = await restart(h, claude, chat, { socat: null })
  const reply = await next("send", { claude: "claude 1", message: "Run the tests." })
  expect(reply.status).toBe("failed")
  expect(reply.error).toContain("socat")
  expect(starts(h)).toHaveLength(1)
  expect(r.store.getSession(listed!.id)!.status).toBe("failed")
})

test("after an office restart, the owner's message to a Claude Code session continues it with --resume", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "The build is fixed." }], [{ say: "Using staging." }]] } })
  const { chat, claude, call } = await employee(h)
  await call("start", { message: "Fix the build." })
  const [listed] = h.office.instruments.list(chat.id)
  const { r, call: next } = await restart(h, claude, chat)
  await r.sessions.prompt(listed!.id, "Use the staging database.", { by: "ngocbh" })
  await waitFor(() => h.fake.log().some((e) => e.dir === "out" && e.msg?.message?.content?.[0]?.text === "Using staging."), {
    what: "the owner's turn",
  })
  expect(starts(h)[1]!.flags!.resume).toBe(r.store.getSession(listed!.id)!.harness_session_id)
  await waitFor(() => r.store.getSession(listed!.id)?.status === "idle", { what: "the turn's end" })
  expect((await next("history", { claude: "claude 1" })).output).toEqual([
    { author: OWNER, text: "Use the staging database." },
    { author: "claude", text: "Using staging." },
  ])
})

test("an office stop while the employee's message continues a Claude Code session leaves it to continue after the next start", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "The build is fixed." }], [{ say: "The tests pass too." }]] } })
  const { chat, claude, call } = await employee(h)
  await call("start", { message: "Fix the build." })
  const [listed] = h.office.instruments.list(chat.id)
  const dir = path.join(h.office.paths.sessionDir(chat.id), "claude", listed!.id)
  const { r, claude: second, call: next } = await restart(h, claude, chat)
  await r.sessions.closeAll()
  expect((await next("send", { claude: "claude 1", message: "Run the tests." })).refused).toContain("office is stopping")
  await second.suspend()
  expect(readClaudeRecord(dir)!.state).toBe("interrupted")
  const { call: last } = await restart(r, second, chat)
  const sent = await last("send", { claude: "claude 1", message: "Run the tests." })
  expect(sent).toMatchObject({ status: "idle" })
  expect(sent.output.at(-1)).toEqual({ author: "claude", text: "The tests pass too." })
})

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const SHOT: Image = { bytes: Buffer.from(PNG_BASE64, "base64"), mime: "image/png", name: "shot.png" }
/** SHOT's id in its chat: the first 12 hex digits of its bytes' SHA-256. */
const SHOT_ID = createHash("sha256").update(SHOT.bytes).digest("hex").slice(0, 12)
/** A model Yian sends images to, served by the fake. */
const SEES = { provider: "vllm", model: "gpt-4o" }

/** minh's chat on a model that reads images, its replies scripted by `replies`, with Claude Code answering "A red
 *  dot.", and the owner's image SHOT sent to it once the chat is idle. */
async function shownImage(...replies: ScriptedReply[]) {
  const fake = await fakeLlm()
  fake.script({ content: "Seen." }, ...replies)
  const h = await makeHarness(fake, { claude: true, llmConfig: SEES, connections: { second: "gpt-4o" } })
  h.claude!.fake.set({ version: "2.1.325", turns: [[{ say: "A red dot." }]] })
  const s = await h.harness.startSession("minh", h.folder, { openedBy: "ngocbh" })
  await waitFor(() => h.store.getSession(s.id)?.status === "idle", { what: "the chat's first turn" })
  await h.harness.prompt(s.id, "Look at this.", { by: "ngocbh", images: [SHOT] })
  await waitFor(() => fake.requests().length === 1 && h.store.getSession(s.id)?.status === "idle", { what: "the reply" })
  return { fake, h, s }
}

/** What the fake Claude Code was sent as the user's messages, in order. */
const sentToClaude = (h: Awaited<ReturnType<typeof shownImage>>["h"]) =>
  h.claude!.fake.log().filter((e) => e.dir === "in" && e.msg?.type === "user").map((e) => e.msg!.message.content)

test("the employee sends Claude Code an image the owner sent the chat, by its label's id, after a fresh run too", async () => {
  const start = { name: "claude_start", arguments: { message: "What is this?", images: [SHOT_ID], wait: 30 } }
  const { fake, h, s } = await shownImage({ tool_calls: [start] }, { content: "Claude Code saw a red dot." })
  // Saved again with a key: another kind of login, which its run can't move to. The turn that finds it is lost, and
  // the chat goes on in a fresh run.
  await resave(h, fake, "office", "gpt-4o")
  await h.harness.prompt(s.id, "Ask Claude Code what it is.", { by: "ngocbh" })
  const rests = () => h.store.getSession(s.id)?.status === "idle" && !running(h.registry, s.id)
  await waitFor(() => h.store.getSession(s.id)!.run_ids.length === 2 && rests(), { what: "the fresh run" })
  await h.harness.prompt(s.id, "Ask Claude Code what it is.", { by: "ngocbh" })
  await waitFor(() => fake.requests().length === 3, { what: "the reply to the tool's" })
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(2)
  expect(sentToClaude(h)).toEqual([
    [
      { type: "text", text: '<authored_message author="@minh">\nWhat is this?\n</authored_message>' },
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
    ],
  ])
})

test("an id that names no image of the chat is refused naming it, and Claude Code never starts", async () => {
  const start = { name: "claude_start", arguments: { message: "What is this?", images: ["0123456789ab"] } }
  const { fake, h, s } = await shownImage({ tool_calls: [start] }, { content: "No such image." })
  await h.harness.prompt(s.id, "Ask Claude Code what it is.", { by: "ngocbh" })
  await waitFor(() => fake.requests().length === 3, { what: "the reply to the tool's" })
  expect(JSON.stringify(fake.requests()[2]!.messages)).toContain("no image 0123456789ab in this chat")
  expect(h.claude!.fake.log().filter((e) => e.dir === "start")).toEqual([])
})

for (const failed of [false, true]) {
  test(`a Claude Code turn in the background that ${failed ? "fails" : "completes"} shows as the office's line, with no handle`, async () => {
    const fake = await fakeLlm()
    const call = { name: "claude_start", arguments: { message: "Fix the build.", wait: 0 } }
    fake.script({ tool_calls: [call] }, { content: "Handed over." }, { content: "Noted." })
    const h = await makeHarness(fake, { claude: true })
    h.claude!.fake.set({ version: "2.1.325", turns: [[failed ? { fail: "API Error: 500 Internal server error", status: 500 } : { say: "The build is fixed." }]] })
    const s = await h.harness.startSession("minh", h.folder, { openedBy: "ngocbh" })
    await waitFor(() => h.store.getSession(s.id)?.status === "idle", { what: "the chat's first turn" })
    await h.harness.prompt(s.id, "Hand the build to Claude Code.", { by: "ngocbh" })
    const runs = () => h.store.getSession(s.id)!.run_ids
    const shown = () => h.transcript.messages(s.id, runs()).filter(isInstrumentNote).map((m) => (m.parts[0] as { text: string }).text)
    await waitFor(() => shown().length === 1 && h.store.getSession(s.id)?.status === "idle", { what: "the turn's end" })
    const [line] = shown()[0]!.split("\n")
    expect(line).toBe(`claude 1: the turn on \`Fix the build.\` ${failed ? 'failed: "Claude Code\'s turn failed: API Error: 500 Internal server error"' : "completed"}`)
    // Its agent reads yian's head, by which it names the call.
    const log = fs.readFileSync(path.join(h.office.paths.runs, runs().at(-1)!, "log.jsonl"), "utf8")
    expect(log).toMatch(/ended after \d+ s: done\.\\n\\nclaude 1: the turn on/)
  })
}
