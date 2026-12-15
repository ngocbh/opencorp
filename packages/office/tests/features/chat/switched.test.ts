/** A chat over its cost cap that was switched to another connection while its run waits on a question: that run still
 *  takes what its people send, take back and move, with no model call, and the fresh run a raise starts answers it. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import type { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { CEO } from "../../server/helpers.ts"
import { waitFor } from "../../helpers.ts"
import {
  ASK_QUESTION,
  card,
  fakeLlm,
  type HarnessOffice,
  killApplied,
  makeHarness,
  noWorkersLeft,
  running,
  status,
  texts,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

type Fake = Awaited<ReturnType<typeof fakeLlm>>

const NOT_SENT = "the chat ended over its cost cap"

/** A chat whose run on `office` asked its question, over its $5 cap and then switched to `second`. */
async function switched({ during = false }: { during?: boolean } = {}) {
  const fake = await fakeLlm()
  const llmConfig = { provider: "vllm", model: "gpt-4o" }
  const h = await makeHarness(fake, { llmConfig, connections: { second: "gpt-4o", third: "gpt-4o" } })
  const { id } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, id) === "idle", { what: "the start" })
  fake.script({ ...ASK_QUESTION, hold: during }, { content: "Here." }, { content: "Again." })
  await h.harness.prompt(id, "hi")
  if (!during) {
    await card(h, id, "ask_question")
    await waitFor(() => status(h, id) === "waiting" && !running(h.registry, id), { what: "the question" })
  } else await fake.waitForRequests(1)
  // A charge of the reply still running would set its cost again.
  h.store.updateSession(id, during ? { cost_cap_usd: 0 } : { cost: 6 })
  await h.harness.setModel(id, "second", "gpt-4o")
  return { fake, h, id, record: path.join(h.office.paths.sessionDir(id), "held.json") }
}

/** Each of the person's messages the chat shows after "hi": its text, sender and where it waits. */
async function shown(h: HarnessOffice, sid: string): Promise<[string, string | null | undefined, string][]> {
  return (await h.harness.messages(sid)).filter((m) => m.role === "user").slice(1).map((m) => [
    m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(),
    m.author,
    m.not_sent ?? (m.unread ? (m.queued ? "queued" : "unread") : "read"),
  ])
}

/** The id of the message `text` the chat shows. */
async function idOf(h: HarnessOffice, sid: string, text: string): Promise<string> {
  const messages = await h.harness.messages(sid)
  return messages.find((m) => m.role === "user" && JSON.stringify(m.parts).includes(text))!.id
}

const rested = (h: HarnessOffice, sid: string) => waitFor(() => !running(h.registry, sid), { what: "its worker's end" })

async function restarted(h: HarnessOffice, sid: string): Promise<void> {
  await h.reopen()
  await h.harness.restore()
  await rested(h, sid)
}

/** Raises chat `sid`'s cap; the one request its reply then makes, after `asked` before. */
async function raised(h: HarnessOffice, fake: Fake, sid: string, asked = 1): Promise<string> {
  await h.harness.setCostCap(sid, 10_000, { by: CEO })
  await waitFor(() => fake.requests().length > asked && status(h, sid) === "idle" && !running(h.registry, sid), {
    what: "the reply after the raise",
  })
  await Bun.sleep(200)
  expect(fake.requests()).toHaveLength(asked + 1)
  return JSON.stringify(fake.requests()[asked]!.messages)
}

/** Expects `text` to hold each of `words` once, in their order. */
function inOrder(text: string, words: string[]): void {
  expect(words.map((word) => text.split(word).length - 1)).toEqual(words.map(() => 1))
  expect(words.toSorted((a, b) => text.indexOf(a) - text.indexOf(b))).toEqual(words)
}

const refusal = (asked: Promise<unknown>) =>
  asked.then(String, ({ status: code, code: why }: HarnessError) => `${code} ${why}`)

test.each([false, true])(
  "messages sent after a switch over the cap show unread, are taken back, edited and moved, and get one reply [restart %p]",
  async (restart) => {
    const { fake, h, id, record } = await switched()
    // At once, so each but the first finds the worker of the one before at work.
    const replies = [
      h.harness.prompt(id, "rome"), h.harness.prompt(id, "oslo", { by: "lan" }), h.harness.prompt(id, "lima"),
      h.harness.queue(id, "bern"), h.harness.prompt(id, "cairo"),
    ]
    expect(await Promise.all(replies)).toEqual(replies.map(() => "queued"))
    expect(await shown(h, id)).toEqual([
      ["rome", CEO, "unread"], ["oslo", "lan", "unread"], ["lima", CEO, "unread"], ["bern", CEO, "queued"],
      ["cairo", CEO, "unread"],
    ])
    expect(fs.existsSync(record)).toBe(false)
    expect((await h.harness.messagesPage(id, 50, null))!.messages).toEqual(await h.harness.messages(id))
    if (restart) await restarted(h, id)
    // Another's message stays.
    expect(await refusal(h.harness.withdraw(id, await idOf(h, id, "oslo"), { by: CEO }))).toBe("404 not_found")
    // An edit: taken back, then sent again.
    await h.harness.withdraw(id, await idOf(h, id, "cairo"), { by: CEO })
    expect(await h.harness.prompt(id, "quito")).toBe("queued")
    expect(await h.harness.setDelivery(id, await idOf(h, id, "lima"), "queue", { by: CEO })).toMatchObject({ moved: true })
    expect(await h.harness.setDelivery(id, await idOf(h, id, "bern"), "steer", { by: CEO })).toMatchObject({ moved: true })
    const left = [
      ["rome", CEO, "unread"], ["oslo", "lan", "unread"], ["quito", CEO, "unread"], ["lima", CEO, "queued"],
      ["bern", CEO, "unread"],
    ] as Awaited<ReturnType<typeof shown>>
    expect(await shown(h, id)).toEqual(left)
    if (restart) {
      await restarted(h, id)
      expect(await shown(h, id)).toEqual(left)
    }
    expect([status(h, id), fake.requests().length]).toEqual(["waiting", 1])
    const asked = await raised(h, fake, id)
    expect(asked).not.toContain("cairo")
    inOrder(asked, ["rome", "oslo", "quito", "bern"])
    expect(asked.split("lima")).toHaveLength(2)
    expect((await shown(h, id)).map(([text, by, where]) => `${text} ${by} ${where}`).sort()).toEqual(
      [`bern ${CEO} read`, `lima ${CEO} read`, "oslo lan read", `quito ${CEO} read`, `rome ${CEO} read`],
    )
  },
)

test.each(["waits", "still runs"])(
  "text typed after a switch over the cap while a question is open is a message, never its answer [its run %s]",
  async (when) => {
    const { fake, h, id } = await switched({ during: when === "still runs" })
    const unanswered = "open null"
    const question = () => {
      const [asked] = h.store.listQuestions({ sessionId: id, source: "ask_question" })
      return `${asked?.status} ${asked?.answer_kind}`
    }
    const said = ["rome", "oslo", "lima"]
    if (when === "still runs") {
      // The reply asks, and its run call hasn't ended yet as the person types.
      const { handlers } = h.registry.get(id)!
      const { result, event } = handlers
      const ended = Promise.withResolvers<void>()
      handlers.result = (...args) => void ended.promise.then(() => result(...args))
      // The cap's cut comes with the reply's charge, and could stop it before it asks: the worker's events from the
      // charge on reach the office, in order, once the question is stored. Held from before the release, none is
      // missed; the cut then finds the reply waiting, and leaves the question open.
      const later: Parameters<typeof event>[] = []
      handlers.event = (...args) => {
        if (later.length > 0 || args[1].name === "ModelCallFinished") later.push(args)
        else event.apply(handlers, args)
      }
      fake.release()
      await waitFor(() => question() !== "undefined undefined", { what: "the question" })
      handlers.event = event
      for (const args of later.splice(0)) event.apply(handlers, args)
      const replies = said.map((text) => h.harness.prompt(id, text))
      await Bun.sleep(200)
      ended.resolve()
      expect(await Promise.all(replies)).toEqual(said.map(() => "queued"))
    } else {
      expect(await Promise.all(said.map((text) => h.harness.prompt(id, text)))).toEqual(said.map(() => "queued"))
    }
    expect(question()).toBe(unanswered)
    await restarted(h, id)
    const more = ["bern", "cairo", "quito"]
    expect(await Promise.all(more.map((text) => h.harness.prompt(id, text)))).toEqual(more.map(() => "queued"))
    expect(question()).toBe(unanswered)
    expect((await shown(h, id)).map(([text]) => text)).toEqual([...said, ...more])
    inOrder(await raised(h, fake, id), [...said, ...more])
    if (when === "waits") expect(question()).toBe("stale null")
  },
)

test.each([false, true])(
  "a second switch over the cap leaves what was sent with the run, and one fresh run answers it all [restart %p]",
  async (restart) => {
    const { fake, h, id } = await switched()
    await h.harness.prompt(id, "rome")
    await h.harness.setModel(id, "third", "gpt-4o")
    await h.harness.prompt(id, "oslo")
    await rested(h, id)
    if (restart) await restarted(h, id)
    expect(await shown(h, id)).toEqual([["rome", CEO, "unread"], ["oslo", CEO, "unread"]])
    inOrder(await raised(h, fake, id), ["rome", "oslo"])
    const runs = h.store.getSession(id)!.run_ids
    expect(runs.map((run) => h.store.getRun(run)?.connection)).toEqual(["office", "third"])
  },
)

test.each([false, true])(
  "a switch back over the cap lets the run take its answer, then what was sent meanwhile [restart %p]",
  async (restart) => {
    const { fake, h, id } = await switched()
    await h.harness.prompt(id, "rome")
    await h.harness.setModel(id, "office", "gpt-4o")
    await h.harness.queue(id, "oslo")
    await rested(h, id)
    if (restart) await restarted(h, id)
    await h.harness.setCostCap(id, 10_000, { by: CEO })
    await rested(h, id)
    const [question] = h.store.listQuestions({ sessionId: id, source: "ask_question" })
    expect([question!.status, fake.requests().length]).toEqual(["open", 1])
    expect(await shown(h, id)).toEqual([["rome", CEO, "unread"], ["oslo", CEO, "queued"]])
    await h.harness.answer(question!.id, "A", "option")
    await waitFor(() => fake.requests().length > 1 && status(h, id) === "idle" && !running(h.registry, id), { what: "the reply" })
    inOrder(JSON.stringify(fake.requests().at(-1)!.messages), ["rome", "oslo"])
    expect((await shown(h, id)).map(([, , where]) => where)).toEqual(["read", "read"])
    expect(h.store.getSession(id)!.run_ids).toHaveLength(1)
  },
)

test("a fresh run that can't start after a raise leaves the chat waiting with what was sent, and the next message starts it", async () => {
  const { fake, h, id } = await switched()
  await h.harness.prompt(id, "rome")
  await h.harness.prompt(id, "oslo", { by: "lan" })
  await rested(h, id)
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = (job, ...rest) => (job.kind === "chat" ? Promise.reject(new Error("no worker")) : spawn(job, ...rest))
  await h.harness.setCostCap(id, 10_000, { by: CEO })
  await rested(h, id)
  expect(h.store.getSession(id)!.run_ids).toHaveLength(2)
  for (const office of ["this", "the next"]) {
    if (office === "the next") await restarted(h, id)
    expect(await shown(h, id)).toEqual([["rome", CEO, "unread"], ["oslo", "lan", "unread"]])
  }
  await h.harness.prompt(id, "lima")
  await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
  expect(fake.requests()).toHaveLength(2)
  inOrder(JSON.stringify(fake.requests()[1]!.messages), ["rome", "oslo", "lima"])
})

/** Stops the office at a raise of chat `sid`'s cap, `before` or `after` its fresh run is stored; starts it again. */
async function stopAtRaise(h: HarnessOffice, sid: string, when: "before" | "after"): Promise<void> {
  const [entered, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const { connections } = h.office
  const choice = connections.choice.bind(connections)
  const spawn = h.registry.spawn.bind(h.registry)
  const held = <T>(go: () => Promise<T>) => {
    entered.resolve()
    return released.promise.then(go)
  }
  if (when === "before") connections.choice = (...args) => held(() => choice(...args))
  else h.registry.spawn = (...args) => held(() => spawn(...args))
  const raise = h.harness.setCostCap(sid, 10_000, { by: CEO }).catch(() => {})
  await entered.promise
  const stopped = h.reopen()
  released.resolve()
  await Promise.all([stopped, raise])
  connections.choice = choice
  await h.harness.restore()
}

test.each(["before", "after"] as const)(
  "an office stopped %s a raise stored its fresh run goes on at its next start: one reply to what was sent",
  async (when) => {
    const { fake, h, id, record } = await switched()
    await h.harness.prompt(id, "rome")
    await h.harness.queue(id, "oslo", { by: "lan" })
    await rested(h, id)
    await stopAtRaise(h, id, when)
    await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
    await rested(h, id)
    inOrder(JSON.stringify(fake.requests()[1]!.messages), ["rome", "oslo"])
    // Nothing is left of the raise to answer.
    await restarted(h, id)
    await Bun.sleep(300)
    expect([fake.requests().length, fs.existsSync(record)]).toEqual([2, false])
  },
)

test.each([false, true])(
  "after Esc at a raise, before its fresh run started, an office start leaves what was sent waiting [recorded %p]",
  async (recorded) => {
    const { fake, h, id, record } = await switched()
    const restore = recorded ? CANT_TAKE["has no worker that starts"](h) : () => {}
    expect(await h.harness.prompt(id, "rome")).toBe("queued")
    await rested(h, id)
    expect(fs.existsSync(record)).toBe(recorded)
    restore()
    const spawn = h.registry.spawn.bind(h.registry)
    // Its log is never made.
    h.registry.spawn = async (...args) => {
      const worker = await spawn(...args)
      process.kill(-worker.pgid, "SIGSTOP")
      return worker
    }
    await h.harness.setCostCap(id, 10_000, { by: CEO })
    const esc = h.harness.interrupt(id, { by: CEO }).catch(() => {})
    await Bun.sleep(200)
    await restarted(h, id)
    await esc
    await Bun.sleep(500)
    expect(fake.requests()).toHaveLength(1)
    await h.harness.prompt(id, "oslo")
    await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
    inOrder(JSON.stringify(fake.requests()[1]!.messages), ["rome", "oslo"])
  },
)

test("a message queued while a question waits starts nothing at an office start, its run's key changed", async () => {
  const { fake, h, id } = await switched()
  await h.harness.setModel(id, "office", "gpt-4o")
  await h.harness.setCostCap(id, 10_000, { by: CEO })
  expect(await h.harness.queue(id, "rome")).toBe("queued")
  await rested(h, id)
  const file = path.join(h.office.connections.dir, "office.json")
  const { llm_config, ...rest } = JSON.parse(fs.readFileSync(file, "utf8"))
  fs.writeFileSync(file, JSON.stringify({ ...rest, llm_config: { ...llm_config, api_key: "another" } }))
  await restarted(h, id)
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(1)
  expect(await shown(h, id)).toEqual([["rome", CEO, "queued"]])
  expect(h.store.listQuestions({ sessionId: id, status: "open" })).toHaveLength(1)
})

test.each([false, true])(
  "a fresh run that can't start after a raise says so in the chat, which rests until the next message [recorded %p]",
  async (recorded) => {
    const { fake, h, id, record } = await switched()
    const restore = recorded ? CANT_TAKE["has no worker that starts"](h) : () => {}
    expect(await h.harness.prompt(id, "rome")).toBe("queued")
    await rested(h, id)
    expect(fs.existsSync(record)).toBe(recorded)
    const revive = CANT_TAKE["has no worker that starts"](h)
    await h.harness.setCostCap(id, 10_000, { by: CEO })
    expect(status(h, id)).toBe("idle")
    expect(notices(h)).toEqual(["The reply couldn't start; see the office log. Send a message to try again."])
    revive()
    restore()
    await restarted(h, id)
    await Bun.sleep(500)
    expect(fake.requests()).toHaveLength(1)
    await h.harness.prompt(id, "oslo")
    await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
    inOrder(JSON.stringify(fake.requests()[1]!.messages), ["rome", "oslo"])
  },
)

type Part = { type: string; message?: string }

/** The notices chat `h` was shown, as error parts. */
function notices(h: HarnessOffice): string[] {
  const parts = h.lives.flatMap(({ data }) => (Array.isArray(data.parts) ? (data.parts as Part[]) : []))
  return parts.flatMap((part) => (part.type === "error" ? [part.message!] : []))
}

test("a raise's worker that dies, whose replacement can't start, fails the chat with one notice", async () => {
  const { h, id } = await switched()
  await h.harness.prompt(id, "rome")
  await rested(h, id)
  const spawn = h.registry.spawn.bind(h.registry)
  let tries = 0
  h.registry.spawn = async (...args) => {
    if (++tries > 1) throw new Error("no worker")
    const worker = await spawn(...args)
    process.kill(-worker.pgid, "SIGKILL")
    return worker
  }
  await h.harness.setCostCap(id, 10_000, { by: CEO })
  await waitFor(() => status(h, id) === "failed", { what: "the failure" })
  await Bun.sleep(200)
  expect(notices(h).map((text) => text.split(" (")[0])).toEqual(["The session failed"])
})

test("a raise whose cap can't be stored leaves nothing for an office start", async () => {
  const { fake, h, id, record } = await switched()
  await h.harness.prompt(id, "rome")
  await rested(h, id)
  const update = h.store.updateSession.bind(h.store)
  h.store.updateSession = (sid, fields) => {
    if ("cost_cap_usd" in fields) throw new Error("disk full")
    return update(sid, fields)
  }
  expect(h.harness.setCostCap(id, 10_000, { by: CEO })).rejects.toThrow("disk full")
  h.store.updateSession = update
  expect(fs.existsSync(record)).toBe(false)
  await restarted(h, id)
  expect(fake.requests()).toHaveLength(1)
})

test("End at a raise, and an office stop before the end: what the raise started is gone", async () => {
  const { h, id, record } = await switched()
  await h.harness.prompt(id, "rome")
  await rested(h, id)
  const spawn = h.registry.spawn.bind(h.registry)
  // Its run never ends while this office runs.
  h.registry.spawn = async (...args) => {
    const worker = await spawn(...args)
    process.kill(-worker.pgid, "SIGSTOP")
    return worker
  }
  await h.harness.setCostCap(id, 10_000, { by: CEO })
  const end = h.harness.end(id).catch(() => {})
  await waitFor(() => status(h, id) === "ending", { what: "the end" })
  await restarted(h, id)
  await end
  await waitFor(() => status(h, id) === "ended", { what: "the end at restore" })
  expect(fs.existsSync(record) && JSON.parse(fs.readFileSync(record, "utf8")).raised).toBe(false)
})

/** What keeps the run a chat was switched from from taking what is sent: each is in force until the function it
 *  returns is called. */
const CANT_TAKE = {
  "has ended": () => () => {},
  "lost its connection": (h: HarnessOffice, sid: string) => {
    // The run's own, then the one it was switched to, which can't be read.
    h.store.setRunConfig(h.store.getSession(sid)!.run_ids[0]!, { connection: "gone", model: null, configSha256: "x", pinSha256: "x" })
    const file = path.join(h.office.connections.dir, "second.json")
    fs.chmodSync(file, 0o644)
    return () => fs.chmodSync(file, 0o600)
  },
  "has a worker that dies before it says it took one": (h: HarnessOffice) => (killApplied(h), () => {}),
  "has no worker that starts": (h: HarnessOffice) => {
    const spawn = h.registry.spawn
    h.registry.spawn = () => Promise.reject(new Error("no worker"))
    return () => void (h.registry.spawn = spawn)
  },
  "has no worker that stays": (h: HarnessOffice) => {
    const spawn = h.registry.spawn
    h.registry.spawn = async (...args) => {
      const worker = await spawn.apply(h.registry, args)
      process.kill(-worker.pgid, "SIGKILL")
      return worker
    }
    return () => void (h.registry.spawn = spawn)
  },
}

/** `switched`'s chat, but its run's reply failed and the office never heard. */
async function endedUnheard() {
  const fake = await fakeLlm()
  const llmConfig = { provider: "vllm", model: "gpt-4o" }
  const h = await makeHarness(fake, { llmConfig, connections: { second: "gpt-4o" } })
  const { id } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, id) === "idle", { what: "the start" })
  fake.script({ error: 500, hold: true }, { content: "Here." })
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  h.store.updateSession(id, { cost: 6 })
  await h.harness.setModel(id, "second", "gpt-4o")
  h.registry.get(id)!.handlers.result = (worker) => void process.kill(-worker.pgid, "SIGKILL")
  fake.release()
  await rested(h, id)
  return { fake, h, id }
}

test.each((Object.keys(CANT_TAKE) as (keyof typeof CANT_TAKE)[]).flatMap((why) => [[why, false], [why, true]] as const))(
  "what is sent after a switch over the cap when the run it left %s waits all the same [restart %p]",
  async (why, restart) => {
    const { fake, h, id } = why === "has ended" ? await endedUnheard() : await switched()
    const restore = CANT_TAKE[why](h, id)
    expect(await h.harness.prompt(id, "rome")).toBe("queued")
    expect(await Promise.all([h.harness.prompt(id, "oslo", { by: "lan" }), h.harness.queue(id, "lima")])).toEqual([
      "queued", "queued",
    ])
    await rested(h, id)
    restore()
    if (restart) await restarted(h, id)
    expect(await h.harness.prompt(id, "bern")).toBe("queued")
    await rested(h, id)
    expect(fake.requests()).toHaveLength(1)
    inOrder(await raised(h, fake, id), ["rome", "oslo", "lima", "bern"].filter((text) => text !== "lima"))
    expect(await shown(h, id)).toEqual(
      expect.arrayContaining([["rome", CEO, "read"], ["oslo", "lan", "read"], ["lima", CEO, "read"], ["bern", CEO, "read"]]),
    )
  },
)

test("a message its run took, though two workers died before the office heard so, is taken back from the run alone", async () => {
  const { fake, h, id } = await switched()
  killApplied(h)
  killApplied(h)
  expect(await h.harness.prompt(id, "rome")).toBe("queued")
  await rested(h, id)
  const live = h.lives.filter((event) => event.type === "message.updated" && event.data.unread)
  const rome = await idOf(h, id, "rome")
  expect(await shown(h, id)).toEqual([["rome", CEO, "unread"]])
  expect(live.at(-1)?.data.id).not.toBe(rome)
  expect(await refusal(h.harness.withdraw(id, live.at(-1)!.data.id as string, { by: CEO }))).toBe("409 already_read")
  await h.harness.withdraw(id, rome, { by: CEO })
  await rested(h, id)
  expect(await shown(h, id)).toEqual([])
  await h.harness.prompt(id, "oslo")
  const read = await raised(h, fake, id)
  expect(["rome", "oslo"].map((text) => read.split(text).length - 1)).toEqual([0, 1])
})

/** A chat under its cap whose run never read "rome", and whose fresh run, due after `why`, can't start. */
async function neverStarted(why: "a switch" | "a failed reply") {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" }, connections: { second: "gpt-4o" } })
  const { id } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, id) === "idle", { what: "the start" })
  fake.script(why === "a switch" ? ASK_QUESTION : { error: 500, hold: true }, { content: "Here." })
  await h.harness.prompt(id, "hi")
  await (why === "a switch" ? card(h, id, "ask_question") : fake.waitForRequests(1))
  await h.harness.queue(id, "rome", { by: "lan" })
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = (job, ...rest) => (job.kind === "chat" ? Promise.reject(new Error("no worker")) : spawn(job, ...rest))
  if (why === "a switch") {
    await waitFor(() => status(h, id) === "waiting" && !running(h.registry, id), { what: "the question" })
    await h.harness.setModel(id, "second", "gpt-4o")
  } else fake.release()
  await waitFor(() => h.store.getSession(id)!.run_ids.length === 2 && !running(h.registry, id), { what: "the fresh run" })
  return { fake, h, id, revive: () => void (h.registry.spawn = spawn) }
}

test("a message its run never read still shows as waiting when the fresh run a switch is due can't start", async () => {
  const { fake, h, id, revive } = await neverStarted("a switch")
  expect(await shown(h, id)).toEqual([["rome", "lan", "queued"]])
  expect((await h.harness.messagesPage(id, 50, null))!.messages).toEqual(await h.harness.messages(id))
  // The run that has it is over.
  h.store.updateSession(id, { opened_by: "lan" })
  const rome = await idOf(h, id, "rome")
  expect(await refusal(h.harness.withdraw(id, rome, { by: "lan" }))).toBe("422 refused")
  expect(await refusal(h.harness.setDelivery(id, rome, "steer", { by: "lan" }))).toBe("422 refused")
  revive()
  await h.harness.prompt(id, "oslo")
  await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
  expect(JSON.stringify(fake.requests().at(-1)!.messages).split("rome")).toHaveLength(2)
  expect((await shown(h, id)).map(([text, , where]) => `${text} ${where}`).sort()).toEqual(["oslo read", "rome read"])
})

test("over the cap, a message to a fresh run that never started waits for a raise with the one its old run never read", async () => {
  const { fake, h, id, revive } = await neverStarted("a switch")
  revive()
  h.store.updateSession(id, { cost: 6 })
  expect(await h.harness.prompt(id, "oslo")).toBe("queued")
  await restarted(h, id)
  expect((await shown(h, id))[0]).toEqual(["rome", "lan", "queued"])
  expect(fake.requests()).toHaveLength(1)
  const read = await raised(h, fake, id)
  inOrder(read, ["rome", "oslo"].toSorted((a, b) => read.indexOf(a) - read.indexOf(b)))
  // The conversation goes on.
  expect(read).toContain("hi")
})

test("a message its run never read shows as not sent when the chat fails because the fresh run can't start", async () => {
  const { h, id } = await neverStarted("a failed reply")
  await waitFor(() => status(h, id) === "failed", { what: "the failure" })
  await Bun.sleep(200)
  const why = "the chat ended first"
  const live = h.lives.filter((event) => event.type === "message.updated" && event.data.not_sent === why)
  expect(live).toHaveLength(1)
  for (const office of ["this", "the next"]) {
    if (office === "the next") await h.reopen()
    expect(await shown(h, id)).toEqual([["rome", "lan", why]])
    expect((await h.harness.messagesPage(id, 50, null))!.messages).toEqual(await h.harness.messages(id))
  }
})

test("End over the cap after a switch to a connection that can't be used shows what was sent as not sent", async () => {
  const { fake, h, id } = await switched()
  await h.harness.prompt(id, "rome")
  await h.harness.queue(id, "oslo", { by: "lan" })
  await rested(h, id)
  CANT_TAKE["lost its connection"](h, id)
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended" && !running(h.registry, id), { what: "the end" })
  expect(await shown(h, id)).toEqual([["rome", CEO, NOT_SENT], ["oslo", "lan", NOT_SENT]])
  expect(fake.requests()).toHaveLength(1)
})
