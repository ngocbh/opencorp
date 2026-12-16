/** The cap tree: a thread started from another thread spends from its starter's root's cap, every live thread of the
 *  tree stops at it, a raise on any of them raises the root's and wakes them all, and only the root's approver or the
 *  employee's manager raises it. */
import fs from "node:fs"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { now, OFFICE, Session } from "@opencorp/protocol"
import type { ScriptedReply } from "../../../src/testing/fake_llm.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { newId, type SessionRecord, type WorkItemRecord } from "../../../src/runtime/store/store.ts"
import { person, REVIEW_SOP, TASK_SOP } from "../../company/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { CEO } from "../../server/helpers.ts"
import {
  ASK_QUESTION,
  card,
  fakeLlm,
  free,
  fromThread,
  type HarnessOffice,
  LAN,
  makeHarness,
  noWorkersLeft,
  PRICES,
  running,
  state,
  status,
  texts,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** minh's SOPs, his manager lan, and tam, who answers for nothing of his. */
const FILES: Record<string, unknown> = {
  ...LAN,
  "people/tam/person.yaml": { handle: "tam", name: "Tam", kind: "human", title: "Writer", manager: CEO },
  "people/minh/summarize.yaml": TASK_SOP,
  "people/minh/review.yaml": REVIEW_SOP,
  // A review under another name, which a review thread may start: a thread never starts an SOP up its own chain.
  "people/minh/triage.yaml": REVIEW_SOP.replace("id: review\nname: review", "id: triage\nname: triage"),
  "people/minh/person.yaml": person("minh", {
    manager: "lan",
    sops: [{ flow: "summarize.yaml" }, { flow: "review.yaml" }, { flow: "triage.yaml" }],
  }),
}

/** A verdict for a review thread's typed inbox. */
const VERDICT = { approve: true, note: "fine" }

/** A reply that costs `usd` at `PRICES` (a dollar an input token). */
function costs(usd: number, content: string): ScriptedReply {
  return { content, usage: { prompt_tokens: usd, completion_tokens: 0 } }
}

/** An office over `FILES` whose model costs a dollar an input token, against the company's $5 default cap. */
function office(fake: Awaited<ReturnType<typeof fakeLlm>>) {
  return makeHarness(fake, { files: FILES, prices: PRICES })
}

/** Starts minh's SOP `sop` with `inputs`: minh's start from session `starter` when given, else `openedBy`'s on the
 *  home screen. */
function start(
  h: HarnessOffice,
  sop: string,
  inputs: Record<string, unknown>,
  { starter = null, openedBy = CEO }: { starter?: string | null; openedBy?: string } = {},
): Promise<SessionRecord> {
  const from = starter === null ? { by: openedBy, handle: "minh", cwd: h.folder } : fromThread(h, starter)
  return h.harness.startSop(sop, inputs, from)
}

/** Waits for session `sid` to be `want`. */
function until(h: HarnessOffice, sid: string, want: string): Promise<unknown> {
  return waitFor(() => status(h, sid) === want, { what: `${sid} to be ${want}` })
}

/** Whether session `sid` is held at its tree's cap, with no worker running. */
function held(h: HarnessOffice, sid: string): boolean {
  const { status: now, capped } = state(h, sid)
  return now === "waiting" && capped && !running(h.registry, sid)
}

/** The "raise the cost cap" work items, oldest first. */
function capItems(h: HarnessOffice): WorkItemRecord[] {
  return h.store
    .listWorkItems()
    .filter((item) => item.title.startsWith("Raise the cost cap"))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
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

/**
 * A chat of minh's, opened by the CEO, the root of a tree: a review thread started from it, and a review thread
 * started from that one; then a summarize thread started from it, which spends $3 and ends. Its end reaches the chat,
 * whose reply to it costs $3: $6 in all, over the $5 cap, though the chat alone is under it. Waits until every live
 * one is held at the cap.
 */
async function treeAtTheCap(h: HarnessOffice) {
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await until(h, chat.id, "idle")
  const review = await start(h, "review", { change: "PR 12" }, { starter: chat.id })
  const nested = await start(h, "triage", { change: "PR 13" }, { starter: review.id })
  await until(h, review.id, "idle")
  await until(h, nested.id, "idle")
  const summary = await start(h, "summarize", { task: "Sum up the week." }, { starter: chat.id })
  await until(h, summary.id, "ended")
  await waitFor(() => [chat, review, nested].every((s) => held(h, s.id)) && capItems(h).length === 1, {
    what: "the tree held at its cap",
  })
  return { chat, summary, review, nested }
}

test("a person's thread and a chat each have their own cap; a thread started from another spends from its root's", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  const own = await start(h, "review", { change: "PR 1" })
  const child = await start(h, "review", { change: "PR 2" }, { starter: chat.id })
  const grandchild = await start(h, "triage", { change: "PR 3" }, { starter: child.id })
  const fromOwn = await start(h, "triage", { change: "PR 4" }, { starter: own.id })
  // A start a person types in the chat is a person's: it has its own cap.
  const runId = h.store.getSession(chat.id)!.run_ids.at(-1)!
  const typed = await h.harness.startSop("triage", { change: "PR 6" }, { session: chat.id, runId, typedBy: CEO })
  const roots = [chat, own, child, grandchild, fromOwn, typed].map((s) => h.store.getSession(s.id)!.cap_session_id)
  expect(roots).toEqual([null, null, chat.id, chat.id, own.id, null])
  const gone = { session: "01JA1H0000000000000000000Z", runId, callId: `${runId}/work/1/9` }
  expect(await refusal(h.harness.startSop("review", { change: "PR 5" }, gone))).toEqual([404, "not_found"])
  for (const s of [chat, own, child, grandchild, fromOwn, typed]) await h.harness.end(s.id)
})

test("a tree's threads share one cap: a child's spend counts, and at it the root and every live thread stop and run nothing", async () => {
  const fake = await fakeLlm()
  fake.script(costs(3, "Summed up."), costs(3, "Hello."))
  const h = await office(fake)
  const { chat, summary, review, nested } = await treeAtTheCap(h)
  // Each keeps its own cost: the chat alone is under its $5 cap.
  expect([chat, summary, review, nested].map((s) => h.store.getSession(s.id)!.cost)).toEqual([3, 3, 0, 0])
  // Each waits on minh's manager, who has the root's one item to raise it.
  for (const s of [chat, review, nested]) expect(state(h, s.id)).toEqual({ status: "waiting", waiting_on: ["lan"], capped: true })
  const [item] = capItems(h)
  expect([item!.status, item!.assignee, item!.summary?.startsWith(`Session ${chat.id} `)]).toEqual(["open", "lan", true])
  // What comes now is only delivered: no run call may reach the model.
  const before = h.jobs.length
  await h.harness.prompt(chat.id, "more")
  await h.harness.sendValue(review.id, "verdicts", VERDICT, { by: CEO })
  await waitFor(() => h.jobs.length >= before + 2 && [chat, review].every((s) => held(h, s.id)), {
    what: "the deliveries",
  })
  expect(h.jobs.slice(before).map((job) => [job.session_id, job.advance])).toEqual([
    [chat.id, false],
    [review.id, false],
  ])
  expect(fake.requests()).toHaveLength(2)
  for (const s of [chat, review, nested]) await h.harness.end(s.id)
})

test("with no cap set anywhere, a tree that spends past $5 never stops for cost", async () => {
  const fake = await fakeLlm()
  fake.script(costs(3, "Summed up."), costs(3, "Hello."))
  const h = await makeHarness(fake, { files: FILES, prices: PRICES, defaults: { cost_cap_usd: null } })
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await until(h, chat.id, "idle")
  const summary = await start(h, "summarize", { task: "Sum up the week." }, { starter: chat.id })
  await until(h, summary.id, "ended")
  await waitFor(() => h.store.getSession(chat.id)!.cost === 3 && status(h, chat.id) === "idle", {
    what: "the chat's reply to the thread's end",
  })
  expect([h.store.capTreeCost(chat.id), state(h, chat.id).capped, capItems(h)]).toEqual([6, false, []])
  await h.harness.end(chat.id)
})

test("a tree whose model no price list prices never reaches its cap, and each of its sessions is unpriced", async () => {
  const fake = await fakeLlm()
  fake.script(costs(10_000_000, "Summed up."), costs(10_000_000, "Hello."))
  const h = await makeHarness(fake, { files: FILES })
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await until(h, chat.id, "idle")
  const summary = await start(h, "summarize", { task: "Sum up the week." }, { starter: chat.id })
  await until(h, summary.id, "ended")
  await waitFor(() => h.store.listUsage(chat.id).length === 1 && status(h, chat.id) === "idle", {
    what: "the chat's reply to the thread's end",
  })
  for (const s of [chat, summary]) {
    expect(h.store.getSession(s.id)).toMatchObject({ cost: 0, unpriced: "all", capped: false })
  }
  expect(capItems(h)).toEqual([])
  await h.harness.end(chat.id)
})

test("a raise on any thread sets the root's cap, closes its item and wakes every held thread of the tree", async () => {
  const fake = await fakeLlm()
  fake.script(costs(3, "Summed up."), costs(3, "Hello."), free("After the raise."))
  const h = await office(fake)
  const { chat, review, nested } = await treeAtTheCap(h)
  await h.harness.prompt(chat.id, "more")
  await h.harness.sendValue(review.id, "verdicts", VERDICT, { by: CEO })
  await waitFor(() => [chat, review].every((s) => held(h, s.id)), { what: "the deliveries" })
  // Too low for the tree's $6, though above the grandchild's own $0.
  expect(await refusal(h.harness.setCostCap(nested.id, 6, { by: "lan" }))).toEqual([422, "cap_too_low"])
  const before = h.jobs.length
  const raised = await h.harness.setCostCap(nested.id, 20, { by: "lan" })
  expect(raised.id).toBe(nested.id)
  expect([chat, review, nested].map((s) => h.store.getSession(s.id)!.cost_cap_usd)).toEqual([20, null, null])
  expect(capItems(h).map((item) => item.status)).toEqual(["done"])
  // The chat answers what waited, the review takes its verdict and waits for a message, and the grandchild rests.
  await waitFor(
    () =>
      [chat, review, nested].every((s) => status(h, s.id) === "idle" && !running(h.registry, s.id)) &&
      fake.requests().length === 3,
    { what: "every thread awake" },
  )
  for (const s of [chat, review, nested]) expect(state(h, s.id)).toEqual({ status: "idle", waiting_on: [], capped: false })
  const woken = h.jobs.slice(before).filter((job) => job.advance)
  expect(new Set(woken.map((job) => job.session_id))).toEqual(new Set([chat.id, review.id]))
  expect(JSON.stringify(fake.requests()[2]!.messages)).toContain("more")
  for (const s of [chat, review, nested]) await h.harness.end(s.id)
})

test("at the tree's cap a chat switched to another connection and its threads each keep what is sent in their own run", async () => {
  const fake = await fakeLlm()
  fake.script(costs(3, "Summed up."), costs(3, "Hello."), free("After the raise."))
  const h = await makeHarness(fake, { files: FILES, prices: PRICES, connections: { second: "stub-2" } })
  const { chat, review, nested } = await treeAtTheCap(h)
  await h.harness.setModel(chat.id, "second", "stub-5")
  await h.harness.prompt(chat.id, "rome")
  await h.harness.sendValue(review.id, "verdicts", VERDICT, { by: CEO })
  await waitFor(() => [chat, review].every((s) => held(h, s.id)), { what: "the deliveries" })
  expect((await h.harness.messages(chat.id)).filter((m) => m.unread)).toMatchObject([{ parts: [{ text: "rome" }] }])
  await h.reopen()
  await h.harness.restore()
  const jobs = h.jobs.length
  await h.harness.setCostCap(chat.id, 20, { by: "lan" })
  const rests = () => [chat, review, nested].every((s) => status(h, s.id) === "idle" && !running(h.registry, s.id))
  await waitFor(() => rests() && fake.requests().length === 3, { what: "every thread awake" })
  expect(JSON.stringify(fake.requests()[2]!.messages).split("rome")).toHaveLength(2)
  // Each goes on in its run, the chat's next turn on the connection it was switched to; the review's takes its verdict.
  expect([chat, review, nested].map((s) => h.store.getSession(s.id)!.run_ids.length)).toEqual([1, 1, 1])
  expect(h.store.getRun(h.store.getSession(chat.id)!.run_ids[0]!)).toMatchObject({ connection: "second", model: "stub-5" })
  expect(h.jobs.slice(jobs).some((job) => job.session_id === review.id && job.advance)).toBe(true)
  for (const s of [chat, review, nested]) await h.harness.end(s.id)
})

test("only the root's approver or the employee's manager raises a cap, a chat's too; a thread's own opener doesn't", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  // Its person tam, but spending from the CEO's chat: tam answers for no cap. (A start from a thread takes the
  // thread's person, so the store is written here to make one.)
  const child = await start(h, "review", { change: "PR 2" }, { starter: chat.id })
  h.store.updateSession(child.id, { opened_by: "tam" })
  for (const sid of [chat.id, child.id]) {
    expect(await refusal(h.harness.setCostCap(sid, 9, { by: "tam" }))).toEqual([403, "forbidden"])
  }
  expect(h.store.getSession(chat.id)!.cost_cap_usd).toBeNull()
  expect((await h.harness.setCostCap(child.id, 9, { by: CEO })).id).toBe(child.id)
  expect((await h.harness.setCostCap(chat.id, 10, { by: "lan" })).cost_cap_usd).toBe(10)
  // A thread a person started is its own root: its opener raises it, and the manager does. tam, not up minh's chain,
  // starts none, so the store is written here to make one his.
  const own = await start(h, "review", { change: "PR 3" }, { openedBy: "lan" })
  h.store.updateSession(own.id, { opened_by: "tam" })
  expect(own.cap_session_id).toBeNull()
  expect((await h.harness.setCostCap(own.id, 7, { by: "tam" })).cost_cap_usd).toBe(7)
  expect((await h.harness.setCostCap(own.id, 8, { by: "lan" })).cost_cap_usd).toBe(8)
  expect(await refusal(h.harness.setCostCap(own.id, 9, { by: CEO }))).toEqual([403, "forbidden"])
  // A chat nobody opened answers to the CEO.
  const unopened = await h.harness.startSession("minh", h.folder)
  expect(await refusal(h.harness.setCostCap(unopened.id, 9, { by: "tam" }))).toEqual([403, "forbidden"])
  expect((await h.harness.setCostCap(unopened.id, 9, { by: CEO })).cost_cap_usd).toBe(9)
  for (const s of [chat, child, own, unopened]) await h.harness.end(s.id)
})

test("the tree's cap item stays while any thread of it lives, the root ended or not, and is cancelled with the last", async () => {
  const fake = await fakeLlm()
  fake.script(costs(3, "Summed up."), costs(3, "Hello."))
  const h = await office(fake)
  const { chat, review, nested } = await treeAtTheCap(h)
  const statuses = () => capItems(h).map((item) => item.status)
  for (const s of [chat, review]) {
    await h.harness.end(s.id)
    await until(h, s.id, "ended")
    expect(statuses()).toEqual(["open"])
  }
  await h.harness.end(nested.id)
  await until(h, nested.id, "ended")
  expect(statuses()).toEqual(["cancelled"])
})

test("a raise on a root that ended goes through a thread it left running, and wakes each one", async () => {
  const fake = await fakeLlm()
  fake.script(costs(3, "Summed up."), costs(3, "Hello."))
  const h = await office(fake)
  const { chat, review, nested } = await treeAtTheCap(h)
  await h.harness.end(chat.id)
  await until(h, chat.id, "ended")
  expect(await refusal(h.harness.setCostCap(chat.id, 20, { by: "tam" }))).toEqual([403, "forbidden"])
  expect((await h.harness.setCostCap(chat.id, 20, { by: CEO })).status).toBe("ended")
  expect([h.store.getSession(chat.id)!.cost_cap_usd, capItems(h).map((item) => item.status)]).toEqual([20, ["done"]])
  await waitFor(() => [review, nested].every((s) => status(h, s.id) === "idle"), { what: "the threads awake" })
  for (const s of [review, nested]) expect(state(h, s.id)).toEqual({ status: "idle", waiting_on: [], capped: false })
  for (const s of [review, nested]) await h.harness.end(s.id)
})

test("a start at the cap waits on the manager, queued with no run, and runs after a raise", async () => {
  const fake = await fakeLlm()
  fake.script(costs(6, "Hello."), free("Summed up."))
  const h = await office(fake)
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await until(h, chat.id, "idle")
  await h.harness.prompt(chat.id, "hi")
  await waitFor(() => held(h, chat.id), { what: "the chat held at its cap" })
  const before = h.jobs.length
  const child = await start(h, "summarize", { task: "Sum up the week." }, { starter: chat.id })
  // Starting it would spend past the cap: it isn't admitted, and waits with the tree.
  expect(h.store.getSession(child.id)!).toMatchObject({ run_ids: [], status: "waiting", waiting_on: ["lan"], capped: true })
  expect(h.jobs.length).toBe(before)
  expect(capItems(h).map((item) => item.status)).toEqual(["open"])
  await h.harness.setCostCap(child.id, 20, { by: "lan" })
  await until(h, child.id, "ended")
  expect(h.store.getSession(child.id)!.run_ids).toHaveLength(1)
  expect(JSON.stringify(fake.requests()[1])).toContain("Sum up the week.")
  await h.harness.end(chat.id)
})

test("a chat whose cap was raised on its thread goes on at the next office start, stopped while the thread woke", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: FILES, connections: { second: "gpt-4o" } })
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await until(h, chat.id, "idle")
  fake.script(ASK_QUESTION, { match: "rome", content: "Here." }, { match: "PR 7", content: "Reviewed." })
  await h.harness.prompt(chat.id, "hi")
  await card(h, chat.id, "ask_question")
  h.store.updateSession(chat.id, { cost: 6 })
  await h.harness.setModel(chat.id, "second", "gpt-4o")
  // A review waits for its verdicts: its end, which would wake the chat, never comes.
  const child = await start(h, "review", { change: "PR 7" }, { starter: chat.id })
  // The run takes the answer at the cap, with no model call.
  expect(await h.harness.prompt(chat.id, "rome")).toBe("answer")
  await waitFor(() => held(h, chat.id), { what: "the hold at the cap" })
  const hold = h.hold()
  const raise = h.harness.setCostCap(child.id, 10_000, { by: "lan" }).catch(() => {})
  await hold.entered
  const stopped = h.reopen()
  hold.release()
  await Promise.all([stopped, raise])
  await h.harness.restore()
  await waitFor(() => texts(h, chat.id).includes("Here."), { what: "the chat's reply" })
})

test("a raise on a root that ended goes through the first live thread with an actor, past one starting that has none", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const chat = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await until(h, chat.id, "idle")
  // Stored before the review, so it is the tree's first thread: starting, as an office that stopped left it.
  const t = now()
  const left = h.store.createSopThread(
    Session.parse({
      id: newId(),
      person: "minh",
      harness: "yian",
      office: "test",
      cwd: fs.realpathSync(h.folder),
      repo_commit: await h.office.git.head(),
      status: "starting",
      kind: "sop",
      sop: { name: "summarize", inputs: { task: "Sum up." } },
      cap_session_id: chat.id,
      opened_by: CEO,
      connection: OFFICE,
      created_at: t,
      updated_at: t,
    }),
  )
  const review = await start(h, "review", { change: "PR 12" }, { starter: chat.id })
  await until(h, review.id, "idle")
  await h.harness.end(chat.id)
  await until(h, chat.id, "ended")
  expect(h.store.capTree(chat.id).map((s) => s.id)).toEqual([chat.id, left.id, review.id])
  expect((await h.harness.setCostCap(chat.id, 20, { by: CEO })).cost_cap_usd).toBe(20)
  await h.harness.end(review.id)
})
