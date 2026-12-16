/** The message of a reply cut off with its run, which a fresh run replaces: kept in the conversation, once, and answered
 *  by itself only when nothing had failed. */
import fs from "node:fs"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { reboundNote, type SessionActor } from "../../../src/features/chat/session_actor.ts"
import { CEO } from "../../server/helpers.ts"
import { OFFICE } from "@opencorp/protocol"
import { waitFor } from "../../helpers.ts"
import {
  type ChatOffice,
  EMPTY,
  errors,
  fakeLlm,
  type HarnessOffice,
  killApplied,
  makeActor,
  makeHarness,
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
const KEPT = 'Your message is kept: send any message, such as "go on", to try again.'
const LEFT_OUT = "What you sent since the last reply was left out so the chat can go on: change it, or send it again."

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

/** Kills the worker of chat `sid`, whose run can't go on from then on. */
function cut(h: HarnessOffice, sid: string, change: () => void): void {
  change()
  process.kill(-h.registry.get(sid)!.pgid, "SIGKILL")
}

test("the message of a reply that fails is kept, once, and read by the next one, which only a person starts", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { provider: "vllm", model: "gpt-4o" } })
  const { actor: first, sid } = await startActor(h)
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
  expect(read(fake, ["rome", PNG, "go on", "and now?"])).toEqual([1, 1, 1, 1])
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
  expect(read(fake, ["One.", "rome", PNG])).toEqual([1, 1, 1])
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
  expect(read(fake, ["rome", "Two."])).toEqual([1, 1])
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

test("a message whose connection is another kind of login now is answered by the fresh run, and the note asks for nothing", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const { actor, sid } = await startActor(h)
  fake.script({ content: "lost", hold: true }, { api: "responses", content: "Here." })
  await actor.prompt("rome")
  await fake.waitForRequests(1)
  await relogin(h, fake)
  process.kill(-h.registry.get(sid)!.pgid, "SIGKILL")
  await waitFor(() => fake.requests().length === 2, { what: "the fresh run's reply" })
  await rests(h, actor, sid)
  expect(read(fake, ["rome"])).toEqual([1])
  expect(await shown(h, sid)).toEqual([[CEO, "rome"], [null, "Here."]])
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
