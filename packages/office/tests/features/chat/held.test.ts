/** Messages sent to a chat at its cost cap whose next turn is a fresh run's: kept by the run it goes on from, or, when
 *  that run is over, in the session's folder until a run has them, and shown as not sent when the chat ends first. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { type HarnessError, notWaiting } from "../../../src/runtime/sessions/state.ts"
import { nothingHeld, readHeld, writeHeld } from "../../../src/features/chat/moves.ts"
import { heldId } from "../../../src/features/chat/transcript.ts"
import { isLive } from "../../../src/features/questions/side.ts"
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
  runLog,
  status,
  texts,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

type Fake = Awaited<ReturnType<typeof fakeLlm>>
type First = (h: HarnessOffice, sid: string) => unknown

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const IMAGE = { bytes: Buffer.from(PNG, "base64"), mime: "image/png" as const, name: "shot.png" }

/** What holds a fresh run at the cap, each from a chat that read "hi", which does `first` just before it is over the
 *  cap. */
const REASONS = {
  "a switch": async (h: HarnessOffice, fake: Fake, sid: string, first: First) => {
    fake.script(ASK_QUESTION, { content: "Here." }, { content: "Again." }, { content: "Once more." })
    await h.harness.prompt(sid, "hi")
    await card(h, sid, "ask_question")
    await waitFor(() => status(h, sid) === "waiting" && !running(h.registry, sid), { what: "the question" })
    await first(h, sid)
    h.store.updateSession(sid, { cost: 6 })
    await h.harness.setModel(sid, "second", "gpt-4o")
  },
  "a failed reply": async (h: HarnessOffice, fake: Fake, sid: string, first: First) => {
    fake.script({ error: 500, hold: true }, { content: "Here." }, { content: "Again." }, { content: "Once more." })
    await h.harness.prompt(sid, "hi")
    await fake.waitForRequests(1)
    await first(h, sid)
    h.store.updateSession(sid, { cost: 6 })
    fake.release()
    await waitFor(() => status(h, sid) === "waiting" && !running(h.registry, sid), { what: "the failed reply" })
  },
  "a run that can't be resumed": async (h: HarnessOffice, fake: Fake, sid: string, first: First) => {
    fake.script({ content: "One." }, { content: "Here." }, { content: "Again." }, { content: "Once more." })
    await h.harness.prompt(sid, "hi")
    await waitFor(() => texts(h, sid).includes("One.") && status(h, sid) === "idle", { what: "the first reply" })
    fs.writeFileSync(runLog(h, sid), "")
    await first(h, sid)
    h.store.updateSession(sid, { cost: 6 })
    await h.reopen()
    await h.harness.restore()
  },
}

const EACH = Object.keys(REASONS) as (keyof typeof REASONS)[]
/** Those whose run is over, so it takes no message: the session's folder records them. */
const OVER = EACH.filter((reason) => reason !== "a switch")

/** A chat over its $5 cap whose fresh run is held for `reason`, which did `first` just before. */
async function heldFor(reason: keyof typeof REASONS, first: First = () => {}) {
  const fake = await fakeLlm()
  const llmConfig = { provider: "vllm", model: "gpt-4o" }
  const h = await makeHarness(fake, { llmConfig, connections: { second: "gpt-4o" } })
  const { id } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, id) === "idle", { what: "the start" })
  await REASONS[reason](h, fake, id, first)
  const folder = h.office.paths.sessionDir(id)
  return { fake, h, id, record: path.join(folder, "held.json"), asked: fake.requests().length }
}

/** The text and sender of each of the person's messages the chat shows after "hi". */
async function sent(h: HarnessOffice, sid: string): Promise<[string, string | null | undefined][]> {
  return (await h.harness.messages(sid))
    .filter((m) => m.role === "user")
    .map((m): [string, string | null | undefined] => [m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(), m.author])
    .filter(([text]) => text !== "hi")
}

test.each(OVER)(
  "messages sent while a fresh run is held after %s outlast an office restart: each once, in order, as its sender's",
  async (reason) => {
    const { fake, h, id, record, asked } = await heldFor(reason)
    expect(await h.harness.prompt(id, "rome")).toBe("queued")
    // Recorded by the time it is answered.
    expect(fs.readFileSync(record, "utf8")).toContain("rome")
    expect(await h.harness.prompt(id, "oslo", { by: "lan" })).toBe("queued")
    expect(await h.harness.prompt(id, "lima", { images: [IMAGE] })).toBe("queued")
    expect(fs.readFileSync(record, "utf8")).not.toContain(PNG)
    for (let restarts = 0; restarts < 2; restarts++) {
      await h.reopen()
      await h.harness.restore()
    }
    await waitFor(() => !running(h.registry, id), { what: "the restore" })
    expect(fake.requests()).toHaveLength(asked)
    await h.harness.setCostCap(id, 100, { by: CEO })
    const last = () => JSON.stringify(fake.requests().at(-1)!.messages)
    await waitFor(
      () => fake.requests().length > asked && last().includes("lima") && status(h, id) === "idle" && !running(h.registry, id),
      { what: "the replies after the raise" },
    )
    expect(await sent(h, id)).toEqual([["rome", CEO], ["oslo", "lan"], ["lima", CEO]])
    const at = ["rome", "oslo", "lima"].map((text) => last().split(text).length - 1)
    expect(at).toEqual([1, 1, 1])
    expect(last().indexOf("rome") < last().indexOf("oslo") && last().indexOf("oslo") < last().indexOf("lima")).toBe(true)
    expect(last()).toContain(PNG)
    expect(fs.existsSync(record)).toBe(false)
  },
)

/** Writes the record an office keeps of the messages `texts`, sent to chat `sid`, which waits on its run `from`: as
 *  one before this one did after a switch too, under `keys`. */
function recorded(h: HarnessOffice, sid: string, sends: [key: string, text: string, by: string][]): void {
  const from = runLog(h, sid)
  writeHeld(h.office.paths.sessionDir(sid), {
    ...nothingHeld(),
    sends: sends.map(([key, text, by]) => {
      const event = { role: "user", parts: [{ type: "text", text }], author: by }
      return { at: "2026-12-13T18:00:00Z", inbox: "messages", event, key, by: { kind: "user", name: by }, from }
    }),
  })
}

test("messages an earlier office recorded after a switch go to the run the chat was switched from, in order", async () => {
  const { fake, h, id, record, asked } = await heldFor("a switch")
  await h.reopen()
  recorded(h, id, [["sent:1", "rome", CEO], ["sent:2", "oslo", "lan"]])
  await h.harness.restore()
  expect(await h.harness.prompt(id, "lima")).toBe("queued")
  await waitFor(() => !running(h.registry, id), { what: "the run to have them" })
  expect(fs.existsSync(record)).toBe(false)
  expect((await h.harness.messages(id)).filter((m) => m.unread).map((m) => [m.parts.at(-1), m.author])).toMatchObject([
    [{ text: "rome" }, CEO], [{ text: "oslo" }, "lan"], [{ text: "lima" }, CEO],
  ])
  const words = ["rome", "oslo", "lima"]
  const read = await raised(h, fake, id, asked)
  expect(times(read, words)).toEqual([1, 1, 1])
  expect(words.toSorted((a, b) => read.indexOf(a) - read.indexOf(b))).toEqual(words)
  expect(fake.requests()).toHaveLength(asked + 1)
})

test("a message its run took as the office died is never sent again, one its person took back or moved since among them", async () => {
  const { h, id, record } = await heldFor("a switch")
  for (const text of ["rome", "oslo", "lima"]) await h.harness.prompt(id, text)
  await waitFor(() => !running(h.registry, id), { what: "the run to have them" })
  const keys = [...fs.readFileSync(runLog(h, id), "utf8").matchAll(/"(sent:[^"]+)"/g)].map(([, key]) => key!).slice(-3)
  const ids = (await h.harness.messages(id)).filter((m) => m.role === "user").map((m) => m.id)
  await h.harness.withdraw(id, ids[1]!, { by: CEO })
  expect(await h.harness.setDelivery(id, ids[2]!, "queue", { by: CEO })).toMatchObject({ moved: true })
  await waitFor(() => !running(h.registry, id), { what: "the move" })
  // As an office that died before it dropped the record leaves it.
  await h.reopen()
  recorded(h, id, [[keys[0]!, "rome", CEO], [keys[1]!, "oslo", CEO], [keys[2]!, "lima", CEO]])
  const held = readHeld(h.office.paths.sessionDir(id)).sends.map(heldId)
  await h.harness.restore()
  await waitFor(() => !running(h.registry, id), { what: "the restore" })
  expect((await sent(h, id)).map(([text]) => text).sort()).toEqual(["lima", "oslo"])
  expect(fs.existsSync(record)).toBe(false)
  expect(await refusal(h.harness.withdraw(id, held[0]!, { by: CEO }))).toStartWith("409 already_read")
})

test("a message that can't be recorded is refused, and never sent", async () => {
  const { h, id, record } = await heldFor("a failed reply")
  fs.chmodSync(path.dirname(record), 0o500)
  const refused = await h.harness.prompt(id, "rome").then(String, ({ status, code }: HarnessError) => `${status} ${code}`)
  fs.chmodSync(path.dirname(record), 0o700)
  expect(refused).toBe("503 cant_wake")
  expect(await h.harness.prompt(id, "oslo")).toBe("queued")
  await h.harness.setCostCap(id, 100, { by: CEO })
  await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
  expect(await sent(h, id)).toEqual([["oslo", CEO]])
})

/** Raises chat `sid`'s cap; the messages of `fake`'s first request after its `asked`th, once the chat rests. */
async function raised(h: HarnessOffice, fake: Fake, sid: string, asked: number): Promise<string> {
  await h.harness.setCostCap(sid, 10_000, { by: CEO })
  await waitFor(() => fake.requests().length > asked && status(h, sid) === "idle" && !running(h.registry, sid), {
    what: "the replies after the raise",
  })
  return JSON.stringify(fake.requests()[asked]!.messages)
}

/** How often `text` holds each of `words`. */
const times = (text: string, words: string[]) => words.map((word) => text.split(word).length - 1)

/** The id, text and place of each of the person's messages the chat shows waiting: the same in a page. */
async function waiting(h: HarnessOffice, sid: string): Promise<{ id: string; text: string; where: string }[]> {
  const messages = await h.harness.messages(sid)
  expect((await h.harness.messagesPage(sid, 50, null))!.messages).toEqual(messages)
  return messages
    .filter((m) => m.role === "user" && m.unread)
    .map((m) => ({
      id: m.id,
      text: m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(),
      where: m.queued ? "queue" : "inbox",
    }))
}

/** The messages a client that never loads chat `sid` again shows waiting, by the live events since the `after`th. */
function shownLive(h: HarnessOffice, sid: string, after = 0): string[] {
  const shown = new Map<unknown, boolean>()
  for (const { type, session_id, data } of h.lives.slice(after)) {
    if (session_id !== sid) continue
    if (type === "message.removed") shown.delete(data.id)
    const message = (type === "message.removed" ? data.message : data) as typeof data | undefined
    if (message?.role === "user" && type !== "part.updated") shown.set(message.id, message.unread === true)
  }
  return [...shown].filter(([, unread]) => unread).map(([id]) => String(id))
}

const refusal = (asked: Promise<unknown>) =>
  asked.then(String, ({ status, code, message }: HarnessError) => `${status} ${code}: ${message}`)

test.each(OVER)(
  "what waits while a fresh run is held after %s shows unread, under one id each, until a run has it",
  async (reason) => {
    const { fake, h, id, record, asked } = await heldFor(reason)
    const before = h.lives.length
    await h.harness.prompt(id, "rome")
    await h.harness.queue(id, "oslo", { by: "lan" })
    await h.harness.prompt(id, "lima", { images: [IMAGE] })
    const waits = await waiting(h, id)
    expect(waits.map(({ text, where }) => `${text} ${where}`)).toEqual(["rome inbox", "oslo queue", "lima inbox"])
    const ids = waits.map((m) => m.id)
    expect(new Set(ids).size).toBe(3)
    expect(shownLive(h, id, before)).toEqual(ids)
    expect(await h.harness.file(id, ids[2]!, 1, { by: CEO })).toMatchObject({ data: PNG, name: "shot.png" })
    expect(status(h, id)).toBe("waiting")
    await h.reopen()
    await h.harness.restore()
    expect(await waiting(h, id)).toEqual(waits)
    const since = h.lives.length
    await raised(h, fake, id, asked)
    expect(fs.existsSync(record)).toBe(false)
    // A client still showing them hears that a run has them.
    for (const held of [ids[0]!, ids[2]!]) {
      expect(await refusal(h.harness.withdraw(id, held, { by: CEO }))).toStartWith("409 already_read")
      expect(await refusal(h.harness.setDelivery(id, held, "queue", { by: CEO }))).toStartWith("409 already_read")
    }
    // Each gives way to the run's own in one event.
    const swaps = h.lives.slice(since).filter(({ data }) => ids.includes(String(data.id)))
    expect(swaps.map(({ type, data }) => [type, (data.message as { role?: string })?.role])).toEqual(
      ids.map(() => ["message.removed", "user"]),
    )
    expect(await waiting(h, id)).toEqual([])
    expect(shownLive(h, id)).toEqual([])
    const shown = (await h.harness.messages(id)).filter((m) => m.role === "user")
    expect(shown.filter((m) => ids.includes(m.id))).toEqual([])
    expect((await sent(h, id)).map(([text]) => text).sort()).toEqual(["lima", "oslo", "rome"])
    // Each was shown again as the run's own before it was read.
    const live = new Set(h.lives.map(({ type, data }) => (type === "message.removed" ? data.message : data)))
    const ran = new Set([...live].map((message) => (message as { id?: string } | undefined)?.id))
    expect(shown.slice(-3).every((m) => ran.has(m.id))).toBe(true)
  },
)

test.each([false, true])(
  "a message that waits for a held fresh run is taken back or moved by its sender, and no other changes [restart %p]",
  async (restart) => {
    const { fake, h, id, asked } = await heldFor("a failed reply")
    for (const text of ["rome", "oslo", "lima"]) await h.harness.prompt(id, text)
    await h.harness.prompt(id, "kiev", { by: "lan" })
    if (restart) {
      await h.reopen()
      await h.harness.restore()
    }
    const [rome, oslo, lima, kiev] = (await waiting(h, id)).map((m) => m.id)
    await h.harness.withdraw(id, oslo!, { by: CEO })
    expect(await h.harness.setDelivery(id, lima!, "queue", { by: CEO })).toEqual({ moved: true, why: null, text: null })
    expect(await h.harness.setDelivery(id, rome!, "steer", { by: CEO })).toEqual({ moved: true, why: null, text: null })
    for (const gone of [oslo!, kiev!]) {
      expect(await refusal(h.harness.withdraw(id, gone, { by: CEO }))).toStartWith("404 not_found")
      expect(await refusal(h.harness.setDelivery(id, gone, "queue", { by: CEO }))).toStartWith("404 not_found")
    }
    // An edit: taken back, then sent anew.
    await h.harness.prompt(id, "bern")
    const now = await waiting(h, id)
    expect(now.slice(0, 3)).toEqual([
      { id: rome!, text: "rome", where: "inbox" },
      { id: lima!, text: "lima", where: "queue" },
      { id: kiev!, text: "kiev", where: "inbox" },
    ])
    expect(now[3]!.text).toBe("bern")
    expect(now[3]!.id).not.toBe(oslo!)
    expect(shownLive(h, id).toSorted()).toEqual(now.map((m) => m.id).toSorted())
    await h.reopen()
    await h.harness.restore()
    expect(await waiting(h, id)).toEqual(now)
    expect(fake.requests()).toHaveLength(asked)
    await raised(h, fake, id, asked)
    const read = JSON.stringify(fake.requests().at(-1)!.messages)
    expect(times(read, ["rome", "oslo", "lima", "kiev", "bern"])).toEqual([1, 0, 1, 1, 1])
  },
)

test("a message its fresh run took as a worker died, before the office heard, shows once as the run's own", async () => {
  const { fake, h, id, asked } = await heldFor("a failed reply")
  await h.harness.prompt(id, "rome")
  const killed = killApplied(h)
  await raised(h, fake, id, asked)
  expect([killed(), await waiting(h, id), shownLive(h, id)]).toEqual([true, [], []])
  const shown = (await h.harness.messages(id)).findLast((m) => m.role === "user")!
  // As updated, or put in place of the one that waited.
  const live = h.lives.flatMap(({ type, data }) => (type === "message.removed" ? [data.message] : [data]))
  expect(live.findLast((message) => (message as { id?: string })?.id === shown.id)).toMatchObject({
    unread: false,
    parts: [{ text: "rome" }],
  })
})

test("messages an earlier office recorded at one time show under an id each, which taking one back leaves the rest", async () => {
  const { fake, h, id, asked } = await heldFor("a failed reply")
  await h.reopen()
  recorded(h, id, [["sent:1", "rome", CEO], ["sent:2", "oslo", CEO], ["sent:3", "lima", CEO]])
  await h.harness.restore()
  const waits = await waiting(h, id)
  expect(waits.map((m) => m.text)).toEqual(["rome", "oslo", "lima"])
  expect(new Set(waits.map((m) => m.id)).size).toBe(3)
  await h.harness.withdraw(id, waits[0]!.id, { by: CEO })
  expect(await waiting(h, id)).toEqual(waits.slice(1))
  expect(times(await raised(h, fake, id, asked), ["rome", "oslo", "lima"])).toEqual([0, 1, 1])
})

test("a message that can't be taken off the record stays, and still goes to the next run", async () => {
  const { fake, h, id, record, asked } = await heldFor("a failed reply")
  await h.harness.prompt(id, "rome")
  const [rome] = await waiting(h, id)
  fs.chmodSync(path.dirname(record), 0o500)
  const refused = [
    await refusal(h.harness.withdraw(id, rome!.id, { by: CEO })),
    await refusal(h.harness.setDelivery(id, rome!.id, "queue", { by: CEO })),
  ]
  fs.chmodSync(path.dirname(record), 0o700)
  expect(refused.map((why) => why.slice(0, 13))).toEqual(["503 cant_wake", "503 cant_wake"])
  expect(await waiting(h, id)).toEqual([rome!])
  expect(times(await raised(h, fake, id, asked), ["rome"])).toEqual([1])
})

const OVER_RUN = "422 refused: the run that has the message is over, so it can't be taken back or moved"

test("a message a failed reply never read can't be taken back or moved, and says why", async () => {
  const { fake, h, id, asked } = await heldFor("a failed reply", (h, id) => h.harness.prompt(id, "rome"))
  const waits = await waiting(h, id)
  expect(waits.map((m) => m.text)).toEqual(["rome"])
  for (const office of ["this", "the next"]) {
    if (office === "the next") {
      await h.reopen()
      await h.harness.restore()
    }
    expect(await refusal(h.harness.withdraw(id, waits[0]!.id, { by: CEO }))).toStartWith(OVER_RUN)
    expect(await refusal(h.harness.setDelivery(id, waits[0]!.id, "queue", { by: CEO }))).toStartWith(OVER_RUN)
    expect(await waiting(h, id)).toEqual(waits)
  }
  expect(fake.requests()).toHaveLength(asked)
  expect(times(await raised(h, fake, id, asked), ["rome"])).toEqual([1])
})

test.each(["current", "older"])("a chat whose %s run's log can't be read still restores and sends", async (which) => {
  const { fake, h, id } = await heldFor("a failed reply")
  if (which === "older") {
    // A second run, and a fresh one held for its failed reply.
    expect(await h.harness.prompt(id, "bern")).toBe("queued")
    await raised(h, fake, id, 1)
    for (const text of ["Again.", "Once more."]) {
      await h.harness.prompt(id, "and?")
      await waitFor(() => texts(h, id).includes(text) && status(h, id) === "idle", { what: text })
    }
    fake.script({ error: 500, hold: true }, { content: "At last." })
    const asked = fake.requests().length
    await h.harness.prompt(id, "again")
    await fake.waitForRequests(asked + 1)
    h.store.updateSession(id, { cost_cap_usd: 5, cost: 6 })
    fake.release()
    await waitFor(() => status(h, id) === "waiting" && !running(h.registry, id), { what: "the second failed reply" })
  }
  expect(await h.harness.prompt(id, "rome")).toBe("queued")
  const runs = h.store.getSession(id)!.run_ids
  expect(runs).toHaveLength(which === "older" ? 2 : 1)
  await h.reopen()
  const log = path.join(h.office.paths.runs, runs[0]!, "log.jsonl")
  fs.renameSync(log, `${log}.gone`)
  fs.mkdirSync(log)
  await h.harness.restore()
  const asked = fake.requests().length
  expect(times(await raised(h, fake, id, asked), ["rome"])).toEqual([1])
  expect(h.logs.filter((line) => line.includes("can't be restored"))).toEqual([])
  const unread = h.logs.filter((line) => line.includes("whether it has a message that waits"))
  expect(unread).toHaveLength(which === "older" ? 0 : 1)
})

test("a damaged record is set aside by the chat, never by a look at it, and what waits is recorded again", async () => {
  const { fake, h, id, record, asked } = await heldFor("a failed reply")
  const folder = path.dirname(record)
  const aside = () => fs.readdirSync(folder).filter((name) => name.startsWith("held.json."))
  await h.harness.prompt(id, "rome")
  fs.writeFileSync(record, '{"sends": [{"text": "cut')
  await h.harness.messages(id)
  await h.harness.messagesPage(id, 50, null)
  expect(aside()).toEqual([])
  expect(await h.harness.prompt(id, "oslo")).toBe("queued")
  expect(times(fs.readFileSync(record, "utf8"), ["rome", "oslo"])).toEqual([1, 1])
  expect(aside()).toHaveLength(1)
  expect(fs.readFileSync(path.join(folder, aside()[0]!), "utf8")).toEndWith("cut")
  expect(h.logs.filter((line) => line.includes("set aside"))).toHaveLength(1)
  await h.reopen()
  await h.harness.restore()
  expect(times(await raised(h, fake, id, asked), ["rome", "oslo"])).toEqual([1, 1])
})

test("a record that can't be read now is left as it is: a message is refused, and what waits is sent later", async () => {
  const { fake, h, id, record, asked } = await heldFor("a failed reply")
  const files = () => fs.readdirSync(path.dirname(record)).filter((name) => name.startsWith("held.json"))
  const refused = () => h.harness.prompt(id, "oslo").then(String, ({ code }: HarnessError) => code)
  await h.harness.prompt(id, "rome")
  fs.chmodSync(record, 0)
  for (let loads = 0; loads < 3; loads++) await h.harness.messages(id)
  expect(await refused()).toBe("cant_wake")
  expect(h.logs.filter((line) => line.includes("EACCES"))).toHaveLength(2)
  expect(h.logs.filter((line) => line.includes("held.json"))).toEqual([])
  // Nor can the next office read it as it starts.
  await h.reopen()
  await h.harness.restore()
  await waitFor(() => !running(h.registry, id), { what: "the restore" })
  expect(isLive(h.store.getSession(id))).toBe(true)
  expect(files()).toEqual(["held.json"])
  fs.chmodSync(record, 0o600)
  expect(times(await raised(h, fake, id, asked), ["rome", "oslo"])).toEqual([1, 0])
  expect(files()).toEqual([])
})

const SEEDED = ["a switch", "a failed reply"] as const
test.each(SEEDED)("a message sent after %s whose image is gone reaches the model with a word that it is", async (reason) => {
  const { fake, h, id, record, asked } = await heldFor(reason)
  await h.harness.prompt(id, "lima", { images: [IMAGE] })
  await h.harness.prompt(id, "oslo")
  fs.rmSync(path.join(path.dirname(runLog(h, id)), "media"), { recursive: true })
  const words = ["lima", "[image unavailable: its file is gone]", "oslo"]
  expect(times(await raised(h, fake, id, asked), words)).toEqual([1, 1, 1])
  expect((await sent(h, id)).map(([text]) => text)).toEqual(["lima", "oslo"])
  expect(fs.existsSync(record)).toBe(false)
})

const NOT_SENT = "the chat ended over its cost cap"

/** The text, sender and `not_sent` of each of the person's messages the ended chat shows after "hi". */
async function unsent(h: HarnessOffice, sid: string): Promise<(string | null | undefined)[][]> {
  const messages = await h.harness.messages(sid)
  const why = new Map(messages.map((m) => [m.parts.find((p) => p.type === "text")?.text, m.not_sent]))
  return (await sent(h, sid)).map(([text, by]) => [text, by, why.get(text)])
}

/** Ends chat `sid`, which must call no model: `fake` was asked `asked` times before. */
async function endFree(h: HarnessOffice, fake: Fake, sid: string, asked: number): Promise<void> {
  await h.harness.end(sid)
  await waitFor(() => status(h, sid) === "ended" && !running(h.registry, sid), { what: "the end" })
  await Bun.sleep(300)
  expect(fake.requests()).toHaveLength(asked)
}

test.each(EACH.flatMap((reason) => [[reason, false], [reason, true]] as const))(
  "End while a fresh run is held after %s calls no model, and the chat shows what waited as not sent [restart %p]",
  async (reason, restart) => {
    const { fake, h, id, asked } = await heldFor(reason)
    await h.harness.prompt(id, "rome")
    await h.harness.prompt(id, "oslo", { by: "lan" })
    await h.harness.prompt(id, "lima", { images: [IMAGE] })
    if (restart) {
      await h.reopen()
      await h.harness.restore()
      await waitFor(() => !running(h.registry, id), { what: "the restore" })
    }
    await endFree(h, fake, id, asked)
    const waited = [["rome", CEO, NOT_SENT], ["oslo", "lan", NOT_SENT], ["lima", CEO, NOT_SENT]]
    const live = h.lives
      .filter((event) => event.type === "message.updated" && event.data.not_sent)
      .map((event) => event.data.id as string)
    // What its clients load, from the next office too.
    for (const office of ["this", "the next"]) {
      if (office === "the next") await h.reopen()
      expect(await unsent(h, id)).toEqual(waited)
      const messages = await h.harness.messages(id)
      expect((await h.harness.messagesPage(id, 50, null))!.messages).toEqual(messages)
      const shown = messages.filter((m) => m.not_sent)
      expect(shown.map((m) => [m.unread, m.id])).toEqual(live.map((each) => [false, each]))
      const image = (by: string) => h.harness.file(id, shown.at(-1)!.id, 1, { by })
      expect(await image(CEO)).toEqual({ data: PNG, mime: "image/png", name: "shot.png" })
      expect(await image("lan").catch((error: HarnessError) => error.code)).toBe("not_found")
    }
  },
)

test.each([false, true])(
  "End while a switch's fresh run is held shows what the run it replaces never read as not sent, first [restart %p]",
  async (restart) => {
    const { fake, h, id, asked } = await heldFor("a switch", async (h, id) => {
      // To the run whose question is open, which can't read it yet.
      await h.harness.queue(id, "rome")
      await waitFor(() => !running(h.registry, id), { what: "it in the run" })
    })
    if (restart) {
      await h.reopen()
      await h.harness.restore()
    } else await h.harness.prompt(id, "oslo")
    await endFree(h, fake, id, asked)
    const waited = [["rome", CEO, NOT_SENT], ["oslo", CEO, NOT_SENT]]
    expect(await unsent(h, id)).toEqual(restart ? waited.slice(0, 1) : waited)
  },
)

test.each([false, true])(
  "End while a failed reply's fresh run is held shows what that reply never read as not sent [restart %p]",
  async (restart) => {
    const { fake, h, id, asked } = await heldFor("a failed reply", (h, id) => h.harness.prompt(id, "rome"))
    if (restart) {
      await h.reopen()
      await h.harness.restore()
    } else await h.harness.prompt(id, "oslo")
    await endFree(h, fake, id, asked)
    const waited = [["rome", CEO, NOT_SENT], ["oslo", CEO, NOT_SENT]]
    expect(await unsent(h, id)).toEqual(restart ? waited.slice(0, 1) : waited)
  },
)

// With no switch, a worker that stops has read them: its run ended with them in its history.
test.each([[true, "stops"], [true, "is killed"], [false, "is killed"]] as const)(
  "End during a reply over the cap shows what waited as not sent [switched %p, its worker %s]",
  async (switched, how) => {
    const fake = await fakeLlm()
    const llmConfig = { provider: "vllm", model: "gpt-4o" }
    const h = await makeHarness(fake, { llmConfig, connections: { second: "gpt-4o" } })
    const { id } = await h.harness.startSession("minh", h.folder)
    await waitFor(() => status(h, id) === "idle", { what: "the start" })
    fake.script({ content: "One.", hold: true }, { content: "Two." })
    await h.harness.prompt(id, "hi")
    await fake.waitForRequests(1)
    if (switched) await h.harness.setModel(id, "second", "gpt-4o")
    h.store.updateSession(id, { cost: 6 })
    const prompts = [h.harness.prompt(id, "rome"), h.harness.prompt(id, "oslo", { by: "lan" })]
    const answers = Promise.all(prompts.map((each) => each.catch((error: HarnessError) => error.code)))
    await Bun.sleep(200)
    const { pgid } = h.registry.get(id)!
    await h.harness.end(id)
    if (how === "is killed") process.kill(-pgid, "SIGKILL")
    fake.release()
    expect(await answers).toEqual(["queued", "queued"])
    await waitFor(() => status(h, id) === "ended" && !running(h.registry, id), { what: "the end" })
    await Bun.sleep(300)
    expect(fake.requests()).toHaveLength(1)
    expect(await unsent(h, id)).toEqual([["rome", CEO, NOT_SENT], ["oslo", "lan", NOT_SENT]])
  },
)

test.each(EACH)("an End the office died in, with a fresh run held after %s, shows what waited as not sent", async (reason) => {
  const { fake, h, id, asked } = await heldFor(reason)
  await h.harness.prompt(id, "rome")
  // As an End that stored `ending` and no more.
  h.store.updateSession(id, notWaiting("ending"))
  await h.reopen()
  await h.harness.restore()
  await waitFor(() => !isLive(h.store.getSession(id)) && !running(h.registry, id), { what: "the end" })
  await Bun.sleep(300)
  expect(fake.requests()).toHaveLength(asked)
  expect(await unsent(h, id)).toEqual([["rome", CEO, NOT_SENT]])
})

test("End with the record unreadable shows what waited as not sent once it can be read", async () => {
  const { fake, h, id, record, asked } = await heldFor("a failed reply")
  await h.harness.prompt(id, "rome")
  fs.chmodSync(record, 0)
  await endFree(h, fake, id, asked)
  fs.chmodSync(record, 0o600)
  expect(await unsent(h, id)).toEqual([["rome", CEO, "the chat ended first"]])
})

test.each(OVER)(
  "a fresh run held after %s that can't start after a raise fails the chat, which shows what waited as not sent",
  async (reason) => {
    const { fake, h, id, asked } = await heldFor(reason)
    await h.harness.prompt(id, "rome")
    await h.harness.prompt(id, "oslo", { by: "lan" })
    const spawn = h.registry.spawn.bind(h.registry)
    // The hard stop of the run it replaces still spawns.
    const none = () => Promise.reject(new Error("no worker"))
    h.registry.spawn = (job, ...rest) => (job.kind === "chat" ? none() : spawn(job, ...rest))
    await h.harness.setCostCap(id, 100, { by: CEO }).catch(() => {})
    await waitFor(() => status(h, id) === "failed" && !running(h.registry, id), { what: "the failure" })
    await Bun.sleep(300)
    expect(fake.requests()).toHaveLength(asked)
    const why = "the chat ended first"
    const live = h.lives.filter((event) => event.type === "message.updated" && event.data.not_sent === why)
    for (const office of ["this", "the next"]) {
      if (office === "the next") await h.reopen()
      expect(await unsent(h, id)).toEqual([["rome", CEO, why], ["oslo", "lan", why]])
      const shown = (await h.harness.messages(id)).filter((m) => m.not_sent)
      expect(shown.map((m) => m.id)).toEqual(live.map((event) => event.data.id as string))
    }
  },
)

/** A chat that has answered "hi", whose next run to take a message dies before the office hears that it did, after
 *  `now`. */
async function deafChat(fake: Fake, now: (h: HarnessOffice, sid: string) => void = () => {}) {
  const llmConfig = { provider: "vllm", model: "gpt-4o" }
  const h = await makeHarness(fake, { llmConfig, connections: { second: "gpt-4o" } })
  const { id } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, id) === "idle", { what: "the start" })
  fake.script({ content: "One." }, { content: "Two." })
  await h.harness.prompt(id, "hi")
  await waitFor(() => texts(h, id).includes("One.") && !running(h.registry, id), { what: "the first reply" })
  return { h, id, killed: killApplied(h, () => now(h, id)) }
}

test("End over the cap shows a message its run took once, though the office never heard that it did", async () => {
  const fake = await fakeLlm()
  let ended: Promise<unknown> | null = null
  const { h, id, killed } = await deafChat(fake, (office, sid) => void (ended = office.harness.end(sid)))
  h.store.updateSession(id, { cost: 6 })
  expect(await h.harness.prompt(id, "rome", { images: [IMAGE] })).toBe("queued")
  await ended
  await waitFor(() => status(h, id) === "ended" && !running(h.registry, id), { what: "the end" })
  await Bun.sleep(300)
  expect([killed(), fake.requests().length]).toEqual([true, 1])
  expect(await unsent(h, id)).toEqual([["rome", CEO, NOT_SENT]])
})

test.each([false, true])(
  "a message whose run died before the office heard that it has it reaches the model once [switched %p]",
  async (switched) => {
    const fake = await fakeLlm()
    const { h, id, killed } = await deafChat(fake, (office, sid) => {
      if (switched) office.store.updateSession(sid, { connection: "second" })
    })
    await h.harness.prompt(id, "rome", { images: [IMAGE] })
    await waitFor(() => texts(h, id).includes("Two.") && !running(h.registry, id), { what: "the reply" })
    expect([killed(), h.store.getSession(id)!.run_ids.length]).toEqual([true, switched ? 2 : 1])
    expect(times(JSON.stringify(fake.requests().at(-1)!.messages), ["rome", PNG])).toEqual([1, 1])
    expect(await sent(h, id)).toEqual([["rome", CEO]])
  },
)
