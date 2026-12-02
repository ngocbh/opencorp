/** The office's own ask flow, which every ask thread runs from its session's folder: one agent node with read-only
 *  lookups, whose reply is the answer. */
import fs from "node:fs"
import path from "node:path"
import { expect, setDefaultTimeout, test } from "bun:test"
import { readFlow } from "../../../src/company/flow_yaml.ts"
import { loadConfined } from "../../../src/company/flows.ts"
import { ASK_FLOW, writeOfficeFlow } from "../../../src/features/chat/run_spec.ts"
import { tempDir } from "../../helpers.ts"
import { makeJob, run } from "../../runtime/worker/helpers.ts"
import { fakeLlm, MEMORIES, PERSON, TemplateOffice } from "./helpers.ts"

setDefaultTimeout(30_000)

/** The inputs the office gives an ask thread's run. */
const ASKED_INPUTS = {
  person: PERSON,
  asked_by: "Lan (@lan) asks you this while working with Hong Ngoc Bui (@ngocbh).",
  question: "Which database do we use?",
  options: ["Postgres", "SQLite"],
}

/** The office's ask flow written to a fresh private folder, as an ask thread's session gets it; returns that folder. */
async function written(): Promise<string> {
  return writeOfficeFlow(path.join(tempDir(), "flow"), "ask")
}

test("the office writes its ask flow to a private folder, again whenever asked, and it loads there", async () => {
  const dir = await written()
  const file = path.join(dir, ASK_FLOW)
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  // An edit there is undone by the next write: the flow is the office's.
  fs.writeFileSync(file, "id: edited\n")
  expect(await writeOfficeFlow(dir, "ask")).toBe(dir)
  expect((await loadConfined(dir, file)).name).toBe("ask")
})

test("the ask flow grants only the read-only lookups, has no inbox, and takes the profile it reads", async () => {
  const flow = readFlow(fs.readFileSync(path.join(await written(), ASK_FLOW), "utf8")) as Record<string, any>
  expect(Object.keys(flow.nodes)).toEqual(["answer"])
  expect(flow.nodes.answer.kind).toBe("agent")
  expect(flow.nodes.answer.tools).toEqual(["workspace", "work_items"])
  expect(flow.nodes.answer.steer_inbox).toBeUndefined()
  expect(flow.uses).toBeUndefined()
  expect(flow.defs).toBeUndefined()
  expect(Object.values(flow.input).some((type) => String(type).includes("Inbox"))).toBe(false)
  expect(Object.keys(flow.input)).toEqual(["person", "asked_by", "question", "options", "profile"])
})

test("the ask flow answers in one reply, which is its output, telling the model who asks and that it only looks things up", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Looking.", tool_calls: [{ name: "workspace_stub" }] }, { content: "Postgres, since v2." })
  const root = tempDir()
  const pin = await writeOfficeFlow(path.join(root, "pin"), "ask")
  const rec = new TemplateOffice("ask")
  const job = makeJob({ pin, runs: path.join(root, "runs") }, ASK_FLOW, { inputs: ASKED_INPUTS, memory: MEMORIES.ask }, rec)
  await run(job, rec, { env: fake.env() })
  expect([rec.outcome?.status, rec.outcome?.output]).toEqual(["succeeded", "Postgres, since v2."])
  expect(fake.requests()).toHaveLength(2)
  const messages = fake.requests()[0]!.messages as Record<string, unknown>[]
  // One line: the prompt's own line breaks fall anywhere.
  const system = String(messages[0]!.content).replace(/\s+/g, " ")
  expect(system).toStartWith("You are Minh (@minh), Engineer at Acme.")
  expect(system).toContain(ASKED_INPUTS.asked_by)
  expect(system).toContain("you can't change files, run anything or ask anyone")
  expect(system).toContain("If the answer needs real work, say so and say what work")
  const prompt = JSON.stringify(messages.at(-1))
  expect(prompt).toContain("Which database do we use?")
  expect(prompt).toContain("Postgres")
})
