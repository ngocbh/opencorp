/** Host cards through the chat harness: what the employee's model reads of a late allow, what Esc, a mode switch, End,
 *  a restart and the chat's other cards do to one, and a sandboxed command that waits for its answer. */
import http from "node:http"
import net from "node:net"
import { afterAll, expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { stringify } from "yaml"
import { APPROVAL_NO, type Message } from "@opencorp/protocol"
import { sessionOption } from "../../../src/runtime/questions/approval.ts"
import { HOLDER_TOOLS, type HostAnswer, OfficeProxy } from "../../../src/runtime/sandbox/proxy.ts"
import { resolveTools } from "../../../src/runtime/service/programs.ts"
import type { QuestionRecord } from "../../../src/runtime/store/store.ts"
import { person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { shortDir, waitFor } from "../../helpers.ts"
import { sandboxAvailable } from "../../runtime/sandbox/helpers.ts"
import { fakeLlm, type HarnessOffice, makeHarness, newSession, noWorkersLeft, runLog, status, texts, toolResults } from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

const HOST = "registry.yarnpkg.com"
const CHAT = "You work in the office alongside"
const LATE = `@${CEO} allowed "${HOST}" for this session. If a command failed because it couldn't reach it, run it again.`

type Fake = Awaited<ReturnType<typeof fakeLlm>>

/** A company where minh's list is `network` and his commands `allowed` run without a card. */
function files(network: Record<string, unknown>, ...allowed: string[]) {
  const rules = allowed.map((pattern) => ({ effect: "allow", kind: "command", pattern }))
  return {
    "people/minh/person.yaml": person("minh", { harness_policy: { filesystem: { write: "workspace" }, network } }),
    ...(rules.length > 0 ? { "people/minh/rules.yaml": stringify({ rules }) } : {}),
  }
}

/** Starts minh's chat, opened by the CEO, and waits for its first turn; returns its id. */
async function chat(h: HarnessOffice): Promise<string> {
  const { id } = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => status(h, id) === "idle", { what: "the first turn" })
  return id
}

const ask = (h: HarnessOffice, id: string, host = HOST, waitMs = 60_000): Promise<HostAnswer> =>
  h.harness.askHost(id, host, { signal: new AbortController().signal, waitMs })

/** Chat `id`'s open host card on `host`, once there is one. */
const card = (h: HarnessOffice, id: string, host = HOST): Promise<QuestionRecord> =>
  waitFor(() => h.store.hostCards(id, { host, status: "open" })[0], { what: `a card on ${host}` })

const allow = (h: HarnessOffice, q: QuestionRecord) =>
  h.harness.answer(q.id, sessionOption(q.approval!.rules), "option", { by: CEO })

/** How many of the chat's messages to the model say the host was allowed late. */
const toldTimes = (fake: Fake) => JSON.stringify(fake.requests().at(-1)!.messages).split("If a command failed because").length - 1

test("a late allow wakes the employee with one message, signed by the office; an allow in time sends none", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: files({ ask: true }) })
  const id = await chat(h)
  const before = fake.requests().length
  const inTime = ask(h, id, "pypi.org")
  const first = await card(h, id, "pypi.org")
  expect(h.store.getSession(id)).toMatchObject({ status: "waiting", waiting_on: [CEO] })
  await allow(h, first)
  expect(await inTime).toBe("allowed")
  await waitFor(() => h.store.getQuestion(first.id)!.status === "consumed" && status(h, id) === "idle", { what: "the rest" })
  expect(fake.requests()).toHaveLength(before)

  expect(await ask(h, id, HOST, 20)).toBe("unanswered")
  fake.script({ match: "If a command failed because", content: "Running it again." })
  const late = await card(h, id)
  await allow(h, late)
  await waitFor(() => texts(h, id).includes("Running it again.") && status(h, id) === "idle", { what: "the reply" })
  expect(h.store.getQuestion(late.id)!.status).toBe("consumed")
  expect(toldTimes(fake)).toBe(1)
  // The employee reads it as the office's, and so do the people who watch.
  const said = (await h.harness.messages(id)).filter((m: Message) => JSON.stringify(m.parts).includes("allowed"))
  expect(said.map((m) => [m.role, m.author, m.parts.map((p) => (p.type === "text" ? p.text : p.type))])).toEqual([
    ["user", "office", [LATE]],
  ])
})

test("a card answered after a restart still tells the employee once, and the host stays allowed", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: files({ ask: true }) })
  const id = await chat(h)
  expect(await ask(h, id, HOST, 20)).toBe("unanswered")
  await (await h.reopen()).restore()
  await waitFor(() => status(h, id) === "waiting", { what: "the restored chat" })
  fake.script({ match: "If a command failed because", content: "Again." })
  await allow(h, await card(h, id))
  await waitFor(() => texts(h, id).includes("Again.") && status(h, id) === "idle", { what: "the reply" })
  const requests = fake.requests().length
  await (await h.reopen()).restore()
  expect(await ask(h, id)).toBe("allowed")
  await waitFor(() => status(h, id) === "idle", { what: "the next office" })
  expect([fake.requests().length, toldTimes(fake)]).toEqual([requests, 1])
})

test("an allow the office stopped on before it told the employee is told at the next start, once", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: files({ ask: true }) })
  const id = await chat(h)
  expect(await ask(h, id, HOST, 20)).toBe("unanswered")
  const q = await card(h, id)
  await h.harness.closeAll()
  h.store.answerQuestion(q.id, sessionOption([HOST]), "option", { person: CEO })
  fake.script({ match: "If a command failed because", content: "Again." })
  await (await h.reopen()).restore()
  await waitFor(() => texts(h, id).includes("Again.") && status(h, id) === "idle", { what: "the reply" })
  await waitFor(() => h.store.getQuestion(q.id)!.status === "consumed", { what: "the card consumed" })
  await (await h.reopen()).restore()
  await waitFor(() => status(h, id) === "idle", { what: "the next office" })
  expect(toldTimes(fake)).toBe(1)
})

/** A chat in ask mode whose reply is held on a command's card while a connection waits on a host's. */
async function both() {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: files({ ask: true }), questions: true })
  const id = await chat(h)
  await h.harness.setMode(id, "ask", { by: CEO })
  fake.script(
    { match: CHAT, tool_calls: [{ name: "terminal_run", arguments: { command: "make", why: "as asked" } }] },
    { match: CHAT, content: "Fine." },
  )
  await h.harness.prompt(id, "build it")
  const command = await waitFor(
    () => h.store.listQuestions({ sessionId: id, status: "open" }).find((q) => q.approval?.kind === "command"),
    { what: "the command's card" },
  )
  const asked = ask(h, id)
  return { fake, h, id, command, asked, host: await card(h, id) }
}

test("a No to a command leaves the host's card open", async () => {
  const { h, id, command, asked, host } = await both()
  await h.harness.answer(command.id, "use npm", "text", { by: CEO })
  await waitFor(() => texts(h, id).includes("Fine."), { what: "the reply" })
  expect(h.store.getQuestion(host.id)!.status).toBe("open")
  await allow(h, host)
  expect(await asked).toBe("allowed")
})

test("a No to a host leaves the command's card open", async () => {
  const { h, command, asked, host } = await both()
  await h.harness.answer(host.id, APPROVAL_NO, "option", { by: CEO })
  expect(await asked).toBe("refused")
  await waitFor(() => h.store.getQuestion(host.id)!.status === "consumed", { what: "the host's answer" })
  expect(h.store.getQuestion(command.id)!.status).toBe("open")
})

test("Esc on the host's card stops the chat's turn and refuses what waits; the next connection asks again", async () => {
  const { h, id, command, asked, host } = await both()
  expect((await h.office.cards!.stop(host.id, { by: CEO })).answer_kind).toBe("interrupted")
  expect(await asked).toBe("closed")
  await waitFor(() => h.store.getQuestion(command.id)!.answer_kind === "interrupted", { what: "the turn's stop" })
  await waitFor(() => status(h, id) === "idle", { what: "the rest" })
  void ask(h, id, HOST, 20)
  expect((await card(h, id)).id).not.toBe(host.id)
})

test("Esc on a chat at rest closes its host card, and starts no turn", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: files({ ask: true }) })
  const id = await chat(h)
  const asked = ask(h, id)
  const q = await card(h, id)
  const before = fake.requests().length
  await h.harness.interrupt(id, { by: CEO })
  expect(await asked).toBe("closed")
  await waitFor(() => status(h, id) === "idle", { what: "the rest" })
  expect([h.store.getQuestion(q.id)!.answer_kind, fake.requests().length]).toEqual(["interrupted", before])
})

test("a switch to dontAsk refuses the open host cards, and asks no more", async () => {
  const { h, id, asked, host } = await both()
  await h.harness.setMode(id, "dontAsk", { by: CEO })
  expect(await asked).toBe("closed")
  expect(h.store.getQuestion(host.id)!.answered_by).toBeNull()
  expect(await ask(h, id)).toBe("unasked")
  expect(h.store.hostCards(id)).toHaveLength(1)
})

test("a chat that ends refuses what waits, and its card goes stale", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: files({ ask: true }) })
  const id = await chat(h)
  const asked = ask(h, id)
  const q = await card(h, id)
  await h.harness.end(id)
  expect(await asked).toBe("closed")
  expect(h.store.getQuestion(q.id)!.status).toBe("stale")
  expect(await ask(h, id)).toBe("unasked")
})

test("only the approver answers a host's card, and only with what it offers", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: files({ ask: true }), questions: true })
  const id = await chat(h)
  const asked = ask(h, id)
  const q = await card(h, id)
  await expect(h.office.cards!.answer(q.id, APPROVAL_NO, "option", { by: "minh" })).rejects.toMatchObject({ status: 403 })
  for (const answer of ["Yes", sessionOption(["evil.example.com"])])
    await expect(h.office.cards!.answer(q.id, answer, "option", { by: CEO })).rejects.toMatchObject({ status: 422 })
  expect(h.store.getQuestion(q.id)!.status).toBe("open")
  await h.office.cards!.answer(q.id, APPROVAL_NO, "option", { by: CEO })
  expect(await asked).toBe("refused")
})

test("the terminal's lease asks only where network.ask is on, even with no host listed", async () => {
  for (const [network, want] of [
    [{ hosts: ["a.example.com"] }, [1, false]],
    [{ hosts: ["a.example.com"], ask: true }, [1, true]],
    [{ ask: true }, [0, true]],
    [{ hosts: [] }, null],
    [true, null],
  ] as const) {
    const h = await makeHarness(await fakeLlm(), { files: files(network as never) })
    const leases: unknown[] = []
    h.office.proxy = {
      lease: (_session, grant, ask) => {
        leases.push([grant.rules.length, ask !== undefined])
        return { route: () => Promise.reject(new Error("none")), onBlocked: () => () => {}, hangUps: async () => {}, release: async () => {} }
      },
      stop: async () => {},
    }
    await h.harness.spec(h.store.getSession(await newSession(h))!)
    expect(leases).toEqual(want === null ? [] : [[...want]])
  }
})

const PROGRAMS = resolveTools({ PATH: process.env.PATH })
const ROUTABLE = process.platform !== "linux" || HOLDER_TOOLS.every((name) => PROGRAMS[name] !== undefined)

test.if(sandboxAvailable() && ROUTABLE)(
  "a command's curl to an unlisted host waits for its card, connects once allowed, and doesn't ask again; a No is named",
  async () => {
    const server = http.createServer((_, response) => response.end("hello"))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    onTestFinished(() => void server.close())
    const { port } = server.address() as net.AddressInfo
    const url = `http://${HOST}:${port}/`
    const curl = (to: string) => `curl -sS ${to}`
    const fake = await fakeLlm()
    const run = (id: string, command: string, after: string) => ({
      match: after, tool_calls: [{ id, name: "terminal_run", arguments: { command, why: "as asked", wait: 50 } }],
    })
    fake.script(
      run("call_a", curl(url), CHAT),
      run("call_b", curl(url), '"tool_call_id":"call_a"'),
      run("call_c", curl("http://evil.example.com/"), '"tool_call_id":"call_b"'),
      { match: '"tool_call_id":"call_c"', content: "Done." },
    )
    const h = await makeHarness(fake, { files: files({ ask: true }, "curl *") })
    const proxy = new OfficeProxy({
      dir: shortDir, tools: PROGRAMS, track: () => () => {}, log: () => {},
      lookup: async () => ["93.184.216.34"],
      connect: (_address, to) => net.connect({ host: "127.0.0.1", port: to }),
    })
    onTestFinished(() => proxy.stop())
    h.office.proxy = proxy
    const id = await chat(h)
    await h.harness.prompt(id, "fetch it")
    await allow(h, await card(h, id))
    await h.harness.answer((await card(h, id, "evil.example.com")).id, APPROVAL_NO, "option", { by: CEO })
    await waitFor(() => texts(h, id).includes("Done.") && status(h, id) === "idle", { what: "the reply" })
    const outputs = (await toolResults(h, id)).map((r) => (JSON.parse(r.output!) as { output: string }).output)
    expect(outputs[0]).toEndWith("hello")
    expect(outputs[1]).toEndWith("hello")
    expect(outputs[2]).toContain("the owner said no to evil.example.com:80 for this chat. Don't try it again.]")
    expect(h.store.hostCards(id).map((q) => q.approval!.action)).toEqual(["evil.example.com", HOST])
    expect(runLog(h, id)).not.toContain("If a command failed because")
  },
)
