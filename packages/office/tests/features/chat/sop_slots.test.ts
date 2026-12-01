/** The slots an employee's SOP threads run in: at most the company's limit of one employee's threads have a run call
 *  in flight, woken threads go before starts, each oldest first, and a restart's threads ask in turn before any is
 *  granted. */
import fs from "node:fs"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { now, OFFICE, Session } from "@opencorp/protocol"
import { type SlotAsk, SopSlots, takesSlot } from "../../../src/features/chat/sop_slots.ts"
import { COULDNT_START } from "../../../src/runtime/runs/outcomes.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { newId, type SessionRecord } from "../../../src/runtime/store/store.ts"
import { person, REVIEW_SOP, TASK_SOP } from "../../company/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { fakeLlm, type HarnessOffice, makeHarness, noWorkersLeft, running, state, status } from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** Slots, the grants each thread got in order, and a thread's ask (under a limit of 2 unless given). */
function fresh(): {
  slots: SopSlots
  granted: string[]
  ask: (id: string, person: string, kind: SlotAsk, limit?: number) => boolean
} {
  const s = new SopSlots()
  const granted: string[] = []
  return {
    slots: s,
    granted,
    ask: (id, person, kind, limit = 2) => s.take(id, person, kind, limit, () => granted.push(id)),
  }
}

test("only an SOP thread takes a slot; chats and side chats never do", () => {
  expect((["sop", "main", "side", "profile_manager", "instrument"] as const).map(takesSlot)).toEqual([
    true,
    false,
    false,
    false,
    false,
  ])
})

test("an employee's threads take slots up to the limit; past it they wait, and another employee's are not held", () => {
  const { slots, granted, ask } = fresh()
  expect([ask("a", "minh", "start"), ask("b", "minh", "start"), ask("c", "minh", "start")]).toEqual([true, true, false])
  expect([slots.holds("a"), slots.holds("c"), slots.waits("c"), slots.held("minh")]).toEqual([true, false, true, 2])
  // Asking again while it holds one, or while it waits, takes nothing more.
  expect([ask("a", "minh", "wake"), ask("c", "minh", "start")]).toEqual([true, false])
  expect(ask("k", "kai", "start")).toBe(true)
  expect(granted).toEqual([])
  slots.release("a")
  expect(granted).toEqual(["c"])
  expect([slots.holds("c"), slots.waits("c"), slots.held("minh")]).toEqual([true, false, 2])
})

test("a freed slot goes to woken threads first, then starts, each oldest first", () => {
  const { slots, granted, ask } = fresh()
  ask("a", "minh", "wake")
  ask("b", "minh", "wake")
  for (const [id, kind] of [["s1", "start"], ["w1", "wake"], ["s2", "start"], ["w2", "wake"]] as const) {
    expect(ask(id, "minh", kind)).toBe(false)
  }
  for (const id of ["a", "b", "w1", "w2", "s1"]) slots.release(id)
  expect(granted).toEqual(["w1", "w2", "s1", "s2"])
})

test("a new thread never takes a free slot ahead of one that waits before it", () => {
  const { slots, granted, ask } = fresh()
  ask("a", "minh", "wake")
  ask("b", "minh", "wake")
  expect(ask("s1", "minh", "start")).toBe(false)
  // A limit raised meanwhile frees a slot, but s1 waits ahead of the next start; a wake goes before both.
  expect(slots.wouldTake("s2", "minh", "start", 3)).toBe(false)
  expect(slots.wouldTake("w", "minh", "wake", 3)).toBe(true)
  expect(ask("w", "minh", "wake", 3)).toBe(true)
  expect(granted).toEqual([])
})

test("release withdraws a thread's wait, and a slot granted to one that can't use it goes on when it frees it", () => {
  const { slots, granted, ask } = fresh()
  ask("a", "minh", "wake")
  ask("b", "minh", "wake")
  ask("c", "minh", "start")
  ask("d", "minh", "start")
  slots.release("c")
  expect(slots.waits("c")).toBe(false)
  slots.release("a")
  expect(granted).toEqual(["d"])
  // d can't use it (its tree is at its cap): it frees it, for the next.
  ask("e", "minh", "start")
  slots.release("d")
  expect(granted).toEqual(["d", "e"])
  slots.release("nobody")
})

test("paused, no slot is granted: each thread asks in turn, and resume grants them in order", () => {
  const { slots, granted, ask } = fresh()
  slots.pause()
  const asks = [ask("queued", "minh", "start"), ask("woken", "minh", "wake"), ask("running", "minh", "resume")]
  expect(asks).toEqual([false, false, false])
  expect(slots.wouldTake("x", "minh", "resume", 2)).toBe(false)
  slots.resume()
  // A run that ran when the office stopped first, then a woken thread, then a start.
  expect(granted).toEqual(["running", "woken"])
  slots.release("running")
  expect(granted).toEqual(["running", "woken", "queued"])
})

// The slots in the office: an SOP thread's run calls that may advance its run take one first.

/** An SOP whose agent plans its task, while it takes the messages that come, such as a thread's end it started. */
const PARENT_SOP = `id: parent
name: parent
input:
  task: !str
  messages: !Inbox(Message)
nodes:
  plan:
    kind: agent
    input:
      task: \${input.task}
    output: !str
    system_prompt: "Plan."
    prompt: "\${task}"
  heard:
    kind: call
    call: take
    input:
      from: \${input.messages}
      take: all
output: \${[plan.output, heard.output.events]}
`

/** minh's SOPs, and kai's summarize. */
const FILES: Record<string, unknown> = {
  "people/minh/summarize.yaml": TASK_SOP,
  "people/minh/review.yaml": REVIEW_SOP,
  "people/minh/parent.yaml": PARENT_SOP,
  "people/minh/person.yaml": person("minh", {
    sops: [{ flow: "summarize.yaml" }, { flow: "review.yaml" }, { flow: "parent.yaml" }],
  }),
  "people/kai/summarize.yaml": TASK_SOP,
  "people/kai/person.yaml": person("minh", { handle: "kai", name: "Kai", sops: [{ flow: "summarize.yaml" }] }),
}

/** A verdict for a review thread's typed inbox. */
const VERDICT = { approve: true, note: "fine" }

/** An office over `FILES` where `limit` of an employee's SOP threads run at once (the company's default when null). */
function office(fake: Awaited<ReturnType<typeof fakeLlm>>, limit: number | null = 2) {
  return makeHarness(fake, { files: FILES, ...(limit === null ? {} : { defaults: { max_sop_threads: limit } }) })
}

/** Starts `handle`'s SOP `sop` with `inputs`, opened by the CEO, from session `starter` when given. */
function start(
  h: HarnessOffice,
  sop: string,
  inputs: Record<string, unknown>,
  { handle = "minh", starter = null }: { handle?: string; starter?: string | null } = {},
): Promise<SessionRecord> {
  return h.harness.startSop(handle, sop, inputs, { cwd: h.folder, openedBy: CEO, starter })
}

/** Starts a summarize thread whose run's spawn is held, so it holds its slot; resolves once the spawn is held, with
 *  its release and the start, which settles once released. */
async function heldStart(h: HarnessOffice, task: string) {
  const hold = h.hold()
  const started = start(h, "summarize", { task })
  await hold.entered
  return { release: hold.release, started }
}

/** Waits for session `sid` to be `want`. */
function until(h: HarnessOffice, sid: string, want: string): Promise<unknown> {
  return waitFor(() => status(h, sid) === want, { what: `${sid} to be ${want}` })
}

/** Waits until session `sid` is `want` with no run call in flight. */
function rested(h: HarnessOffice, sid: string, want = "idle"): Promise<unknown> {
  return waitFor(() => status(h, sid) === want && !running(h.registry, sid), { what: `${sid} to rest ${want}` })
}

/** The status and code of the `HarnessError` `call` rejects with. */
async function refusal(call: Promise<unknown>): Promise<[number, string]> {
  try {
    await call
  } catch (error) {
    if (error instanceof HarnessError) return [error.status, error.code]
    throw error
  }
  throw new Error("expected a refusal")
}

/** The jobs after the first `from`, as which session ran each, its kind and whether it advanced; a held spawn's job is
 *  recorded as it is held. */
function jobsSince(h: HarnessOffice, from: number): [string, string, boolean][] {
  return h.jobs.slice(from).map((job) => [job.session_id, job.kind, job.advance])
}

test("at the default limit an employee's ninth start is queued; another employee's thread and their chat are not held", async () => {
  const fake = await fakeLlm()
  fake.script(...Array.from({ length: 10 }, (_, i) => ({ content: `Done ${i}.` })))
  const h = await office(fake, null)
  const held = []
  for (let i = 1; i <= 8; i++) held.push(await heldStart(h, `task ${i}`))
  const ninth = await start(h, "summarize", { task: "task 9" })
  expect([ninth.status, ninth.run_ids]).toEqual(["queued", []])
  expect(state(h, ninth.id)).toEqual({ status: "queued", waiting_on: [], capped: false })
  const kais = await start(h, "summarize", { task: "kai's" }, { handle: "kai" })
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await until(h, kais.id, "ended")
  await until(h, chat.id, "idle")
  // One thread's run ends, and its slot goes to the ninth.
  held[0]!.release()
  const first = await held[0]!.started
  await until(h, first.id, "ended")
  await until(h, ninth.id, "ended")
  for (const { release, started } of held.slice(1)) {
    release()
    await until(h, (await started).id, "ended")
  }
})

test("past the limit a start is queued: it takes no message, Stop ends it with no run, and the next is admitted once a slot frees", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Two." })
  const h = await office(fake)
  const one = await heldStart(h, "one")
  const two = await heldStart(h, "two")
  const review = await start(h, "review", { change: "PR 12" })
  const summary = await start(h, "summarize", { task: "three" })
  for (const s of [review, summary]) expect(state(h, s.id)).toEqual({ status: "queued", waiting_on: [], capped: false })
  expect(await refusal(h.harness.prompt(review.id, "hi"))).toEqual([409, "queued"])
  expect(await refusal(h.harness.sendValue(review.id, "verdicts", VERDICT, { by: CEO }))).toEqual([409, "queued"])
  await h.harness.end(summary.id)
  expect([status(h, summary.id), h.store.getSession(summary.id)!.run_ids]).toEqual(["ended", []])
  const before = h.jobs.length
  one.release()
  await until(h, (await one.started).id, "ended")
  // The review is admitted, starts and rests at its inboxes: its slot is free again.
  await rested(h, review.id)
  expect(jobsSince(h, before)).toEqual([[review.id, "chat", true]])
  two.release()
  await until(h, (await two.started).id, "ended")
  await h.harness.end(review.id)
})

test("a wake past the limit is only delivered and queued, and goes before a queued start once a slot frees", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Approved." }, { content: "Three." }, { content: "Two." })
  const h = await office(fake)
  const review = await start(h, "review", { change: "PR 12" })
  await rested(h, review.id)
  const one = await heldStart(h, "one")
  const two = await heldStart(h, "two")
  const queued = await start(h, "summarize", { task: "three" })
  const before = h.jobs.length
  // The verdict reaches the run's log, but the run doesn't advance: the thread is queued.
  expect(await h.harness.sendValue(review.id, "verdicts", VERDICT, { by: CEO })).toBe("queued")
  await rested(h, review.id, "queued")
  expect(jobsSince(h, before)).toEqual([[review.id, "advance", false]])
  expect(await h.harness.prompt(review.id, "Ship it.", { by: CEO })).toBe("queued")
  await rested(h, review.id, "queued")
  // A slot frees: the woken review goes first, and the start once the review rests again.
  one.release()
  await until(h, (await one.started).id, "ended")
  await until(h, review.id, "ended")
  await until(h, queued.id, "ended")
  const order = jobsSince(h, before).filter(([, , advanced]) => advanced)
  expect(order).toEqual([
    [review.id, "advance", true],
    [queued.id, "chat", true],
  ])
  expect(JSON.stringify(fake.requests()[1])).toContain("Ship it.")
  two.release()
  await until(h, (await two.started).id, "ended")
})

test("a parent waiting on a queued child holds no slot: the child runs once the parent rests, and the parent then finishes", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "A plan.", hold: true }, { content: "Summed up." }, { content: "Done." })
  const h = await office(fake, 1)
  const parent = await start(h, "parent", { task: "Ship the release." })
  await fake.waitForRequests(1)
  const child = await start(h, "summarize", { task: "Sum up the week." }, { starter: parent.id })
  expect(state(h, child.id)).toEqual({ status: "queued", waiting_on: [], capped: false })
  fake.release()
  // The parent's plan is done and it waits for its messages: at rest, it frees its slot for the child.
  await rested(h, parent.id)
  await until(h, child.id, "ended")
  // The child's end reaches the parent, which finishes.
  expect(await h.harness.prompt(parent.id, "summarize r1 ended: Summed up.", { by: CEO })).toBe("turn")
  await until(h, parent.id, "ended")
})

test("a start stored queued when the office stopped is admitted in turn at restore", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Summed up." })
  const h = await office(fake)
  const t = now()
  const thread = h.store.createSopThread(
    Session.parse({
      id: newId(),
      person: "minh",
      harness: "yian",
      office: "test",
      cwd: fs.realpathSync(h.folder),
      repo_commit: await h.office.git.head(),
      status: "queued",
      kind: "sop",
      sop: { name: "summarize", inputs: { task: "Sum up." } },
      opened_by: CEO,
      connection: OFFICE,
      created_at: t,
      updated_at: t,
    }),
  )
  await h.reopen()
  await h.harness.restore()
  await until(h, thread.id, "ended")
  expect(h.store.getSession(thread.id)!.run_ids).toHaveLength(1)
})

test("restore drains in order: a run that ran when the office stopped, then a woken thread, then a start whose run never started, queued again", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Lost.", hold: true }, { content: "Busy done." }, { content: "Approved." }, { content: "Again." })
  const h = await office(fake, 1)
  // As the office leaves an admitted start that dies before its run starts: starting, its run stored, no log.
  const t = now()
  const never = h.store.createSopThread(
    Session.parse({
      id: newId(),
      person: "minh",
      harness: "yian",
      office: "test",
      cwd: fs.realpathSync(h.folder),
      repo_commit: await h.office.git.head(),
      status: "starting",
      kind: "sop",
      sop: { name: "summarize", inputs: { task: "Sum up again." } },
      opened_by: CEO,
      connection: OFFICE,
      created_at: t,
      updated_at: t,
    }),
  )
  const old = newId()
  h.store.transaction(() => {
    h.store.addSessionRun(never.id, old)
    h.store.addRun({
      runId: old, sessionId: never.id, driver: CEO, flow: "sop", flowPath: "people/minh/summarize.yaml",
      connection: null, model: null, configSha256: null, replacesRunId: null, createdAt: t,
    })
  })
  const woken = await start(h, "review", { change: "PR 12" })
  await rested(h, woken.id)
  const busy = await start(h, "summarize", { task: "Sum up." })
  await fake.waitForRequests(1)
  expect(await h.harness.sendValue(woken.id, "verdicts", VERDICT, { by: CEO })).toBe("queued")
  await rested(h, woken.id, "queued")
  // The office stops while the busy thread's model call runs.
  await h.reopen()
  fake.release()
  const before = h.jobs.length
  const hold = h.hold()
  const restored = h.harness.restore()
  await hold.entered
  // The busy thread's advance is the first run call; the others wait their turn.
  expect(jobsSince(h, before)).toEqual([[busy.id, "advance", true]])
  await restored
  expect([status(h, woken.id), status(h, never.id)]).toEqual(["queued", "queued"])
  expect(h.store.getRun(old)!.endReason).toBe(COULDNT_START)
  hold.release()
  await until(h, busy.id, "ended")
  await rested(h, woken.id)
  await until(h, never.id, "ended")
  expect(jobsSince(h, before)).toEqual([
    [busy.id, "advance", true],
    [woken.id, "advance", true],
    [never.id, "chat", true],
  ])
  const runs = h.store.getSession(never.id)!.run_ids
  expect(runs).toEqual([old, runs[1]!])
  await h.harness.end(woken.id)
})
