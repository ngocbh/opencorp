/** Messages sent while a fresh run is held at the chat's cost cap: kept in the session's folder until a run has them. */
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

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const IMAGE = { bytes: Buffer.from(PNG, "base64"), mime: "image/png" as const, name: "shot.png" }

/** What holds a fresh run at the cap, each from a chat that read "hi". */
const REASONS = {
  "a switch": async (h: HarnessOffice, fake: Fake, sid: string) => {
    fake.script(ASK_QUESTION, { content: "Here." }, { content: "Again." }, { content: "Once more." })
    await h.harness.prompt(sid, "hi")
    await card(h, sid, "ask_question")
    await waitFor(() => status(h, sid) === "waiting" && !running(h.registry, sid), { what: "the question" })
    h.store.updateSession(sid, { cost: 6 })
    await h.harness.setModel(sid, "second", "gpt-4o")
  },
  "a failed reply": async (h: HarnessOffice, fake: Fake, sid: string) => {
    fake.script({ error: 500, hold: true }, { content: "Here." }, { content: "Again." }, { content: "Once more." })
    await h.harness.prompt(sid, "hi")
    await fake.waitForRequests(1)
    h.store.updateSession(sid, { cost: 6 })
    fake.release()
    await waitFor(() => status(h, sid) === "waiting" && !running(h.registry, sid), { what: "the failed reply" })
  },
  "a run that can't be resumed": async (h: HarnessOffice, fake: Fake, sid: string) => {
    fake.script({ content: "One." }, { content: "Here." }, { content: "Again." }, { content: "Once more." })
    await h.harness.prompt(sid, "hi")
    await waitFor(() => texts(h, sid).includes("One.") && status(h, sid) === "idle", { what: "the first reply" })
    fs.writeFileSync(runLog(h, sid), "")
    h.store.updateSession(sid, { cost: 6 })
    await h.reopen()
    await h.harness.restore()
  },
}

/** A chat of `fake`'s over its $5 cap whose fresh run is held for `reason`. */
async function heldFor(reason: keyof typeof REASONS) {
  const fake = await fakeLlm()
  const llmConfig = { provider: "vllm", model: "gpt-4o" }
  const h = await makeHarness(fake, { llmConfig, connections: { second: "gpt-4o" } })
  const { id } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, id) === "idle", { what: "the start" })
  await REASONS[reason](h, fake, id)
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

test.each(Object.keys(REASONS) as (keyof typeof REASONS)[])(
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

test("a message its run took as the office died is never sent again, one its person took back or moved since among them", async () => {
  const { h, id, record } = await heldFor("a switch")
  for (const text of ["rome", "oslo", "lima"]) await h.harness.prompt(id, text)
  const kept = fs.readFileSync(record)
  await h.harness.setModel(id, "office", "gpt-4o")
  await waitFor(() => !fs.existsSync(record) && !running(h.registry, id), { what: "the run to have them" })
  const ids = (await h.harness.messages(id)).filter((m) => m.role === "user").map((m) => m.id)
  await h.harness.withdraw(id, ids[1]!, { by: CEO })
  expect(await h.harness.setDelivery(id, ids[2]!, "queue", { by: CEO })).toMatchObject({ moved: true })
  await waitFor(() => !running(h.registry, id), { what: "the move" })
  // As an office that died before it dropped the record leaves it.
  fs.writeFileSync(record, kept)
  await h.reopen()
  await h.harness.restore()
  await waitFor(() => !running(h.registry, id), { what: "the restore" })
  expect((await sent(h, id)).map(([text]) => text).sort()).toEqual(["lima", "oslo"])
  expect(fs.existsSync(record)).toBe(false)
})

test("a message that can't be recorded is refused, and never sent", async () => {
  const { h, id, record } = await heldFor("a switch")
  // Nothing can replace a folder by a file.
  fs.mkdirSync(record)
  const refused = await h.harness.prompt(id, "rome").then(String, ({ status, code }: HarnessError) => `${status} ${code}`)
  expect(refused).toBe("503 cant_wake")
  fs.rmdirSync(record)
  expect(await h.harness.prompt(id, "oslo")).toBe("queued")
  await h.harness.setCostCap(id, 100, { by: CEO })
  await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
  expect(await sent(h, id)).toEqual([["oslo", CEO]])
})
