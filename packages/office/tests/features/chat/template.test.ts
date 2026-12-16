/** The company template's chat flows (Python's `tests/chat/test_template.py`). */
import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ConnectionStore } from "@ngocbh/yian/llm_clients"
import { inspectRun } from "@ngocbh/yian/run"
import { OFFICE } from "@opencorp/protocol"
import { Transcript } from "../../../src/features/chat/transcript.ts"
import { readFlow } from "../../../src/company/flow_yaml.ts"
import { loadConfined } from "../../../src/company/flows.ts"
import { newId } from "../../../src/runtime/store/store.ts"
import type { FakeLLM } from "../../../src/testing/fake_llm.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { advanceJob, FAKE_ENV_CONNECTION, onSaved, run, type TestWorker } from "../../runtime/worker/helpers.ts"
import {
  advance,
  CLOSE,
  CLOSE_QUEUE,
  fakeLlm,
  interruptMidReply,
  interrupts,
  message,
  queue,
  TemplateOffice as Office,
  OFFICE_FLOWS,
  OLDER_CHAT_FILES,
  ROOT,
  send,
  succeeded,
  templateJob,
  templatePin,
  waitingAt,
  waitingChat,
} from "./helpers.ts"

setDefaultTimeout(30_000)

const CHAT = path.join(ROOT, "shared", "flows", "chat.yaml")
const SIDE = path.join(OFFICE_FLOWS, "side_chat.yaml")
const MANAGER = path.join(OFFICE_FLOWS, "profile_manager.yaml")

function read(file: string): Record<string, any> {
  return readFlow(fs.readFileSync(file, "utf8")) as Record<string, any>
}

test("chat template loads", async () => {
  expect((await loadConfined(ROOT, CHAT)).name).toBe("chat")
})

test.each(fs.readdirSync(path.join(ROOT, "shared", "flows")).filter((name) => name.endsWith(".yaml")))(
  "every template flow loads [%s]",
  async (name) => {
    const file = path.join(ROOT, "shared", "flows", name)
    expect((await loadConfined(ROOT, file)).name).toBe(read(file).id)
  },
)

test("an older company's chat.yaml, whose model names no provider, loads beside the new compact_history.yaml", async () => {
  const pin = tempDir()
  templatePin(pin)
  const file = path.join(pin, "shared", "flows", "chat.yaml")
  fs.writeFileSync(file, OLDER_CHAT_FILES["shared/flows/chat.yaml"]!)
  expect((await loadConfined(pin, file)).name).toBe("chat")
})

test("chat template takes the person into the replys system prompt", () => {
  const flow = read(CHAT)
  expect(flow.input).toHaveProperty("person")
  const reply = flow.defs.turn.nodes.reply
  expect(reply.system_prompt.startsWith("You are ${person.name} (@${person.handle})")).toBe(true)
})

test.each([
  ["chat", CHAT],
  ["side_chat", SIDE],
])("chat templates say who the person is talking with [%s]", async (_name, file) => {
  const flow = read(file)
  const turn = flow.defs.turn
  const reply = turn.nodes.reply
  expect([flow.input.talking_to, turn.input.talking_to]).toEqual(["!str", "!str"])
  expect([reply.input.talking_to, turn.output.talking_to]).toEqual(["${input.talking_to}", "${input.talking_to}"])
  expect(flow.nodes.chat.input.talking_to).toBe("${input.talking_to}")
  expect(reply.system_prompt.split("\n")[0].endsWith("${person.reports_to} ${talking_to}")).toBe(true)
  expect((await loadConfined(path.dirname(file), file)).name).toBe(flow.name)
})

test.each(fs.readdirSync(OFFICE_FLOWS).filter((name) => name.endsWith(".yaml")))(
  "every office flow loads from its folder, and calls only flows beside it [%s]",
  async (name) => {
    const file = path.join(OFFICE_FLOWS, name)
    expect((await loadConfined(OFFICE_FLOWS, file)).name).toBe(read(file).id)
  },
)

test("the office's compact history flow is the template's, yian's example", () => {
  const office = fs.readFileSync(path.join(OFFICE_FLOWS, "compact_history.yaml"))
  expect(office).toEqual(fs.readFileSync(path.join(ROOT, "shared", "flows", "compact_history.yaml")))
})

test("every chat template takes its turns from its messages and queued inboxes and steers from messages", () => {
  for (const file of [CHAT, SIDE, MANAGER]) {
    const flow = read(file)
    const turn = flow.defs.turn
    const reply = turn.nodes.reply
    for (const inbox of ["messages", "queued"]) {
      expect([flow.input[inbox], turn.input[inbox], flow.nodes.chat.input[inbox]]).toEqual([
        "!Inbox(Message)",
        "!Inbox(Message)",
        `\${input.${inbox}}`,
      ])
    }
    const from = ["${input.messages}", "${input.queued}"]
    expect(turn.nodes.heard).toEqual({ kind: "call", call: "take", input: { from, take: "all" } })
    expect(turn.nodes.sorted.input.events).toBe("${[e.event for e in heard.output.events]}")
    expect([reply.input.said, turn.output.history]).toEqual([
      "${sorted.output.noted + sorted.output.said}",
      "${(context.output?.history :- input.history) + ([sorted.output.noted + sorted.output.said + (reply.new_messages :- [])] if sorted.output.said != [] else [])}",
    ])
    expect([reply.steer_inbox, reply.output, reply.prompt]).toEqual([
      "${input.messages}",
      "!Optional(str)",
      ["${recap}", "${history}", "${said}"],
    ])
    // Every one writes the summary's message alike (recap.test.ts).
    expect(reply.input.recap).toContain("render_as_json(context.output.summary)")
    expect(reply.input.recap).toBe(read(CHAT).defs.turn.nodes.reply.input.recap)
    // The model of each turn is the loop's, which the person's /model actions choose.
    expect([flow.input.model, turn.input.model, flow.nodes.chat.input.model, turn.output.model]).toEqual([
      "!Optional(Model) null",
      "!Optional(Model)",
      "${input.model}",
      "${sorted.output.model}",
    ])
    expect(reply.llm_config).toEqual({
      connection: "${sorted.output.model?.connection}",
      provider: "${sorted.output.model?.provider}",
      model: "${sorted.output.model?.model}",
      openai: { reasoning: "${sorted.output.model?.reasoning}" },
    })
    expect([flow.typedefs.Model, flow.typedefs.Reasoning]).toEqual([
      { connection: "str", provider: "Optional(str)", model: "str", reasoning: "Optional(Reasoning)" },
      { summary: "str" },
    ])
    expect(turn.nodes.context.input.model).toBe("${sorted.output.model}")
    expect(flow.nodes.chat.while).toBe("not closed and turns < max_turns")
    expect([flow.input.summary, flow.input.history, flow.input.turns, flow.input.max_turns]).toEqual([
      "!str",
      "!list(list(Message))",
      "!int",
      "!int",
    ])
    // Nothing is sent to the fold's steer inbox: Esc interrupts it, and the loop and the turn pass it to the fold.
    expect([flow.input.fold_stop, turn.input.fold_stop, flow.nodes.chat.input.fold_stop]).toEqual([
      "!Inbox(Message)",
      "!Inbox(Message)",
      "${input.fold_stop}",
    ])
    expect([turn.nodes.context.input.fold_stop, flow.defs.context.input.fold_stop]).toEqual([
      "${input.fold_stop}",
      "!Inbox(Message)",
    ])
    expect(flow.defs.context.nodes.compacted.input.stop).toBe("${input.fold_stop}")
    expect(Object.keys(turn.nodes)).toEqual(["heard", "sorted", "route", "context", "reply"])
    expect(turn.nodes.route.cases[0].then).toBe("context")
    expect(turn.output.summary).toBe("${context.output?.summary :- input.summary}")
    expect(flow.typedefs?.Msg).toBeUndefined()
    expect(flow.input).not.toHaveProperty("steers")
  }
})

test("the template ends no session by time and its chats have no loop cap", () => {
  expect(fs.readFileSync(path.join(ROOT, "company.yaml"), "utf8")).not.toContain("idle_end")
  for (const file of [CHAT, SIDE, MANAGER]) expect(fs.readFileSync(file, "utf8")).not.toContain("max:")
})

test("the template compacts history with yian's compact history flow, its summarizer stopped through a steer inbox", () => {
  const yian = read(fileURLToPath(new URL("../../../../yian/examples/compact_history.yaml", import.meta.url)))
  const ours = read(path.join(ROOT, "shared", "flows", "compact_history.yaml"))
  // Yian's example, but for `stop`, the summarizer's steer inbox Esc interrupts, and a summary cut short keeping the
  // old summary and every turn.
  const fold = ours.defs.fold
  expect([ours.input.stop, fold.input.stop, fold.nodes.summarize.steer_inbox, ours.nodes.folded.input.stop]).toEqual([
    "!Inbox(Message)",
    "!Inbox(Message)",
    "${input.stop}",
    "${input.stop}",
  ])
  expect([fold.nodes.summarize.output, fold.output.summary, fold.output.history]).toEqual([
    "!Optional(str)",
    "${summarize.output :- input.summary}",
    "${input.recent if summarize.output != null else input.older + input.recent}",
  ])
  // And a model with reasoning settings too, as the chat's /model choice has.
  expect(fold.nodes.summarize.llm_config).toEqual({
    ...yian.defs.fold.nodes.summarize.llm_config,
    openai: { reasoning: "${input.model?.reasoning}" },
  })
  expect(ours.typedefs.Model).toEqual(read(CHAT).typedefs.Model)
  ours.typedefs.Model = yian.typedefs.Model
  delete ours.typedefs.Reasoning
  fold.nodes.summarize.llm_config = yian.defs.fold.nodes.summarize.llm_config
  delete ours.input.stop
  delete fold.input.stop
  delete fold.nodes.summarize.steer_inbox
  delete ours.nodes.folded.input.stop
  fold.nodes.summarize.output = "!str"
  Object.assign(fold.output, { summary: "${summarize.output}", history: "${input.recent}" })
  expect(ours).toEqual(yian)
  expect(read(CHAT).uses.compact_history).toBe("compact_history")
})

// The flow contracts, each run in an in-process worker. A send after a worker's result is acked during the linger
// but never advanced, so no test races a send against the end of a run: messages go in while a model call is held,
// or into a waiting run through an advance job's deliveries.

/** Stringifies `value` as JSON, ints that arrive as bigint included. */
function json(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? Number(v) : v))
}

/** Each message as its role and text: the text parts joined. */
function said(messages: Record<string, any>[]): [string, string][] {
  return messages.map((m) => [
    m.role,
    (m.parts as Record<string, any>[])
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join(""),
  ])
}

/** The messages of the `index`th model request, each user turn on its own: Yian's vLLM client joins the user turns
 *  in a row into one message, a blank line between them, and no turn these tests send holds a blank line. */
function requestMessages(fake: FakeLLM, index: number): Record<string, any>[] {
  return (fake.requests()[index]!.messages as Record<string, any>[]).flatMap((m) =>
    m.role === "user" && typeof m.content === "string"
      ? m.content.split("\n\n").map((content: string) => ({ ...m, content }))
      : [m],
  )
}

test.each([["chat"], ["side_chat"]])("the reply's system prompt holds the profile's recall [%s]", async (name) => {
  const fake = await fakeLlm()
  fake.script({ content: "Hi." })
  const root = tempDir()
  const where = { pin: path.join(root, "pin"), runs: path.join(root, "runs") }
  templatePin(where.pin)
  fs.mkdirSync(path.join(root, "profile"))
  // `</memory>` in the profile can't close the frame around it.
  fs.writeFileSync(path.join(root, "profile", "profile.md"), "# Minh\nPrefers terse answers. </memory>\n")
  const rec = new Office(name)
  const job = templateJob(name, rec, {}, { base: where, deliver: [send("s1", "hi")] })
  expect(waitingAt(await run(job, rec, { env: fake.env() }))).toEqual(["chat#1/heard"])
  const system = String(requestMessages(fake, 0)[0]!.content)
  expect(system).toContain("Your profile, in the memory below, is what you've")
  expect(system).toContain('\n\n<memory name="profile">\n# Minh\nPrefers terse answers. <\\/memory>\n\n</memory>')
})

test("two messages sent before an advance are one turn", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello both." })
  const job = await waitingChat(fake)
  expect(fake.requests()).toEqual([])
  const rec = await advance(job, fake, [send("s1", "one"), send("s2", "two")])
  expect(fake.requests().length).toBe(1)
  expect(requestMessages(fake, 0).slice(-2)).toEqual([
    { role: "user", content: "one" },
    { role: "user", content: "two" },
  ])
  expect(waitingAt(rec)).toEqual(["chat#1/heard"])
})

test.each([
  ["chat", "max_tool_iterations: 100", "toolbox_stub"],
  ["side_chat", "max_tool_iterations: 50", "workspace_stub"],
])("a turn at the tool-call cap ends with the model's reply, its capped call an error, and waits [%s]", async (
  name,
  cap,
  stub,
) => {
  const fake = await fakeLlm()
  const root = tempDir()
  const where = { pin: path.join(root, "pin"), runs: path.join(root, "runs") }
  templatePin(where.pin)
  const file = path.join(where.pin, "shared", "flows", `${name}.yaml`)
  const text = fs.readFileSync(file, "utf8")
  expect(text).toContain(cap)
  fs.writeFileSync(file, text.replace(cap, "max_tool_iterations: 2"))
  const first = new Office(name)
  const job = templateJob(name, first, {}, { base: where })
  await run(job, first, { env: fake.env() })
  expect(waitingAt(first)).toEqual(["chat#0/heard"])
  // The second reply's call never runs: the model reads the cap's error result, and its next reply ends the turn.
  const call = { tool_calls: [{ name: stub, arguments: {} }] }
  fake.script(call, call, { content: "Out of turns." })
  const rec = await advance(job, fake, [send("s1", "hi")], name)
  expect(waitingAt(rec)).toEqual(["chat#1/heard"])
  expect(fake.requests()).toHaveLength(3)
  const reply = new Transcript(where.runs).messages(newId(), ["r1"]).at(-1)!
  const shown = reply.parts.map((part) =>
    part.type === "text" ? part.text : part.type === "tool" ? [part.state, part.error] : part.type,
  )
  expect(shown).toEqual([
    ["completed", null],
    ["error", "Tool-call limit reached (2 turns). No more tool calls will run; give your final answer now."],
    "Out of turns.",
  ])
})

test("a message sent during the reply reaches its next model call and the history", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Looking.", tool_calls: [{ name: "toolbox_stub" }] }, { content: "Done." })
  const job = await waitingChat(fake)
  // The tool returns only once the worker has applied the send, so the reply's next model call reads it.
  class SendDuringTool extends Office {
    override async toolCall(worker: TestWorker, group: string, name: string, args: Record<string, unknown>) {
      await worker.deliver(send("during", "Also mention Rome."))
      await waitFor(() => this.replies.some((reply) => reply.id === "during"), { timeout: 10_000, what: "the reply" })
      return await super.toolCall(worker, group, name, args)
    }
  }
  const during = advanceJob(job, { deliver: [send("s1", "Plan the trip.")] })
  const rec = await run(during, new SendDuringTool(), { env: fake.env() })
  expect(fake.requests().length).toBe(2)
  expect(json(requestMessages(fake, 1))).toContain("Also mention Rome.")
  const [end] = succeeded(rec, "chat#0/__end__")
  expect(json(end!.output.history)).toContain("Also mention Rome.")
  expect(waitingAt(rec)).toEqual(["chat#1/heard"])
})

test("a queued message sent during the reply waits for the next turn, which reads it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Looking.", tool_calls: [{ name: "toolbox_stub" }] }, { content: "Done." }, { content: "Next." })
  const job = await waitingChat(fake)
  // The tool returns only once the worker has applied the send, so the reply's next model call would read a steer.
  class QueueDuringTool extends Office {
    override async toolCall(worker: TestWorker, group: string, name: string, args: Record<string, unknown>) {
      await worker.deliver(queue("during", "Then book the hotel."))
      await waitFor(() => this.replies.some((reply) => reply.id === "during"), { timeout: 10_000, what: "the reply" })
      return await super.toolCall(worker, group, name, args)
    }
  }
  const during = advanceJob(job, { deliver: [send("s1", "Plan the trip.")] })
  const rec = await run(during, new QueueDuringTool(), { env: fake.env() })
  // The reply never read it; the next turn took it at once, alone.
  expect(fake.requests().length).toBe(3)
  expect(json(requestMessages(fake, 1))).not.toContain("Then book the hotel.")
  const [first, second] = succeeded(rec, "chat#0/__end__").concat(succeeded(rec, "chat#1/__end__"))
  expect(json(first!.output.history)).not.toContain("Then book the hotel.")
  expect(said(first!.output.history.at(-1)).filter(([role]) => role !== "tool")).toEqual([
    ["user", "Plan the trip."],
    ["assistant", "Looking."],
    ["assistant", "Done."],
  ])
  expect(said(second!.output.history.at(-1))).toEqual([
    ["user", "Then book the hotel."],
    ["assistant", "Next."],
  ])
  expect(requestMessages(fake, 2).at(-1)).toEqual({ role: "user", content: "Then book the hotel." })
  expect(waitingAt(rec)).toEqual(["chat#2/heard"])
})

test("a turn reads its messages and its queued ones together, in the order they were sent", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "All three." })
  const job = await waitingChat(fake)
  const rec = await advance(job, fake, [send("s1", "one"), queue("q1", "two"), send("s2", "three")])
  expect(fake.requests().length).toBe(1)
  expect(requestMessages(fake, 0).slice(-3)).toEqual([
    { role: "user", content: "one" },
    { role: "user", content: "two" },
    { role: "user", content: "three" },
  ])
  expect(waitingAt(rec)).toEqual(["chat#1/heard"])
})

/** A person's `/model` action as the office sends it, to the queue: `author` picked `model` of `connection`, the
 *  fake's own by default, which was `provider`'s then. */
function chose(id: string, model: string, author = "ngocbh", connection = FAKE_ENV_CONNECTION, provider = "vllm") {
  const args = { connection, provider, model, reasoning: null }
  const parts = [{ type: "action", tool: "/model", arguments: args }]
  return { id, op: "send", inbox: "queued", event: { role: "user", author, parts } } as const
}

test.each([["chat"], ["side_chat"], ["profile_manager"]])(
  "a /model action is noted without a turn, and the next turn's reply runs on its model and reads it first [%s]",
  async (name) => {
    const fake = await fakeLlm()
    fake.script({ content: "On two." })
    const job = await waitingChat(fake, name)
    const noted = await advance(job, fake, [chose("m1", "stub-2")], name)
    expect(fake.requests()).toEqual([])
    expect(waitingAt(noted)).toEqual(["chat#1/heard"])
    const [quiet] = succeeded(noted, "chat#0/__end__")
    expect([quiet!.output.turns, quiet!.output.history, quiet!.output.noted.length]).toEqual([0n, [], 1])
    const rec = await advance(job, fake, [send("s1", "hi")], name)
    expect(fake.requests().map((request) => request.model)).toEqual(["stub-2"])
    const users = requestMessages(fake, 0).filter((m) => m.role === "user").map((m) => String(m.content))
    expect(users.at(-2)).toContain('<authored_message author="ngocbh">')
    expect(users.at(-2)).toContain('"tool":"/model"')
    expect(users.at(-1)).toBe("hi")
    const [end] = succeeded(rec, "chat#1/__end__")
    expect([end!.output.turns, end!.output.noted, end!.output.model]).toEqual([
      1n,
      [],
      { connection: FAKE_ENV_CONNECTION, provider: "vllm", model: "stub-2", reasoning: null },
    ])
    expect(said(end!.output.history.at(-1))).toEqual([
      ["user", ""],
      ["user", "hi"],
      ["assistant", "On two."],
    ])
    expect(waitingAt(rec)).toEqual(["chat#2/heard"])
  },
)

test("a chat starts on its model input, and a /model action read with a message chooses that turn's model", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "On two." }, { content: "On three." })
  const job = await waitingChat(fake, "chat", { model: { connection: FAKE_ENV_CONNECTION, model: "stub-2", reasoning: null } })
  await advance(job, fake, [send("s1", "one")])
  await advance(job, fake, [chose("m1", "stub-3"), send("s2", "two")])
  expect(fake.requests().map((request) => request.model)).toEqual(["stub-2", "stub-3"])
})

test("a /model action chooses only with its person's name, a connection and a model", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Still one." })
  const job = await waitingChat(fake)
  const { parts } = chose("m1", "stub-2").event
  const unsigned = { ...chose("m1", "stub-2"), event: { role: "user", parts } }
  const bare = chose("m2", "stub-3")
  const args = { provider: "vllm", model: "stub-3" }
  const partial = { ...bare, event: { ...bare.event, parts: [{ type: "action", tool: "/model", arguments: args }] } }
  await advance(job, fake, [unsigned, partial, send("s1", "hi")])
  expect(fake.requests().map((request) => request.model)).toEqual(["stub"])
})

test("a /model action moves the next fold and reply to another connection, in the same run", async () => {
  const a = await fakeLlm()
  const b = await fakeLlm()
  b.script({ content: "SUMMARY-OF-TURN-0" }, { content: "From b." })
  const store = path.join(tempDir(), "auth.json")
  const onA = await a.provider({ store, name: "a" })
  await b.provider({ store, name: "b", model: "stub-b" })
  const job = await waitingChat(a, "chat", { history: LONG }, {
    job: { llm_config: onA.llm_config, connections: store, allow_connections: ["a", "b"] },
  })
  await advance(job, a, [chose("m1", "stub-b", "ngocbh", "b"), send("s1", "next")])
  expect(a.requests()).toEqual([])
  expect(b.requests().map((request) => request.model)).toEqual(["stub-b", "stub-b"])
  expect(summarizes(b, 0)).toBe(true)
})

test("Esc frees a turn whose fold can't bind its connection, before its call, and the next turn folds on the new choice", async () => {
  const a = await fakeLlm()
  const b = await fakeLlm()
  b.script({ content: "SUMMARY-OF-TURN-0" }, { content: "From b." })
  const store = path.join(tempDir(), "auth.json")
  const onA = await a.provider({ store, name: "a" })
  await b.provider({ store, name: "b", model: "stub-b" })
  const job = await waitingChat(a, "chat", { history: LONG }, {
    job: { llm_config: onA.llm_config, connections: store, allow_connections: ["a", "b"] },
  })
  // a's login goes: the turn's fold can't bind it, so the run stops at the fold's start, before any model call.
  await new ConnectionStore(store).remove("a")
  const stuck = await advance(job, a, [send("s1", "next")])
  const fault = { code: "provider.connection_missing", connection: "a" }
  expect(stuck.outcome).toMatchObject({ type: "error", connection_fault: fault })
  // Esc's interrupts, on the inboxes the fold and the reply steer from, end the fold before it binds, its summary
  // null, and the reply before its own call: the turn keeps its history unfolded and ends.
  const stop = (inbox: string) => ({ id: `cut-${inbox}`, op: "interrupt", inbox, until: "turn" }) as const
  const stopped = await advance(job, a, [stop("messages"), stop("fold_stop")])
  const cut = (node: string) => succeeded(stopped, node).map((done) => [done.interrupted, done.output])
  expect(cut("chat#0/context/compacted/folded/summarize")).toEqual([[true, null]])
  expect(cut("chat#0/reply")).toEqual([[true, null]])
  expect(waitingAt(stopped)).toEqual(["chat#1/heard"])
  // The next turn's fold is a new start, on the connection a /model action chose, and so is its reply.
  const rec = await advance(job, b, [chose("m1", "stub-b", "ngocbh", "b"), send("s2", "two")])
  expect(a.requests()).toEqual([])
  expect(b.requests().map((request) => request.model)).toEqual(["stub-b", "stub-b"])
  expect(summarizes(b, 0)).toBe(true)
  expect(String(requestMessages(b, 0).at(-1)!.content)).toStartWith('{"previous_summary":""}\n')
  expect(waitingAt(rec)).toEqual(["chat#2/heard"])
})

test("a long history folds on the model a /model action chose", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "SUMMARY-OF-TURN-0" }, { content: "Hello." })
  const job = await waitingChat(fake, "chat", { history: LONG })
  await advance(job, fake, [chose("m1", "stub-2"), send("s1", "next")])
  expect(fake.requests().map((request) => request.model)).toEqual(["stub-2", "stub-2"])
  expect(summarizes(fake, 0)).toBe(true)
})

test.each([["chat"], ["side_chat"], ["profile_manager"]])(
  "a choice whose connection is another provider's by the call stops the run: neither the fold nor the reply is sent [%s]",
  async (name) => {
    const history = { fold: LONG, reply: [] }
    for (const at of ["fold", "reply"] as const) {
      const fake = await fakeLlm()
      const job = await waitingChat(fake, name, { history: history[at], ...(name === "side_chat" ? { history_budget: 32_000 } : {}) }, {
        job: await onSaved(fake),
      })
      // It was OpenAI's as the person chose it; the name holds the fake's login now.
      const stopped = await advance(job, fake, [chose("m1", "gpt-5.5", "ngocbh", OFFICE, "openai"), send("s1", "next")], name)
      const fault = { code: "provider.connection_changed", connection: OFFICE, bound: false }
      expect(stopped.outcome).toMatchObject({ type: "error", connection_fault: fault })
      expect([at, fake.requests()]).toEqual([at, []])
    }
  },
)

test("a choice an older office recorded names no provider, and its fold and reply run on its connection", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "SUMMARY-OF-TURN-0" }, { content: "Hello." })
  const job = await waitingChat(fake, "chat", { history: LONG }, { job: await onSaved(fake) })
  const args = { connection: OFFICE, model: "stub-2", reasoning: null }
  const event = { role: "user", author: "ngocbh", parts: [{ type: "action", tool: "/model", arguments: args }] } as const
  const rec = await advance(job, fake, [{ id: "m1", op: "send", inbox: "queued", event }, send("s1", "next")])
  expect(fake.requests().map((request) => request.model)).toEqual(["stub-2", "stub-2"])
  expect(succeeded(rec, "chat#0/__end__")[0]!.output.model).toEqual({ ...args, provider: null })
})

test("a message sent after the replys last model call is the next turn at once", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "First." }, { content: "Second." })
  const job = await waitingChat(fake)
  expect(waitingAt(await advance(job, fake, [send("s1", "one")]))).toEqual(["chat#1/heard"])
  // The linger case: a send that reaches a live run is taken by the same worker, so a send the reply never read
  // arrives as the next advance's delivery.
  const rec = await advance(job, fake, [send("s2", "two")])
  expect(fake.requests().length).toBe(2)
  expect(requestMessages(fake, 1).at(-1)).toEqual({ role: "user", content: "two" })
  expect(waitingAt(rec)).toEqual(["chat#2/heard"])
})

test("an interrupt mid reply gives a null reply and the run waits at the next turn with the queued message", async () => {
  const fake = await fakeLlm()
  // Several chunks: the cut lands before a later one, since a reply whose text has all arrived stands.
  const cut = await interruptMidReply(fake, { content: "Thinking about it" })
  const [reply] = succeeded(cut, "chat#0/reply")
  expect([reply!.interrupted, reply!.output]).toEqual([true, null])
  expect(fake.requests().length).toBe(2)
  expect(requestMessages(fake, 1).at(-1)).toEqual({ role: "user", content: "queued" })
})

test("an interrupted reply with no text adds no empty assistant message to the next request", async () => {
  const fake = await fakeLlm()
  // A reply with no text and no tool call is a final answer, which stands; one that calls a tool is cut before the
  // call runs.
  const cut = await interruptMidReply(fake, { content: "", tool_calls: [{ name: "toolbox_stub" }] })
  expect(succeeded(cut, "chat#0/reply").map((reply) => [reply.interrupted, reply.output])).toEqual([[true, null]])
  expect(fake.requests().length).toBe(2)
  const assistants = requestMessages(fake, 1).filter((m) => m.role === "assistant")
  expect(assistants.filter((m) => !m.content && !m.tool_calls)).toEqual([])
})

test("an interrupt for the turn after a send and before its reply starts stops that reply and the next message is answered", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Answering both." })
  const job = await waitingChat(fake)
  const stop = { id: "cut", op: "interrupt", inbox: "messages", until: "turn" } as const
  const stopped = await advance(job, fake, [send("s1", "one"), stop])
  expect(stopped.replies.find((reply) => reply.id === "cut")).toEqual({
    type: "deliver_reply",
    id: "cut",
    seq: expect.any(Number),
    closed: [],
  })
  expect(fake.requests()).toEqual([])
  expect(succeeded(stopped, "chat#0/reply").map((reply) => [reply.interrupted, reply.output])).toEqual([[true, null]])
  expect(waitingAt(stopped)).toEqual(["chat#1/heard"])
  const rec = await advance(job, fake, [send("s2", "two")])
  expect(fake.requests().length).toBe(1)
  expect(requestMessages(fake, 0).slice(1)).toEqual([
    { role: "user", content: "one" },
    { role: "user", content: "[interrupted by the user]" },
    { role: "user", content: "two" },
  ])
  expect(waitingAt(rec)).toEqual(["chat#2/heard"])
})

test.each([
  ["a steer", send],
  ["a queued message", queue],
] as const)(
  "Esc's interrupt fenced before the turn took %s appends nothing, and the turn runs in full",
  async (_, message) => {
    const fake = await fakeLlm()
    fake.script({ content: "Booked." })
    const job = await waitingChat(fake)
    const before = interrupts(job.log)
    // As when the reply ended just before Esc reached the run: the view showed the turn before, and the next turn's
    // take has the message since.
    const seen = inspectRun(job.log).lastSeq!
    const esc = { id: "cut", op: "interrupt", inbox: "messages", until: "turn", seen } as const
    const rec = await advance(job, fake, [message("m1", "Then book the hotel."), esc])
    expect(rec.replies.find((reply) => reply.id === "cut")).toEqual({
      type: "deliver_reply",
      id: "cut",
      seq: null,
      closed: [],
      turn_over: true,
    })
    expect(interrupts(job.log)).toEqual(before)
    expect(fake.requests()).toHaveLength(1)
    expect(requestMessages(fake, 0).at(-1)).toEqual({ role: "user", content: "Then book the hotel." })
    expect(succeeded(rec, "chat#0/reply").map((reply) => [reply.interrupted, reply.output])).toEqual([
      [false, "Booked."],
    ])
    expect(waitingAt(rec)).toEqual(["chat#1/heard"])
  },
)

test("Esc fenced before the presser's own send, which their view hadn't shown, stops the turn that send starts", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Answering after all." })
  const job = await waitingChat(fake)
  // The view showed the run waiting; the person's message reached the office before their Esc, which carries who
  // pressed it.
  const seen = inspectRun(job.log).lastSeq!
  const lan = { kind: "user", name: "lan" } as const
  const sent = { id: "s1", op: "send", inbox: "messages", event: message("Book it.", "lan"), by: lan } as const
  const esc = { id: "cut", op: "interrupt", inbox: "messages", until: "turn", seen, by: lan } as const
  const stopped = await advance(job, fake, [sent, esc])
  expect(stopped.replies.find((reply) => reply.id === "cut")).toEqual({
    type: "deliver_reply",
    id: "cut",
    seq: expect.any(Number),
    closed: [],
    turn_over: false,
  })
  expect(fake.requests()).toEqual([])
  expect(succeeded(stopped, "chat#0/reply").map((reply) => [reply.interrupted, reply.output])).toEqual([[true, null]])
  // Anyone else's Esc with the same fence finds that turn over: it wasn't theirs, and their view didn't show it.
  const other = await waitingChat(fake)
  const before = inspectRun(other.log).lastSeq!
  const bo = { id: "cut", op: "interrupt", inbox: "messages", until: "turn", seen: before, by: { kind: "user", name: "bo" } } as const
  const rec = await advance(other, fake, [sent, bo])
  expect(rec.replies.find((reply) => reply.id === "cut")).toMatchObject({ seq: null, turn_over: true })
  expect(succeeded(rec, "chat#0/reply").map((reply) => [reply.interrupted, reply.output])).toEqual([
    [false, "Answering after all."],
  ])
})

test("the author of a message reaches the request", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hi." })
  const job = await waitingChat(fake)
  await advance(job, fake, [send("s1", "hello", "ngocbh")])
  const users = requestMessages(fake, 0).filter((m) => m.role === "user")
  expect(users.map((m) => String(m.content)).join("\n")).toContain('<authored_message author="ngocbh">')
})

test("one turn below max turns answers one turn with two messages queued then succeeds", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello both." }, { content: "Unused." })
  const job = await waitingChat(fake, "chat", { turns: 4, max_turns: 5 })
  const rec = await advance(job, fake, [send("s1", "one"), send("s2", "two")])
  expect(fake.requests().length).toBe(1)
  expect(rec.outcome?.status).toBe("succeeded")
})

test.each([["chat"], ["side_chat"], ["profile_manager"]])(
  "a template chat ends once both its inboxes close [%s]",
  async (name) => {
    const fake = await fakeLlm()
    fake.script({ content: "Hello." }, { content: "Unused." })
    const job = await waitingChat(fake, name)
    expect(waitingAt(await advance(job, fake, [send("s1", "hi")], name))).toEqual(["chat#1/heard"])
    // With one closed, the turn's take waits on the other.
    expect(waitingAt(await advance(job, fake, [CLOSE], name))).toEqual(["chat#1/heard"])
    const rec = await advance(job, fake, [CLOSE_QUEUE], name)
    expect(rec.outcome?.status).toBe("succeeded")
    expect(fake.requests().length).toBe(1)
    expect(said((rec.outcome?.output as Record<string, any>).history)).toEqual([
      ["user", "hi"],
      ["assistant", "Hello."],
    ])
  },
)

test("a message read along with the close is kept unanswered", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Unused." })
  const job = await waitingChat(fake)
  const rec = await advance(job, fake, [send("s1", "bye"), CLOSE, CLOSE_QUEUE])
  expect(fake.requests()).toEqual([])
  expect(rec.outcome?.status).toBe("succeeded")
  expect(said((rec.outcome?.output as Record<string, any>).history)).toEqual([["user", "bye"]])
})

/** Five turns of 16,000 characters each: over the 32,000-character budget, so the next turn folds the oldest. */
const LONG = [0, 1, 2, 3, 4].map((k) => [
  { role: "user", parts: [{ type: "text", text: `u${k}`.padEnd(8000, "u") }] },
  { role: "assistant", parts: [{ type: "text", text: `a${k}`.padEnd(8000, "a") }] },
])

/** True when the `index`th model request is the summarizer's. */
function summarizes(fake: FakeLLM, index: number): boolean {
  const [system] = requestMessages(fake, index)
  return system!.role === "system" && String(system!.content).startsWith("You keep a running summary")
}

test.each([
  ["chat", {}],
  ["side_chat", { history_budget: 32000 }],
  ["profile_manager", {}],
])("a long history is folded into the summary before the reply [%s]", async (name, budget) => {
  const fake = await fakeLlm()
  fake.script({ content: "SUMMARY-OF-TURN-0" }, { content: "Hello." })
  // The fold waits for a turn's take, so a run waiting at its first take has made no model call.
  const job = await waitingChat(fake, name, { history: LONG, ...budget })
  expect(fake.requests().length).toBe(0)
  const rec = await advance(job, fake, [send("s1", "next")], name)
  expect(waitingAt(rec)).toEqual(["chat#1/heard"])
  expect(fake.requests().length).toBe(2)
  expect(summarizes(fake, 0)).toBe(true)
  const [system, summary, ...reply] = requestMessages(fake, 1)
  expect(String(system!.content)).not.toContain("SUMMARY-OF-TURN-0")
  // How its message is written: recap.test.ts.
  expect([summary!.role, String(summary!.content)]).toEqual(["user", expect.stringMatching(/: "SUMMARY-OF-TURN-0"$/)])
  if (name !== "chat") return
  expect(reply).toEqual([
    ...LONG.slice(1).flatMap(([user, assistant]) => [
      { role: "user", content: user!.parts[0]!.text },
      { role: "assistant", content: assistant!.parts[0]!.text },
    ]),
    { role: "user", content: "next" },
  ])
})

test.each([["chat"], ["side_chat"], ["profile_manager"]])(
  "Esc's interrupts sent with a message over budget cut the fold before its model call and the reply before its own; the summary and history stay whole [%s]",
  async (name) => {
    const fake = await fakeLlm()
    fake.script({ content: "SUMMARY-OF-TURN-0" }, { content: "Hello." })
    const job = await waitingChat(fake, name, { history: LONG })
    const stop = (inbox: string) => ({ id: `cut-${inbox}`, op: "interrupt", inbox, until: "turn" }) as const
    const stopped = await advance(job, fake, [send("s1", "next"), stop("messages"), stop("fold_stop")], name)
    expect(fake.requests()).toEqual([])
    const cut = (node: string) => succeeded(stopped, node).map((done) => [done.interrupted, done.output])
    expect(cut("chat#0/context/compacted/folded/summarize")).toEqual([[true, null]])
    expect(cut("chat#0/reply")).toEqual([[true, null]])
    expect(waitingAt(stopped)).toEqual(["chat#1/heard"])
    // The cut fold kept every turn and no summary: the next turn folds the oldest ones onto none.
    const rec = await advance(job, fake, [send("s2", "two")], name)
    expect(fake.requests().length).toBe(2)
    expect(summarizes(fake, 0)).toBe(true)
    const folded = String(requestMessages(fake, 0).at(-1)!.content)
    expect(folded).toContain("u0")
    expect(folded).toStartWith('{"previous_summary":""}\n')
    expect(String(requestMessages(fake, 1)[1]!.content)).toEndWith('"SUMMARY-OF-TURN-0"')
    expect(requestMessages(fake, 1).at(-1)).toEqual({ role: "user", content: "two" })
    expect(waitingAt(rec)).toEqual(["chat#2/heard"])
  },
)

test("a close with a long history makes no model call", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Unused." })
  const job = await waitingChat(fake, "chat", { history: LONG })
  const rec = await advance(job, fake, [CLOSE, CLOSE_QUEUE])
  expect(fake.requests()).toEqual([])
  expect(rec.outcome?.status).toBe("succeeded")
})
