/** One record of a chat's hosts for its terminal and its Claude Code sessions: the cards, answers and late allows of
 *  each through the chat harness, with the fake Claude Code asking as real ones do. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { APPROVAL_NO } from "@opencorp/protocol"
import { sessionOption } from "../../../src/runtime/questions/approval.ts"
import type { HostAnswer } from "../../../src/runtime/sandbox/proxy.ts"
import type { FakeClaudeScript } from "../../../src/testing/fake_claude.ts"
import { person } from "../../company/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { Heard, allGone, label } from "../claude/helpers.ts"
import { fakeLlm, makeHarness, noWorkersLeft, status, texts } from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)
afterAll(allGone)

const HOST = "registry.yarnpkg.com"
const CONNECTED = "(Bash completed with no output)"
const FILES = {
  "people/minh/person.yaml": person("minh", {
    tools: ["yian", "claude"],
    harness_policy: { filesystem: { write: "workspace" }, network: { ask: true } },
  }),
}

/** minh's chat at rest, opened by the CEO, whose Claude Code sessions each run `turns`. */
async function chatting(turns: NonNullable<FakeClaudeScript["turns"]>) {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { claude: true, files: FILES })
  h.claude!.fake.set({ version: "2.1.325", turns })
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
    /** A new Claude Code session of the chat's, working on "Go.": its id, and what each of its commands came to. */
    async claude() {
      const session = `01JA1H0000000000000000CA0${++started}`
      const observer = new Heard()
      await sessions.startInstrument(h.store.getSession(id)!, session, { observer, label, owner: CEO })
      await sessions.prompt(session, "Go.", { by: "minh" })
      const parts = () => sessions.messages(session).flatMap((m) => m.parts)
      const came = () => parts().flatMap((p) => (p.type === "tool" && p.state !== "running" ? [p.error ?? p.output] : []))
      return { session, came, done: () => waitFor(() => status(h, session) === "idle", { what: "its turn's end" }) }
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
