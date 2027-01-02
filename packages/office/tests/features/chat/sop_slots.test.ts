/** The slots an employee's SOP threads run in: at most the company's limit at HEAD of one employee's threads have a
 *  run call in flight, woken threads go before starts, each oldest first, and a restart's threads ask in turn before
 *  any is granted. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { parse as parseYaml, stringify } from "yaml"
import { now, OFFICE, Session } from "@opencorp/protocol"
import { type SlotAsk, SopSlots, takesSlot } from "../../../src/features/chat/sop_slots.ts"
import { inspectRun } from "@ngocbh/yian/run"
import { COULDNT_START, STOPPED } from "../../../src/runtime/runs/outcomes.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { newId, type SessionRecord } from "../../../src/runtime/store/store.ts"
import { writePrivate } from "../../../src/util/private_files.ts"
import { git, person, REVIEW_SOP, TASK_SOP } from "../../company/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { CEO } from "../../server/helpers.ts"
import {
  beforeNextJob,
  capGate,
  fakeLlm,
  fromThread,
  makeActor,
  runLog,
  free,
  type HarnessOffice,
  makeHarness,
  noWorkersLeft,
  PRICES,
  PRICEY,
  resave,
  running,
  state,
  status,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** Slots under a limit of `limit`, the grants each thread got in order, and a thread's ask. */
function fresh(limit = 2): {
  slots: SopSlots
  granted: string[]
  ask: (id: string, person: string, kind: SlotAsk) => boolean
} {
  const s = new SopSlots({ limit })
  const granted: string[] = []
  return { slots: s, granted, ask: (id, person, kind) => s.take(id, person, kind, () => granted.push(id)) }
}

test("only an SOP thread or an ask thread takes a slot; chats and side chats never do", () => {
  expect((["sop", "ask", "main", "side", "profile_manager", "instrument"] as const).map(takesSlot)).toEqual([
    true,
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

test("one limit holds every thread of an employee, whichever commit it started at: a lower one holds the next grants until enough slots free, a higher one grants the waiters at once", () => {
  const { slots, granted, ask } = fresh(3)
  for (const id of ["a", "b", "c"]) expect(ask(id, "minh", "start")).toBe(true)
  expect([ask("s", "minh", "start"), ask("w", "minh", "wake")]).toEqual([false, false])
  // Lowered, running threads keep their slots, and a freed one goes to no one while as many still run.
  slots.setLimit(2)
  slots.release("a")
  expect([granted, slots.held("minh"), slots.wouldTake("x", "minh", "wake")]).toEqual([[], 2, false])
  slots.release("b")
  expect(granted).toEqual(["w"])
  // Raised, the threads that wait get the slots now free, in order.
  slots.setLimit(4)
  expect(granted).toEqual(["w", "s"])
  expect(slots.held("minh")).toBe(3)
  expect([slots.limit, ask("t", "minh", "start"), ask("u", "minh", "start")]).toEqual([4, true, false])
})

test("refresh reads the limit again, as setLimit sets it; with nothing to read the limit stays", async () => {
  let at = 1
  const granted: string[] = []
  const slots = new SopSlots({ limit: 1, read: async () => at })
  expect(slots.take("a", "minh", "wake", () => granted.push("a"))).toBe(true)
  expect(slots.take("b", "minh", "start", () => granted.push("b"))).toBe(false)
  at = 2
  await slots.refresh()
  expect([slots.limit, granted]).toEqual([2, ["b"]])
  const fixed = new SopSlots({ limit: 3 })
  await fixed.refresh()
  expect(fixed.limit).toBe(3)
  expect(new SopSlots().limit).toBe(8)
})

test("a read that can't say keeps the last limit, and one begun before a newer read never overwrites it", async () => {
  const reads: PromiseWithResolvers<number | null>[] = []
  const slots = new SopSlots({ limit: 2, read: () => reads[reads.push(Promise.withResolvers<number | null>()) - 1]!.promise })
  // HEAD's company.yaml doesn't parse: the limit stays the last one read.
  const unread = slots.refresh()
  reads[0]!.resolve(null)
  await unread
  expect(slots.limit).toBe(2)
  // A slow read of an older HEAD lands after a newer one: the newer stands.
  const older = slots.refresh()
  const newer = slots.refresh()
  reads[2]!.resolve(5)
  await newer
  reads[1]!.resolve(3)
  await older
  expect(slots.limit).toBe(5)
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
  expect(slots.wouldTake("x", "minh", "resume")).toBe(false)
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

/** An SOP whose agent works on its task with the toolbox, which a cost cap test's gate holds until the cap stops it. */
const TOOLED_SOP = `id: tooled
name: tooled
input:
  task: !str
nodes:
  work:
    kind: agent
    tools: [toolbox]
    input:
      task: \${input.task}
    output: !str
    system_prompt: "Work."
    prompt: "\${task}"
output: \${work.output}
`

/** minh's SOPs, and kai's summarize. */
const FILES: Record<string, unknown> = {
  "people/minh/summarize.yaml": TASK_SOP,
  "people/minh/review.yaml": REVIEW_SOP,
  "people/minh/parent.yaml": PARENT_SOP,
  "people/minh/tooled.yaml": TOOLED_SOP,
  "people/minh/person.yaml": person("minh", {
    sops: [{ flow: "summarize.yaml" }, { flow: "review.yaml" }, { flow: "parent.yaml" }, { flow: "tooled.yaml" }],
  }),
  // One SOP name names one flow across the company: kai lists minh's.
  "people/kai/person.yaml": person("minh", { handle: "kai", name: "Kai", sops: [{ flow: "../minh/summarize.yaml" }] }),
}

/** A verdict for a review thread's typed inbox. */
const VERDICT = { approve: true, note: "fine" }

/** An office over `FILES` where `limit` of an employee's SOP threads run at once (the company's default when null). */
function office(fake: Awaited<ReturnType<typeof fakeLlm>>, limit: number | null = 2) {
  return makeHarness(fake, { files: FILES, ...(limit === null ? {} : { defaults: { max_sop_threads: limit } }) })
}

/** Starts `handle`'s SOP `sop` with `inputs`: the employee's start from session `starter` when given, else the CEO's
 *  on the home screen. */
function start(
  h: HarnessOffice,
  sop: string,
  inputs: Record<string, unknown>,
  { handle = "minh", starter = null }: { handle?: string; starter?: string | null } = {},
): Promise<SessionRecord> {
  const from = starter === null ? { by: CEO, handle, cwd: h.folder } : fromThread(h, starter)
  return h.harness.startSop(sop, inputs, from)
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

/** A thread of minh's SOP `sop` with `inputs`, stored as an office that stopped leaves it: `queued`, or, with
 *  `admitted`, `starting` with its run stored and no log (its worker never started the run); returns it and the run. */
async function leftAt(
  h: HarnessOffice,
  sop: string,
  inputs: Record<string, unknown>,
  { admitted }: { admitted: boolean },
): Promise<{ thread: SessionRecord; runId: string | null }> {
  const t = now()
  const thread = h.store.createSopThread(
    Session.parse({
      id: newId(),
      person: "minh",
      harness: "yian",
      office: "test",
      cwd: fs.realpathSync(h.folder),
      repo_commit: await h.office.git.head(),
      status: admitted ? "starting" : "queued",
      kind: "sop",
      sop: { name: sop, inputs },
      opened_by: CEO,
      connection: OFFICE,
      created_at: t,
      updated_at: t,
    }),
  )
  if (!admitted) return { thread, runId: null }
  const runId = newId()
  h.store.transaction(() => {
    h.store.addSessionRun(thread.id, runId)
    h.store.addRun({
      runId, sessionId: thread.id, driver: CEO, flow: "sop", flowPath: `people/minh/${sop}.yaml`,
      connection: null, model: null, configSha256: null, replacesRunId: null, createdAt: t,
    })
  })
  return { thread, runId }
}

/** Commits `max_sop_threads: limit` to the company, and tells the office HEAD moved, as its watcher does. */
async function limitAtHead(h: HarnessOffice, limit: number): Promise<void> {
  const root = h.office.git.root
  const file = path.join(root, "company.yaml")
  const data = parseYaml(fs.readFileSync(file, "utf8")) as { defaults: Record<string, unknown> }
  data.defaults.max_sop_threads = limit
  fs.writeFileSync(file, stringify(data))
  git(root, "commit", "-qam", `at most ${limit} SOP threads each`)
  const sha = await h.office.git.head()
  h.store.emit("company.updated", sha, { sha })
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

test("Esc on a woken SOP waiting for a slot stops its reply when the slot frees", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Should not run." })
  const h = await office(fake, 1)
  const { id } = await start(h, "review", { change: "PR 12" })
  await rested(h, id)
  const one = await heldStart(h, "one")
  await h.harness.sendValue(id, "verdicts", VERDICT, { by: CEO })
  await rested(h, id, "queued")
  await h.harness.prompt(id, "Ship it.", { by: CEO })
  await rested(h, id, "queued")
  await h.harness.interrupt(id, { by: CEO })
  one.release()
  await until(h, (await one.started).id, "ended")
  await until(h, id, "ended")
  expect(fake.requests()).toHaveLength(1)
  expect(h.store.getSession(id)!.interrupted_by).toBe(CEO)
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
  // The child's end reaches the parent's messages, which it takes, and it finishes.
  await until(h, parent.id, "ended")
  expect(h.store.getSession(child.id)!.result_delivered_at).not.toBeNull()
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

test("restore drains in order: a run the office's stop cut off, then the runs that go on, oldest first, then a start whose run never started, queued again", async () => {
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
  // The busy thread held its slot as the office went: it has it back first; the others wait their turn.
  expect(jobsSince(h, before)).toEqual([[busy.id, "advance", true]])
  await restored
  expect([status(h, woken.id), status(h, never.id)]).toEqual(["queued", "queued"])
  expect(h.store.getRun(old)!.endReason).toBe(COULDNT_START)
  hold.release()
  await rested(h, woken.id)
  await until(h, busy.id, "ended")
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

test("the limit is the company's at HEAD: lowered, running threads keep their slots and the next grants wait; raised, the queued threads run", async () => {
  const fake = await fakeLlm()
  fake.script(...Array.from({ length: 4 }, (_, i) => ({ content: `Done ${i}.` })))
  const h = await office(fake)
  const one = await heldStart(h, "one")
  const two = await heldStart(h, "two")
  const third = await start(h, "summarize", { task: "three" })
  await limitAtHead(h, 1)
  // A start reads the limit at HEAD before it asks for a slot.
  const fourth = await start(h, "summarize", { task: "four" })
  expect([third, fourth].map((s) => status(h, s.id))).toEqual(["queued", "queued"])
  one.release()
  await until(h, (await one.started).id, "ended")
  // One thread still runs, as many as the lowered limit lets run: the freed slot goes to no one.
  expect([third, fourth].map((s) => status(h, s.id))).toEqual(["queued", "queued"])
  expect(h.store.getSession(third.id)!.run_ids).toEqual([])
  await limitAtHead(h, 3)
  await until(h, third.id, "ended")
  await until(h, fourth.id, "ended")
  two.release()
  await until(h, (await two.started).id, "ended")
})

test("a run the cap stopped, raised before a restart, waits for its slot as woken threads do, oldest first, after a run the office's stop cut off", async () => {
  const fake = await fakeLlm()
  const gate = capGate()
  fake.script(PRICEY, { content: "Held.", hold: true }, free("Worked."), free("Summed up."))
  const h = await makeHarness(fake, {
    files: FILES,
    defaults: { max_sop_threads: 1 },
    prices: PRICES,
    groups: gate.groups,
  })
  const woken = await start(h, "review", { change: "PR 12" })
  await rested(h, woken.id)
  gate.watch(h)
  const capped = await start(h, "tooled", { task: "Tidy up." })
  await waitFor(() => state(h, capped.id).capped && !running(h.registry, capped.id), { what: "the stop at the cap" })
  expect(gate.stops()).toBe(1)
  const busy = await start(h, "summarize", { task: "Sum up." })
  await fake.waitForRequests(2)
  expect(await h.harness.sendValue(woken.id, "verdicts", VERDICT, { by: CEO })).toBe("queued")
  await rested(h, woken.id, "queued")
  await h.harness.setCostCap(capped.id, 20, { by: CEO })
  await rested(h, capped.id, "queued")
  await h.reopen()
  fake.release()
  const before = h.jobs.length
  await h.harness.restore()
  await until(h, busy.id, "ended")
  await until(h, capped.id, "ended")
  await rested(h, woken.id)
  expect(jobsSince(h, before).filter(([, , advanced]) => advanced)).toEqual([
    [busy.id, "advance", true],
    [woken.id, "advance", true],
    [capped.id, "advance", true],
  ])
  await h.harness.end(woken.id)
})

test("at restore the starts keep oldest first, those queued again because their runs never started among them", async () => {
  const fake = await fakeLlm()
  fake.script(...Array.from({ length: 4 }, (_, i) => ({ content: `Done ${i}.` })))
  const h = await office(fake, 1)
  const left = []
  for (const [task, admitted] of [["one", true], ["two", false], ["three", true], ["four", false]] as const) {
    left.push((await leftAt(h, "summarize", { task }, { admitted })).thread)
  }
  await h.reopen()
  const before = h.jobs.length
  await h.harness.restore()
  for (const thread of left) await until(h, thread.id, "ended")
  expect(jobsSince(h, before)).toEqual(left.map((thread) => [thread.id, "chat", true]))
})

// What a thread does with a slot: it frees it at the cap, passes one it can't use on, and gives up its wait at Stop.

test("a running thread the cap stops frees its slot, and a queued thread runs in it", async () => {
  const fake = await fakeLlm()
  const gate = capGate()
  fake.script({ ...PRICEY, hold: true }, free("Summed up."))
  const h = await makeHarness(fake, { files: FILES, defaults: { max_sop_threads: 1 }, prices: PRICES, groups: gate.groups })
  gate.watch(h)
  const capped = await start(h, "tooled", { task: "Tidy up." })
  await fake.waitForRequests(1)
  const queued = await start(h, "summarize", { task: "Sum up." })
  expect(state(h, queued.id)).toEqual({ status: "queued", waiting_on: [], capped: false })
  fake.release()
  await until(h, queued.id, "ended")
  expect(gate.stops()).toBe(1)
  expect(state(h, capped.id)).toEqual({ status: "waiting", waiting_on: ["ngocbh"], capped: true })
  expect(running(h.registry, capped.id)).toBe(false)
  await h.harness.end(capped.id)
})

test("a thread that pauses as it runs frees its slot, and takes one again once its login is back", async () => {
  const fake = await fakeLlm()
  fake.script(free("Summed up."), free("Approved."))
  const h = await makeHarness(fake, { files: FILES, defaults: { max_sop_threads: 1 }, connections: { second: "stub-2" } })
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO, connection: "second" })
  await rested(h, chat.id)
  const { path: file } = h.office.connections.store
  const bytes = fs.readFileSync(file)
  const paused = await start(h, "review", { change: "PR 12" }, { starter: chat.id })
  await rested(h, paused.id)
  await h.harness.sendValue(paused.id, "verdicts", VERDICT, { by: CEO })
  await rested(h, paused.id)
  // Past the office's checks: the thread's agent finds its connection gone.
  beforeNextJob(h, () => h.office.connections.store.remove("second"))
  await h.harness.prompt(paused.id, "Ship it.", { by: CEO })
  await rested(h, paused.id, "waiting")
  const other = await start(h, "summarize", { task: "Sum up." })
  await until(h, other.id, "ended")
  expect(state(h, paused.id)).toEqual({ status: "waiting", waiting_on: [CEO], capped: false })
  await writePrivate(file, bytes)
  await until(h, paused.id, "ended")
  expect(h.store.getSession(paused.id)!).toMatchObject({ run_ids: [expect.any(String)], model_note: null })
})

test("a paused thread granted a slot passes it on to the next thread that waits", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Held." }, { content: "Summed up." })
  const h = await office(fake, 1)
  const paused = await start(h, "review", { change: "PR 12" })
  await rested(h, paused.id)
  const held = await heldStart(h, "held")
  expect(await h.harness.sendValue(paused.id, "verdicts", VERDICT, { by: CEO })).toBe("queued")
  await rested(h, paused.id, "queued")
  // Its run's connection is another login now: it is paused, and still waits for a slot.
  await resave(h, fake)
  // Each actor checks it on its queue: the held start's waits for its spawn.
  const checked = h.harness.connectionsChanged()
  await rested(h, paused.id, "waiting")
  const queued = await start(h, "summarize", { task: "Sum up." })
  expect(status(h, queued.id)).toBe("queued")
  const before = h.jobs.length
  held.release()
  await checked
  await until(h, (await held.started).id, "ended")
  // The paused thread's turn came first; it passed the slot on, and nothing of its run went on.
  await until(h, queued.id, "ended")
  expect(jobsSince(h, before).filter(([sid]) => sid === paused.id)).toEqual([])
  expect(state(h, paused.id)).toEqual({ status: "waiting", waiting_on: [CEO], capped: false })
  await h.harness.end(paused.id)
})

test("Stop on a thread queued for a wake, while its job that only delivers runs, ends it and withdraws its wait: the freed slot goes straight to the next", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Held." }, { content: "Summed up." })
  const h = await office(fake, 1)
  // The actors' own slots, each grant recorded: a slot taken at once is no grant.
  const slots = new SopSlots({ limit: 1 })
  const granted: string[] = []
  const take = slots.take.bind(slots)
  slots.take = (id, person, ask, grant) =>
    take(id, person, ask, () => {
      granted.push(id)
      grant()
    })
  const thread = async (sop: string, inputs: Record<string, unknown>) => {
    const { thread } = await leftAt(h, sop, inputs, { admitted: false })
    return { id: thread.id, actor: makeActor(h, thread.id, { spec: (session) => h.harness.spec(session), slots }) }
  }
  const stopped = await thread("review", { change: "PR 12" })
  await stopped.actor.start()
  await rested(h, stopped.id)
  const held = await thread("summarize", { task: "held" })
  const holding = h.hold()
  const heldStart = held.actor.start()
  await holding.entered
  const queued = await thread("summarize", { task: "Sum up." })
  await queued.actor.start()
  expect(status(h, queued.id)).toBe("queued")
  const before = h.jobs.length
  const delivering = h.hold()
  const sent = stopped.actor.sendValue("verdicts", VERDICT, { by: CEO })
  await delivering.entered
  expect(jobsSince(h, before)).toEqual([[stopped.id, "advance", false]])
  const ended = stopped.actor.end()
  delivering.release()
  await ended
  await sent.catch(() => {})
  expect(status(h, stopped.id)).toBe("ended")
  await waitFor(() => inspectRun(runLog(h, stopped.id)).status === "cancelled", { what: "the run's cancel" })
  expect(h.store.getRun(h.store.getSession(stopped.id)!.run_ids[0]!)!.endReason).toBe(STOPPED)
  holding.release()
  await heldStart
  await until(h, held.id, "ended")
  await until(h, queued.id, "ended")
  // The stopped thread waited ahead of the start, as a wake: only its withdrawn wait lets the slot go straight on.
  expect(granted).toEqual([queued.id])
})

test("a company.yaml at HEAD that doesn't parse keeps the last limit read, not the default", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Two." })
  const h = await office(fake)
  await limitAtHead(h, 1)
  const one = await heldStart(h, "one")
  // A limit of 0 isn't one: company.yaml at HEAD no longer parses.
  await limitAtHead(h, 0)
  const two = await start(h, "summarize", { task: "two" })
  expect(status(h, two.id)).toBe("queued")
  one.release()
  await until(h, (await one.started).id, "ended")
  await until(h, two.id, "ended")
})

test("at restore a run the office's stop let go at work gets its slot back first, ahead of an older woken thread", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Lost.", hold: true }, { content: "Summed up." })
  const h = await office(fake, 1)
  const woken = await start(h, "review", { change: "PR 12" })
  await rested(h, woken.id)
  const crashed = await start(h, "summarize", { task: "Sum up." })
  await fake.waitForRequests(1)
  expect(await h.harness.sendValue(woken.id, "verdicts", VERDICT, { by: CEO })).toBe("queued")
  await rested(h, woken.id, "queued")
  await h.reopen()
  fake.release()
  // Let go, not stopped: its log reads as a crash's.
  const log = runLog(h, crashed.id)
  expect(fs.readFileSync(log, "utf8")).not.toContain('"kind":"run_stopped"')
  expect(inspectRun(log).status).toBe("crashed")
  const before = h.jobs.length
  await h.harness.restore()
  await until(h, crashed.id, "ended")
  await rested(h, woken.id)
  expect(jobsSince(h, before).filter(([, , advanced]) => advanced)).toEqual([
    [crashed.id, "advance", true],
    [woken.id, "advance", true],
  ])
  await h.harness.end(woken.id)
})
