/** The office's own side-chat flow (Python's `tests/questions/test_side_chat_flow.py`). */
import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { readFlow } from "../../../src/company/flow_yaml.ts"
import { loadConfined } from "../../../src/company/flows.ts"

setDefaultTimeout(30_000)

const ROOT = fileURLToPath(new URL("../../../src/company/template/", import.meta.url))
const OFFICE_FLOWS = fileURLToPath(new URL("../../../src/features/chat/flows/", import.meta.url))
const SIDE_CHAT = path.join(OFFICE_FLOWS, "side_chat.yaml")
const CHAT = path.join(ROOT, "shared", "flows", "chat.yaml")

function read(file = SIDE_CHAT): Record<string, any> {
  return readFlow(fs.readFileSync(file, "utf8")) as Record<string, any>
}

test("the side chat flow loads and has the chat shape", async () => {
  expect((await loadConfined(OFFICE_FLOWS, SIDE_CHAT)).name).toBe("side_chat")
  const flow = read()
  const turn = flow.defs.turn.nodes
  expect(flow.nodes.chat.kind).toBe("loop")
  expect([turn.heard.kind, turn.heard.call, turn.heard.input.from]).toEqual([
    "call",
    "take",
    ["${input.messages}", "${input.queued}"],
  ])
  // A person's actions are sorted from what the turn answers, as the main chat sorts them.
  expect(turn.route.cases).toEqual([{ when: "${sorted.output.said != [] and not heard.output.closed}", then: "context" }])
  const main = read(CHAT).defs.turn.nodes
  expect(turn.sorted).toEqual(main.sorted)
  expect(turn.route).toEqual(main.route)
  expect(turn.reply.llm_config).toEqual(main.reply.llm_config)
  expect(read().typedefs.Heard).toEqual(read(CHAT).typedefs.Heard)
  const reply = turn.reply
  expect([reply.steer_inbox, reply.output, reply.input.profile]).toEqual([
    "${input.messages}",
    "!Optional(str)",
    "${input.profile}",
  ])
  // The profile is a memory input the office binds, carried into each turn, and shown in the system prompt.
  expect([flow.input.profile, flow.defs.turn.input.profile, flow.nodes.chat.input.profile]).toEqual([
    "!FileMemory",
    "!FileMemory",
    "${input.profile}",
  ])
  expect(reply.system_prompt).toEndWith('\n\n<memory name="profile">\n${profile}\n</memory>')
})

test("side chat tools are read only lookups", () => {
  const reply = read().defs.turn.nodes.reply
  expect(reply.tools).toEqual(["workspace", "work_items"])
  expect(reply).not.toHaveProperty("skills")
})

test("side chat takes the person into the replys system prompt", () => {
  const flow = read()
  expect(flow.input).toHaveProperty("person")
  const reply = flow.defs.turn.nodes.reply
  expect(reply.system_prompt.startsWith("You are ${person.name} (@${person.handle})")).toBe(true)
})
