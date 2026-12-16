/** A chat over its cost cap that was switched to another connection while its run waits on a question: the switch
 *  stays in the run, the question stays open, and the raise advances the same run, its next turn on the new
 *  connection. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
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
  status,
  texts,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** A chat whose run on `office` asked its question, over its $5 cap and then switched to `second`, on another model
 *  of the same server. */
async function switched() {
  const fake = await fakeLlm()
  const llmConfig = { provider: "vllm", model: "gpt-4o" }
  const h = await makeHarness(fake, { llmConfig, connections: { second: "gpt-4o", third: "gpt-4o" } })
  const { id } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, id) === "idle", { what: "the start" })
  fake.script(ASK_QUESTION, { content: "Here." }, { content: "On five." })
  await h.harness.prompt(id, "hi")
  await card(h, id, "ask_question")
  await waitFor(() => status(h, id) === "waiting" && !running(h.registry, id), { what: "the question" })
  h.store.updateSession(id, { cost: 6 })
  await h.harness.setModel(id, "second", "gpt-5")
  return { fake, h, id }
}

const rested = (h: HarnessOffice, sid: string) => waitFor(() => !running(h.registry, sid), { what: "its worker's end" })

async function restarted(h: HarnessOffice, sid: string): Promise<void> {
  await h.reopen()
  await h.harness.restore()
  await rested(h, sid)
}

/** The question chat `sid` asked: its status. */
function asked(h: HarnessOffice, sid: string): string | undefined {
  return h.store.listQuestions({ sessionId: sid, source: "ask_question" })[0]?.status
}

test.each([false, true])(
  "a switch over the cap keeps the run and its question; after the raise the answer goes on, the next turn on the new connection [restart %p]",
  async (restart) => {
    const { fake, h, id } = await switched()
    const runs = h.store.getSession(id)!.run_ids
    expect(asked(h, id)).toBe("open")
    // Typed while the question is open: its answer, which the run takes with no model call.
    expect(await h.harness.prompt(id, "rome")).toBe("answer")
    await rested(h, id)
    if (restart) await restarted(h, id)
    expect([fake.requests().length, h.store.getSession(id)!.run_ids]).toEqual([1, runs])
    await h.harness.setCostCap(id, 10_000, { by: CEO })
    await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
    // The asking reply goes on on the model it started on.
    expect(fake.requests().map((request) => request.model)).toEqual(["gpt-4o", "gpt-4o"])
    expect(JSON.stringify(fake.requests()[1]!.messages)).toContain("rome")
    await h.harness.prompt(id, "next")
    await waitFor(() => texts(h, id).includes("On five.") && status(h, id) === "idle", { what: "the next reply" })
    expect(fake.requests().at(-1)!.model).toBe("gpt-5")
    expect(h.store.getSession(id)!.run_ids).toEqual(runs)
    expect(h.store.getRun(runs[0]!)).toMatchObject({ connection: "second", model: "gpt-5", endReason: null })
  },
)

test.each([false, true])(
  "a second switch over the cap: the run goes on, its next turn on the last [restart %p]",
  async (restart) => {
    const { fake, h, id } = await switched()
    const runs = h.store.getSession(id)!.run_ids
    await h.harness.setModel(id, "third", "gpt-6")
    await rested(h, id)
    if (restart) await restarted(h, id)
    expect(await h.harness.prompt(id, "rome")).toBe("answer")
    await h.harness.setCostCap(id, 10_000, { by: CEO })
    await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
    await h.harness.prompt(id, "next")
    await waitFor(() => texts(h, id).includes("On five.") && status(h, id) === "idle", { what: "the next reply" })
    expect(fake.requests().map((request) => request.model)).toEqual(["gpt-4o", "gpt-4o", "gpt-6"])
    expect(h.store.getSession(id)!.run_ids).toEqual(runs)
    expect(h.store.getRun(runs[0]!)).toMatchObject({ connection: "third", model: "gpt-6" })
  },
)

test("a switch back over the cap leaves the run on its connection", async () => {
  const { fake, h, id } = await switched()
  await h.harness.setModel(id, "office", "gpt-4o")
  await h.harness.setCostCap(id, 10_000, { by: CEO })
  await rested(h, id)
  expect([asked(h, id), fake.requests().length]).toEqual(["open", 1])
  const [question] = h.store.listQuestions({ sessionId: id, source: "ask_question" })
  await h.harness.answer(question!.id, "A", "option")
  await waitFor(() => texts(h, id).includes("Here.") && status(h, id) === "idle", { what: "the reply" })
  await h.harness.prompt(id, "next")
  await waitFor(() => texts(h, id).includes("On five.") && status(h, id) === "idle", { what: "the next reply" })
  expect(fake.requests().map((request) => request.model)).toEqual(["gpt-4o", "gpt-4o", "gpt-4o"])
  expect(h.store.getSession(id)!.run_ids).toHaveLength(1)
})
