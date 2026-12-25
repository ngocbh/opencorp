/** The rules on the tools that the steps of a chat's own flow call, which run ungated: while a deny rule at HEAD names
 *  one, no chat with that flow starts, a message to one is refused with the rule, the step and its tool, and what comes
 *  from no person waits in the run until a message passes, over a raise, an Esc and an office restart. A reply at work
 *  finishes. The office's own flows call no tool themselves. */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import { stringify } from "yaml"
import { loadConfined } from "../../../src/company/flows.ts"
import { GROUPS } from "../../../src/features/chat/sop_start.ts"
import { YES } from "../../../src/runtime/questions/approval.ts"
import { ENDED_REFUSED } from "../../../src/runtime/runs/outcomes.ts"
import type { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { Job } from "../../../src/runtime/worker/job.ts"
import type { OfficeTool } from "../../../src/runtime/worker/rpc.ts"
import type { Worker } from "../../../src/runtime/worker/spawn.ts"
import * as wraps from "../../../src/runtime/worker/wraps.ts"
import type { ScriptedReply } from "../../../src/testing/fake_llm.ts"
import { git, person, TASK_SOP } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { waitFor } from "../../helpers.ts"
import {
  ASK_QUESTION, CHAT_FLOW, card, chatOffice, EMPTY, errors, fakeLlm, fromThread, type HarnessOffice, LAN, makeHarness,
  noWorkersLeft, runLog, running, startActor, status, texts,
} from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

type Fake = Awaited<ReturnType<typeof fakeLlm>>

/** A step of a chat's flow that gives the toolbox's `merge` what `said` reads, its lines indented by `at`. */
const step = (id: string, said: string, at: string) =>
  [`${id}:`, "  kind: call", "  call: {toolbox: merge}", "  input:", `    said: ${said}`].join(`\n${at}`) + "\n"

/** The template's chat flow with a step of its own after each reply, which merges what was said: the turn ends once it
 *  has. With `last`, the flow merges once more as it ends. */
function merging({ last = false } = {}): string {
  const edits: [string, string][] = [
    ["    # A LOOP body maps", `      ${step("merged", "${reply.output}", "      ")}    # A LOOP body maps`],
    [
      "      talking_to: ${input.talking_to}\n      summary: ${context",
      "      talking_to: ${input.talking_to if (merged.output :- '') != '-' else ''}\n      summary: ${context",
    ],
  ]
  if (last) {
    const after = step("after", "${'the end ' + str(chat.output.turns)}", "  ")
    const ends = "summary: ${chat.output.summary if after.output != '-' else ''}"
    edits.push(["\noutput:\n  summary: ${chat.output.summary}", `\n  ${after}output:\n  ${ends}`])
  }
  return edits.reduce((flow, [from, to]) => {
    if (flow.split(from).length !== 2) throw new Error(`the chat flow no longer holds ${JSON.stringify(from)} once`)
    return flow.replace(from, () => to)
  }, CHAT_FLOW)
}

const DENY = "host toolbox merge"
/** Why a chat of `merging`'s flow is refused by the deny rule `DENY`. */
const WHY = `a deny rule: ${DENY}, on host toolbox merge, which step chat/merged of this chat's flow calls`
const NOT_SENT =
  `422 refused: Not sent: ${WHY}. Change the rule, and the next message goes through; or change the flow and start a new chat.`
const WAITS = `The next reply waits: ${WHY}. Change the rule and send a message, or change the flow and start a new chat.`

/** A rules file of tool deny rules on `patterns`. */
const denies = (...patterns: string[]) =>
  stringify({ rules: patterns.map((pattern) => ({ effect: "deny", kind: "tool", pattern })) })

/** Commits `files` by repo path to the company of `h`. */
function commit(h: Pick<HarnessOffice, "office">, files: Record<string, string>): void {
  const root = h.office.paths.company
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), text)
  git(root, "add", "-A")
  git(root, "commit", "-qm", "the rules move on")
}
/** Denies the tool the chat's flow calls itself, and takes that back. */
const deny = (h: Pick<HarnessOffice, "office">) => commit(h, { "rules.yaml": denies(DENY) })
const allow = (h: Pick<HarnessOffice, "office">) => commit(h, { "rules.yaml": denies() })

/** The toolbox's `merge`, which waits for `held`, and what it was given. */
function merger(held?: Promise<unknown>): { merge: OfficeTool; merged: unknown[] } {
  const merged: unknown[] = []
  const merge: OfficeTool = {
    description: "Merge it.",
    parameters: { type: "object", properties: { said: {} } },
    call: async ({ said }) => {
      merged.push(said)
      await held
      return "merged"
    },
  }
  return { merge, merged }
}

interface Options {
  flow?: string
  files?: Record<string, unknown>
  /** What the toolbox's `merge` waits for. */
  held?: Promise<unknown>
}
/** An office whose minh chats on `flow` and has the SOP `summarize`, with its `toolbox`, read at each spawn, and
 *  what that `merge` was given. */
async function office(fake: Fake, { flow = merging(), files = {}, held }: Options = {}) {
  const { merge, merged } = merger(held)
  const toolbox: Record<string, OfficeTool> = { merge }
  const h = await makeHarness(fake, {
    files: {
      ...LAN,
      "shared/flows/chat.yaml": flow,
      "people/minh/person.yaml": person("minh", { manager: "lan", sops: [{ flow: "summarize.yaml" }] }),
      "people/minh/summarize.yaml": TASK_SOP,
      ...files,
    },
    groups: { toolbox },
  })
  return { h, merged, toolbox }
}

/** A chat of minh's in `h`, at its first turn. */
async function chatIn(h: HarnessOffice): Promise<string> {
  const { id } = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await rests(h, id)
  return id
}
/** An office and its chat (`office`, `chatIn`). */
async function chat(fake: Fake, options: Options = {}) {
  const made = await office(fake, options)
  return { ...made, id: await chatIn(made.h) }
}

/** Waits for chat `id` to rest idle. */
const rests = (h: HarnessOffice, id: string) =>
  waitFor(() => status(h, id) === "idle" && !running(h.registry, id), { what: "the chat at rest" })
/** Waits for the chat's reply `text`, and for it to rest. */
async function replied(h: HarnessOffice, id: string, text: string): Promise<void> {
  await waitFor(() => texts(h, id).includes(text), { what: `the reply ${text}` })
  await rests(h, id)
}
/** How `call` is refused: its status, code and message. */
async function refusal(call: Promise<unknown>): Promise<string> {
  const error = (await call.then(
    () => ({ status: "none", code: "", message: "" }),
    (error: unknown) => error,
  )) as HarnessError
  return `${error.status} ${error.code}: ${error.message}`
}
/** The text of the model's request `n` (from 1). */
const asked = (fake: Fake, n: number) => JSON.stringify(fake.requests()[n - 1]?.messages ?? [])

const SUMMED: ScriptedReply = { match: "Sum up the week.", content: "Summed up." }
/** What the chat reads of the thread's end. */
const ENDED = "started from here, has ended"

/** Ends an SOP thread that chat `id` started, once its end reached the chat's run. */
async function threadEnds(h: HarnessOffice, id: string): Promise<void> {
  const thread = await h.harness.startSop("summarize", { task: "Sum up the week." }, fromThread(h, id))
  await waitFor(() => h.store.getSession(thread.id)!.result_delivered_at !== null, { what: "the thread's end sent" })
}

test("the office's own chat flows, and the template's, call no tool with their own steps", async () => {
  const src = fileURLToPath(new URL("../../../src/", import.meta.url))
  const flows = {
    [path.join(src, "company/template/shared/flows")]: ["chat.yaml"],
    [path.join(src, "features/chat/flows")]: ["side_chat.yaml", "ask.yaml", "profile_manager.yaml"],
  }
  for (const [dir, names] of Object.entries(flows)) {
    for (const name of names) {
      const flow = await loadConfined(dir, path.join(dir, name))
      expect([name, wraps.ownToolCalls(flow, GROUPS)]).toEqual([name, []])
    }
  }
})

test("a chat whose flow's step calls a denied tool doesn't start, and nothing is stored; the template's does, flows denied too", async () => {
  const fake = await fakeLlm()
  const { h } = await office(fake, { files: { "people/minh/rules.yaml": denies("host toolbox *") } })
  const start = () => h.harness.startSession("minh", h.folder, { openedBy: CEO })
  expect(await refusal(start())).toBe(
    `422 refused: Not started: ${WHY.replace(DENY, "host toolbox *")}. Change the rule or the flow first.`,
  )
  expect(h.store.listSessions()).toEqual([])
  // Only tools count: a chat's flow is made of flows.
  commit(h, { "people/minh/rules.yaml": denies("flow *") })
  fake.script({ content: "Hello." })
  const id = await chatIn(h)
  await h.harness.prompt(id, "hi", { by: CEO })
  await replied(h, id, "Hello.")
  // Nor does a rule on a tool the flow doesn't call stop the template's.
  commit(h, { "people/minh/rules.yaml": denies("*"), "shared/flows/chat.yaml": CHAT_FLOW })
  await chatIn(h)
})

test("a message after the rule is refused, sending nothing; once the rule is gone the next one is answered, with no restart", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Two." })
  const { h, id, merged } = await chat(fake)
  await h.harness.prompt(id, "first", { by: CEO })
  await replied(h, id, "One.")
  deny(h)
  for (const send of ["prompt", "queue", "steer"] as const) {
    expect(await refusal(h.harness[send](id, "second", { by: CEO }))).toBe(NOT_SENT)
  }
  await rests(h, id)
  expect(texts(h, id, "user")).toEqual(["first"])
  expect(fake.requests()).toHaveLength(1)
  const runs = h.store.getSession(id)!.run_ids
  allow(h)
  expect(await h.harness.prompt(id, "third", { by: CEO })).toBe("turn")
  await replied(h, id, "Two.")
  expect(merged).toEqual(["One.", "Two."])
  expect(h.store.getSession(id)!.run_ids).toEqual(runs)
})

test("a reply at work finishes; a message typed meanwhile is refused at once, and one sent before the rule is answered", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One.", hold: true }, { match: "second", content: "Two." })
  const { h, id, merged } = await chat(fake)
  await h.harness.prompt(id, "first", { by: CEO })
  await fake.waitForRequests(1)
  await h.harness.queue(id, "second", { by: CEO })
  deny(h)
  expect(await refusal(h.harness.prompt(id, "third", { by: CEO }))).toBe(NOT_SENT)
  expect(await refusal(h.harness.queue(id, "third", { by: CEO }))).toBe(NOT_SENT)
  fake.release()
  await replied(h, id, "Two.")
  expect(merged).toEqual(["One.", "Two."])
  expect(fake.requests()).toHaveLength(2)
  expect(asked(fake, 2)).not.toContain("third")
})

test.each(["steer", "queue"] as const)("a message the run has moves to the %s at once while a refused chat's reply works", async (to) => {
  const fake = await fakeLlm()
  fake.script({ match: "first", content: "One.", hold: true }, { match: "second", content: "Two." })
  const { h, id } = await chat(fake)
  await h.harness.prompt(id, "first", { by: CEO })
  await fake.waitForRequests(1)
  await h.harness[to === "steer" ? "queue" : "prompt"](id, "second", { by: CEO })
  deny(h)
  expect(await refusal(h.harness.prompt(id, "third", { by: CEO }))).toBe(NOT_SENT)
  const second = async () =>
    (await h.harness.messages(id)).filter(({ parts: [part] }) => part?.type === "text" && part.text === "second")
  const moved = h.harness.setDelivery(id, (await second())[0]!.id, to, { by: CEO })
  expect(await Promise.race([moved, Bun.sleep(5000)])).toEqual({ moved: true, why: null, text: null })
  expect((await second()).map(({ unread, queued }) => [unread, queued])).toEqual([[true, to === "queue"]])
  fake.release()
  await replied(h, id, "Two.")
})

test("a reply that waits on its question goes on with the answer, typed or on its card; what follows is refused", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_QUESTION, { content: "One." }, ASK_QUESTION, { content: "Two." })
  const { h, id, merged } = await chat(fake)
  await h.harness.prompt(id, "first", { by: CEO })
  await waitFor(() => status(h, id) === "waiting" && !running(h.registry, id), { what: "the question" })
  deny(h)
  expect(await h.harness.prompt(id, "this one", { by: CEO })).toBe("answer")
  await replied(h, id, "One.")
  expect(await refusal(h.harness.prompt(id, "more", { by: CEO }))).toBe(NOT_SENT)
  allow(h)
  await h.harness.prompt(id, "again", { by: CEO })
  const open = await card(h, id, "ask_question")
  deny(h)
  await h.harness.answer(open.id, "that one", "text", { by: CEO })
  await replied(h, id, "Two.")
  expect(merged).toEqual(["One.", "Two."])
})

test("a reply held on an approval card goes on with a Yes after the rule", async () => {
  const fake = await fakeLlm()
  const call = { name: "toolbox_merge", arguments: { said: "by hand" } }
  fake.script({ tool_calls: [call] }, { content: "One." })
  const { h, id, merged } = await chat(fake, {
    files: { "rules.yaml": stringify({ rules: [{ effect: "ask", kind: "tool", pattern: "host toolbox merge" }] }) },
  })
  await h.harness.prompt(id, "first", { by: CEO })
  const open = await card(h, id, "approval")
  commit(h, { "rules.yaml": denies("host toolbox *") })
  // The rule refuses the call itself, and the reply goes on to its end.
  await h.harness.answer(open.id, YES, "option", { by: CEO })
  await replied(h, id, "One.")
  expect(merged).toEqual(["One."])
})

test("a thread's end waits in a refused chat, over an Esc and a restart too, and the first message that passes brings it", async () => {
  const fake = await fakeLlm()
  fake.script(SUMMED)
  const { h, id, merged } = await chat(fake)
  deny(h)
  await threadEnds(h, id)
  await rests(h, id)
  expect(errors(h, id)).toEqual([WAITS])
  await h.harness.interrupt(id, { by: CEO })
  await h.reopen()
  await h.harness.restore()
  await rests(h, id)
  expect(await refusal(h.harness.prompt(id, "well?", { by: CEO }))).toBe(NOT_SENT)
  await rests(h, id)
  expect([fake.requests().length, merged]).toEqual([1, []])
  allow(h)
  fake.script({ match: ENDED, content: "Both." })
  await h.harness.prompt(id, "and now?", { by: CEO })
  await replied(h, id, "Both.")
  expect(asked(fake, 2)).toContain("and now?")
  expect(asked(fake, 2).split(ENDED)).toHaveLength(2)
  expect(merged).toEqual(["Both."])
})

/** Kills the worker of the next `times` run calls of `h` that only deliver, as each starts; how many it killed. */
function killDeliveries({ registry }: HarnessOffice, times: number): () => number {
  const [spawn, next] = [registry.spawn.bind(registry), registry.next.bind(registry)]
  let killed = 0
  const kill = (job: Job, worker: Worker) => {
    if (job.kind !== "advance" || job.advance || killed === times) return
    killed += 1
    process.kill(-worker.pgid, "SIGKILL")
  }
  registry.spawn = async (job, ...rest) => {
    const worker = await spawn(job, ...rest)
    kill(job, worker)
    return worker
  }
  registry.next = async (worker, job, handlers) => {
    const took = await next(worker, job, handlers)
    if (took) kill(job, worker)
    return took
  }
  return () => killed
}

test.each([1, 2])("a refused chat at rest stays so when its worker dies %d times as it delivers a thread's end", async (times) => {
  const fake = await fakeLlm()
  fake.script({ match: "first", content: "One." }, SUMMED)
  const { h, id, merged } = await chat(fake)
  await h.harness.prompt(id, "first", { by: CEO })
  await replied(h, id, "One.")
  deny(h)
  const killed = killDeliveries(h, times)
  const thread = await h.harness.startSop("summarize", { task: "Sum up the week." }, fromThread(h, id))
  await waitFor(() => status(h, thread.id) === "ended" && killed() === times, { what: "the worker killed" })
  await Bun.sleep(500)
  await rests(h, id)
  expect([fake.requests().length, merged]).toEqual([2, ["One."]])
  expect(errors(h, id)).toEqual([WAITS])
  allow(h)
  fake.script({ match: ENDED, content: "Both." })
  await h.harness.prompt(id, "and now?", { by: CEO })
  await replied(h, id, "Both.")
  expect(asked(fake, 3)).toContain("and now?")
  expect(asked(fake, 3).split(ENDED)).toHaveLength(2)
})

test("a thread's end that comes while a refused chat's reply works starts no reply after it", async () => {
  const fake = await fakeLlm()
  fake.script({ match: "first", content: "One.", hold: true }, SUMMED)
  const { h, id, merged } = await chat(fake)
  await h.harness.prompt(id, "first", { by: CEO })
  await fake.waitForRequests(1)
  deny(h)
  const thread = await h.harness.startSop("summarize", { task: "Sum up the week." }, fromThread(h, id))
  await waitFor(() => status(h, thread.id) === "ended", { what: "the thread's end" })
  fake.release()
  await replied(h, id, "One.")
  await waitFor(() => h.store.getSession(thread.id)!.result_delivered_at !== null, { what: "the end sent" })
  await rests(h, id)
  expect([fake.requests().length, merged]).toEqual([2, ["One."]])
  allow(h)
  fake.script({ match: ENDED, content: "Both." })
  await h.harness.prompt(id, "and now?", { by: CEO })
  await replied(h, id, "Both.")
})

test.each(["at rest", "at work", "stopped by Esc"])(
  "a background call's note starts no reply in a refused chat %s, and the first message that passes brings it once",
  async (when) => {
    const fake = await fakeLlm()
    const command = { name: "terminal_run", arguments: { command: "make all", why: "builds", wait: 0 } }
    fake.script({ tool_calls: [command] }, { content: "One.", hold: when !== "at rest" })
    const { merge, merged } = merger()
    const allows = { effect: "allow", kind: "command", pattern: "make *" }
    const o = await chatOffice(fake, {
      files: { "shared/flows/chat.yaml": merging(), "people/minh/rules.yaml": stringify({ rules: [allows] }) },
      groups: { toolbox: { merge } },
    })
    const ended = Promise.withResolvers<{ exit: number }>()
    o.pipes.run = () => ended.promise
    const { actor, sid } = await startActor(o)
    const idle = () => waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the chat at rest" })
    await actor.prompt("build it")
    await fake.waitForRequests(2)
    if (when === "at rest") await waitFor(() => texts(o, sid).includes("One."), { what: "the reply" })
    if (when !== "at work") {
      if (when === "stopped by Esc") await actor.interrupt()
      await idle()
    }
    const before = [...merged]
    deny(o)
    ended.resolve({ exit: 0 })
    await Bun.sleep(500)
    fake.release()
    await idle()
    expect(fake.requests()).toHaveLength(2)
    expect(merged).toEqual(when === "at work" ? ["One."] : before)
    expect(await refusal(actor.prompt("well?"))).toBe(NOT_SENT)
    allow(o)
    fake.script({ match: "`make all` ended", content: "Both." })
    await actor.prompt("and now?")
    await waitFor(() => texts(o, sid).includes("Both."), { what: "the reply" })
    await idle()
    expect(fake.requests()).toHaveLength(3)
    expect(asked(fake, 3).split("`make all` ended")).toHaveLength(2)
    expect(asked(fake, 3)).toContain("and now?")
  },
)

test("a reply cut off in a step after it finishes, and a thread's end that came meanwhile starts none after it", async () => {
  const fake = await fakeLlm()
  fake.script({ match: "first", content: "One." }, SUMMED)
  const held = Promise.withResolvers<void>()
  const { h, id, merged } = await chat(fake, { held: held.promise })
  await h.harness.prompt(id, "first", { by: CEO })
  await waitFor(() => merged.length === 1, { what: "the step after the reply" })
  deny(h)
  const thread = await h.harness.startSop("summarize", { task: "Sum up the week." }, fromThread(h, id))
  await waitFor(() => status(h, thread.id) === "ended", { what: "the thread's end" })
  await Bun.sleep(300)
  process.kill(-h.registry.get(id)!.pgid, "SIGKILL")
  held.resolve()
  await waitFor(() => errors(h, id).length > 0, { what: "the chat told that its next reply waits" })
  await rests(h, id)
  // The step runs again, as any a crash cuts off.
  expect([fake.requests().length, merged, errors(h, id)]).toEqual([2, ["One.", "One."], [WAITS]])
  allow(h)
  fake.script({ match: ENDED, content: "Both." })
  await h.harness.prompt(id, "and now?", { by: CEO })
  await replied(h, id, "Both.")
  expect(asked(fake, 3).split(ENDED)).toHaveLength(2)
})

test.each(["in a step after it finishes", "in its model call"])(
  "a reply cut off %s over the cap goes on after a raise, and a thread's end that came meanwhile starts none after it",
  async (where) => {
    const step = where === "in a step after it finishes"
    const fake = await fakeLlm()
    const held = Promise.withResolvers<void>()
    fake.script({ match: "first", content: "One.", hold: !step }, SUMMED)
    const { h, id, merged } = await chat(fake, step ? { held: held.promise } : {})
    await h.harness.prompt(id, "first", { by: CEO })
    if (step) await waitFor(() => merged.length === 1, { what: "the step after the reply" })
    else await fake.waitForRequests(1)
    deny(h)
    const thread = await h.harness.startSop("summarize", { task: "Sum up the week." }, fromThread(h, id))
    await waitFor(() => status(h, thread.id) === "ended", { what: "the thread's end" })
    await Bun.sleep(300)
    h.store.updateSession(id, { cost: 6 })
    process.kill(-h.registry.get(id)!.pgid, "SIGKILL")
    held.resolve()
    fake.release()
    await waitFor(() => !running(h.registry, id), { what: "the chat over its cap" })
    if (!step) fake.script({ match: "first", content: "One." })
    await h.harness.setCostCap(id, 10, { by: CEO })
    // The reply goes on: a step a crash cut off runs again.
    await waitFor(() => merged.length === (step ? 2 : 1), { what: "the reply's step" })
    await rests(h, id)
    expect(fake.requests().filter((request) => JSON.stringify(request.messages).includes(ENDED))).toEqual([])
    allow(h)
    fake.script({ match: ENDED, content: "Both." })
    await h.harness.prompt(id, "and now?", { by: CEO })
    await replied(h, id, "Both.")
    expect(asked(fake, fake.requests().length).split(ENDED)).toHaveLength(2)
  },
)

test("a raise of the cap frees nothing in a refused chat, nor does the rule's end in one over its cap: it takes both", async () => {
  const fake = await fakeLlm()
  fake.script(SUMMED)
  const { h, id, merged } = await chat(fake)
  deny(h)
  await threadEnds(h, id)
  h.store.updateSession(id, { cost: 6 })
  await h.harness.setCostCap(id, 10, { by: CEO })
  await rests(h, id)
  expect(await refusal(h.harness.prompt(id, "well?", { by: CEO }))).toBe(NOT_SENT)
  h.store.updateSession(id, { cost: 11 })
  // Over the cap too, the rule is what refuses it.
  expect(await refusal(h.harness.prompt(id, "well?", { by: CEO }))).toBe(NOT_SENT)
  allow(h)
  expect(await h.harness.prompt(id, "and now?", { by: CEO })).toBe("queued")
  await waitFor(() => !running(h.registry, id), { what: "the chat over its cap" })
  expect([fake.requests().length, merged]).toEqual([1, []])
  fake.script({ match: ENDED, content: "Both." })
  await h.harness.setCostCap(id, 20, { by: CEO })
  await replied(h, id, "Both.")
  expect(asked(fake, 2)).toContain("and now?")
})

test("a message taken over the cap waits on once the rules refuse the chat, over an Esc and a raise; End then shows it as not sent", async () => {
  const fake = await fakeLlm()
  const { h, merged } = await office(fake)
  const ids = [await chatIn(h), await chatIn(h)]
  for (const id of ids) {
    h.store.updateSession(id, { cost: 6 })
    expect(await h.harness.prompt(id, "held words", { by: CEO })).toBe("queued")
  }
  deny(h)
  for (const id of ids) {
    await h.harness.interrupt(id, { by: CEO })
    await h.harness.setCostCap(id, 10, { by: CEO })
    await h.harness.interrupt(id, { by: CEO })
  }
  await Bun.sleep(500)
  const [answered, over] = ids as [string, string]
  for (const id of ids) await rests(h, id)
  expect([fake.requests().length, merged]).toEqual([0, []])
  expect(errors(h, over)).toEqual([WAITS])
  await h.harness.end(over, { by: CEO })
  const said = (await h.harness.messages(over)).filter((m) => m.role === "user")
  expect(said.map((m) => [m.parts.map((part) => part.type === "text" && part.text), m.not_sent])).toEqual([
    [["held words"], "the chat ended while a rule refused its flow"],
  ])
  allow(h)
  fake.script({ match: "held words", content: "Both." })
  await h.harness.prompt(answered, "and now?", { by: CEO })
  await replied(h, answered, "Both.")
  expect(asked(fake, 1)).toContain("and now?")
  expect(merged).toEqual(["Both."])
})

test("a refused chat's fresh run waits: the failed reply is tried again by the message that passes, after a restart too", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500, hold: true })
  const { h, id, merged } = await chat(fake)
  await h.harness.prompt(id, "first", { by: CEO })
  await fake.waitForRequests(1)
  await h.harness.queue(id, "second", { by: CEO })
  deny(h)
  fake.release()
  await waitFor(() => errors(h, id).includes(WAITS), { what: "the chat told that its next reply waits" })
  await rests(h, id)
  const [failed, waits] = errors(h, id)
  expect(failed).toContain("Your message is kept, and the next one tries again once the rules allow it.")
  expect(waits).toBe(WAITS)
  expect(await refusal(h.harness.prompt(id, "third", { by: CEO }))).toBe(NOT_SENT)
  await h.reopen()
  await h.harness.restore()
  await rests(h, id)
  expect([fake.requests().length, h.store.getSession(id)!.run_ids.length]).toEqual([1, 1])
  allow(h)
  fake.script({ match: "first", content: "All." })
  await h.harness.prompt(id, "fourth", { by: CEO })
  await replied(h, id, "All.")
  for (const text of ["second", "fourth"]) expect(asked(fake, 2)).toContain(text)
  expect(merged).toEqual(["All."])
})

test("a refused chat's waiting fresh runs read each unfinished reply's steps once, over restarts; the third failed one leaves all out", async () => {
  const fake = await fakeLlm()
  const { h, id, toolbox } = await chat(fake)
  /** Sends `said`, whose reply does a step and then, denied, fails or is cut off with a run that can't go on; and opens
   *  the office anew while the fresh run waits. What that reply read of the ones before, of `SAID`. */
  const attempt = async (n: number, said: string, cut = false) => {
    const told = errors(h, id).length
    const step = { content: `step ${n}.`, tool_calls: [{ name: "toolbox_stub", arguments: {} }] }
    fake.script(step, { error: 500, hold: true })
    await h.harness.prompt(id, said, { by: CEO })
    await fake.waitForRequests(2 * n)
    deny(h)
    if (cut) {
      toolbox.extra = { description: "Does something new.", parameters: EMPTY, call: async () => "ok" }
      process.kill(-h.registry.get(id)!.pgid, "SIGKILL")
    }
    fake.release()
    await waitFor(() => errors(h, id).slice(told).includes(WAITS), { what: "the chat told that its next reply waits" })
    await rests(h, id)
    await h.reopen()
    await h.harness.restore()
    await rests(h, id)
    expect([fake.requests().length, h.store.getSession(id)!.run_ids.length]).toEqual([2 * n, n])
    allow(h)
    return read(2 * n - 1)
  }
  const NOTES = ["[this turn failed here]", "[this turn was cut off here]"]
  const SAID = ["rome", "oslo", "step 1.", "step 2.", "step 3.", ...NOTES]
  const read = (n: number) => SAID.map((text) => asked(fake, n).split(text).length - 1)
  expect(await attempt(1, "rome")).toEqual([1, 0, 0, 0, 0, 0, 0])
  expect(await attempt(2, "oslo", true)).toEqual([1, 1, 1, 0, 0, 1, 0])
  // The one cut off is answered again, after its steps, and was no failed try.
  expect(await attempt(3, "cairo")).toEqual([1, 2, 1, 1, 0, 1, 1])
  expect(errors(h, id).at(-2)).toContain("Your message is kept")
  expect(await attempt(4, "quito")).toEqual([1, 2, 1, 1, 1, 2, 1])
  expect(errors(h, id).at(-2)).toContain("After three failed tries, what you sent since the last reply was left out")
  fake.script({ content: "Here." })
  await h.harness.prompt(id, "paris", { by: CEO })
  await replied(h, id, "Here.")
  expect(read(9)).toEqual(SAID.map(() => 0))
})

test("a reply that an office restart cut off goes on in a chat refused since; an unread end starts none", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One.", hold: true })
  const { h, id, merged } = await chat(fake)
  await h.harness.prompt(id, "first", { by: CEO })
  await fake.waitForRequests(1)
  deny(h)
  await h.reopen()
  fake.release()
  fake.script({ content: "One after all." })
  await h.harness.restore()
  await replied(h, id, "One after all.")
  expect(merged).toEqual(["One after all."])
  expect(await refusal(h.harness.prompt(id, "more", { by: CEO }))).toBe(NOT_SENT)
})

test("a message whose turn a crash cut off before it was read starts no reply at the next office start, in a chat refused since", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { match: "second", content: "Two.", hold: true })
  const { h, id, merged } = await chat(fake)
  await h.harness.prompt(id, "first", { by: CEO })
  await replied(h, id, "One.")
  const before = fs.readFileSync(runLog(h, id), "utf8").split("\n").length
  await h.harness.prompt(id, "second", { by: CEO })
  await fake.waitForRequests(2)
  deny(h)
  await h.reopen()
  // As if the worker had died as the turn woke.
  const lines = fs.readFileSync(runLog(h, id), "utf8").split("\n")
  const woken = lines.findIndex((line, n) => n >= before - 1 && line.includes('"kind":"node_woken"'))
  fs.writeFileSync(runLog(h, id), `${lines.slice(0, woken + 1).join("\n")}\n`)
  expect(status(h, id)).toBe("busy")
  await h.harness.restore()
  await waitFor(() => errors(h, id).length > 0, { what: "the chat told that its next reply waits" })
  await rests(h, id)
  expect([fake.requests().length, merged, errors(h, id)]).toEqual([2, ["One."], [WAITS]])
  allow(h)
  fake.script({ match: "second", content: "Both." })
  await h.harness.prompt(id, "and now?", { by: CEO })
  await replied(h, id, "Both.")
})

test.each(["End", "/exit"])("%s in a refused chat runs none of its flow's steps", async (how) => {
  const fake = await fakeLlm()
  const { h, id, merged } = await chat(fake, { flow: merging({ last: true }) })
  deny(h)
  if (how === "End") await h.harness.end(id, { by: CEO })
  else await h.harness.prompt(id, "/exit", { by: CEO })
  await waitFor(() => status(h, id) === "ended" && !running(h.registry, id), { what: "the end" })
  expect(merged).toEqual([])
  expect(h.store.getRun(h.store.getSession(id)!.run_ids.at(-1)!)!.endReason).toBe(ENDED_REFUSED)
  // Without the rule the flow ends by itself, its last step included.
  allow(h)
  const other = await chatIn(h)
  await h.harness.end(other, { by: CEO })
  await waitFor(() => status(h, other) === "ended", { what: "the other's end" })
  expect(merged).toHaveLength(1)
})

test("while a rules file doesn't load, only a chat whose flow calls a tool itself is refused, by the file's name", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello." })
  const { h, id } = await chat(fake)
  commit(h, { "rules.yaml": "rules: [" })
  const said = await refusal(h.harness.prompt(id, "hi", { by: CEO }))
  expect(said).toStartWith("422 refused: Not sent: rules.yaml doesn't load: ")
  expect(said).toEndWith(
    ", so its rules can't be weighed, and step chat/merged of this chat's flow calls host toolbox merge. Fix that file, " +
      "and the next message goes through; or change the flow and start a new chat.",
  )
  expect(await refusal(h.harness.startSession("minh", h.folder, { openedBy: CEO }))).toEndWith("Fix that file or the flow first.")
  commit(h, { "shared/flows/chat.yaml": CHAT_FLOW })
  const plain = await chatIn(h)
  await h.harness.prompt(plain, "hi", { by: CEO })
  await replied(h, plain, "Hello.")
})

test("the flow's own calls are read once for a chat's commit, and never while no deny rule names a tool", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Two." }, { content: "Three." })
  const read = spyOn(wraps, "ownToolCalls")
  onTestFinished(() => read.mockRestore())
  const { h, id } = await chat(fake, { files: { "rules.yaml": denies("flow *") } })
  await h.harness.prompt(id, "first", { by: CEO })
  await replied(h, id, "One.")
  expect(read).not.toHaveBeenCalled()
  commit(h, { "rules.yaml": denies("host codex *") })
  for (const [text, reply] of [["second", "Two."], ["third", "Three."]] as const) {
    await h.harness.prompt(id, text, { by: CEO })
    await replied(h, id, reply)
  }
  deny(h)
  expect(await refusal(h.harness.prompt(id, "fourth", { by: CEO }))).toBe(NOT_SENT)
  expect(read).toHaveBeenCalledTimes(1)
})
