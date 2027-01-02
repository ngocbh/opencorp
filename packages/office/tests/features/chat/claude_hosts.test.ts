/** One record of a chat's hosts for its terminal and its Claude Code sessions: the cards, answers and late allows of
 *  each through the chat harness, with the fake Claude Code asking as real ones do. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { APPROVAL_NO, isInstrumentNote } from "@opencorp/protocol"
import { sessionOption } from "../../../src/runtime/questions/approval.ts"
import type { HostAnswer } from "../../../src/runtime/sandbox/proxy.ts"
import type { FakeClaudeScript } from "../../../src/testing/fake_claude.ts"
import { person } from "../../company/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { CEO } from "../../server/helpers.ts"
import type { ClaudeSessionsOptions } from "../../../src/features/claude/sessions.ts"
import { Heard, allGone, label, reopened } from "../claude/helpers.ts"
import { fakeLlm, makeHarness, noWorkersLeft, status, texts } from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)
afterAll(allGone)

const HOST = "registry.yarnpkg.com"
const CONNECTED = "(Bash completed with no output)"
const FILES = {
  "people/minh/person.yaml": person("minh", {
    tools: ["yian", "claude"],
    permissions: { filesystem: { write: "workspace" }, network: { ask: true } },
  }),
}

/** minh's chat at rest, opened by the CEO, whose Claude Code sessions each run `turns`; `options` change how the
 *  office runs them. */
async function chatting(turns: NonNullable<FakeClaudeScript["turns"]>, options?: ClaudeSessionsOptions) {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { claude: true, files: FILES })
  h.claude!.fake.set({ version: "2.1.325", turns })
  if (options !== undefined) reopened(h.claude!, options)
  const { id } = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => status(h, id) === "idle", { what: "the chat's first turn" })
  const sessions = h.office.claude!
  let started = 0
  return {
    fake, h, id, sessions,
    cards: () => h.store.hostCards(id),
    /** The chat's open card on `host`, once there is one. */
    card: (host = HOST) => waitFor(() => h.store.hostCards(id, { host, status: "open" })[0], { what: `a card on ${host}` }),
    /** As the terminal's proxy asks. */
    terminal: (host = HOST): Promise<HostAnswer> =>
      h.harness.askHost(id, host, { signal: new AbortController().signal, waitMs: 60_000 }),
    answer: (questionId: string, option: string) => h.harness.answer(questionId, option, "option", { by: CEO }),
    /** A new Claude Code session of the chat's, working on "Go.": its id, what its instrument heard, and what each of
     *  its commands came to. */
    async claude() {
      const session = `01JA1H0000000000000000CA0${++started}`
      const observer = new Heard()
      await sessions.startInstrument(h.store.getSession(id)!, session, { observer, label, owner: CEO })
      await sessions.prompt(session, "Go.", { by: "minh" })
      const parts = () => sessions.messages(session).flatMap((m) => m.parts)
      const came = () => parts().flatMap((p) => (p.type === "tool" && p.state !== "running" ? [p.error ?? p.output] : []))
      return { session, heard: observer, came, done: () => waitFor(() => status(h, session) === "idle", { what: "its turn's end" }) }
    },
  }
}

const denied = (host = HOST) => expect.stringContaining(`deny network-outbound ${host}:443 (user denied)`)

test("what the owner said of a host in the terminal holds in Claude Code, with no card there", async () => {
  const t = await chatting([[{ reach: HOST }, { reach: "pypi.org" }]])
  const asked = [t.terminal(), t.terminal("pypi.org")]
  await t.answer((await t.card()).id, sessionOption([HOST]))
  await t.answer((await t.card("pypi.org")).id, APPROVAL_NO)
  expect(await Promise.all(asked)).toEqual(["allowed", "refused"])
  const claude = await t.claude()
  await claude.done()
  expect(claude.came()).toEqual([CONNECTED, denied("pypi.org")])
  expect(t.cards()).toHaveLength(2)
})

test("what the owner said of a host in Claude Code holds in the terminal, with no card there", async () => {
  const t = await chatting([[{ reach: HOST }, { reach: "pypi.org" }]])
  const claude = await t.claude()
  const first = await t.card()
  expect(first.approval!.reason).toContain("Claude Code also connects if the name resolves to a private address")
  await t.answer(first.id, sessionOption([HOST]))
  await t.answer((await t.card("pypi.org")).id, APPROVAL_NO)
  await claude.done()
  expect(claude.came()).toEqual([CONNECTED, denied("pypi.org")])
  expect([await t.terminal(), await t.terminal("pypi.org")]).toEqual(["allowed", "refused"])
  expect(t.cards()).toHaveLength(2)
  // In time, so nobody is told to try again.
  expect(JSON.stringify(t.fake.requests())).not.toContain("If a command failed because")
})

test("two Claude Code sessions and the terminal that wait for one host share its card", async () => {
  const t = await chatting([[{ reach: HOST }]])
  const [one, two] = [await t.claude(), await t.claude()]
  const card = await t.card()
  const terminal = t.terminal()
  await waitFor(() => t.h.claude!.fake.log().filter((e) => e.dir === "out" && e.msg?.type === "control_request").length === 2, {
    what: "both sessions' requests",
  })
  await Bun.sleep(100)
  expect([one.came(), two.came(), t.cards().length]).toEqual([[], [], 1])
  // One item each, on the card they share.
  expect([one, two].map((claude) => claude.heard.waits.at(-1)!.map((item) => item.id))).toEqual([[card.id], [card.id]])
  await t.answer(card.id, sessionOption([HOST]))
  await Promise.all([one.done(), two.done()])
  expect([one.came(), two.came(), await terminal]).toEqual([[CONNECTED], [CONNECTED], "allowed"])
})

test("an allow after the command gave up tells the employee, once, though Claude Code still works", async () => {
  const t = await chatting([[{ reach: HOST, gives_up: 0.3 }, { sleep: 30 }]])
  const claude = await t.claude()
  const card = await t.card()
  await waitFor(() => claude.came().length === 1, { what: "the command's end" })
  // The session's answer to the request it gave up.
  await waitFor(() => t.h.claude!.fake.log().some((e) => e.dir === "in" && e.msg?.type === "control_response"), {
    what: "the denial",
  })
  t.fake.script({ match: "If a command failed because", content: "Trying again." })
  await t.answer(card.id, sessionOption([HOST]))
  await waitFor(() => texts(t.h, t.id).includes("Trying again."), { what: "the employee's reply" })
  expect(status(t.h, claude.session)).toBe("busy")
})

test("Claude Code exiting while a card is open leaves the card to a late allow, which tells the employee", async () => {
  const t = await chatting([[{ reach: HOST }]])
  const claude = await t.claude()
  const card = await t.card()
  process.kill(t.sessions.get(claude.session)!.proc!.pid, "SIGKILL")
  await waitFor(() => t.sessions.get(claude.session)!.proc === null, { what: "the exit" })
  expect(t.h.store.getQuestion(card.id)!.status).toBe("open")
  t.fake.script({ match: "If a command failed because", content: "Trying again." })
  await t.answer(card.id, sessionOption([HOST]))
  await waitFor(() => texts(t.h, t.id).includes("Trying again."), { what: "the employee's reply" })
})

test("dontAsk refuses Claude Code's hosts with no card, and a switch to it refuses the one that waits", async () => {
  const t = await chatting([[{ reach: HOST }, { reach: "pypi.org" }]])
  const claude = await t.claude()
  const card = await t.card()
  await t.h.harness.setMode(t.id, "dontAsk", { by: CEO })
  await claude.done()
  expect(claude.came()).toEqual([denied(), denied("pypi.org")])
  expect(t.cards().map((q) => [q.id, q.answered_by])).toEqual([[card.id, null]])
})

test("a Claude Code session waits on its host's card in the chat, on the chat's approver, until they allow it", async () => {
  const t = await chatting([[{ reach: HOST }]])
  const claude = await t.claude()
  const card = await t.card()
  await waitFor(() => claude.heard.states.at(-1) === "waiting", { what: "the session to wait" })
  expect(claude.heard.waits.at(-1)).toEqual([
    { id: card.id, kind: "host", needs: "approval", by: CEO, since: card.created_at, text: HOST },
  ])
  expect(claude.heard.waitingOn).toEqual([1])
  expect(t.h.store.getSession(claude.session)).toMatchObject({ status: "waiting", waiting_on: [CEO] })
  await t.answer(card.id, sessionOption([HOST]))
  await claude.done()
  expect(claude.heard.waits.at(-1)).toEqual([])
  expect(t.h.store.getSession(claude.session)).toMatchObject({ status: "idle", waiting_on: [] })
  expect(claude.came()).toEqual([CONNECTED])
})

test("once Claude Code gives a host up unanswered, its session waits on nothing, says why in its transcript, and leaves the card open", async () => {
  const t = await chatting([[{ reach: HOST }, { say: "No luck." }]], { hostWaitMs: 300 })
  const claude = await t.claude()
  const card = await t.card()
  await waitFor(() => claude.heard.states.at(-1) === "waiting", { what: "the session to wait" })
  await claude.done()
  expect(claude.heard.waits.at(-1)).toEqual([])
  expect(claude.heard.states.slice(claude.heard.states.indexOf("waiting"))).toEqual(["waiting", "busy", "idle"])
  expect(claude.came()).toEqual([denied()])
  expect(claude.heard.said().join("\n")).toContain(
    `Claude Code refused SandboxNetworkAccess: nobody answered for ${HOST} within 0.3 seconds, and its card stays open`,
  )
  expect(t.h.store.getQuestion(card.id)!.status).toBe("open")
})

test("a No to a host Claude Code waits on shows in its transcript, and the session goes on", async () => {
  const t = await chatting([[{ reach: HOST }, { say: "No luck." }]])
  const claude = await t.claude()
  await t.answer((await t.card()).id, APPROVAL_NO)
  await claude.done()
  expect(claude.heard.waits.at(-1)).toEqual([])
  expect(claude.heard.said().join("\n")).toContain(`Claude Code refused SandboxNetworkAccess: ${HOST} was refused`)
})

/** The notes the chat's transcript shows, as `[label, text]`. */
const shown = (t: Awaited<ReturnType<typeof chatting>>) =>
  t.h.transcript
    .messages(t.id, t.h.store.getSession(t.id)!.run_ids)
    .filter((message) => isInstrumentNote(message))
    .map((message) => [
      message.instrument!.name,
      message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    ] as const)

/** The last tool reply the employee's model read, as its newest request holds it. */
const toolReply = (fake: Awaited<ReturnType<typeof fakeLlm>>) =>
  JSON.parse(String((fake.requests().at(-1)!.messages as Record<string, any>[]).filter((m) => m.role === "tool").at(-1)!.content))

test("the employee's history of a Claude Code session names the host it waits on and who must allow it, until they do", async () => {
  const t = await chatting([[{ reach: HOST }, { say: "Installed." }]])
  /** The employee's reply to `message`, once the chat shows it, after the tool `call` it makes first. */
  const asked = async (message: string, call: { name: string; arguments: Record<string, unknown> }, reply: string) => {
    t.fake.script({ tool_calls: [call] }, { content: reply })
    await t.h.harness.prompt(t.id, message, { by: CEO })
    await waitFor(() => texts(t.h, t.id).includes(reply), { what: `the employee's ${JSON.stringify(reply)}` })
  }
  const history = { name: "claude_history", arguments: { claude: "claude 1", wait: 0 } }
  await asked("Hand it to Claude Code.", { name: "claude_start", arguments: { message: "Install it.", wait: 0 } }, "Handed over.")
  const card = await t.card()
  const [listed] = t.h.office.instruments.list(t.id)
  await waitFor(() => status(t.h, listed!.id) === "waiting", { what: "Claude Code's session to wait" })
  await asked("Where is it at?", history, "It waits for a host.")
  expect(toolReply(t.fake)).toMatchObject({
    claude: "claude 1",
    status: "waiting",
    pending: [{ kind: "host", needs: "approval", by: "Hong Ngoc Bui (owner)", since: card.created_at, text: HOST }],
  })
  expect(t.h.office.instruments.list(t.id)[0]).toMatchObject({ kind: "claude", status: "waiting", waiting: "approval" })
  expect(t.h.store.getSession(listed!.id)).toMatchObject({ status: "waiting", waiting_on: [CEO] })
  // The employee is told of the turn's end, and replies.
  t.fake.script({ content: "It is installed." })
  await t.answer(card.id, sessionOption([HOST]))
  await waitFor(() => texts(t.h, t.id).includes("It is installed."), { what: "the employee's reply to the turn's end" })
  await asked("And now?", history, "Nothing waits.")
  const after = toolReply(t.fake)
  expect(after).toMatchObject({ claude: "claude 1", status: "idle" })
  expect("pending" in after).toBe(false)
  expect(t.h.office.instruments.list(t.id)[0]).toMatchObject({ status: "idle", waiting: null })
})

/** What a client that watched the chat shows that says `text`: each message as last sent, without the removed. */
const live = (t: Awaited<ReturnType<typeof chatting>>, text: string) => {
  const messages = new Map<string, string>()
  for (const { type, session_id, data } of t.h.lives) {
    if (session_id !== t.id) continue
    if (type === "message.updated") messages.set(String(data.id), JSON.stringify(data.parts))
    if (type === "message.removed") messages.delete(String(data.id))
  }
  return [...messages.values()].filter((parts) => parts.includes(text))
}

/** minh's chat whose Claude Code turn, in the background, waits on a host's card, its note unread and the chat at rest. */
async function noted() {
  const t = await chatting([[{ sleep: 1 }, { reach: HOST }, { say: "Installed." }]])
  t.fake.script(
    { tool_calls: [{ name: "claude_start", arguments: { message: "Install it.", wait: 0 } }] },
    { content: "Handed over." },
  )
  await t.h.harness.prompt(t.id, "Hand it to Claude Code.", { by: CEO })
  await waitFor(() => texts(t.h, t.id).includes("Handed over."), { what: "the employee's reply" })
  const asked = await t.card()
  const notes = () => shown(t).filter(([, text]) => text.includes("needs approval"))
  await waitFor(() => notes().length === 1, { what: "the note" })
  return { ...t, asked, notes }
}

test("the employee's run gets one quiet note of the host its background Claude Code turn waits on, which the chat shows and its next turn reads", async () => {
  const t = await noted()
  const line = `claude 1 needs approval from Hong Ngoc Bui (owner): host ${HOST}`
  // Signed by its tool: it moved before its session had a name.
  expect(t.notes()).toEqual([["claude_start 1", line]])
  await Bun.sleep(300)
  // Quiet: the person has the card, so the employee isn't woken.
  const before = t.fake.requests().length
  expect(JSON.stringify(t.fake.requests())).not.toContain("needs approval")
  t.fake.script({ content: "It waits for you." })
  await t.h.harness.prompt(t.id, "Where is it at?", { by: CEO })
  await waitFor(() => texts(t.h, t.id).includes("It waits for you."), { what: "the next reply" })
  expect(t.fake.requests()).toHaveLength(before + 1)
  expect(JSON.stringify(t.fake.requests().at(-1)).split("needs approval")).toHaveLength(2)
  // The note isn't the call's end, which comes as it would.
  t.fake.script({ content: "It is installed." })
  await t.answer(t.asked.id, sessionOption([HOST]))
  await waitFor(() => texts(t.h, t.id).includes("It is installed."), { what: "the reply to the turn's end" })
  expect(shown(t).map(([, text]) => text.split("\n")[0])).toEqual([line, "claude 1: the turn on `Install it.` completed"])
})

test("a host's note that Esc holds back goes with the person's next message, and shows once", async () => {
  const t = await noted()
  await t.h.harness.interrupt(t.id, { by: CEO })
  await waitFor(() => t.notes().length === 0, { what: "the hold to take it back" })
  t.fake.script({ content: "It waits for you." })
  await t.h.harness.prompt(t.id, "Where is it at?", { by: CEO })
  await waitFor(() => texts(t.h, t.id).includes("It waits for you."), { what: "the next reply" })
  expect(t.notes()).toHaveLength(1)
  expect(JSON.stringify(t.fake.requests().at(-1)).split("needs approval")).toHaveLength(2)
  expect(live(t, "needs approval")).toHaveLength(1)
})

test("a host's note whose reply fails goes to each fresh run, which reads it once, and shows once", async () => {
  const t = await noted()
  const before = t.fake.requests().length
  t.fake.script({ error: 400 }, { error: 400 }, { content: "It waited for you." })
  const runs = () => t.h.store.getSession(t.id)!.run_ids.length
  for (const text of ["Where is it at?", "And now?"]) {
    const had = runs()
    await t.h.harness.prompt(t.id, text, { by: CEO })
    await waitFor(() => runs() > had && status(t.h, t.id) === "idle", { what: "the fresh run" })
  }
  await t.h.harness.prompt(t.id, "Try once more.", { by: CEO })
  await waitFor(() => texts(t.h, t.id).includes("It waited for you."), { what: "the reply" })
  const asked = t.fake.requests().slice(before).map((request) => JSON.stringify(request).split("needs approval").length - 1)
  expect(asked).toEqual([1, 1, 1])
  expect(t.notes()).toHaveLength(1)
  expect(live(t, "needs approval")).toHaveLength(1)
})
