/** A chat's host cards: which connections wait, what each answer does to them, to the next ones and to the employee,
 *  and what survives a restart. `HostCards` over a real store and company repo, and an actor these tests play. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { APPROVAL_NO } from "@opencorp/protocol"
import { CompanyGit } from "../../../src/company/git.ts"
import { HostCards, type HostCardsHost, MAX_HOST_CARDS } from "../../../src/features/chat/host_cards.ts"
import { alwaysOption, sessionOption } from "../../../src/runtime/questions/approval.ts"
import type { HostAnswer, HostWait } from "../../../src/runtime/sandbox/proxy.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { QuestionRecord } from "../../../src/runtime/store/store.ts"
import { CEO } from "../../server/helpers.ts"
import { git } from "../../company/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { chatOffice, fakeLlm, newSession, noWorkersLeft } from "./helpers.ts"

setDefaultTimeout(30_000)
afterAll(noWorkersLeft)

const RUN = "run-hosts"
const HOST = "registry.yarnpkg.com"
/** Far longer than a test: an ask that must not wait out. */
const LONG = 60_000
const PERSON_YAML = "people/minh/person.yaml"
const ASKS = `# Minh
handle: minh
name: Minh
kind: agent
title: Engineer
manager: lan
permissions:
  network:
    hosts: [registry.npmjs.org]  # npm
    ask: true
`
const FILES = {
  [PERSON_YAML]: ASKS,
  "people/lan/person.yaml": { handle: "lan", name: "Lan", kind: "human", title: "Lead", manager: CEO },
  "people/ann/person.yaml": { handle: "ann", name: "Ann", kind: "human", title: "Designer", manager: CEO },
}

/** The host cards of a new chat of minh's opened by `approver`, whose posted jobs run in order as an actor's queue runs
 *  them. `told` and `notices` are what the employee and the people watching got; `restart` gives the cards of the next
 *  office over the same store. */
async function hosts({ approver = CEO, files = {} }: { approver?: string | null; files?: Record<string, unknown> } = {}) {
  const o = await chatOffice(await fakeLlm(), { files: { ...FILES, ...files } })
  const { store } = o.office
  const sid = await newSession(o, { openedBy: approver })
  const told: { text: string; key: string; by: unknown }[] = []
  const notices: string[] = []
  const logs: string[] = []
  const state = { run: RUN as string | null, approver, git: o.office.git as CompanyGit, tell: async () => true, stopping: false }
  let queue = Promise.resolve()
  const host: HostCardsHost = {
    store,
    get git() {
      return state.git
    },
    session: () => store.getSession(sid)!,
    liveRun: () => state.run,
    approver: () => state.approver,
    raise: (card) => void store.addQuestion(card),
    tell: async (text, { key, by }) => {
      // As the actor's: it waits for the job that called it.
      await queue
      const took = await state.tell()
      // As Yian takes a key: once.
      if (took && !told.some((each) => each.key === key)) told.push({ text, key, by })
      return took
    },
    notice: (text) => void notices.push(text),
    post: (_label, job) => {
      queue = queue.then(async () => void (await job()))
    },
    settle: () => {},
    log: (line) => void logs.push(line),
  }
  let cards = new HostCards(host)
  store.addListener((event) => {
    const card = event.data as QuestionRecord
    if (event.type === "question.updated" && !state.stopping && card.approval?.kind === "host") cards.changed(card)
  })
  const open = () => store.hostCards(sid, { status: "open" })
  const h = {
    o, store, sid, told, notices, logs, state, open,
    ask: (name: string, waitMs = LONG, signal = new AbortController().signal) => cards.ask(name, { signal, waitMs }),
    /** Asks as a caller that hears of the card it waits on does: `heard` is each card it was told of. */
    asks(name: string, { waitMs = LONG, signal = new AbortController().signal, onCard }: Partial<HostWait> = {}) {
      const heard: Parameters<NonNullable<HostWait["onCard"]>>[0][] = []
      const asked = cards.ask(name, { signal, waitMs, onCard: onCard ?? ((card) => void heard.push(card)) })
      return { asked, heard }
    },
    closeOpen: (why: "interrupted" | "dontAsk") => cards.closeOpen(why),
    /** The open card on `name`, once there is one. */
    card: (name = HOST) => waitFor(() => open().find((q) => q.approval!.action === name), { what: `a card on ${name}` }),
    /** Answers the open card on `name` with its option `pick` as the approver, and waits until it was acted on. */
    async answer(pick: "session" | "always" | "no", name = HOST): Promise<QuestionRecord> {
      const card = await h.card(name)
      const option = { session: sessionOption([name]), always: alwaysOption([name], "minh"), no: APPROVAL_NO }[pick]
      store.answerQuestion(card.id, option, "option", { person: card.addressee })
      await h.settled()
      return store.getQuestion(card.id)!
    },
    /** Waits for the posted jobs, and the message one sends. */
    async settled(): Promise<void> {
      for (let i = 0; i < 5; i++) {
        await queue
        await Bun.sleep(1)
      }
    },
    /** The office stops, its connections gone, and the next one starts. */
    restart(): HostCards {
      cards = new HostCards(host)
      return cards
    },
    yaml: () => git(o.office.paths.company, "show", `HEAD:${PERSON_YAML}`),
  }
  return h
}

/** Whether `asked` still waits. */
const waits = async (asked: Promise<HostAnswer>) =>
  (await Promise.race([asked, Bun.sleep(30).then(() => "waits" as const)])) === "waits"

test("an unlisted host raises one card, with no plain Yes, and the connection waits for its answer", async () => {
  const h = await hosts()
  const asked = h.ask("Registry.YarnPKG.com.")
  const card = await h.card()
  expect(card).toMatchObject({
    source: "approval", call_id: null, run_id: RUN, asker: "minh", addressee: CEO, question: HOST,
    title: "@minh wants to reach a host",
    options: [sessionOption([HOST]), alwaysOption([HOST], "minh"), "No"],
    approval: {
      kind: "host", tool: "network", action: HOST, rules: [HOST],
      reason:
        "it isn't in network.hosts for @minh. Allowing it opens every port, and commands can send it anything they " +
        "can read.",
    },
  })
  expect(await waits(asked)).toBe(true)
  expect(await h.answer("session")).toMatchObject({ status: "consumed", answered_by: CEO })
  expect(await asked).toBe("allowed")
  // In time, so nobody is told; and it lasts, with no second card.
  expect([h.told, h.notices]).toEqual([[], []])
  expect(await h.ask(HOST)).toBe("allowed")
  expect(h.store.hostCards(h.sid)).toHaveLength(1)
  expect(h.yaml()).toBe(ASKS.trim())
})

test("the card of an employee who uses Claude Code, at their chat's commit or at HEAD, warns that it reaches private addresses", async () => {
  const uses = `${ASKS}tools: [yian, claude]\n`
  const warning = " @minh's Claude Code also connects if the name resolves to a private address on your network."
  const plain = "commands can send it anything they can read."
  /** The end of the reason on the card of a chat started with person file `then`, once HEAD has `head`. */
  const reason = async (then: string, head: string) => {
    const h = await hosts({ files: { [PERSON_YAML]: then } })
    if (head !== then) {
      fs.writeFileSync(path.join(h.o.office.paths.company, PERSON_YAML), head)
      await h.o.office.git.commit([PERSON_YAML], CEO)
    }
    const asked = h.ask(HOST)
    const { approval } = await h.card()
    await h.answer("no")
    await asked
    return approval!.reason.slice(approval!.reason.indexOf(plain))
  }
  expect(await reason(uses, uses)).toBe(plain + warning)
  expect(await reason(uses, ASKS)).toBe(plain + warning)
  expect(await reason(ASKS, uses)).toBe(plain + warning)
  expect(await reason(ASKS, ASKS)).toBe(plain)
})

test("connections to one host share its card, and two that race across the HEAD read raise one", async () => {
  const h = await hosts()
  const root = h.o.office.git.root
  /** A clone whose HEAD reads wait until `go`. */
  let go!: () => void
  const gate = new Promise<void>((resolve) => (go = resolve))
  let reading = 0
  class Slow extends CompanyGit {
    override async readHead(): Promise<string> {
      reading += 1
      await gate
      return super.readHead()
    }
  }
  h.state.git = new Slow(root, path.join(path.dirname(root), "slow"))
  const asked = [h.ask(HOST), h.ask(HOST), h.ask(HOST)]
  expect(reading).toBe(3)
  go()
  await h.card()
  const joined = h.ask(HOST)
  expect(await waits(Promise.race([...asked, joined]))).toBe(true)
  expect(h.store.hostCards(h.sid)).toHaveLength(1)
  await h.answer("session")
  expect(await Promise.all([...asked, joined])).toEqual(["allowed", "allowed", "allowed", "allowed"])
})

test("a No lasts for the session, whatever is asked next, and leaves the other hosts' cards open", async () => {
  const h = await hosts()
  const [yarn, pypi] = [h.ask(HOST), h.ask("pypi.org")]
  await h.card("pypi.org")
  await h.answer("no")
  expect(await yarn).toBe("refused")
  expect(await h.ask(HOST)).toBe("refused")
  expect(h.open().map((card) => card.approval!.action)).toEqual(["pypi.org"])
  expect(await waits(pypi)).toBe(true)
  expect(h.told).toEqual([])
  await h.answer("no", "pypi.org")
  await pypi
})

test("a typed answer is a No too", async () => {
  const h = await hosts()
  const asked = h.ask(HOST)
  h.store.answerQuestion((await h.card()).id, "use npm", "text", { person: CEO })
  expect([await asked, await h.ask(HOST)]).toEqual(["refused", "refused"])
})

test("a connection that waits out is refused with its card left open, and a late allow tells the employee once", async () => {
  const h = await hosts()
  expect(await h.ask(HOST, 20)).toBe("unanswered")
  const card = await h.answer("session")
  expect(card.status).toBe("consumed")
  expect(h.told).toEqual([
    {
      text:
        `@${CEO} allowed "${HOST}" for this session. If a command failed because it couldn't reach it, run it again.`,
      key: `host:${card.id}`,
      by: { kind: "host", name: "office" },
    },
  ])
  expect(await h.ask(HOST)).toBe("allowed")
  h.restart().resume()
  await h.settled()
  expect(h.told).toHaveLength(1)
})

test("a late No tells nobody", async () => {
  const h = await hosts()
  expect(await h.ask(HOST, 20)).toBe("unanswered")
  expect((await h.answer("no")).status).toBe("consumed")
  expect([h.told, await h.ask(HOST)]).toEqual([[], "refused"])
})

test("a retry that still waits when the allow comes connects, and nobody is told", async () => {
  const h = await hosts()
  expect(await h.ask(HOST, 20)).toBe("unanswered")
  const retried = h.ask(HOST)
  await h.answer("session")
  expect([await retried, h.told]).toEqual(["allowed", []])
})

test("a client that hangs up stops waiting; its card stays open for the next one, or a late allow", async () => {
  const h = await hosts()
  const gone = new AbortController()
  const [left, stays] = [h.ask(HOST, LONG, gone.signal), h.ask(HOST)]
  await h.card()
  gone.abort()
  expect(await left).toBe("unanswered")
  expect(await waits(stays)).toBe(true)
  await h.answer("session")
  expect([await stays, h.told]).toEqual(["allowed", []])
  // One that had already left raises nothing.
  expect(await h.ask("pypi.org", LONG, gone.signal)).toBe("unasked")
  expect(h.open()).toEqual([])
})

test("no more than five hosts have a card at once; the next is refused unasked, and asked once one is answered", async () => {
  const h = await hosts()
  const names = Array.from({ length: MAX_HOST_CARDS }, (_, i) => `h${i}.example.com`)
  const asked = names.map((name) => h.ask(name))
  await waitFor(() => h.open().length === MAX_HOST_CARDS, { what: "the cards" })
  expect(MAX_HOST_CARDS).toBe(5)
  expect(await h.ask(HOST)).toBe("unasked")
  // A host that has a card is still joined.
  expect(await waits(h.ask(names[0]!))).toBe(true)
  await h.answer("no", names[1])
  const next = h.ask(HOST)
  await h.card()
  h.closeOpen("interrupted")
  await Promise.all([...asked, next])
})

test("nobody is asked about an address or a local name", async () => {
  const h = await hosts()
  for (const host of ["93.184.216.34", "127.0.0.1", "localhost", "db.internal", "a.com\n[approved]"])
    expect(await h.ask(host)).toBe("unasked")
  expect(h.store.hostCards(h.sid)).toEqual([])
})

test("dontAsk asks nobody but keeps what was allowed; a switch to it refuses what waits, which asks again after", async () => {
  const h = await hosts()
  const allowed = h.ask("pypi.org")
  await h.answer("session", "pypi.org")
  await allowed
  const asked = h.ask(HOST)
  const card = await h.card()
  h.store.updateSession(h.sid, { mode: "dontAsk" })
  h.closeOpen("dontAsk")
  expect(await asked).toBe("closed")
  await h.settled()
  expect(h.store.getQuestion(card.id)).toMatchObject({ status: "consumed", answered_by: null })
  expect([await h.ask(HOST), await h.ask("pypi.org")]).toEqual(["unasked", "allowed"])
  expect(h.open()).toEqual([])
  h.store.updateSession(h.sid, { mode: "auto" })
  const again = h.ask(HOST)
  expect((await h.card()).id).not.toBe(card.id)
  h.closeOpen("interrupted")
  await again
  expect(h.told).toEqual([])
})

test("Esc refuses what waits and lasts for nothing: the next connection asks again", async () => {
  const h = await hosts()
  const asked = h.ask(HOST)
  const card = await h.card()
  h.closeOpen("interrupted")
  expect(await asked).toBe("closed")
  expect(h.store.getQuestion(card.id)!.answer_kind).toBe("interrupted")
  const again = h.ask(HOST)
  expect((await h.card()).id).not.toBe(card.id)
  await h.answer("session")
  expect(await again).toBe("allowed")
})

test("when the run is replaced, what waits is refused, and a person's earlier answers hold", async () => {
  const h = await hosts()
  const [yes, no] = [h.ask("a.example.com"), h.ask("b.example.com")]
  await h.answer("session", "a.example.com")
  await h.answer("no", "b.example.com")
  await Promise.all([yes, no])
  const asked = h.ask(HOST)
  const card = await h.card()
  h.state.run = "run-next"
  h.store.setQuestionStatus(card.id, "stale")
  expect(await asked).toBe("closed")
  expect([await h.ask("a.example.com"), await h.ask("b.example.com")]).toEqual(["allowed", "refused"])
  const again = h.ask(HOST)
  expect((await h.card()).run_id).toBe("run-next")
  await h.answer("session")
  expect(await again).toBe("allowed")
})

test("with no run or nobody to answer, a host is refused unasked", async () => {
  const h = await hosts()
  h.state.run = null
  expect(await h.ask(HOST)).toBe("unasked")
  h.state.run = RUN
  h.state.approver = null
  expect(await h.ask(HOST)).toBe("unasked")
  expect(h.store.hostCards(h.sid)).toEqual([])
})

test("an ask that can't read HEAD or store its card refuses, and never rejects", async () => {
  const h = await hosts()
  class Broken extends CompanyGit {
    override readHead(): Promise<string> {
      return Promise.reject(new Error("no HEAD"))
    }
  }
  const { git: real } = h.state
  h.state.git = new Broken(real.root, path.join(path.dirname(real.root), "broken"))
  expect(await h.ask(HOST)).toBe("unasked")
  expect(h.logs.at(-1)).toContain("a host can't be asked about (Error)")
  h.state.git = real
  const { store } = h
  const add = store.addQuestion.bind(store)
  store.addQuestion = () => {
    throw new Error("disk full")
  }
  expect(await h.ask(HOST)).toBe("unasked")
  store.addQuestion = add
  const asked = h.ask(HOST)
  await h.answer("session")
  expect(await asked).toBe("allowed")
})

test("always connects what waits, then commits the host alone, with the rest of person.yaml as it was", async () => {
  const h = await hosts({ approver: "lan" })
  const asked = h.ask(HOST)
  await h.answer("always")
  expect(await asked).toBe("allowed")
  await waitFor(() => h.yaml() !== ASKS.trim(), { what: "the commit" })
  expect(h.yaml()).toBe(ASKS.replace("[registry.npmjs.org]", `[registry.npmjs.org, ${HOST}]`).trim())
  expect(git(h.o.office.paths.company, "log", "-1", "--format=%b").trim()).toBe("Actor: @lan")
  expect([h.told, h.notices]).toEqual([[], []])
})

test("a host the list at HEAD opens by now is allowed with no card, though the chat started before", async () => {
  const h = await hosts()
  const company = h.o.office.paths.company
  fs.writeFileSync(path.join(company, PERSON_YAML), ASKS.replace("registry.npmjs.org]", `"*.yarnpkg.com"]`))
  git(company, "commit", "-qam", "open yarn")
  h.store.updateSession(h.sid, { mode: "dontAsk" })
  expect([await h.ask(HOST), await h.ask("registry.npmjs.org")]).toEqual(["allowed", "unasked"])
  expect(h.store.hostCards(h.sid)).toEqual([])
})

test("an approver who doesn't oversee the employee isn't offered always", async () => {
  const h = await hosts({ approver: "ann" })
  const asked = h.ask(HOST)
  expect((await h.card()).options).toEqual([sessionOption([HOST]), "No"])
  await h.answer("no")
  await asked
})

test("an always whose approver no longer oversees the employee stays in the chat, which says why", async () => {
  const h = await hosts({ approver: "lan" })
  const asked = h.ask(HOST)
  await h.card()
  const company = h.o.office.paths.company
  const moved = ASKS.replace("manager: lan", `manager: ${CEO}`)
  fs.writeFileSync(path.join(company, PERSON_YAML), moved)
  git(company, "commit", "-qam", "minh reports to the CEO")
  await h.answer("always")
  expect(await asked).toBe("allowed")
  await waitFor(() => h.notices.length > 0, { what: "the notice" })
  expect(h.notices).toEqual([
    `"${HOST}" applies to this session only; it isn't saved for @minh's later sessions: only the CEO or someone @minh ` +
      "reports to, directly or up the chain, may change @minh's host list",
  ])
  expect(h.yaml()).toBe(moved.trim())
  expect(await h.ask(HOST)).toBe("allowed")
})

test("after a restart an open card's allow is late: the employee is told once, and the host is allowed", async () => {
  const h = await hosts()
  void h.ask(HOST)
  const card = await h.card()
  h.restart().resume()
  await h.answer("session")
  expect(h.told.map((each) => each.key)).toEqual([`host:${card.id}`])
  expect(await h.ask(HOST)).toBe("allowed")
})

test("a late allow the employee can't take now stays answered, and the next start tells them, once", async () => {
  const h = await hosts()
  expect(await h.ask(HOST, 20)).toBe("unanswered")
  h.state.tell = async () => {
    throw new HarnessError(503, "stopping", "the office is stopping")
  }
  expect((await h.answer("session")).status).toBe("answered")
  expect([h.told, await h.ask(HOST)]).toEqual([[], "allowed"])
  h.state.tell = async () => true
  for (let i = 0; i < 2; i++) {
    h.restart().resume()
    await h.settled()
  }
  expect(h.told).toHaveLength(1)
  expect(h.store.hostCards(h.sid, { status: "answered" })).toEqual([])
})

test("an always cut off by an office stop is saved at the next start, once", async () => {
  const h = await hosts()
  expect(await h.ask(HOST, 20)).toBe("unanswered")
  const card = await h.card()
  // Stored as the office stopped: nothing acted on it.
  h.state.stopping = true
  h.store.answerQuestion(card.id, alwaysOption([HOST], "minh"), "option", { person: CEO })
  h.state.stopping = false
  expect(h.yaml()).toBe(ASKS.trim())
  for (let i = 0; i < 2; i++) {
    h.restart().resume()
    await waitFor(() => h.store.getQuestion(card.id)!.status === "consumed", { what: "the card consumed" })
  }
  expect(h.yaml()).toContain(HOST)
  expect(git(h.o.office.paths.company, "rev-list", "--count", "HEAD")).toBe("2")
  expect(h.told).toHaveLength(1)
})

test("a thread with no message inbox can't be told, so its people are", async () => {
  const h = await hosts()
  expect(await h.ask(HOST, 20)).toBe("unanswered")
  h.state.tell = async () => false
  expect((await h.answer("session")).status).toBe("consumed")
  expect(h.told).toEqual([])
  expect(h.notices).toEqual([
    `@${CEO} allowed "${HOST}" for this session. If a command failed because it couldn't reach it, run it again.`,
  ])
})

test("an ask that waits on a card hears of it first, raised or joined: its id, who must answer and since when", async () => {
  const h = await hosts()
  const before = Date.now()
  const first = h.asks(HOST)
  const card = await h.card()
  const joined = h.asks(HOST)
  await waitFor(() => joined.heard.length === 1, { what: "the joined card" })
  const told = { id: card.id, addressee: CEO, since: card.created_at }
  expect([first.heard, joined.heard]).toEqual([[told], [told]])
  expect(Date.parse(told.since)).toBeGreaterThanOrEqual(before - 1000)
  expect(await waits(first.asked)).toBe(true)
  await h.answer("session")
  expect([await first.asked, await joined.asked]).toEqual(["allowed", "allowed"])
  expect([first.heard, joined.heard]).toEqual([[told], [told]])
})

test("an ask answered with no card to wait on hears of none", async () => {
  const h = await hosts()
  const heard: unknown[] = []
  const ask = async (name: string, wait: Partial<HostWait> = {}) => {
    const a = h.asks(name, wait)
    const answer = await a.asked
    heard.push(...a.heard)
    return answer
  }
  void h.ask("pypi.org")
  await h.answer("session", "pypi.org")
  void h.ask("files.example.com")
  await h.answer("no", "files.example.com")
  const gone = new AbortController()
  gone.abort()
  expect([
    await ask("registry.npmjs.org"),
    await ask("pypi.org"),
    await ask("files.example.com"),
    await ask("127.0.0.1"),
    await ask(HOST, { signal: gone.signal }),
  ]).toEqual(["allowed", "allowed", "refused", "unasked", "unasked"])
  const names = Array.from({ length: MAX_HOST_CARDS }, (_, i) => `h${i}.example.com`)
  const open = names.map((name) => h.ask(name))
  await waitFor(() => h.open().length === MAX_HOST_CARDS, { what: "the cards" })
  expect(await ask(HOST)).toBe("unasked")
  h.closeOpen("interrupted")
  await Promise.all(open)
  h.store.updateSession(h.sid, { mode: "dontAsk" })
  expect(await ask(HOST)).toBe("unasked")
  expect(heard).toEqual([])
})

test("a caller whose card callback throws still waits for its card's answer", async () => {
  const h = await hosts()
  const { asked } = h.asks(HOST, {
    onCard: () => {
      throw new Error("no")
    },
  })
  await h.answer("session")
  expect(await asked).toBe("allowed")
})
