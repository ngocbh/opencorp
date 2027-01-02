/** The message of a reply cut off with its run, which a fresh run replaces: kept in the conversation, once, and answered
 *  by itself only when nothing had failed. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { stringify } from "yaml"
import { send } from "@ngocbh/yian/run"
import {
  nothingHeld,
  readHeld,
  readNotesHeld,
  readUntoldEsc,
  writeNotesHeld,
} from "../../../src/features/chat/moves.ts"
import { reboundNote, type SessionActor } from "../../../src/features/chat/session_actor.ts"
import { cancelReplaced } from "../../../src/runtime/worker/history.ts"
import { MESSAGE_MOVED, SEED_GIVEN } from "../../../src/runtime/worker/job.ts"
import { endText } from "../../../src/runtime/worker/sop_ends.ts"
import type { Worker } from "../../../src/runtime/worker/spawn.ts"
import { CEO } from "../../server/helpers.ts"
import { OFFICE } from "@opencorp/protocol"
import { tempDir, waitFor } from "../../helpers.ts"
import {
  ASK_QUESTION,
  card,
  type ChatOffice,
  chatOffice,
  EMPTY,
  errors,
  fakeLlm,
  type HarnessOffice,
  killApplied,
  makeActor,
  makeHarness,
  MODELLESS_CHAT_FLOW,
  newSession,
  noWorkersLeft,
  relogin,
  reopen,
  runLog,
  scriptedWorker,
  session,
  startActor,
  status,
  waitingResult,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

type Fake = Awaited<ReturnType<typeof fakeLlm>>

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const IMAGE = { bytes: Buffer.from(PNG, "base64"), mime: "image/png" as const, name: "shot.png" }
const FAILED = "[this turn failed here]"
const CUT = "[this turn was cut off here]"
const KEPT = 'Your message is kept: send any message, such as "go on", to try again.'
const LEFT_OUT = "What you sent since the last reply was left out: change it, or send it again."
const THREE_TRIES = "After three failed tries, what you sent since the last reply was left out: change it, or send it again."

/** What chat `sid` shows, in order: each message's author (`null` for the employee's) and texts, its tool calls by name. */
async function shown(h: HarnessOffice, sid: string): Promise<[string | null, string][]> {
  return (await h.harness.messages(sid)).map((m) => [
    m.role === "user" ? (m.author ?? "") : null,
    m.parts.flatMap((p) => (p.type === "text" ? [p.text] : p.type === "tool" ? [`(${p.tool})`] : [])).join(" "),
  ])
}

/** Waits until chat `sid` rests with no worker at work. */
async function rests(h: ChatOffice, actor: SessionActor, sid: string): Promise<void> {
  await waitFor(() => status(h, sid) === "idle" && !actor.hasWorker, { what: "the chat to rest" })
}

/** How often each of `texts` is in the `n`th model request, counted from 1 (the last when not given). */
function read(fake: Fake, texts: string[], n = fake.requests().length): number[] {
  const asked = JSON.stringify(fake.requests()[n - 1]!.messages ?? fake.requests()[n - 1]!.input)
  return texts.map((text) => asked.split(text).length - 1)
}

/** A started chat whose flow's tools change once `change` is called, so its run can't go on after. */
async function changing(fake: Fake) {
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  let changed = false
  const spec = h.ctx.spec
  h.ctx.spec = async (s) => {
    const built = await spec(s)
    const extra = { description: "Does something new.", parameters: EMPTY, call: () => "ok" }
    const groups: typeof built.groups = (c) => {
      const given = built.groups(c)
      return changed ? { ...given, toolbox: { ...given.toolbox, extra } } : given
    }
    return { ...built, groups }
  }
  const { actor, sid } = await startActor(h)
  return { h, actor, sid, change: () => void (changed = true) }
}

/** Kills the next fresh run's worker as soon as that run's log exists, or with `started` holds its start, before it is
 *  sent anything, and runs `now` then; the returned function says whether it has. */
function killStarted(h: HarnessOffice, now: () => void, started = true): () => boolean {
  let killed = false
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = async (job, ...rest) => {
    const worker = await spawn(job, ...rest)
    const look = () => {
      if (killed) return
      const log = fs.existsSync(job.log) ? fs.readFileSync(job.log, "utf8") : null
      if (log === null || (started && !log.includes('"node_started"'))) return void setImmediate(look)
      killed = true
      process.kill(-worker.pgid, "SIGKILL")
      now()
    }
    if (job.kind === "chat") look()
    return worker
  }
  return () => killed
}

/** Kills the worker of chat `sid`, whose run can't go on from then on. */
function cut(h: HarnessOffice, sid: string, change: () => void): void {
  change()
  process.kill(-h.registry.get(sid)!.pgid, "SIGKILL")
}

test("the message of a reply that fails is kept, once, and read by the next one, which only a person starts", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(h)
  h.ctx.hooks.turnContext.push((_session, _text, { has }) => (has("[context]") ? null : "[context]"))
  fake.script({ error: 500 }, { error: 500 }, { content: "Here." })
  const failed = async (actor: SessionActor, runs: number) => {
    await waitFor(() => session(h, sid).run_ids.length === runs, { what: "the fresh run" })
    await rests(h, actor, sid)
    await Bun.sleep(300)
  }
  await first.prompt("rome", { by: "lan", images: [IMAGE] })
  await failed(first, 2)
  expect(fake.requests()).toHaveLength(1)
  expect(errors(h, sid)).toEqual([expect.stringMatching(/^The reply failed \(.+\)\. Your message is kept/)])
  expect(errors(h, sid)[0]).toEndWith(`). ${KEPT}`)
  expect(await shown(h, sid)).toEqual([["lan", "rome"]])
  // Failing again, it waits again, with what was said since: never more than one try each.
  const actor = await reopen(h, first)
  await actor.restore()
  await actor.prompt("go on")
  await failed(actor, 3)
  expect([fake.requests().length, errors(h, sid).length]).toEqual([2, 2])
  await actor.prompt("and now?")
  await waitFor(() => fake.requests().length === 3, { what: "the reply" })
  await rests(h, actor, sid)
  // A kept message has the chat's context, so no other brings it.
  expect(read(fake, ["rome", PNG, "go on", "and now?", "[context]"])).toEqual([1, 1, 1, 1, 1])
  const all = [["lan", "rome"], [CEO, "go on"], [CEO, "and now?"], [null, "Here."]]
  expect(await shown(h, sid)).toEqual(all as [string | null, string][])
  const again = await reopen(h, actor)
  await again.restore()
  await Bun.sleep(300)
  expect(await shown(h, sid)).toEqual(all as [string | null, string][])
  expect(fake.requests()).toHaveLength(3)
})

test("the message of a reply that fails for what may be its own fault is left out, with any kept before it, and the chat goes on", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(h)
  fake.script({ content: "Hi." }, { error: 500 }, { error: 400 }, { content: "Here." })
  const failed = async (actor: SessionActor, runs: number) => {
    await waitFor(() => session(h, sid).run_ids.length === runs, { what: "the fresh run" })
    await rests(h, actor, sid)
  }
  await first.prompt("hello")
  await waitFor(() => fake.requests().length === 1, { what: "the first reply" })
  await rests(h, first, sid)
  await first.prompt("rome", { by: "lan", images: [IMAGE] })
  await failed(first, 2)
  await first.prompt("go on")
  await failed(first, 3)
  expect(read(fake, ["rome", "go on"])).toEqual([1, 1])
  expect(errors(h, sid)).toEqual([expect.stringContaining(KEPT), expect.stringMatching(/^The reply failed \(.+\)\. What you/)])
  expect(errors(h, sid)[1]).toEndWith(`). ${LEFT_OUT}`)
  // Both stay in the chat, also after a restart, and the next reply reads neither.
  const all = [[CEO, "hello"], [null, "Hi."], ["lan", "rome"], [CEO, "go on"]] as [string | null, string][]
  expect(await shown(h, sid)).toEqual(all)
  const actor = await reopen(h, first)
  await actor.restore()
  expect(await shown(h, sid)).toEqual(all)
  await actor.prompt("and now?")
  await waitFor(() => fake.requests().length === 4, { what: "the reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["hello", "Hi.", "rome", PNG, "go on", "and now?"])).toEqual([1, 1, 0, 0, 0, 1])
  expect(await shown(h, sid)).toEqual([...all, [CEO, "and now?"], [null, "Here."]])
})

// Each code says the message can't be why, and each of these replies failed because of it.
test.each([
  [429, "Request too large for gpt-4o on tokens per min (TPM): Limit 30000, Requested 52113."],
  [500, "An internal error has occurred. Your input context is too long."],
  [403, "Your chosen model requires moderation and your input was flagged"],
])("at the third failed reply in a row (%d) all that was sent since the last one is left out, and the chat goes on", async (error, error_message) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(h)
  const bad = { match: "rome", error, error_message }
  fake.script({ content: "Hi." }, bad, bad, bad, bad, { content: "Here." })
  await first.prompt("hello")
  await waitFor(() => fake.requests().length === 1, { what: "the first reply" })
  await rests(h, first, sid)
  let actor = first
  for (const [n, text] of ["rome", "go on", "just say hi"].entries()) {
    // The count outlives the office.
    if (n === 2) {
      actor = await reopen(h, actor)
      await actor.restore()
    }
    await actor.prompt(text)
    await waitFor(() => session(h, sid).run_ids.length === n + 2, { what: "the fresh run" })
    await rests(h, actor, sid)
  }
  expect(errors(h, sid)).toEqual([KEPT, KEPT, THREE_TRIES].map((said) => expect.stringContaining(`). ${said}`)))
  await actor.prompt("hello?")
  await waitFor(() => fake.requests().length === 5, { what: "the reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["Hi.", "rome", "go on", "just say hi", "hello?"])).toEqual([1, 0, 0, 0, 1])
  expect((await shown(h, sid)).map(([, text]) => text)).toEqual(["hello", "Hi.", "rome", "go on", "just say hi", "hello?", "Here."])
})

test("a reply Esc stopped is no failed try, and one that answered starts the count again", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor, sid } = await startActor(h)
  const failed = async (text: string) => {
    const runs = session(h, sid).run_ids.length
    fake.script({ error: 500 })
    await actor.prompt(text)
    await waitFor(() => session(h, sid).run_ids.length > runs, { what: "the fresh run" })
    await rests(h, actor, sid)
  }
  await failed("rome")
  for (const text of ["oslo", "lima"]) {
    const asked = fake.requests().length
    fake.script({ content: "never", hold: true })
    await actor.prompt(text)
    await fake.waitForRequests(asked + 1)
    await actor.interrupt()
    await rests(h, actor, sid)
  }
  await failed("go on")
  fake.script({ content: "Here." })
  await actor.prompt("and now?")
  await waitFor(() => fake.requests().length === 5, { what: "the reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["rome", "oslo", "lima", "go on", "and now?"])).toEqual([1, 1, 1, 1, 1])
  await failed("nice")
  await failed("paris")
  expect(errors(h, sid)).toEqual([KEPT, KEPT, KEPT, KEPT].map((said) => expect.stringContaining(`). ${said}`)))
})

test("a kept message is never folded into the summary before a reply has read it", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor, sid } = await startActor(h)
  const long = (text: string) => `${text} ${"Please fix this file. ".repeat(700)}`
  for (const [n, text] of ["one", "two", "three"].entries()) {
    fake.script({ content: `Reply ${text}.` })
    await actor.prompt(long(text))
    await waitFor(() => fake.requests().length === n + 1, { what: "its reply" })
    await rests(h, actor, sid)
  }
  for (const [n, text] of [long("rome"), "go on"].entries()) {
    fake.script({ error: 503 })
    await actor.prompt(text)
    await waitFor(() => session(h, sid).run_ids.length === n + 2, { what: "the fresh run" })
    await rests(h, actor, sid)
  }
  const asked = fake.requests().length
  fake.script({ match: "You keep a running summary", content: "SUMMARY" }, { content: "Here." })
  await actor.prompt("and now?")
  await waitFor(async () => (await shown(h, sid)).at(-1)![1] === "Here.", { what: "the reply" })
  await rests(h, actor, sid)
  // The older turns were folded, and neither kept message.
  expect(fake.requests()).toHaveLength(asked + 2)
  expect(read(fake, ["one Please", "rome Please"], asked + 1)).toEqual([1, 0])
  expect(read(fake, ["one Please", "SUMMARY", "rome Please", "go on", "and now?"])).toEqual([0, 1, 1, 1, 1])
})

test.each([
  [500, "Your message is kept, and the next one tries again now.", 1],
  [400, "What you sent since the last reply was left out, except what still waited: that is tried now.", 0],
])("a message queued behind one whose reply fails with a %d is answered at once, and the notice says so", async (error, said, kept) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor, sid } = await startActor(h)
  fake.script({ error, hold: true }, { content: "Here." })
  await actor.prompt("rome")
  await fake.waitForRequests(1)
  await actor.queue("oslo")
  fake.release()
  await waitFor(() => fake.requests().length === 2, { what: "the next reply" })
  await rests(h, actor, sid)
  expect(errors(h, sid)).toEqual([expect.stringMatching(/^The reply failed \(.+\)\. /)])
  expect(errors(h, sid)[0]).toEndWith(`). ${said}`)
  expect(read(fake, ["rome", "oslo"])).toEqual([kept, 1])
  expect(await shown(h, sid)).toEqual([[CEO, "rome"], [CEO, "oslo"], [null, "Here."]])
})

test("a reply cut off with a run that can't go on is answered by the fresh run itself, and shows once where it was", async () => {
  const fake = await fakeLlm()
  const { h, actor, sid, change } = await changing(fake)
  fake.script(
    { content: "One." },
    { content: "Looking.", tool_calls: [{ name: "toolbox_stub", arguments: {} }] },
    { content: "lost", hold: true },
    { content: "Two." },
    { content: "Three." },
  )
  await actor.prompt("a")
  await waitFor(() => fake.requests().length === 1, { what: "the first reply" })
  await rests(h, actor, sid)
  await actor.prompt("rome", { by: "lan", images: [IMAGE] })
  await fake.waitForRequests(3)
  cut(h, sid, change)
  await waitFor(() => fake.requests().length === 4, { what: "the fresh run's reply" })
  await rests(h, actor, sid)
  // The message stays with what its reply did, and comes again after that.
  expect(read(fake, ["One.", "rome", PNG, "Looking.", CUT])).toEqual([1, 2, 2, 1, 1])
  expect(errors(h, sid)).toEqual([])
  const all = await shown(h, sid)
  expect(all.map(([who]) => who)).toEqual([CEO, null, "lan", null, null])
  expect(all.map(([, text]) => text)).toEqual(["a", "One.", "rome", expect.stringContaining("Looking."), "Two."])
  // Its image is still its sender's to read.
  const rome = (await h.harness.messages(sid)).find((m) => m.author === "lan")!
  expect(await h.harness.file(sid, rome.id, 1, { by: "lan" })).toMatchObject({ data: PNG })
  const live = h.lives.flatMap((e) => (e.type === "message.updated" && e.session_id === sid && e.data.role === "user" ? [e.data.id] : []))
  expect(new Set(live).size).toBe(2)
  const again = await reopen(h, actor)
  await again.restore()
  expect(await shown(h, sid)).toEqual(all)
  await again.prompt("b")
  await waitFor(() => fake.requests().length === 5, { what: "the next reply" })
  await rests(h, again, sid)
  expect(read(fake, ["rome", "Looking.", "Two."])).toEqual([2, 1, 1])
})

test("what a reply did before it failed is read by the next one, and shows once, where it was", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor, sid } = await startActor(h)
  fake.script({ content: "Looking.", tool_calls: [{ name: "toolbox_stub", arguments: {} }] }, { error: 500 }, { content: "Here." })
  await actor.prompt("rome")
  await waitFor(() => session(h, sid).run_ids.length === 2, { what: "the fresh run" })
  await rests(h, actor, sid)
  expect(errors(h, sid)).toEqual([expect.stringContaining(KEPT)])
  const before = await shown(h, sid)
  expect(before).toEqual([[CEO, "rome"], [null, expect.stringMatching(/^Looking\. \(toolbox_stub\)/)]])
  await actor.prompt("go on")
  await waitFor(() => fake.requests().length === 3, { what: "the reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["rome", "Looking.", FAILED, "go on"])).toEqual([1, 1, 1, 1])
  expect(await shown(h, sid)).toEqual([...before, [CEO, "go on"], [null, "Here."]])
})

test.each([
  ["as the fresh run starts", "its message", CEO, true],
  ["once its reply is at work", "its message", CEO, true],
  ["as the fresh run starts", "only what came before the presser's own message", CEO, true],
  ["once its reply is at work", "only what came before the presser's own message", CEO, true],
  ["as the fresh run starts", "only what came before another person's message", "lan", false],
  ["once its reply is at work", "only what came before another person's message", "lan", false],
])("Esc %s, from a view that showed %s: the reply the fresh run gives %s by itself stops, %p", async (when, view, by, stops) => {
  const fake = await fakeLlm()
  const { h, actor, sid, change } = await changing(fake)
  fake.script({ content: "One." }, { content: "lost", hold: true }, { content: "Here.", hold: true }, { content: "More." })
  await actor.prompt("a")
  await waitFor(() => fake.requests().length === 1, { what: "the first reply" })
  await rests(h, actor, sid)
  const before = (await h.harness.messages(sid)).at(-1)!.id
  await actor.prompt("rome", { by })
  await fake.waitForRequests(2)
  const jobs = h.jobs.length
  cut(h, sid, change)
  await waitFor(() => h.jobs.slice(jobs).some((job) => job.kind === "chat") && actor.hasWorker, { what: "the fresh run" })
  if (when !== "as the fresh run starts") await fake.waitForRequests(3)
  const shownNow = (await h.harness.messages(sid)).filter((m) => m.role === "user").at(-1)!.id
  await actor.interrupt({ by: CEO, seen: view === "its message" ? shownNow : before })
  if (!stops) await fake.waitForRequests(3)
  fake.release()
  await rests(h, actor, sid)
  await Bun.sleep(300)
  // Before the reply's first request, the Esc saves that too.
  expect(fake.requests()).toHaveLength(stops && when === "as the fresh run starts" ? 2 : 3)
  expect((await shown(h, sid)).at(-1)).toEqual([null, stops ? "[interrupted]" : "Here."])
  expect(errors(h, sid)).toEqual([])
  // Stopped, the message is only kept: the next reply reads it, and nothing answers it before.
  const asked = fake.requests().length
  await actor.prompt("and now?")
  await waitFor(() => fake.requests().length === asked + 1, { what: "the next reply" })
  fake.release()
  await rests(h, actor, sid)
  expect(read(fake, ["rome", "Here.", "and now?"])).toEqual([1, stops ? 0 : 1, 1])
})

test.each(["fails", "is cut off with its run"])("an SOP thread's result whose reply %s is kept as a message is, once", async (how) => {
  const fake = await fakeLlm()
  const { h, actor, sid, change } = await changing(fake)
  fake.script({ error: 500, hold: true }, { content: "Here." }, { content: "More." })
  expect(await actor.takeFromThread("The report is done.", { key: "sop-end:t1", by: { kind: "run", name: "report" } })).toBe(true)
  await fake.waitForRequests(1)
  if (how === "fails") {
    fake.release()
    await waitFor(() => session(h, sid).run_ids.length === 2, { what: "the fresh run" })
    await rests(h, actor, sid)
    expect(fake.requests()).toHaveLength(1)
    await actor.prompt("go on")
  } else cut(h, sid, change)
  await waitFor(() => fake.requests().length === 2, { what: "the reply" })
  await rests(h, actor, sid)
  await Bun.sleep(300)
  expect(read(fake, ["The report is done.", 'author=\\"report\\"'])).toEqual([1, 1])
  expect(fake.requests()).toHaveLength(2)
  const all = await shown(h, sid)
  expect(all.filter(([, text]) => text === "The report is done.")).toHaveLength(1)
})

test.each([
  ["400", [["an end", 400]], "The result of SOP thread 'report-0' was left out: your employee reads only that it ended, and you can read the result on the thread."],
  ["400 with a person's message", [["an end", 500], ["rome", 400]], `${LEFT_OUT} So was the result of SOP thread 'report-0': your employee reads only that it ended, and you can read the result on the thread.`],
  ["500 three times", [["an end", 500], ["an end", 500], ["an end", 500]], "After three failed tries, the results of SOP threads 'report-0', 'report-1', 'report-2' were left out: your employee reads only that they ended, and you can read the results on the threads."],
] as const)("an SOP thread's result is left out of a chat whose reply fails with %s, but not that the thread ended", async (_, turns, said) => {
  const fake = await fakeLlm()
  const { h, actor, sid } = await changing(fake)
  const failed = async (from: string, error: number) => {
    const runs = session(h, sid).run_ids.length
    const n = session(h, sid).run_ids.length - 1
    fake.script({ error })
    if (from === "an end") {
      const text = endText({ name: `report-${n}`, id: `t${n}`, started: "started from here", how: "ended", result: `Finding ${n}.` })
      await actor.takeFromThread(text, { key: `sop-end:t${n}`, by: { kind: "run", name: `report-${n}` } })
    } else await actor.prompt(from)
    await waitFor(() => session(h, sid).run_ids.length > runs, { what: "the fresh run" })
    await rests(h, actor, sid)
  }
  fake.script({ content: "Hi." })
  await actor.prompt("hello")
  await waitFor(() => fake.requests().length === 1, { what: "the first reply" })
  await rests(h, actor, sid)
  for (const [from, error] of turns) await failed(from, error)
  expect(errors(h, sid)).toHaveLength(turns.length)
  expect(errors(h, sid).at(-1)).toEndWith(`). ${said}`)
  // What stays is no failed try of its own, and outlives another message that is left out.
  await failed("oslo", 500)
  await failed("lima", 500)
  expect(errors(h, sid).slice(-2)).toEqual([KEPT, KEPT].map((kept) => expect.stringContaining(`). ${kept}`)))
  await failed("cairo", 500)
  expect(errors(h, sid).at(-1)).toEndWith(`). ${THREE_TRIES}`)
  fake.script({ content: "Here." })
  await actor.prompt("and now?")
  await waitFor(() => fake.requests().length === turns.length + 5, { what: "the reply" })
  await rests(h, actor, sid)
  const ends = turns.filter(([from]) => from === "an end").map((_turn, n) => n)
  expect(read(fake, ends.map((n) => `The SOP thread report-${n} (t${n}), started from here, has ended. Its result was left out`))).toEqual(ends.map(() => 1))
  expect(read(fake, ["hello", "Hi.", "Finding", "rome", "oslo", "lima", "cairo", "and now?"])).toEqual([1, 1, 0, 0, 0, 0, 0, 1])
  // The chat still shows each end where it was read.
  expect((await shown(h, sid)).filter(([, text]) => text.includes("Finding"))).toHaveLength(ends.length)
})

test("a background command's note left out with SOP threads' results is nothing a person sent, so the notice names the results alone", async () => {
  const fake = await fakeLlm()
  const rules = stringify({ rules: [{ effect: "allow", kind: "command", pattern: "make *" }] })
  const o = await chatOffice(fake, { files: { "people/minh/rules.yaml": rules }, llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const ends = new Map<string, () => void>()
  o.pipes.run = (command, signal) =>
    new Promise((resolve) => {
      ends.set(command, () => resolve({ output: `${command} is done\n`, exit: 0 }))
      signal.addEventListener("abort", () => resolve({ exit: null }), { once: true })
    })
  const { actor, sid } = await startActor(o)
  const run = (command: string, wait: object = {}) => ({ name: "terminal_run", arguments: { command, why: "builds", ...wait } })
  fake.script(
    { tool_calls: [run("make docs", { wait: 0 })] },
    { tool_calls: [run("make all")] },
    { error: 503 },
    { error: 400 },
  )
  const end = async (n: number) => {
    const text = endText({ name: `report-${n}`, id: `t${n}`, started: "started from here", how: "ended", result: `Finding ${n}.` })
    await actor.takeFromThread(text, { key: `sop-end:t${n}`, by: { kind: "run", name: `report-${n}` } })
  }
  await end(1)
  await waitFor(() => ends.has("make all"), { what: "the second command" })
  ends.get("make docs")!()
  await waitFor(() => fs.readFileSync(runLog(o, sid), "utf8").includes("make docs is done"), { what: "the note" })
  ends.get("make all")!()
  await waitFor(() => session(o, sid).run_ids.length === 2, { what: "the fresh run" })
  await rests(o, actor, sid)
  expect(read(fake, ["make docs is done"])).toEqual([1])
  await end(2)
  await waitFor(() => session(o, sid).run_ids.length === 3, { what: "the next one" })
  await rests(o, actor, sid)
  expect(errors(o, sid).at(-1)).toContain("). The results of SOP threads 'report-1', 'report-2' were left out: ")
})

test("a message answered again whose reply fails too waits for a person", async () => {
  const fake = await fakeLlm()
  const { h, actor, sid, change } = await changing(fake)
  fake.script({ content: "lost", hold: true }, { error: 500 }, { content: "Here." })
  await actor.prompt("rome")
  await fake.waitForRequests(1)
  cut(h, sid, change)
  await waitFor(() => session(h, sid).run_ids.length === 3, { what: "the second fresh run" })
  await rests(h, actor, sid)
  await Bun.sleep(300)
  expect(fake.requests()).toHaveLength(2)
  expect(errors(h, sid)).toEqual([expect.stringContaining(KEPT)])
  expect(await shown(h, sid)).toEqual([[CEO, "rome"]])
  await actor.prompt("go on")
  await waitFor(() => fake.requests().length === 3, { what: "the reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["rome", "go on"])).toEqual([1, 1])
})

/** Where the first whole line of `log` that `has` is, -1 for none, and the log's text up to it. */
function cutAfter(log: string, has: (line: string) => boolean): { at: number; text: string } {
  const lines = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n") : []
  const at = lines.slice(0, -1).findIndex(has)
  return { at, text: `${lines.slice(0, at + 1).join("\n")}\n` }
}

/** Whether a log's line is the send of the message `given`. */
const sends = (given: string) => (line: string) => line.includes('"__start__.') && line.includes(given)

/** Gives the next fresh run only part of what it carries, up to the message `given`, its worker having said nothing of
 *  what it gave; runs `then` on its log and worker. */
function movePart(h: HarnessOffice, given: string, then: (log: string, worker: Worker) => void = () => {}): void {
  let begun = false
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = async (job, dir, handlers, options) => {
    if (job.kind !== "chat" || begun) return await spawn(job, dir, handlers, options)
    begun = true
    const { log: from } = job.seed!
    const log = path.join(tempDir(), path.basename(path.dirname(from)), "log.jsonl")
    fs.cpSync(path.dirname(from), path.dirname(log), { recursive: true })
    fs.writeFileSync(log, cutAfter(from, sends(given)).text)
    await cancelReplaced(from, job.pin)
    const { event } = handlers
    handlers.event = (worker, frame) => {
      if (frame.name !== SEED_GIVEN && frame.name !== MESSAGE_MOVED) event.call(handlers, worker, frame)
    }
    const worker = await spawn({ ...job, seed: { ...job.seed!, log } }, dir, handlers, options)
    then(job.log, worker)
    return worker
  }
}

/** As `movePart`, and kills that run's worker once the run has read that, or with `read` false before it read any; runs
 *  `now` then. The returned function says whether it has. */
function killReading(h: HarnessOffice, given: string, now: () => void, read = true): () => boolean {
  let killed = false
  const took = (line: string) => line.includes('"node_succeeded"') && line.includes("/heard")
  const last = read ? took : sends(given)
  movePart(h, given, (log, worker) => {
    const look = () => {
      if (cutAfter(log, last).at < 0) return void setImmediate(look)
      process.kill(-worker.pgid, "SIGKILL")
      // Until it writes no more.
      Bun.sleepSync(100)
      fs.writeFileSync(log, cutAfter(log, last).text)
      killed = true
      now()
    }
    look()
  })
  return () => killed
}

test.each([
  "worker dies",
  "office stops",
  "office stops, and again as it gives them",
] as const)("what a fresh run lacks as its %s reaches it as it goes on, each once and in order", async (stops) => {
  const dies = stops === "worker dies" ? "worker" : "office"
  const fake = await fakeLlm()
  const { h, actor: first, sid, change } = await changing(fake)
  fake.script({ content: "lost", hold: true }, ...Array.from({ length: 4 }, (_, n) => ({ content: `Reply ${n}.` })))
  const cities = Array.from({ length: 8 }, (_, n) => `city-${n}`)
  await first.prompt("rome", { images: [IMAGE] })
  await fake.waitForRequests(1)
  for (const city of cities) await first.queue(city, { images: [IMAGE] })
  let actor = first
  const restart = async () => {
    actor.close()
    await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
    actor = makeActor(h, sid)
    await actor.restore()
  }
  // An office starts on tools its run can't go on with, the last one's worker killed with its reply at work.
  actor.close()
  cut(h, sid, change)
  const killed = killReading(h, cities[2]!, () => void (dies === "office" && actor.close()))
  await restart()
  await waitFor(killed, { what: "the fresh run to read its first messages" })
  if (dies === "office") await restart()
  if (stops.endsWith("as it gives them")) {
    process.kill(-h.registry.get(sid)!.pgid, "SIGKILL")
    actor.close()
    await restart()
  }
  const said = async () => (await shown(h, sid)).flatMap(([author, text]) => (author === null ? [] : [text]))
  await waitFor(() => JSON.stringify(fake.requests().at(-1)!.messages).includes(cities.at(-1)!), { what: "the last reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["rome", ...cities, PNG])).toEqual([1, ...cities.map(() => 1), cities.length + 1])
  expect([session(h, sid).run_ids.length, await said(), errors(h, sid)]).toEqual([2, ["rome", ...cities], []])
  expect((await h.harness.messages(sid)).filter((m) => m.unread)).toEqual([])
  expect(fs.existsSync(path.join(h.office.paths.sessionDir(sid), "held.json"))).toBe(false)
  const asked = fake.requests().length
  await restart()
  await Bun.sleep(300)
  expect([fake.requests().length, await said()]).toEqual([asked, ["rome", ...cities]])
})

/** A chat whose run can't go on after an office start, five messages queued behind its reply to `rome`, and whose fresh
 *  run's worker then dies with only some of them moved; `now` runs at that death. */
async function halfMoved(now: (h: HarnessOffice, sid: string) => void) {
  const fake = await fakeLlm()
  const { h, actor: first, sid, change } = await changing(fake)
  fake.script({ content: "lost", hold: true }, ...Array.from({ length: 4 }, (_, n) => ({ content: `Reply ${n}.` })))
  const all = ["rome", ...Array.from({ length: 5 }, (_, n) => `city-${n}`)]
  await first.prompt("rome")
  await fake.waitForRequests(1)
  for (const city of all.slice(1)) await first.queue(city)
  first.close()
  cut(h, sid, change)
  const killed = killReading(h, "city-1", () => now(h, sid))
  await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
  const actor = makeActor(h, sid)
  await actor.restore()
  await waitFor(killed, { what: "the fresh run to read its first messages" })
  return { fake, h, sid, actor, all }
}

test.each([
  ["raised", "before it got any of them"],
  ["ended", "before it got any of them"],
  ["raised", "with the first of them"],
  ["ended", "with the first of them"],
])("messages wait unread over the cost cap though their fresh run died before it read one, until the cap is %s [%s]", async (then, when) => {
  const fake = await fakeLlm()
  const { h, actor: first, sid, change } = await changing(fake)
  fake.script({ content: "lost", hold: true }, { content: "Here." }, { content: "More." })
  const all = ["rome", "city-0", "city-1", "city-2"]
  await first.prompt("rome")
  await fake.waitForRequests(1)
  for (const city of all.slice(1)) await first.queue(city)
  first.close()
  cut(h, sid, change)
  await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
  let actor = makeActor(h, sid)
  const none = when === "before it got any of them"
  const killed = none ? killStarted(h, () => actor.close()) : killReading(h, "city-0", () => actor.close(), false)
  await actor.restore()
  await waitFor(killed, { what: "the fresh run to stop" })
  await waitFor(() => h.registry.get(sid) === undefined, { what: "its worker to exit" })
  h.store.updateSession(sid, { cost: 6 })
  actor = makeActor(h, sid)
  await actor.restore()
  await waitFor(() => status(h, sid) === "waiting" && !actor.hasWorker, { what: "the cap" })
  const waits = all.map((text, n): [string, string] => [text, n === 0 ? "read" : "unread"])
  expect(await states(h, sid)).toEqual(waits)
  const last = (await h.harness.messages(sid)).at(-1)!
  await expect(actor.withdraw(last.id, { by: CEO })).rejects.toMatchObject({ status: 422, code: "refused" })
  if (then === "ended") {
    await actor.end()
    await waitFor(() => status(h, sid) === "ended", { what: "the end" })
    expect(await states(h, sid)).toEqual(all.map((text, n) => [text, n === 0 ? "read" : "not sent"]))
    return
  }
  await actor.setCostCap(10_000)
  await waitFor(() => read(fake, all).every((n) => n === 1), { what: "the reply" })
  await rests(h, actor, sid)
  expect(await states(h, sid)).toEqual(all.map((text) => [text, "read"]))
})

/** What chat `sid` shows of its people's messages, whole and in its newest page: each one's text, and its state. */
async function states(h: HarnessOffice, sid: string): Promise<[string, string][]> {
  const of = (messages: Awaited<ReturnType<typeof h.harness.messages>>) =>
    messages.flatMap((m): [string, string][] => {
      const [part] = m.parts
      if (m.role !== "user" || part?.type !== "text") return []
      return [[part.text, m.not_sent ? "not sent" : m.unread ? "unread" : "read"]]
    })
  const whole = of(await h.harness.messages(sid))
  expect(of((await h.harness.messagesPage(sid, 50, null))!.messages)).toEqual(whole)
  return whole
}

test("a chat that fails as its messages move still shows those its run doesn't have, as not sent", async () => {
  const { h, sid, actor, all } = await halfMoved((h) => {
    const spawn = h.registry.spawn.bind(h.registry)
    h.registry.spawn = async (...args) => {
      const worker = await spawn(...args)
      process.kill(-worker.pgid, "SIGKILL")
      return worker
    }
  })
  await waitFor(() => status(h, sid) === "failed" && !actor.hasWorker, { what: "the failure" })
  const seen = await states(h, sid)
  expect(seen.map(([text]) => text)).toEqual(all)
  expect([seen[1]![1], seen.at(-1)![1]]).toEqual(["read", "not sent"])
})

test.each(["raised", "ended"])("over the cost cap, a chat shows the messages its run doesn't have yet, until the cap is raised or the chat ends [%s]", async (then) => {
  const { fake, h, sid, actor, all } = await halfMoved((h, sid) => void h.store.updateSession(sid, { cost: 6 }))
  await waitFor(() => status(h, sid) === "waiting" && !actor.hasWorker, { what: "the cap" })
  expect((await states(h, sid)).map(([text]) => text)).toEqual(all)
  // Its sender can still take one back.
  await actor.withdraw((await h.harness.messages(sid)).at(-1)!.id, { by: CEO })
  all.pop()
  const before = await states(h, sid)
  expect(before.map(([text]) => text)).toEqual(all)
  expect([before[1]![1], before.at(-1)![1]]).toEqual(["read", "unread"])
  if (then === "ended") {
    await actor.end()
    await waitFor(() => status(h, sid) === "ended", { what: "the end" })
    expect(await states(h, sid)).toEqual(before.map(([text, state]) => [text, state === "unread" ? "not sent" : state]))
    return
  }
  await actor.setCostCap(10_000)
  const asked = () => JSON.stringify(fake.requests().at(-1)!.messages)
  await waitFor(() => asked().includes(all.at(-1)!), { what: "the last reply" })
  await rests(h, actor, sid)
  expect(read(fake, all)).toEqual(all.map(() => 1))
  expect(await states(h, sid)).toEqual(all.map((text) => [text, "read"]))
})

test.each([
  ["no worker took", false],
  ["its worker took", true],
])("a reply Esc stopped as the office was killed, its run unable to go on, isn't answered by itself, but what waited behind it is [an Esc %s]", async (_, taken) => {
  for (const queued of [false, true]) {
    const fake = await fakeLlm()
    const { h, actor: first, sid, change } = await changing(fake)
    fake.script({ content: "lost", hold: true }, { content: "Here." }, { content: "More." })
    await first.prompt("rome")
    await fake.waitForRequests(1)
    if (queued) await first.queue("oslo")
    const { pgid } = h.registry.get(sid)!
    if (!taken) process.kill(-pgid, "SIGSTOP")
    void first.interrupt().catch(() => {})
    const stopped = () => fs.readFileSync(runLog(h, sid), "utf8").includes('"interrupted"')
    const hold = path.join(h.office.paths.sessionDir(sid), "notes_held.json")
    await waitFor(() => (taken ? stopped() : fs.existsSync(hold)), { what: "the Esc" })
    first.close()
    cut(h, sid, change)
    await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
    const actor = makeActor(h, sid)
    await actor.restore()
    if (queued) await waitFor(() => fake.requests().length === 2, { what: "the reply" })
    await Bun.sleep(1000)
    await rests(h, actor, sid)
    expect([queued, fake.requests().length]).toEqual([queued, queued ? 2 : 1])
    if (queued) expect(read(fake, ["rome", "oslo"])).toEqual([1, 1])
  }
})

test.each([
  ["same run", false],
  ["fresh run", true],
])("an Esc the run logged before the office heard back stops only one turn [%s]", async (_, fresh) => {
  const fake = await fakeLlm()
  const { h, actor: first, sid, change } = await changing(fake)
  fake.script({ content: "lost", hold: true }, { content: "lost too", hold: true }, { content: "More." })
  await first.prompt("rome")
  await fake.waitForRequests(1)
  await first.queue("oslo")
  const folder = h.office.paths.sessionDir(sid)
  const { pgid } = h.registry.get(sid)!
  process.kill(-pgid, "SIGSTOP")
  void first.interrupt(fresh ? { by: CEO } : {}).catch(() => {})
  await waitFor(() => readUntoldEsc(folder) !== null, { what: "the Esc" })
  const pending = readUntoldEsc(folder)
  process.kill(-pgid, "SIGCONT")
  await fake.waitForRequests(2)
  first.close()
  process.kill(-pgid, "SIGKILL")
  await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
  // The office went down before saving the acknowledgement. The run has already started on oslo.
  writeNotesHeld(folder, true, pending)
  if (fresh) change()
  const actor = makeActor(h, sid)
  await actor.restore()
  await rests(h, actor, sid)
  expect((await shown(h, sid)).at(-1)).toEqual([null, "More."])
  expect(read(fake, ["rome", "oslo"])).toEqual([1, 1])
  expect(readUntoldEsc(folder)).toBeNull()
})

test("a stop in an earlier turn doesn't acknowledge an Esc the worker never heard", async () => {
  const fake = await fakeLlm()
  const { h, actor: first, sid } = await changing(fake)
  fake.script({ content: "lost", hold: true }, { content: "lost too", hold: true }, { content: "More." })
  await first.prompt("rome")
  await fake.waitForRequests(1)
  await first.interrupt()
  await rests(h, first, sid)
  await first.prompt("oslo")
  await fake.waitForRequests(2)
  const { pgid } = h.registry.get(sid)!
  process.kill(-pgid, "SIGSTOP")
  void first.interrupt().catch(() => {})
  await waitFor(() => readUntoldEsc(h.office.paths.sessionDir(sid)) !== null, { what: "the next Esc" })
  process.kill(-pgid, "SIGKILL")
  first.close()
  await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
  const actor = makeActor(h, sid)
  await actor.restore()
  await rests(h, actor, sid)
  expect((await shown(h, sid)).at(-1)).toEqual([null, "[interrupted]"])
  expect(fake.requests()).toHaveLength(2)
})

/** A chat whose reply to `rome` is at work, with `oslo` queued behind it if `queued`, whose office is killed after an
 *  Esc: before its run heard of it, or with `heard` once the turn after the one that stopped is at work; with `said`,
 *  as the message `later` sent since is on its way too. `restart` starts the chat as the next office does. */
async function killedAtEsc(how: { queued: boolean; heard?: boolean; said?: boolean }) {
  const { queued, heard = false, said = false } = how
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(h)
  fake.script({ content: "lost", hold: true }, { content: "Here.", hold: heard }, { content: "More." })
  await first.prompt("rome")
  await fake.waitForRequests(1)
  if (queued) await first.queue("oslo")
  const { pgid } = h.registry.get(sid)!
  if (!heard) process.kill(-pgid, "SIGSTOP")
  void first.interrupt().catch(() => {})
  await waitFor(() => readNotesHeld(h.office.paths.sessionDir(sid)), { what: "the Esc" })
  if (heard) await fake.waitForRequests(2)
  const next = said ? first.prompt("later").catch((error) => error.code) : null
  if (said) await Bun.sleep(50)
  process.kill(-pgid, "SIGKILL")
  first.close()
  if (said) expect(await next).toBe("stopping")
  const restart = async () => {
    await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
    const actor = makeActor(h, sid)
    await actor.restore()
    return actor
  }
  return { fake, h, sid, restart }
}

test.each([
  ["the Esc", { queued: false }],
  ["the Esc, with a message queued behind it", { queued: true }],
  ["the Esc or the message sent after it, which is refused", { queued: false, said: true }],
])("a reply stays stopped though the office was killed before its run heard of %s", async (_what, how) => {
  const { queued } = how
  const { fake, h, sid, restart } = await killedAtEsc(how)
  const actor = await restart()
  if (queued) await waitFor(() => fake.requests().length === 2, { what: "the next turn's reply" })
  await rests(h, actor, sid)
  await Bun.sleep(300)
  expect(fs.readFileSync(runLog(h, sid), "utf8")).toContain('"interrupted"')
  expect(fake.requests()).toHaveLength(queued ? 2 : 1)
  await actor.prompt("go on")
  await waitFor(() => read(fake, ["rome", "go on"]).every((n) => n === 1), { what: "the reply" })
  await rests(h, actor, sid)
  expect(fake.requests()).toHaveLength(queued ? 3 : 2)
  expect(errors(h, sid)).toEqual([])
})

test("a reply stays stopped after a raise too, the chat over its cost cap as the office starts again", async () => {
  const { fake, h, sid, restart } = await killedAtEsc({ queued: false })
  h.store.updateSession(sid, { cost: 6 })
  const actor = await restart()
  await actor.setCostCap(10_000)
  const stopped = () => fs.readFileSync(runLog(h, sid), "utf8").includes('"interrupted"')
  await waitFor(() => stopped() && !actor.hasWorker, { what: "the stop" })
  await Bun.sleep(300)
  await rests(h, actor, sid)
  expect(fake.requests()).toHaveLength(1)
  await actor.prompt("go on")
  await waitFor(() => read(fake, ["rome", "go on"]).every((n) => n === 1), { what: "the reply" })
})

test.each([
  ["", {}],
  ["with a message queued behind it", { queued: true }],
  ["as the run is given a message sent since", { since: true }],
  ["the office restarted again before the raise", { again: true }],
  ["only its worker killed, the office still there", { stays: true }],
])("an Esc on a reply a kill cut over the cost cap stops that reply, after a raise too [%s]", async (_what, how) => {
  const { queued, since, again, stays } = how as Partial<Record<"queued" | "since" | "again" | "stays", boolean>>
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(h)
  fake.script({ content: "lost", hold: true }, { content: "Here." }, { content: "More." })
  await first.prompt("rome")
  await fake.waitForRequests(1)
  if (queued) await first.queue("oslo")
  if (!stays) first.close()
  h.store.updateSession(sid, { cost: 6 })
  process.kill(-h.registry.get(sid)!.pgid, "SIGKILL")
  await waitFor(() => h.registry.get(sid) === undefined && !(stays && first.hasWorker), { what: "the worker to exit" })
  let actor = first
  if (!stays) {
    actor = makeActor(h, sid)
    await actor.restore()
  }
  if (since) expect(await actor.queue("oslo")).toBe("queued")
  expect(await actor.interrupt({ by: CEO })).toBe(true)
  if (again) {
    actor = await reopen(h, actor)
    await actor.restore()
  }
  expect(fake.requests()).toHaveLength(1)
  await actor.setCostCap(10_000)
  const behind = queued || since
  const interrupted = () => fs.readFileSync(runLog(h, sid), "utf8").includes('"interrupted"')
  await waitFor(() => interrupted() && fake.requests().length === (behind ? 2 : 1), { what: "the stop" })
  await rests(h, actor, sid)
  await Bun.sleep(300)
  await rests(h, actor, sid)
  expect(fake.requests()).toHaveLength(behind ? 2 : 1)
  if (behind) expect(read(fake, ["oslo"])).toEqual([1])
  expect((await shown(h, sid))[1]).toEqual([null, "[interrupted]"])
  // A second Esc has nothing left to stop.
  expect(await actor.interrupt({ by: CEO })).toBe(false)
  await actor.prompt("go on")
  await waitFor(() => read(fake, ["rome", "go on"]).every((n) => n === 1), { what: "the reply" })
  await rests(h, actor, sid)
  expect([fake.requests().length, errors(h, sid)]).toEqual([behind ? 3 : 2, []])
})

test.each(["another Esc", "a message"])("a reply stays stopped when the office starts again unable to read its connections and refuses %s", async (then) => {
  const { fake, h, sid, restart } = await killedAtEsc({ queued: false })
  const store = h.office.connections.store.path
  fs.chmodSync(store, 0o644)
  const actor = await restart()
  await waitFor(() => status(h, sid) === "waiting" && !actor.hasWorker, { what: "the pause" })
  const refused = then === "a message" ? actor.prompt("later") : actor.interrupt()
  expect(await refused.then(String, (error) => error.code)).toBe("cant_wake")
  fs.chmodSync(store, 0o600)
  const stopped = () => fs.readFileSync(runLog(h, sid), "utf8").includes('"interrupted"')
  await waitFor(() => stopped() && !actor.hasWorker, { what: "the stop" })
  await Bun.sleep(300)
  await rests(h, actor, sid)
  expect(fake.requests()).toHaveLength(1)
  await actor.prompt("go on")
  await waitFor(() => read(fake, ["rome", "go on"]).every((n) => n === 1), { what: "the reply" })
  expect(read(fake, ["later"])).toEqual([0])
})

test("a message sent over the cost cap after an office start is answered once it is raised, and the reply an Esc was to stop isn't", async () => {
  const { fake, h, sid, restart } = await killedAtEsc({ queued: false })
  h.store.updateSession(sid, { cost: 6 })
  const actor = await restart()
  await actor.prompt("later")
  await actor.setCostCap(10_000)
  await waitFor(() => read(fake, ["rome", "later"]).every((n) => n === 1), { what: "the reply" })
  await rests(h, actor, sid)
  expect(fake.requests()).toHaveLength(2)
  expect(fs.readFileSync(runLog(h, sid), "utf8")).toContain('"interrupted"')
})

test.each(["no answer", "typed answer", "card answer"])(
  "a question stays stopped though the office was killed before its run heard of the Esc [%s]",
  async (attempt) => {
    const fake = await fakeLlm()
    const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
    const { actor: first, sid } = await startActor(h)
    fake.script(ASK_QUESTION, { content: "Here." })
    await first.prompt("rome")
    const asked = await card(h, sid, "ask_question")
    await waitFor(() => !first.hasWorker, { what: "the run to wait" })
    // Its worker, parked by now, stands still.
    const { pgid } = h.registry.get(sid)!
    process.kill(-pgid, "SIGSTOP")
    void first.interrupt().catch(() => {})
    await waitFor(() => readNotesHeld(h.office.paths.sessionDir(sid)), { what: "the Esc" })
    first.close()
    process.kill(-pgid, "SIGKILL")
    await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
    expect(h.store.getQuestion(asked.id)!.status).toBe("open")
    const store = h.office.connections.store.path
    if (attempt !== "no answer") fs.chmodSync(store, 0o644)
    const actor = makeActor(h, sid)
    await actor.restore()
    if (attempt !== "no answer") {
      const typed = attempt === "typed answer"
      const answer = typed ? actor.prompt("later") : actor.answer(asked.id, "later", "text")
      const code = await answer.then(String, (error) => error.code)
      fs.chmodSync(store, 0o600)
      expect(code).toBe(typed ? "cant_wake" : "not_open")
      expect(h.store.getQuestion(asked.id)!.status).toBe("open")
    }
    await waitFor(() => h.store.getQuestion(asked.id)!.status !== "open", { what: "the question to close" })
    await rests(h, actor, sid)
    await Bun.sleep(300)
    expect(fake.requests()).toHaveLength(1)
  },
)

test.each([
  ["nothing was at work", false],
  ["nothing was at work, the office killed before it knew", true],
])("an Esc pressed as %s doesn't stop the next message's reply after an office restart", async (_, untold) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(h)
  fake.script({ content: "Hi." }, { content: "Here." })
  await first.prompt("rome")
  await waitFor(() => fake.requests().length === 1, { what: "the first reply" })
  await rests(h, first, sid)
  const folder = h.office.paths.sessionDir(sid)
  await first.interrupt()
  expect([readNotesHeld(folder), readUntoldEsc(folder)]).toEqual([true, null])
  if (untold) writeNotesHeld(folder, true, { run_id: session(h, sid).run_ids.at(-1)!, by: null, seen: null, due: false })
  const actor = await reopen(h, first)
  await actor.restore()
  await rests(h, actor, sid)
  await actor.prompt("go on")
  await waitFor(() => fake.requests().length === 2, { what: "the reply" })
  await rests(h, actor, sid)
  expect((await shown(h, sid)).at(-1)).toEqual([null, "Here."])
})

test.each([
  ["stays stopped", "messages", true],
  ["goes on when the message was queued", "queued", true],
  ["goes on when the message was sent after the Esc", "messages", false],
])("the reply to a message its run never read, the office killed right after an Esc, %s", async (_what, inbox, due) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(h)
  fake.script({ content: "Hi." }, { content: "Here." }, { content: "More." })
  await first.prompt("rome")
  await waitFor(() => fake.requests().length === 1, { what: "the first reply" })
  await rests(h, first, sid)
  const seen = (await h.harness.messages(sid)).at(-1)!.id
  const actor = await reopen(h, first)
  // As the kill left it: the message reached the run as its last run call ended, and no run call has the Esc.
  const event = { role: "user", author: CEO, parts: [{ type: "text", text: "oslo" }] }
  await send(runLog(h, sid), inbox, event, { by: { kind: "user", name: CEO } })
  writeNotesHeld(h.office.paths.sessionDir(sid), true, { run_id: session(h, sid).run_ids.at(-1)!, by: CEO, seen, due })
  await actor.restore()
  const replies = inbox === "queued" || !due ? 1 : 0
  await waitFor(async () => (await shown(h, sid)).length === 4, { what: "the turn's end" })
  await rests(h, actor, sid)
  expect((await shown(h, sid)).slice(2)).toEqual([[CEO, "oslo"], [null, replies === 1 ? "Here." : "[interrupted]"]])
  expect([fake.requests().length, readUntoldEsc(h.office.paths.sessionDir(sid))]).toEqual([1 + replies, null])
  await actor.prompt("go on")
  await waitFor(() => fake.requests().length === 2 + replies, { what: "the next reply" })
  await rests(h, actor, sid)
  expect(errors(h, sid)).toEqual([])
})

test("the turn after one Esc stopped goes on when the office is killed as it is at work", async () => {
  const { fake, h, sid, restart } = await killedAtEsc({ queued: true, heard: true })
  const actor = await restart()
  await waitFor(() => fake.requests().length === 3, { what: "that turn's reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["rome", "oslo"])).toEqual([1, 1])
  expect((await shown(h, sid)).at(-1)![0]).toBe(null)
})

/** A chat whose reply to `rome` Esc stopped, with six cities queued behind it, as its office stopped; its run can't go
 *  on after; `more` sends what waits behind those. `restart` starts the chat as the next office does. */
async function escaped(
  replies: Parameters<Fake["script"]>,
  more: (h: HarnessOffice, sid: string, actor: SessionActor) => Promise<unknown> = async () => {},
) {
  const fake = await fakeLlm()
  const { h, actor: first, sid, change } = await changing(fake)
  fake.script({ content: "lost", hold: true }, ...replies)
  const cities = Array.from({ length: 6 }, (_, n) => `city-${n}`)
  await first.prompt("rome")
  await fake.waitForRequests(1)
  for (const city of cities) await first.queue(city)
  await more(h, sid, first)
  void first.interrupt().catch(() => {})
  await waitFor(() => fs.readFileSync(runLog(h, sid), "utf8").includes('"interrupted"'), { what: "the Esc" })
  const chat = { actor: first }
  const restart = async () => {
    chat.actor.close()
    await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
    chat.actor = makeActor(h, sid)
    await chat.actor.restore()
  }
  first.close()
  cut(h, sid, change)
  await waitFor(() => h.registry.get(sid) === undefined, { what: "its worker to exit" })
  // Its next turn may have read the cities before that: the log then loses it, as `killReading` gives the fresh run
  // one without it.
  const lines = fs.readFileSync(runLog(h, sid), "utf8").split("\n")
  const esc = lines.findIndex((line) => line.includes('"interrupted"'))
  const took = lines.findIndex((line, n) => n > esc && line.includes('"node_succeeded"') && line.includes("/heard"))
  if (took > 0) fs.writeFileSync(runLog(h, sid), `${lines.slice(0, took).join("\n")}\n`)
  /** Sees that each message was read once, the queued ones in order; the next message may be read ahead of them. */
  const allRead = async () => {
    await waitFor(() => read(fake, [...cities, "go on"]).every((n) => n === 1), { what: "the reply" })
    await rests(h, chat.actor, sid)
    expect(read(fake, [...cities, "go on"])).toEqual([...cities, "go on"].map(() => 1))
    const seen = (await states(h, sid)).filter(([text]) => text !== "go on")
    expect(seen).toEqual(["rome", ...cities].map((text) => [text, "read"]))
    expect(errors(h, sid)).toEqual([])
  }
  return { fake, h, sid, cities, chat, change, restart, allRead }
}

const REPLIES = Array.from({ length: 4 }, (_, n) => ({ content: `Reply ${n}.` }))

test.each([
  ["office", "as it starts"],
  ["office", "once it read some of them"],
  ["worker", "once it read some of them"],
] as const)("after an Esc, what a fresh run lacks as its %s dies %s waits, unread, for the next message", async (dies, when) => {
  const { fake, h, sid, cities, chat, restart, allRead } = await escaped(REPLIES)
  const now = () => void (dies === "office" && chat.actor.close())
  const none = when === "as it starts"
  const killed = none ? killStarted(h, now) : killReading(h, cities[2]!, now)
  await restart()
  await waitFor(killed, { what: "the fresh run to stop" })
  if (dies === "office") {
    const jobs = h.jobs.length
    await restart()
    // With nothing for its run to go on with, the office's start starts none.
    if (none) expect(h.jobs).toHaveLength(jobs)
  }
  await waitFor(() => !chat.actor.hasWorker, { what: "the fresh run to rest" })
  const asked = JSON.stringify(fake.requests().map(({ messages }) => messages))
  const waits = cities.slice(none ? 0 : 3)
  const all = ["rome", ...cities].map((text): [string, string] => [text, waits.includes(text) ? "unread" : "read"])
  expect(await states(h, sid)).toEqual(all)
  expect(waits.filter((text) => asked.includes(text))).toEqual([])
  if (none) expect(fake.requests()).toHaveLength(1)
  await chat.actor.prompt("go on")
  await allRead()
})

test("what Esc held back from a fresh run goes to it though the next message came as it replied", async () => {
  const [first, ...more] = REPLIES
  const { fake, h, chat, cities, restart, allRead } = await escaped([{ ...first!, hold: true }, ...more])
  const killed = killReading(h, cities[2]!, () => {})
  await restart()
  await waitFor(killed, { what: "the fresh run to stop" })
  await fake.waitForRequests(2)
  await chat.actor.prompt("go on")
  fake.release()
  await allRead()
})

test.each([
  "its reply fails",
  "its tools change",
  "the reply to the next message fails",
  "the chat ends and is opened again",
] as const)("what Esc held back from a fresh run outlives that run, unread, when %s", async (why) => {
  const ends = why === "the chat ends and is opened again"
  const says = why === "the reply to the next message fails"
  const { fake, h, sid, cities, chat, restart, change } = await escaped([])
  const killed = killReading(h, cities[2]!, () => chat.actor.close())
  await restart()
  await waitFor(killed, { what: "the fresh run to stop" })
  await waitFor(() => h.registry.get(sid) === undefined, { what: "its worker to exit" })
  if (why === "its tools change") change()
  if (why === "its reply fails") fake.script({ error: 500 })
  else if (ends || says) fake.script({ content: "Held.", hold: true }, ...(says ? [{ error: 500 }] : []))
  await restart()
  const all = ["rome", ...cities]
  if (ends || says) {
    await fake.waitForRequests(2)
    if (says) await chat.actor.prompt("early")
    else void chat.actor.end()
    fake.release()
  }
  if (ends) {
    await waitFor(() => status(h, sid) === "ended", { what: "the end" })
    expect(await states(h, sid)).toEqual(all.map((text) => [text, "read"]))
    await chat.actor.stopped
    h.store.updateSession(sid, { status: "starting" })
    chat.actor = makeActor(h, sid)
    await chat.actor.start()
  } else {
    await waitFor(() => session(h, sid).run_ids.length === 3, { what: "the next fresh run" })
  }
  fake.script(...REPLIES)
  await waitFor(() => status(h, sid) === "idle" && !chat.actor.hasWorker, { what: "the chat to rest" })
  await Bun.sleep(300)
  const seen = async () => (await states(h, sid)).filter(([text]) => text !== "early")
  const waits = ends || says ? [] : cities.slice(3)
  expect(await seen()).toEqual(all.map((text) => [text, waits.includes(text) ? "unread" : "read"]))
  await chat.actor.prompt("go on")
  await waitFor(() => read(fake, ["go on"])[0] === 1, { what: "the reply" })
  await rests(h, chat.actor, sid)
  expect(read(fake, [...all, "go on"])).toEqual([...all, "go on"].map(() => 1))
  expect(await seen()).toEqual([...all, "go on"].map((text) => [text, "read"]))
})

test("what a fresh run lacks waits for the next message when an Esc came just before the office stopped, as it was given that", async () => {
  // The run's next worker, after the one that cancels the run before it, stands still, so it takes none of them, nor
  // the Esc.
  let still = 0
  const { fake, h, sid, actor: first, all } = await halfMoved((h) => {
    const spawn = h.registry.spawn.bind(h.registry)
    h.registry.spawn = async (...args) => {
      const worker = await spawn(...args)
      if (!args[0].advance) return worker
      process.kill(-worker.pgid, "SIGSTOP")
      still = worker.pgid
      h.registry.spawn = spawn
      return worker
    }
  })
  await waitFor(() => still !== 0, { what: "its next worker" })
  void first.interrupt().catch(() => {})
  await waitFor(() => readNotesHeld(h.office.paths.sessionDir(sid)), { what: "the Esc" })
  first.close()
  process.kill(-still, "SIGKILL")
  await waitFor(() => h.registry.get(sid) === undefined, { what: "that worker to exit" })
  const actor = makeActor(h, sid)
  await actor.restore()
  await rests(h, actor, sid)
  await Bun.sleep(300)
  expect(await states(h, sid)).toEqual(all.map((text, n) => [text, n < 3 ? "read" : "unread"]))
  await actor.prompt("go on")
  await waitFor(() => read(fake, [...all, "go on"]).every((n) => n === 1), { what: "the reply" })
  await rests(h, actor, sid)
  expect(await states(h, sid)).toEqual([...all, "go on"].map((text) => [text, "read"]))
})

/** A chat whose run can't go on after an office start, five messages queued behind its reply to `rome`, and whose fresh
 *  run gets only some of them before its first reply ends, as `replies` say. */
async function partMoved(
  replies: Parameters<Fake["script"]>,
  move: (h: HarnessOffice) => unknown = (h) => movePart(h, "city-1"),
) {
  const fake = await fakeLlm()
  const { h, actor: first, sid, change } = await changing(fake)
  fake.script({ content: "lost", hold: true }, ...replies)
  const all = ["rome", ...Array.from({ length: 5 }, (_, n) => `city-${n}`)]
  await first.prompt("rome")
  await fake.waitForRequests(1)
  for (const city of all.slice(1)) await first.queue(city)
  first.close()
  cut(h, sid, change)
  await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
  move(h)
  const actor = makeActor(h, sid, { checkMs: 20 })
  await actor.restore()
  return { fake, h, sid, actor, all }
}

test.each([
  ["the next message", "message"],
  ["the next message, its first reply failing too", "fails"],
  ["the next office start", "office"],
])("what a fresh run doesn't have yet isn't lost while the log it waits in can't be read: it goes with %s", async (_, goes) => {
  let killed = () => false
  const fails = goes === "fails"
  const { fake, h, sid, actor: first, all } = await partMoved(
    [fails ? { error: 500 } : { content: "Part." }, { content: "All." }],
    (h) => (killed = killReading(h, "city-1", () => h.actors.at(-1)!.close())),
  )
  const old = path.join(h.office.paths.runs, session(h, sid).run_ids[0]!, "log.jsonl")
  await waitFor(killed, { what: "the kill" })
  const start = async () => {
    await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
    const actor = makeActor(h, sid)
    await actor.restore()
    return actor
  }
  fs.chmodSync(old, 0)
  let actor = await start()
  await waitFor(() => fake.requests().length === 2, { what: "the reply to what it has" })
  await rests(h, actor, sid)
  expect(errors(h, sid).filter((text) => text.includes("can't be read"))).toEqual([
    "Messages that waited may not have reached the model yet: the run log they are in can't be read now. Your next " +
      "message tries again; if one never shows, send it again.",
  ])
  fs.chmodSync(old, 0o600)
  const [has, lacks] = [all.slice(0, 3), all.slice(3)]
  const waits = [...has.map((text) => [text, "read"]), ...lacks.map((text) => [text, "unread"])]
  expect(await states(h, sid)).toEqual(waits as [string, string][])
  const sent = goes === "office" ? all : [...all, "go on"]
  if (goes === "office") {
    actor.close()
    actor = await start()
  } else await actor.prompt("go on")
  await waitFor(() => fake.requests().length === 3, { what: "the reply to the rest" })
  await rests(h, actor, sid)
  expect(read(fake, sent)).toEqual(sent.map(() => 1))
  expect(await states(h, sid)).toEqual(sent.map((text) => [text, "read"]))
  // The run before couldn't be cancelled either: the next office start cancels it.
  const uncancelled = goes === "office" ? [] : [session(h, sid).run_ids[0]!]
  expect(readHeld(h.office.paths.sessionDir(sid))).toEqual({ ...nothingHeld(), uncancelled })
  expect(first).not.toBe(actor)
})

test("what a fresh run doesn't have yet shows as not sent once the chat ends with the log it waits in unread", async () => {
  let killed = () => false
  const { fake, h, sid, all } = await partMoved([{ content: "Part." }], (h) => {
    killed = killReading(h, "city-1", () => h.actors.at(-1)!.close())
  })
  const old = path.join(h.office.paths.runs, session(h, sid).run_ids[0]!, "log.jsonl")
  await waitFor(killed, { what: "the kill" })
  await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
  fs.chmodSync(old, 0)
  const actor = makeActor(h, sid)
  await actor.restore()
  await waitFor(() => fake.requests().length === 2, { what: "the reply to what it has" })
  await rests(h, actor, sid)
  await actor.end()
  await waitFor(() => status(h, sid) === "ended", { what: "the end" })
  await actor.stopped
  fs.chmodSync(old, 0o600)
  const [has, lacks] = [all.slice(0, 3), all.slice(3)]
  expect(await states(h, sid)).toEqual([
    ...has.map((text): [string, string] => [text, "read"]),
    ...lacks.map((text): [string, string] => [text, "not sent"]),
  ])
})

test.each([false, true])("after an Esc refused while a chat is paused, only the reply at work goes on: what waits goes with the next message that is accepted [one refused first: %p]", async (said) => {
  let killed = () => false
  const connections = (h: HarnessOffice, mode: number) => fs.chmodSync(h.office.connections.store.path, mode)
  const { fake, h, sid, actor, all } = await partMoved([{ content: "Part." }, { content: "All." }], (h) => {
    // Not private: the office reads none of it.
    killed = killReading(h, "city-1", () => connections(h, 0o644))
  })
  await waitFor(killed, { what: "the kill" })
  await waitFor(() => status(h, sid) === "waiting" && !actor.hasWorker, { what: "the pause" })
  expect(await actor.interrupt().catch((error) => error.code)).toBe("cant_wake")
  if (said) expect(await actor.prompt("later").catch((error) => error.code)).toBe("cant_wake")
  connections(h, 0o600)
  await waitFor(() => fake.requests().length === 2 && status(h, sid) === "idle", { what: "the reply at work" })
  await Bun.sleep(300)
  await rests(h, actor, sid)
  expect(fake.requests()).toHaveLength(2)
  const [has, lacks] = [all.slice(0, 3), all.slice(3)]
  const waits = [...has.map((text) => [text, "read"]), ...lacks.map((text) => [text, "unread"])]
  expect(await states(h, sid)).toEqual(waits as [string, string][])
  await actor.prompt("go on")
  await waitFor(() => fake.requests().length === 3, { what: "the reply" })
  await rests(h, actor, sid)
  expect(read(fake, [...all, "go on"])).toEqual([...all, "go on"].map(() => 1))
})

test("what a fresh run doesn't have yet as its first reply fails is answered at once, each once, and the notice says so", async () => {
  const { fake, h, sid, actor, all } = await partMoved([{ error: 500 }, ...REPLIES])
  await waitFor(() => read(fake, all).every((n) => n === 1), { what: "the last reply" })
  await rests(h, actor, sid)
  expect(errors(h, sid)).toEqual([expect.stringContaining("). Your message is kept, and the next one tries again now.")])
  expect(await states(h, sid)).toEqual(all.map((text) => [text, "read"]))
  expect(readHeld(h.office.paths.sessionDir(sid))).toEqual(nothingHeld())
})

test.each([500, 400])("when every reply fails with a %d, what a fresh run didn't have yet starts one try each at most, and then the chat rests", async (error) => {
  const { fake, h, sid, actor, all } = await partMoved(Array.from({ length: 9 }, () => ({ error })))
  const tries = () => fake.requests().slice(1).map((_, n) => all.filter((text) => read(fake, [text], n + 2)[0]! > 0))
  await waitFor(() => errors(h, sid).at(-1)?.endsWith(" now.") === false, { what: "the last try" })
  await rests(h, actor, sid)
  await Bun.sleep(500)
  // Each try has a message none before it had, so they end; a message left out is in no later one.
  const started = tries().map((texts, n) => texts.filter((text) => !tries().slice(0, n).flat().includes(text)))
  expect(started.every((texts) => texts.length > 0)).toBe(true)
  expect(started.flat()).toEqual(all)
  if (error === 400) expect(tries()).toEqual(started)
  expect(errors(h, sid)).toHaveLength(tries().length)
  expect(errors(h, sid).at(-1)).toEndWith(`). ${error === 400 ? LEFT_OUT : KEPT}`)
  expect(await states(h, sid)).toEqual(all.map((text) => [text, "read"]))
  // The third failed reply in a row leaves them all out, those that moved late too.
  for (let n = tries().length; error === 500 && n < 3; n++) {
    await actor.prompt("go on")
    await waitFor(() => errors(h, sid).length === n + 1, { what: "the next try" })
    await rests(h, actor, sid)
    expect(errors(h, sid).at(-1)).toEndWith(`). ${n === 2 ? THREE_TRIES : KEPT}`)
  }
  await actor.prompt("hello?")
  await waitFor(() => read(fake, ["hello?"])[0] === 1, { what: "the next message's try" })
  expect(read(fake, all)).toEqual(all.map(() => 0))
})

test.each([
  ["before", 500, KEPT],
  [
    "before",
    400,
    "What you sent since the last reply was left out, except what still waited: that is tried with your next message.",
  ],
  ["during", null, null],
] as const)("what a fresh run doesn't have yet as its first reply ends waits for the next message after an Esc %s it [%p]", async (when, error, said) => {
  const ends = error === null ? { content: "Held.", hold: true } : { error }
  const { fake, h, sid, cities, chat, restart } = await escaped([ends])
  movePart(h, cities[2]!)
  await restart()
  await fake.waitForRequests(2)
  if (when === "during") await chat.actor.interrupt({ by: CEO })
  fake.release()
  await rests(h, chat.actor, sid)
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(2)
  expect(errors(h, sid)).toEqual(said === null ? [] : [expect.stringContaining(`). ${said}`)])
  const all = ["rome", ...cities]
  expect(await states(h, sid)).toEqual(all.map((text, n) => [text, n < 4 ? "read" : "unread"]))
  fake.script(...REPLIES)
  await chat.actor.prompt("go on")
  await waitFor(() => read(fake, [cities.at(-1)!, "go on"]).every((n) => n === 1), { what: "the reply" })
  await rests(h, chat.actor, sid)
  expect(read(fake, [...cities, "go on"])).toEqual([...cities.map((_, n) => (n < 3 && error === 400 ? 0 : 1)), 1])
  expect(await states(h, sid)).toEqual([...all, "go on"].map((text) => [text, "read"]))
})

test.each([
  ["before the next one starts", true],
  ["once the next one is on its way", false],
])("a client that loaded the copies of a fresh run that read none of them, %s, shows each message once", async (_, early) => {
  let killed = () => false
  const { fake, h, sid, all } = await partMoved([{ content: "All." }], (h) => {
    killed = killReading(h, "city-1", () => h.actors.at(-1)!.close(), false)
  })
  await waitFor(killed, { what: "the kill" })
  await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
  type Shown = { id: string; role?: string; parts?: readonly { text?: string }[] }
  let loaded: Shown[] = []
  let since = 0
  const loads = async () => {
    since = h.lives.length
    loaded = (await h.harness.messages(sid)) as Shown[]
  }
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = async (...args) => {
    if (!early) await loads()
    return await spawn(...args)
  }
  if (early) await loads()
  const actor = makeActor(h, sid)
  await actor.restore()
  await waitFor(() => fake.requests().length === 2, { what: "the reply" })
  await rests(h, actor, sid)
  const client = new Map(loaded.map((message) => [message.id, message]))
  for (const { type, data } of h.lives.slice(since)) {
    if (type === "message.updated") client.set((data as Shown).id, data as Shown)
    if (type === "message.removed") client.delete((data as Shown).id)
  }
  const texts = [...client.values()].flatMap(({ role, parts }) => (role === "user" ? [parts![0]!.text] : []))
  expect(texts.sort()).toEqual([...all].sort())
  expect((await states(h, sid)).map(([text]) => text)).toEqual(all)
})

test("a message Esc held back from a fresh run can be taken back, also after an office restart", async () => {
  const { fake, h, sid, cities, chat, restart } = await escaped(REPLIES)
  const killed = killReading(h, cities[2]!, () => {})
  await restart()
  await waitFor(killed, { what: "the fresh run to stop" })
  await waitFor(() => fake.requests().length === 2, { what: "its reply" })
  await waitFor(() => !chat.actor.hasWorker, { what: "the fresh run to rest" })
  const id = async (text: string) =>
    (await h.harness.messages(sid)).find(({ parts: [part] }) => part?.type === "text" && part.text === text)!.id
  await chat.actor.withdraw(await id(cities[3]!), { by: CEO })
  await restart()
  await chat.actor.withdraw(await id(cities[4]!), { by: CEO })
  expect((await states(h, sid)).slice(-2)).toEqual([[cities[2]!, "read"], [cities[5]!, "unread"]])
  await chat.actor.prompt("go on")
  await waitFor(() => read(fake, ["go on"])[0] === 1, { what: "the reply" })
  await rests(h, chat.actor, sid)
  expect(read(fake, [...cities, "go on"])).toEqual([1, 1, 1, 0, 0, 1, 1])
})

test("what Esc held back from a fresh run may be an SOP thread's end, a background call's note or an image too", async () => {
  const ended = "shell 1: `make` ended, exit 0"
  const note = { role: "user", author: "shell 1 cmd 1", parts: [{ type: "text", text: ended }] }
  const { fake, h, sid, cities, chat, restart } = await escaped(REPLIES, async (h, sid, actor) => {
    await actor.takeFromThread("The report is done.", { key: "sop-end:t1", by: { kind: "run", name: "report" } })
    const by = { kind: "tool", name: "shell_run", node: "chat#0/reply" } as const
    const send = { id: "n1", op: "send", inbox: "messages", event: note, key: "background:c1:end", by } as const
    await h.registry.get(sid)!.deliver(send)
    await actor.queue("look", { images: [IMAGE] })
  })
  const killed = killReading(h, cities[2]!, () => chat.actor.close())
  await restart()
  await waitFor(killed, { what: "the fresh run to stop" })
  await restart()
  await waitFor(() => !chat.actor.hasWorker, { what: "the fresh run to rest" })
  const waits = [...cities.slice(3), "The report is done.", ended, "look"]
  expect((await states(h, sid)).slice(-waits.length)).toEqual(waits.map((text) => [text, "unread"]))
  const look = (await h.harness.messages(sid)).at(-1)!
  expect(await h.harness.file(sid, look.id, 1, { by: CEO })).toMatchObject({ data: PNG })
  await chat.actor.prompt("go on")
  await waitFor(() => read(fake, ["go on", "look"]).every((n) => n === 1), { what: "the reply" })
  await rests(h, chat.actor, sid)
  expect(read(fake, [...cities, ...waits.slice(-3), PNG, "go on"])).toEqual([...cities.map(() => 1), 1, 1, 1, 1, 1])
  const seen = await states(h, sid)
  expect(waits.map((text) => seen.filter(([shown]) => shown === text))).toEqual(waits.map((text) => [[text, "read"]]))
})

test.each([
  "none of them",
  "the first of them",
])("messages show once, unread, after an Esc though two fresh runs died before they read one, the first with %s", async (got) => {
  const { h, sid, cities, chat, restart, allRead } = await escaped(REPLIES)
  const close = () => chat.actor.close()
  const killed = got === "none of them" ? killStarted(h, close) : killReading(h, cities[0]!, close, false)
  await restart()
  await waitFor(killed, { what: "the fresh run to stop" })
  await restart()
  // The next one's worker dies before it makes its log, as the office stops with an Esc.
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = async (...args) => {
    const worker = await spawn(...args)
    process.kill(-worker.pgid, "SIGKILL")
    close()
    return worker
  }
  await chat.actor.prompt("early").catch(() => {})
  h.registry.spawn = spawn
  writeNotesHeld(h.office.paths.sessionDir(sid), true)
  await restart()
  expect(fs.existsSync(runLog(h, sid))).toBe(false)
  expect(await states(h, sid)).toEqual(["rome", ...cities].map((text, n) => [text, n === 0 ? "read" : "unread"]))
  await chat.actor.prompt("go on")
  await allRead()
})

test("a message its run took as its worker died, unsaid, reaches the fresh run once", async () => {
  const fake = await fakeLlm()
  const { h, actor, sid, change } = await changing(fake)
  fake.script({ content: "Here." }, { content: "Again." })
  // Its worker is gone, or the message would go to that one, which isn't the one killed.
  await rests(h, actor, sid)
  const killed = killApplied(h, change)
  expect(await actor.prompt("rome", { images: [IMAGE] })).toBe("turn")
  expect(killed()).toBe(true)
  await waitFor(() => fake.requests().length > 0, { what: "the fresh run's reply" })
  await rests(h, actor, sid)
  await Bun.sleep(300)
  expect(session(h, sid).run_ids).toHaveLength(2)
  expect(read(fake, ["rome", PNG])).toEqual([1, 1])
  expect(fake.requests()).toHaveLength(1)
  expect(await shown(h, sid)).toEqual([[CEO, "rome"], [null, "Here."]])
})

test.each([
  ["worker", "the message of the cut reply"],
  ["worker", "that and one queued behind it"],
  ["office", "the message of the cut reply"],
  ["office", "that and one queued behind it"],
])("a fresh run whose %s dies as it starts, before it has %s, loses nothing: each is answered once", async (dies, what) => {
  const fake = await fakeLlm()
  const { h, actor: first, sid, change } = await changing(fake)
  fake.script({ content: "lost", hold: true }, { content: "Here." }, { content: "Again." })
  await first.prompt("rome", { by: "lan" })
  await fake.waitForRequests(1)
  const both = what !== "the message of the cut reply"
  if (both) await first.queue("oslo")
  let actor = first
  /** Closes `actor`, waits for its worker to exit, and starts the chat as the next office does. */
  const restart = async () => {
    actor.close()
    await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
    actor = makeActor(h, sid)
    await actor.restore()
  }
  cut(h, sid, change)
  const killed = killStarted(h, () => void (dies === "office" && actor.close()))
  await restart()
  await waitFor(killed, { what: "the fresh run's start" })
  if (dies === "office") await restart()
  await waitFor(() => fake.requests().length === 2, { what: "the reply" })
  await rests(h, actor, sid)
  await Bun.sleep(300)
  expect(read(fake, ["rome", "oslo"])).toEqual([1, both ? 1 : 0])
  expect(fake.requests()).toHaveLength(2)
  const all = [["lan", "rome"], ...(both ? [[CEO, "oslo"]] : []), [null, "Here."]] as [string | null, string][]
  expect([await shown(h, sid), errors(h, sid)]).toEqual([all, []])
  expect(fs.existsSync(path.join(h.office.paths.sessionDir(sid), "held.json"))).toBe(false)
  const again = await reopen(h, actor)
  await again.restore()
  await Bun.sleep(300)
  expect([await shown(h, sid), fake.requests().length]).toEqual([all, 2])
})

test("a person's message that quotes an SOP thread's end is theirs: the notice says it was left out", async () => {
  const fake = await fakeLlm()
  const { h, actor, sid } = await changing(fake)
  const end = (name: string) =>
    endText({ name, id: "t1", started: "started from here", how: "ended", result: "Finding 1." })
  const failed = async (error: number, text: string) => {
    const runs = session(h, sid).run_ids.length
    fake.script({ error })
    await actor.prompt(text)
    await waitFor(() => session(h, sid).run_ids.length > runs, { what: "the fresh run" })
    await rests(h, actor, sid)
    return errors(h, sid).at(-1)
  }
  expect(await failed(400, `${end("report-1")}\n\nWhy?`)).toEndWith(`). ${LEFT_OUT}`)
  // Even of a thread named as its sender is, and kept by a failure before.
  expect(await failed(400, `${end(CEO)}\n\nWhy?`)).toEndWith(`). ${LEFT_OUT}`)
  expect(await failed(500, `${end("report-1")}\n\nWhy?`)).toEndWith(`). ${KEPT}`)
  expect(await failed(400, "rome")).toEndWith(`). ${LEFT_OUT}`)
  fake.script({ content: "Here." })
  await actor.prompt("and now?")
  await waitFor(() => fake.requests().length === 5, { what: "the reply" })
  expect(read(fake, ["Finding", "Why?", "has ended", "rome", "and now?"])).toEqual([0, 0, 0, 0, 1])
})

test("an SOP thread's result is left out whatever the thread's name, a line break in it too", async () => {
  const fake = await fakeLlm()
  const { h, actor, sid } = await changing(fake)
  const names = ["two\nlines", "r (x), started from here, has ended. Its result:", "cr\rtab\t日本"]
  for (const [n, name] of names.entries()) {
    const runs = session(h, sid).run_ids.length
    fake.script({ error: 400 })
    const text = endText({ name, id: `t${n}`, started: "started from here", how: "ended", result: `Finding ${n}.` })
    await actor.takeFromThread(text, { key: `sop-end:t${n}`, by: { kind: "run", name } })
    await waitFor(() => session(h, sid).run_ids.length > runs, { what: "the fresh run" })
    await rests(h, actor, sid)
    const result = `The result of SOP thread '${name.replace(/\s+/gu, " ")}' was left out`
    expect(errors(h, sid).at(-1)).toContain(`). ${result}: your employee reads`)
  }
  fake.script({ content: "Here." })
  await actor.prompt("and now?")
  await waitFor(() => fake.requests().length === names.length + 1, { what: "the reply" })
  expect(read(fake, ["Finding", "Its result was left out"])).toEqual([0, names.length])
})

test.each(["worker", "office"])("a fresh run whose %s dies before its start is logged loses neither the history nor a kept message", async (dies) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(h)
  fake.script({ content: "Hi." }, { error: 500 }, { content: "Here." })
  await first.prompt("hello")
  await waitFor(() => fake.requests().length === 1, { what: "the first reply" })
  await rests(h, first, sid)
  let actor = first
  const killed = killStarted(h, () => void (dies === "office" && actor.close()), false)
  await first.prompt("rome")
  await waitFor(killed, { what: "the fresh run's log" })
  if (dies === "office") {
    await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
    actor = makeActor(h, sid)
    await actor.restore()
  }
  await waitFor(() => session(h, sid).run_ids.length === 3, { what: "the run after it" })
  await rests(h, actor, sid)
  await actor.prompt("go on")
  await waitFor(() => fake.requests().length === 3, { what: "the reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["hello", "Hi.", "rome", "go on"])).toEqual([1, 1, 1, 1])
  expect(errors(h, sid)).toEqual([expect.stringContaining(KEPT)])
})

test("a message whose connection is another kind of login now is answered by the fresh run, and the note asks for nothing", async () => {
  const fake = await fakeLlm()
  // Its flow fixes its provider, so its run can't move to the new login.
  const h = await makeHarness(fake, { files: { "shared/flows/chat.yaml": MODELLESS_CHAT_FLOW } })
  const { actor, sid } = await startActor(h)
  fake.script({ content: "Hi." }, { api: "responses", content: "Here." })
  await actor.prompt("hello")
  await waitFor(() => fake.requests().length === 1, { what: "the first reply" })
  await rests(h, actor, sid)
  await relogin(h, fake)
  await actor.prompt("rome")
  await waitFor(() => fake.requests().length === 2, { what: "the fresh run's reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["rome"])).toEqual([1])
  expect(await shown(h, sid)).toEqual([[CEO, "hello"], [null, "Hi."], [CEO, "rome"], [null, "Here."]])
  expect(session(h, sid).model_note).toBe(reboundNote(OFFICE))
  expect(reboundNote(OFFICE)).toBe(
    "This chat continues on a fresh run because connection 'office' holds another kind of login now (another " +
      "provider, or another way to sign in).",
  )
})

test.each([
  ["couldn't go on", false, "answer"],
  ["couldn't go on after an Esc", true, "keep"],
])("a fresh run answers the message itself when the old run only %s: %p", async (_, esc, cut) => {
  const o = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const runId = actor.runId!
  const { worker, handlers, deliveries } = workers[0]!
  handlers.result(worker, waitingResult(runId))
  handlers.exited(worker, 0)
  await waitFor(() => !actor.hasWorker, { what: "the run at its turn" })
  const said = actor.prompt("rome")
  await waitFor(() => workers.length === 2, { what: "its worker" })
  const second = workers[1]!
  second.handlers.deliverReply(second.worker, { type: "deliver_reply", id: second.job.deliver[0]!.id, seq: 7 })
  await said
  expect(deliveries).toEqual([])
  if (esc) void actor.interrupt().catch(() => {})
  if (esc) await waitFor(() => second.deliveries.some((d) => d.op === "interrupt"), { what: "the interrupt" })
  second.handlers.exited(second.worker, 1)
  await waitFor(() => workers.length === 3, { what: "the advance" })
  const third = workers[2]!
  third.handlers.result(third.worker, { type: "result", status: "not_resumed", run_id: runId, error_type: "ResumeError" })
  third.handlers.exited(third.worker, 1)
  await waitFor(() => workers.length === 4, { what: "the fresh run" })
  expect(workers[3]!.job).toMatchObject({ kind: "chat", deliver: [], seed: { cut } })
})

test("over the cost cap the notice of a kept message says the next one waits for the raise", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { actor, sid } = await startActor(h)
  fake.script({ error: 500, hold: true }, { content: "Here." })
  await actor.prompt("rome")
  await fake.waitForRequests(1)
  h.store.updateSession(sid, { cost: 6 })
  fake.release()
  await waitFor(() => errors(h, sid).length === 1 && !actor.hasWorker, { what: "the notice" })
  expect(errors(h, sid)[0]).toEndWith(
    '). Your message is kept: send any message, such as "go on", to try again once the cost cap is raised.',
  )
  await actor.prompt("go on")
  await Bun.sleep(300)
  expect(fake.requests()).toHaveLength(1)
  await actor.setCostCap(10_000)
  await waitFor(() => fake.requests().length === 2, { what: "the reply after the raise" })
  await rests(h, actor, sid)
  expect(read(fake, ["rome", "go on"])).toEqual([1, 1])
})

test("over the cost cap a message its run can't go on with waits for the raise, then is answered once", async () => {
  const fake = await fakeLlm()
  const { h, actor, sid, change } = await changing(fake)
  fake.script({ content: "lost", hold: true }, { content: "Here." })
  await actor.prompt("rome")
  await fake.waitForRequests(1)
  h.store.updateSession(sid, { cost: 6 })
  cut(h, sid, change)
  await waitFor(() => status(h, sid) === "waiting" && !actor.hasWorker, { what: "the held chat" })
  await Bun.sleep(300)
  expect(fake.requests()).toHaveLength(1)
  expect(await shown(h, sid)).toEqual([[CEO, "rome"]])
  const again = await reopen(h, actor)
  await again.restore()
  await again.setCostCap(10_000)
  await waitFor(() => fake.requests().length === 2, { what: "the reply after the raise" })
  await rests(h, again, sid)
  expect(read(fake, ["rome"])).toEqual([1])
  expect(await shown(h, sid)).toEqual([[CEO, "rome"], [null, "Here."]])
})

test("a message of a run whose log can't be read is gone, and the notice asks for it again", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { actor, sid } = await startActor(h)
  fake.script({ content: "lost", hold: true }, { content: "Here." })
  await actor.prompt("rome")
  await fake.waitForRequests(1)
  fs.writeFileSync(runLog(h, sid), "")
  process.kill(-h.registry.get(sid)!.pgid, "SIGKILL")
  await waitFor(() => session(h, sid).run_ids.length === 2, { what: "the fresh run" })
  await rests(h, actor, sid)
  expect(fake.requests()).toHaveLength(1)
  expect(errors(h, sid).at(-1)).toBe(
    "The model can't see this chat's earlier messages (its run log is gone or damaged); a fresh run answers without " +
      "them. If a message got no reply, send it again.",
  )
})
