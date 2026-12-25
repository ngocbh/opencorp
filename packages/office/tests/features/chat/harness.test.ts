/** The chat harness: a start, its run spec, what a start refuses, how it hands Codex sessions to the Codex sessions,
 *  its stop, the cost cap and provider changes (Python's `tests/chat/test_harness.py`). */
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import type { Scheduler } from "@ngocbh/yian/platform"
import { iterRunRecords, staticPathOf } from "@ngocbh/yian/run"
import { type LiveEvent, type Message, OFFICE, type RunUpdated, WorkItem, now } from "@opencorp/protocol"
import * as moves from "../../../src/features/chat/moves.ts"
import type { Delivery } from "../../../src/runtime/worker/job.ts"
import { INTERRUPTED_CALL, SessionActor } from "../../../src/features/chat/session_actor.ts"
import { pageOf, Transcript } from "../../../src/features/chat/transcript.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { Image } from "../../../src/runtime/sessions/attachments.ts"
import { MAIN_CHAT } from "../../../src/company/chat_flow.ts"
import { PING } from "../../../src/runtime/bus.ts"
import { CARD_CLOSED, COULDNT_START, ENDED_OVER_CAP, WORKER_STOPPED } from "../../../src/runtime/runs/outcomes.ts"
import { LIVE, type SessionRecord, type WorkItemRecord, newId } from "../../../src/runtime/store/store.ts"
import { type FakeLLM, LLM_CONFIG } from "../../../src/testing/fake_llm.ts"
import type { Frame } from "../../../src/runtime/worker/channel.ts"
import { type OfficeTool, SIGN_IN_UNUSABLE } from "../../../src/runtime/worker/rpc.ts"
import type { Worker } from "../../../src/runtime/worker/spawn.ts"
import { EXIT_ORPHANED } from "../../../src/runtime/worker/main.ts"
import { person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { CODEX_PERSON, allGone } from "../codex/helpers.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { question, session } from "../../runtime/store/helpers.ts"
import {
  ASK_MANAGER,
  ASK_QUESTION,
  ASKED,
  CHAT_FLOW,
  COMPACT_HISTORY,
  EMPTY,
  LAN,
  PRICES,
  PRICEY,
  TAKE,
  actorsOf,
  callFinished,
  capGate,
  card,
  errors,
  fakeLlm,
  fakeLogin,
  free,
  interrupts,
  livingWorkers,
  makeHarness,
  noWorkersLeft,
  replyRunning,
  resave,
  runLog,
  running,
  scriptedWorker,
  state,
  status,
  texts,
  waitingResult,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(async () => {
  await allGone()
  await noWorkersLeft()
})

const MINH = {
  name: "Minh",
  handle: "minh",
  title: "Engineer",
  company: "test-corp",
  reports_to: "You report to Hong Ngoc Bui (@ngocbh).",
}
const TALKING_TO_CEO = "You're talking with Hong Ngoc Bui (@ngocbh), the CEO and your manager."

type Harness = Awaited<ReturnType<typeof makeHarness>>

/** What `promise` rejects with; fails the test if it resolves. */
async function rejection(promise: Promise<unknown>): Promise<HarnessError> {
  return promise.then(
    () => {
      throw new Error("expected a rejection")
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(HarnessError)
      return error as HarnessError
    },
  )
}

/** Starts minh's chat in `h.folder` (`options` as `startSession`'s) and waits for its first turn; returns it as
 *  stored. */
async function start(h: Harness, options: Parameters<Harness["harness"]["startSession"]>[2] = {}) {
  const s = await h.harness.startSession("minh", h.folder, options)
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  return h.store.getSession(s.id)!
}

/** A stored idle main chat of minh's in `h.folder` at the company's head, with `over`. */
async function stored(h: Harness, over: Partial<SessionRecord> = {}): Promise<SessionRecord> {
  return h.store.createSession(session({ cwd: h.folder, repo_commit: await h.office.git.head(), ...over }))
}

/** Whether `a` and `b` are equal as JSON. */
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** The messages of the `n`th model request (from 1), as JSON text. */
async function asked(fake: FakeLLM, n: number): Promise<string> {
  return JSON.stringify((await fake.waitForRequests(n))[n - 1]!.messages)
}

/** A model call of the fake toolbox's echo tool. */
const ECHO = { name: "toolbox_fake__echo", arguments: { text: "x" } }

/** The author of each user message of session `sid`, by its text. */
async function authors(h: Harness, sid: string): Promise<Record<string, string | null>> {
  const by: Record<string, string | null> = {}
  for (const message of await h.harness.messages(sid)) {
    if (message.role !== "user") continue
    for (const part of message.parts) if (part.type === "text") by[part.text] = message.author ?? null
  }
  return by
}

/** Waits until session `sid`'s worker runs no job: between turns it is parked, or gone. */
async function asleep(h: Harness, sid: string): Promise<void> {
  await waitFor(() => !running(h.registry, sid), { what: "the run call to end" })
}

/** Records the status of each session `h`'s hooks see end. */
function endings(h: Harness): string[] {
  const ended: string[] = []
  h.hooks.sessionEnded.push((s: SessionRecord) => void ended.push(s.status))
  return ended
}

test("a session records who opened it and its work item is theirs", async () => {
  const h = await makeHarness(await fakeLlm(), { files: LAN })
  const opened = await start(h, { openedBy: "lan" })
  expect([opened.opened_by, h.store.getWorkItem(opened.work_item_id!)!.requester]).toEqual(["lan", "lan"])
  const unsaid = await start(h)
  expect([unsaid.opened_by, h.store.getWorkItem(unsaid.work_item_id!)!.requester]).toEqual([null, "ngocbh"])
})

test("a turn replies and end finishes the session", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello from Minh." })
  const h = await makeHarness(fake)
  const s = await start(h)
  expect([s.kind, s.harness, s.run_ids.length]).toEqual(["main", "yian", 1])

  expect(await h.harness.prompt(s.id, "hi")).toBe("turn")
  await waitFor(() => same(texts(h, s.id), ["Hello from Minh."]) && status(h, s.id) === "idle", {
    what: "the reply",
  })
  expect(texts(h, s.id, "user")).toEqual(["hi"])

  // The work item's status when each session status is stored.
  const seen: [string | undefined, string | undefined][] = []
  const update = h.store.updateSession.bind(h.store)
  spyOn(h.store, "updateSession").mockImplementation((id, changes) => {
    seen.push([changes.status, h.store.getWorkItem(s.work_item_id!)?.status])
    return update(id, changes)
  })
  await h.harness.end(s.id)
  await waitFor(() => status(h, s.id) === "ended", { what: "the end" })
  expect(seen).toContainEqual(["ended", "done"])
  expect(seen).not.toContainEqual(["ended", "in_progress"])
  const late = await rejection(h.harness.prompt(s.id, "late"))
  expect(late.code).toBe("not_live")
})

test("a parked chat's run page shows its turns' tokens", async () => {
  const fake = await fakeLlm()
  fake.script(
    { content: "One.", usage: { prompt_tokens: 100, completion_tokens: 10 } },
    { content: "Two.", usage: { prompt_tokens: 200, completion_tokens: 20 } },
  )
  const h = await makeHarness(fake)
  const s = await start(h)
  const runId = s.run_ids[0]!
  for (const [text, reply] of [["one", "One."], ["two", "Two."]] as const) {
    expect(await h.harness.prompt(s.id, text)).toBe("turn")
    await waitFor(() => texts(h, s.id).includes(reply) && status(h, s.id) === "idle", { what: `the reply ${reply}` })
  }
  // Parked between turns: no worker exit brings the index up to date.
  await asleep(h, s.id)
  expect(h.registry.get(s.id)).toBeDefined()
  let usage: unknown
  await waitFor(
    async () => {
      usage = (await h.office.runs.detail(runId)).usage
      return same(usage, { input_tokens: 300, output_tokens: 30, usd: h.store.runUsageUsd(runId) })
    },
    { what: "the tokens of both turns", timeout: 10_000 },
  )
})

test("messages of a session gone while its logs are read is 404", async () => {
  const h = await makeHarness(await fakeLlm())
  const s = await start(h)
  let release!: () => void
  const refresh = spyOn(h.transcript, "refresh").mockImplementation(
    () => new Promise<void>((resolve) => (release = resolve)),
  )
  const read = h.harness.messages(s.id)
  const getSession = h.store.getSession.bind(h.store)
  const gone = spyOn(h.store, "getSession").mockImplementation((id) => (id === s.id ? undefined : getSession(id)))
  try {
    release()
    const error = await rejection(read)
    expect([error.status, error.code]).toEqual([404, "not_found"])
  } finally {
    gone.mockRestore()
    refresh.mockRestore()
  }
})

test("a main run gets the persons identity and who they talk with", async () => {
  const h = await makeHarness(await fakeLlm())
  const spec = await h.harness.spec(await stored(h))
  expect(spec.inputs).toEqual({ person: MINH, talking_to: TALKING_TO_CEO, max_turns: 500 })
})

test("a main run is told who opened it", async () => {
  const h = await makeHarness(await fakeLlm(), { files: LAN })
  const spec = await h.harness.spec(await stored(h, { opened_by: "lan" }))
  expect(spec.inputs.talking_to).toBe("You're talking with Lan (@lan), your peer.")
})

test("the reply speaks as the person", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "I'm Minh." })
  const h = await makeHarness(fake)
  const s = await start(h)
  await h.harness.prompt(s.id, "Who are you?")
  const [first] = (await fake.waitForRequests(1))[0]!.messages as { role: string; content: string }[]
  expect(first!.role).toBe("system")
  expect(first!.content).toStartWith(
    `You are Minh (@minh), Engineer at test-corp. You report to Hong Ngoc Bui (@ngocbh). ${TALKING_TO_CEO}\n`,
  )
  await waitFor(() => same(texts(h, s.id), ["I'm Minh."]), { what: "the reply" })
})

test("a steer reaches the running reply", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Working", tool_calls: [ECHO], hold: 30 }, { content: "Done." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  expect(await h.harness.steer(id, "Also mention Rome.")).toBe("steer")
  fake.release()
  expect(await asked(fake, 2)).toContain("Also mention Rome.")
  await waitFor(() => status(h, id) === "idle" && same(texts(h, id).slice(-1), ["Done."]), { what: "the reply" })
  expect(texts(h, id, "user")).toEqual(["hi", "Also mention Rome."])
  // Read once the worker has exited, so the messages are the log's alone: a live worker's view adds its calls in
  // flight, and yian names the first call after a steer one step too early, so its text would show twice.
  await asleep(h, id)
  // The steer comes after the text streamed before the model read it, and before the text after.
  const shown = (await h.harness.messages(id))
    .map((m) => [m.role, m.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))])
  expect(shown).toEqual([
    ["user", ["hi"]],
    ["assistant", ["Working"]],
    ["user", ["Also mention Rome."]],
    ["assistant", ["Done."]],
  ])
})

// The worker's view names the call after a steer by its own step (ngocbh/yian#1171), so the fetched messages show
// its text once while the worker runs.
test("a steered replys text shows once while its worker runs", async () => {
  const fake = await fakeLlm()
  // The third call holds the worker after the steered call's step is written.
  fake.script(
    { content: "Working", tool_calls: [ECHO], hold: 30 },
    { content: "Done.", tool_calls: [ECHO] },
    { content: "", hold: 30 },
  )
  onTestFinished(() => fake.release())
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  expect(await h.harness.steer(id, "Also mention Rome.")).toBe("steer")
  fake.release()
  await fake.waitForRequests(3)
  const results = async () =>
    (await h.harness.messages(id)).flatMap((m) => m.parts.filter((p) => p.type === "tool" && p.state === "completed"))
  await waitFor(async () => (await results()).length === 2, { what: "the second tool result" })
  expect(h.registry.get(id)).toBeDefined()
  const shown = (await h.harness.messages(id))
    .map((m) => [m.role, m.parts.flatMap((p) => (p.type === "text" && p.text !== "" ? [p.text] : []))])
  expect(shown).toEqual([
    ["user", ["hi"]],
    ["assistant", ["Working"]],
    ["user", ["Also mention Rome."]],
    ["assistant", ["Done."]],
  ])
})

test("a steer the reply never reads is the next turn", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Done.", hold: 30 }, { content: "Second." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  expect(await h.harness.steer(id, "one more thing")).toBe("steer")
  fake.release()
  expect(await asked(fake, 2)).toContain("one more thing")
  await waitFor(() => same(texts(h, id), ["Done.", "Second."]), { what: "the second reply" })
  // Written once, when accepted.
  expect(texts(h, id, "user")).toEqual(["hi", "one more thing"])
})

test("esc answers the models question and keeps the run", async () => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "company_ask_question", arguments: { question: "Which?" } }] }, { content: "Next." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "first-turn-text")
  const q = await card(h, id, "ask_question")
  await h.harness.interrupt(id)
  expect(h.store.getQuestion(q.id)!.answer_kind).toBe("interrupted")
  await waitFor(() => status(h, id) === "idle", { what: "the next turn" })
  await h.harness.prompt(id, "again")
  await waitFor(() => same(texts(h, id).slice(-1), ["Next."]), { what: "the next reply" })
  expect(h.store.getSession(id)!.run_ids).toHaveLength(1)
  // The interrupted reply made no more model calls.
  expect(fake.requests()).toHaveLength(2)
  // The run's memory kept the interrupted turn.
  expect(await asked(fake, 2)).toContain("first-turn-text")
})

test("esc right after sending stops that reply before it calls the model and the next prompt is answered", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Answering both." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await asleep(h, id)
  // Not awaited: the Esc is queued behind the send, so it reaches the run before the reply starts.
  const sent = h.harness.prompt(id, "first-turn-text")
  await h.harness.interrupt(id)
  expect(await sent).toBe("turn")
  await waitFor(() => status(h, id) === "idle", { what: "the stopped reply" })
  await asleep(h, id)
  expect(fake.requests()).toEqual([])
  expect(texts(h, id)).toEqual(["[interrupted]"])
  expect(texts(h, id, "user")).toEqual(["first-turn-text"])
  expect(await h.harness.prompt(id, "again")).toBe("turn")
  await waitFor(() => same(texts(h, id), ["[interrupted]", "Answering both."]) && status(h, id) === "idle", {
    what: "the next reply",
  })
  expect(fake.requests()).toHaveLength(1)
  expect(texts(h, id, "user")).toEqual(["first-turn-text", "again"])
  // The run's memory kept the stopped turn's message.
  expect(await asked(fake, 1)).toContain("first-turn-text")
})

test("max turns ends the session", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { defaults: { max_turns: 2 } })
  fake.script({ content: "one" }, { content: "two" })
  const { id } = await start(h)
  await h.harness.prompt(id, "a")
  await waitFor(() => same(texts(h, id), ["one"]) && status(h, id) === "idle", { what: "turn one" })
  await h.harness.prompt(id, "b")
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
})

test("end while busy interrupts then exits", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Working", tool_calls: [ECHO], hold: 30 }, { content: "never" })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  await h.harness.end(id)
  expect(status(h, id)).toBe("ending")
  const more = await rejection(h.harness.prompt(id, "more"))
  expect([more.status, more.code]).toEqual([409, "ending"])
  fake.release()
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  expect(fake.requests()).toHaveLength(1)
})

test("only a chat's people press Esc on it or end it, /exit too, and who did is kept", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello.", hold: true })
  const h = await makeHarness(fake, {
    files: { ...LAN, "people/bo/person.yaml": { handle: "bo", name: "Bo", kind: "human", title: "R", manager: CEO } },
  })
  const s = await start(h, { openedBy: "lan" })
  // bo is neither its opener nor the CEO: refused, and nothing is kept.
  for (const act of [
    () => h.harness.interrupt(s.id, { by: "bo" }),
    () => h.harness.end(s.id, { by: "bo" }),
    () => h.harness.prompt(s.id, "/exit", { by: "bo" }),
  ]) {
    const refused = await rejection(act())
    expect([refused.status, refused.code, refused.message]).toEqual([
      403,
      "not_your_chat",
      expect.stringMatching(/^only @lan or @ngocbh may (press Esc on|end) this chat$/),
    ])
  }
  expect(h.store.getSession(s.id)).toMatchObject({ status: "idle", ended_by: null, interrupted_by: null })
  // An Esc with nothing to stop stops nothing, and keeps nobody.
  await h.harness.interrupt(s.id, { by: CEO })
  expect(h.store.getSession(s.id)).toMatchObject({ interrupted_by: null, interrupted_at: null })
  // The CEO, the employee's approver, presses Esc on a reply at work; lan, its opener, ends it by typing /exit.
  await h.harness.prompt(s.id, "hi", { by: "lan" })
  await fake.waitForRequests(1)
  await h.harness.interrupt(s.id, { by: CEO })
  expect(h.store.getSession(s.id)).toMatchObject({ interrupted_by: CEO, interrupted_at: expect.any(String) })
  await waitFor(() => status(h, s.id) === "idle", { what: "the stopped reply" })
  expect(await h.harness.prompt(s.id, "/exit", { by: "lan" })).toBe("turn")
  await waitFor(() => status(h, s.id) === "ended", { what: "the end" })
  expect(h.store.getSession(s.id)!.ended_by).toBe("lan")
  // End, by the CEO, of a chat lan opened.
  const other = await start(h, { openedBy: "lan" })
  await h.harness.end(other.id, { by: CEO })
  await waitFor(() => status(h, other.id) === "ended", { what: "the other end" })
  expect(h.store.getSession(other.id)!.ended_by).toBe(CEO)
  // The office's own End keeps nobody.
  const office = await start(h, { openedBy: "lan" })
  await h.harness.end(office.id)
  await waitFor(() => status(h, office.id) === "ended", { what: "the office's end" })
  expect(h.store.getSession(office.id)!.ended_by).toBeNull()
})

test("an End of a chat already ending keeps who began its end: nobody, when the office did", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Working", tool_calls: [ECHO], hold: 30 }, { content: "never" })
  const h = await makeHarness(fake, { files: LAN })
  const s = await start(h, { openedBy: "lan" })
  await h.harness.prompt(s.id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  // The office ends it; the reply is held, so it stays ending.
  await h.harness.end(s.id)
  expect(status(h, s.id)).toBe("ending")
  // A person's End then changes nothing, and isn't kept as who ended it.
  await h.harness.end(s.id, { by: "lan" })
  expect(h.store.getSession(s.id)!.ended_by).toBeNull()
  fake.release()
  await waitFor(() => status(h, s.id) === "ended", { what: "the end" })
  expect(h.store.getSession(s.id)!.ended_by).toBeNull()
  // A person who began it is kept, and a second End by someone else doesn't replace them.
  fake.script({ content: "Working", tool_calls: [ECHO], hold: 30 }, { content: "never" })
  const other = await start(h, { openedBy: "lan" })
  await h.harness.prompt(other.id, "hi")
  await fake.waitForRequests(2)
  await replyRunning(h, 2)
  await h.harness.end(other.id, { by: "lan" })
  await h.harness.end(other.id, { by: CEO })
  expect(h.store.getSession(other.id)!.ended_by).toBe("lan")
  fake.release()
  await waitFor(() => status(h, other.id) === "ended", { what: "the other end" })
})

test("a send that fails leaves the next message the turn", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await asleep(h, id)
  h.failNextSpawn()
  const failed = await rejection(h.harness.prompt(id, "hi"))
  expect([failed.status, failed.code]).toEqual([503, "cant_wake"])
  expect(await h.harness.prompt(id, "are you there")).toBe("turn")
  await waitFor(() => same(texts(h, id).slice(-1), ["Hello."]), { what: "the reply" })
  expect(await asked(fake, 1)).toContain("are you there")
  expect(texts(h, id, "user")).toEqual(["are you there"])
})

/** What keeps a typed answer from a worker over the cap: each is in force until the function it returns is called. */
const NO_TAKER = {
  "can't start": (h: Harness) => {
    const { registry } = h
    const [spawn, next] = [registry.spawn, registry.next]
    registry.next = () => Promise.resolve(false)
    registry.spawn = () => Promise.reject(new Error("no worker"))
    return () => Object.assign(registry, { spawn, next })
  },
  "dies twice": (h: Harness) => {
    const { registry, store } = h
    const [spawn, next, record] = [registry.spawn, registry.next, store.recordWorker]
    // Each a new one, stopped before it reads its job and killed once it was sent.
    registry.next = () => Promise.resolve(false)
    store.recordWorker = (key, worker) => {
      process.kill(-worker.pgid, "SIGSTOP")
      return record.call(store, key, worker)
    }
    registry.spawn = async (...args) => {
      const worker = await spawn.apply(registry, args)
      process.kill(-worker.pgid, "SIGKILL")
      return worker
    }
    return () => {
      Object.assign(registry, { spawn, next })
      store.recordWorker = record
    }
  },
}

/** A chat whose run asked its owner "Which?" and waits on it; its next reply is "Done.". */
async function asking(fake: FakeLLM) {
  const ask = { name: "company_ask_question", arguments: { question: "Which?" } }
  fake.script({ tool_calls: [ask] }, { content: "Done." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "pick one")
  const q = await card(h, id, "ask_question")
  await waitFor(() => status(h, id) === "waiting" && !running(h.registry, id), { what: "the question" })
  return { h, id, q }
}

test.each([["can't start", false], ["can't start", true], ["dies twice", false], ["dies twice", true]] as const)(
  "an answer typed over the cap that no worker takes now is kept, waits, and reaches the run once [its worker %s, restart %p]",
  async (how, restart) => {
    const fake = await fakeLlm()
    const { h, id, q } = await asking(fake)
    h.store.updateSession(id, { cost: 6 })
    const revive = NO_TAKER[how](h)
    expect(await h.harness.prompt(id, "the blue one", { by: CEO })).toBe("queued")
    revive()
    expect(h.store.getQuestion(q.id)!.status).toBe("answered")
    if (restart) {
      await h.reopen()
      await h.harness.restore()
    }
    await h.harness.setCostCap(id, 20, { by: CEO })
    await waitFor(() => same(texts(h, id).slice(-1), ["Done."]) && status(h, id) === "idle", { what: "the reply" })
    expect([fake.requests().length, await times(fake, 2, "the blue one")]).toEqual([2, 1])
    expect(texts(h, id, "user")).toEqual(["pick one"])
  },
)

test("an answer typed while its worker can't start is kept, and the next message's run call takes it once", async () => {
  const fake = await fakeLlm()
  const { h, id, q } = await asking(fake)
  h.failNextSpawn()
  expect(await h.harness.prompt(id, "the blue one", { by: CEO })).toBe("queued")
  expect(h.store.getQuestion(q.id)!.status).toBe("answered")
  await h.harness.prompt(id, "and quickly", { by: CEO })
  await waitFor(() => same(texts(h, id).slice(-1), ["Done."]) && status(h, id) === "idle", { what: "the reply" })
  expect(fake.requests()).toHaveLength(2)
  expect([await times(fake, 2, "the blue one"), await times(fake, 2, "and quickly")]).toEqual([1, 1])
})

test("a message with no sender is authored by the ceo of the pinned company", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await waitFor(() => same(texts(h, id).slice(-1), ["Hello."]), { what: "the reply" })
  expect(await authors(h, id)).toEqual({ hi: "ngocbh" })
})

test("a message is authored by the sessions opener", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello." })
  const h = await makeHarness(fake, { files: LAN })
  const { id } = await start(h, { openedBy: "lan" })
  await h.harness.prompt(id, "hi")
  await waitFor(() => same(texts(h, id).slice(-1), ["Hello."]), { what: "the reply" })
  expect(await authors(h, id)).toEqual({ hi: "lan" })
})

test("an answer off a live run is credited to the opener else the ceo, its addressee, and refused anyone else", async () => {
  const h = await makeHarness(await fakeLlm(), { files: LAN })
  for (const [openedBy, credited] of [
    ["lan", "lan"],
    [null, "ngocbh"],
  ] as const) {
    const s = await stored(h, { opened_by: openedBy })
    const q = h.store.addQuestion(question(s.id, { addressee: credited }))
    const other = credited === "lan" ? CEO : "lan"
    const refused = await rejection(h.harness.answer(q.id, "yes", "text", { by: other }))
    expect([refused.status, refused.code]).toEqual([403, "forbidden"])
    expect((await h.harness.answer(q.id, "yes", "text")).answered_by).toBe(credited)
  }
})

test("a chat nobody opened takes its mode from the ceo of the pinned company, and from nobody else", async () => {
  const h = await makeHarness(await fakeLlm(), { files: LAN })
  const s = await stored(h, { opened_by: null })
  for (const by of ["lan", null]) {
    const refused = await rejection(h.harness.setMode(s.id, "ask", { by }))
    expect([refused.status, refused.code, refused.message]).toEqual([
      403,
      "forbidden",
      "only @ngocbh may change this chat's mode",
    ])
  }
  expect(h.store.getSession(s.id)!.mode).toBe("auto")
  expect((await h.harness.setMode(s.id, "ask", { by: CEO })).mode).toBe("ask")
  // With an opener, the CEO is anyone else.
  const opened = await stored(h, { opened_by: "lan" })
  expect((await rejection(h.harness.setMode(opened.id, "ask", { by: CEO }))).status).toBe(403)
  expect((await h.harness.setMode(opened.id, "dontAsk", { by: "lan" })).mode).toBe("dontAsk")
})

test("messages and answers are credited to who sent them, and only the question's addressee answers by typing", async () => {
  const fake = await fakeLlm()
  fake.script(
    { tool_calls: [{ name: "company_ask_question", arguments: { question: "Which?" } }] },
    { content: "Done." },
    { content: "Bye." },
  )
  const h = await makeHarness(fake)
  // Opened by no one: the owner is the CEO, whom the question asks.
  const { id } = await start(h)
  expect(await h.harness.prompt(id, "pick one", { by: "lan" })).toBe("turn")
  const q = await card(h, id, "ask_question")
  expect(q.addressee).toBe(CEO)
  // Lan isn't asked: her text is a message to the chat, and the question stays open.
  expect(await h.harness.prompt(id, "A", { by: "lan" })).not.toBe("answer")
  expect(h.store.getQuestion(q.id)!.status).toBe("open")
  expect(await h.harness.prompt(id, "B", { by: CEO })).toBe("answer")
  await waitFor(() => same(texts(h, id).slice(-1), ["Done."]) && status(h, id) === "idle", { what: "the reply" })
  expect(await h.harness.prompt(id, "thanks", { by: "kai" })).toBe("turn")
  await waitFor(() => same(texts(h, id).slice(-1), ["Bye."]), { what: "the last reply" })
  expect(await authors(h, id)).toEqual({ "pick one": "lan", A: "lan", thanks: "kai" })
  expect([h.store.getQuestion(q.id)!.answer, h.store.getQuestion(q.id)!.answered_by]).toEqual(["B", CEO])
})

/** A checked 1x1 PNG, as a route hands it on. */
const IMAGE: Image = {
  bytes: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
  mime: "image/png",
  name: "shot.png",
}

test("a message with images to a chat whose model can't read them is refused naming the model, and never answers its question", async () => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "company_ask_question", arguments: { question: "Which?" } }] }, { content: "Done." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  const images = [IMAGE]
  const sends = [
    () => h.harness.prompt(id, "see", { images }),
    () => h.harness.prompt(id, null, { images }),
    () => h.harness.steer(id, "see", { images }),
    () => h.harness.steer(id, null, { images }),
    () => h.harness.queue(id, "see", { images }),
    () => h.harness.queue(id, null, { images }),
  ]
  for (const send of sends) {
    const refused = await rejection(send())
    expect([refused.status, refused.code, refused.message]).toEqual([422, "not_supported", "`stub` can't read images"])
  }
  // The exit command with an image ends nothing.
  const exit = await rejection(h.harness.prompt(id, "/exit", { images }))
  expect([exit.status, exit.code]).toEqual([422, "not_supported"])
  expect(status(h, id)).toBe("idle")
  expect(await h.harness.prompt(id, "pick one")).toBe("turn")
  const q = await card(h, id, "ask_question")
  // The person the question asks sends an image: a message, refused as any is, and the question stays open.
  const answer = await rejection(h.harness.prompt(id, "B", { by: CEO, images }))
  expect([answer.status, answer.code]).toEqual([422, "not_supported"])
  expect(h.store.getQuestion(q.id)!.status).toBe("open")
  expect(await h.harness.prompt(id, "B", { by: CEO })).toBe("answer")
  await waitFor(() => same(texts(h, id).slice(-1), ["Done."]), { what: "the reply" })
  expect(texts(h, id, "user")).toEqual(["pick one"])
  expect(fake.requests()).toHaveLength(2)
})

/** A checked 1x1 GIF, as a route hands it on. */
const GIF: Image = {
  bytes: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
  mime: "image/gif",
  name: null,
}

/** A model Yian sends images to, served by the fake. */
const SEES = { provider: "vllm", model: "gpt-4o" }

/** The data URL of `image`, as a model request carries it. */
const dataUrl = (image: Image) => `data:${image.mime};base64,${Buffer.from(image.bytes).toString("base64")}`

/** The data URLs of the images in the last user message of the model request `request`. */
function lastImages(request: Record<string, unknown>): string[] {
  const users = (request.messages as { role: string; content: unknown }[]).filter((m) => m.role === "user")
  const content = users.at(-1)!.content
  if (!Array.isArray(content)) return []
  return (content as { type: string; image_url?: { url: string } }[])
    .filter((part) => part.type === "image_url")
    .map((part) => part.image_url!.url)
}

test("an image reaches a model that reads it, as a prompt, a queued message and a steer", async () => {
  const fake = await fakeLlm()
  fake.script(
    { content: "Seen." },
    { content: "Queued seen." },
    { content: "Working", tool_calls: [ECHO], hold: 30 },
    { content: "Steer seen." },
  )
  const h = await makeHarness(fake, { llmConfig: SEES })
  const { id } = await start(h)
  expect(await h.harness.prompt(id, "see", { images: [IMAGE] })).toBe("turn")
  expect(lastImages((await fake.waitForRequests(1))[0]!)).toEqual([dataUrl(IMAGE)])
  await waitFor(() => status(h, id) === "idle", { what: "the first reply" })
  expect(await h.harness.queue(id, null, { images: [GIF] })).toBe("turn")
  expect(lastImages((await fake.waitForRequests(2))[1]!)).toEqual([dataUrl(GIF)])
  await waitFor(() => status(h, id) === "idle", { what: "the queued message's reply" })
  await h.harness.prompt(id, "go")
  await fake.waitForRequests(3)
  await replyRunning(h, 3)
  expect(await h.harness.steer(id, "and this", { images: [IMAGE, GIF] })).toBe("steer")
  fake.release()
  expect(lastImages((await fake.waitForRequests(4))[3]!)).toEqual([dataUrl(IMAGE), dataUrl(GIF)])
  await waitFor(() => same(texts(h, id).slice(-1), ["Steer seen."]), { what: "the steered reply" })
})

/** The id the chat's model reads for `image`: the first 12 hex digits of its bytes' SHA-256. */
const idOf = (image: Image) => createHash("sha256").update(image.bytes).digest("hex").slice(0, 12)

/** The texts of the last user message of the model request `request`. */
function lastTexts(request: Record<string, unknown>): string[] {
  const users = (request.messages as { role: string; content: unknown }[]).filter((m) => m.role === "user")
  const content = users.at(-1)!.content
  if (typeof content === "string") return [content]
  return (content as { type: string; text?: string }[]).filter((part) => part.type === "text").map((part) => part.text!)
}

test("the model reads a label naming each image by its id before the owner's text, which the transcript alone shows", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Seen." }, { content: "Both seen." })
  const h = await makeHarness(fake, { llmConfig: SEES })
  const { id } = await start(h)
  expect(await h.harness.prompt(id, "see", { images: [IMAGE, GIF] })).toBe("turn")
  const label = `[image ${idOf(IMAGE)}: shot.png]\n[image ${idOf(GIF)}]`
  const said = lastTexts((await fake.waitForRequests(1))[0]!).join("\n")
  expect(said.indexOf(label)).toBeGreaterThan(-1)
  expect(said.indexOf(label)).toBeLessThan(said.lastIndexOf("see"))
  await waitFor(() => status(h, id) === "idle", { what: "the reply" })
  expect(await h.harness.prompt(id, null, { images: [GIF] })).toBe("turn")
  expect(lastTexts((await fake.waitForRequests(2))[1]!).join("\n")).toContain(`[image ${idOf(GIF)}]`)
  await waitFor(() => status(h, id) === "idle", { what: "the second reply" })
  const shown = (await h.harness.messages(id)).filter((message) => message.role === "user")
  expect(shown.map((message) => message.parts.map((part) => (part.type === "text" ? part.text : part.type)))).toEqual([
    ["see", "file", "file"],
    ["file"],
  ])
})

test("a message with images never answers the model's question: it is a message, and the question stays open", async () => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: "company_ask_question", arguments: { question: "Which?" } }] }, { content: "Done." })
  const h = await makeHarness(fake, { llmConfig: SEES })
  const { id } = await start(h)
  expect(await h.harness.prompt(id, "pick one")).toBe("turn")
  const q = await card(h, id, "ask_question")
  expect(await h.harness.prompt(id, "B", { by: CEO, images: [IMAGE] })).not.toBe("answer")
  expect(h.store.getQuestion(q.id)!.status).toBe("open")
})

test("a message's images show live as a fresh read of its run shows them, each a file part", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Seen." })
  const h = await makeHarness(fake, { llmConfig: SEES })
  const { id } = await start(h)
  expect(await h.harness.prompt(id, "see", { images: [IMAGE, GIF] })).toBe("turn")
  await waitFor(() => status(h, id) === "idle", { what: "the reply" })
  const rebuilt = new Transcript(h.office.paths.runs).messages(id, h.store.getSession(id)!.run_ids)[0]!
  const live = h.lives.findLast((event) => event.type === "message.updated" && event.data.id === rebuilt.id)!
  expect(live.data.parts).toEqual(rebuilt.parts)
  expect(rebuilt.parts.map((part) => [part.type, part.type === "file" ? [part.mime, part.name, part.missing] : null]))
    .toEqual([
      ["text", null],
      ["file", ["image/png", "shot.png", false]],
      ["file", ["image/gif", null, false]],
    ])
})

test("a fresh run after a failed reply reads the images of the history and of a message the old run never read; a switch keeps them", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Seen." }, { error: 500, hold: true }, { content: "Fresh." }, { content: "Switched." })
  const h = await makeHarness(fake, { llmConfig: SEES, connections: { second: "gpt-4o" } })
  const { id } = await start(h)
  expect(await h.harness.prompt(id, "see", { images: [IMAGE] })).toBe("turn")
  await waitFor(() => status(h, id) === "idle", { what: "the first reply" })
  await h.harness.prompt(id, "go")
  await fake.waitForRequests(2)
  await replyRunning(h, 2)
  expect(await h.harness.steer(id, null, { images: [GIF] })).toBe("steer")
  fake.release()
  await waitFor(() => same(texts(h, id).slice(-1), ["Fresh."]) && status(h, id) === "idle", { what: "the fresh run" })
  const both = (request: Record<string, unknown>) =>
    [dataUrl(IMAGE), dataUrl(GIF)].map((url) => JSON.stringify(request.messages).includes(url))
  expect(both(fake.requests()[2]!)).toEqual([true, true])
  await h.harness.setModel(id, "second", "gpt-4o")
  await h.harness.prompt(id, "again")
  await waitFor(() => same(texts(h, id).slice(-1), ["Switched."]), { what: "the switched run's reply" })
  expect(h.store.getSession(id)!.run_ids).toHaveLength(2)
  expect(both(fake.requests()[3]!)).toEqual([true, true])
})

test.each(["Esc", "a move to the queue"] as const)(
  "an unread image %s takes back goes back to the run, and the next turn reads it",
  async (how) => {
    const fake = await fakeLlm()
    fake.script({ content: "never shown", hold: true }, { content: "Seen." })
    const h = await makeHarness(fake, { llmConfig: SEES })
    const { id } = await start(h)
    await h.harness.prompt(id, "go", { by: CEO })
    await fake.waitForRequests(1)
    await replyRunning(h)
    expect(await h.harness.steer(id, "look", { by: CEO, images: [IMAGE] })).toBe("steer")
    if (how === "Esc") {
      await h.harness.interrupt(id, { by: CEO })
    } else {
      const unread = (await h.harness.messages(id)).find((message) => message.unread)!
      expect(await h.harness.setDelivery(id, unread.id, "queue", { by: CEO })).toMatchObject({ moved: true })
    }
    fake.release()
    await waitFor(() => same(texts(h, id).slice(-1), ["Seen."]), { what: "the next turn" })
    expect(lastImages(fake.requests().at(-1)!)).toEqual([dataUrl(IMAGE)])
    const shown = (await h.harness.messages(id)).find((message) => message.parts.some((part) => part.type === "file"))
    expect(shown?.parts.map((part) => part.type)).toEqual(["text", "file"])
  },
)

test.each(["codex", "claude"] as const)(
  "a %s session's harness gets each message's images, with its text or alone, but keeps no queue",
  async (harness) => {
    const h = await makeHarness(await fakeLlm(), { [harness]: true })
    const chat = await stored(h, { opened_by: CEO })
    const instrument = await stored(h, { harness, kind: "instrument", instrument_of: chat.id, opened_by: CEO })
    const sessions = harness === "codex" ? h.codex!.sessions : h.claude!.sessions
    const heard = [spyOn(sessions, "prompt").mockResolvedValue("turn"), spyOn(sessions, "steer").mockResolvedValue("steer")]
    for (const send of [h.harness.prompt.bind(h.harness), h.harness.steer.bind(h.harness)]) {
      for (const text of ["see", null]) await send(instrument.id, text, { by: CEO, images: [IMAGE] })
    }
    const queued = await rejection(h.harness.queue(instrument.id, "see", { by: CEO, images: [IMAGE] }))
    expect([queued.status, queued.code]).toEqual([422, "not_supported"])
    const sent = (text: string | null): unknown[] => [instrument.id, text, { by: CEO, images: [IMAGE] }]
    expect(heard.map((spy): unknown[] => spy.mock.calls)).toEqual([[sent("see"), sent(null)], [sent("see"), sent(null)]])
  },
)

test("a side chat takes no images", async () => {
  const h = await makeHarness(await fakeLlm())
  const side = await stored(h, { kind: "side" })
  for (const send of [h.harness.prompt, h.harness.steer, h.harness.queue]) {
    const refused = await rejection(send.call(h.harness, side.id, "see", { images: [IMAGE] }))
    expect([refused.status, refused.code, refused.message]).toEqual([422, "not_supported", "a side chat takes no images"])
  }
})

test.each([
  ["queued-steer", "queued", "steer"],
  ["queued-prompt", "queued", "prompt"],
  ["steer_never_read-steer", "steer", "steer"],
  ["steer_never_read-prompt", "steer", "prompt"],
] as const)(
  "a message that waits for the next turn is credited to who sent it [%s]",
  async (_case, reply, send) => {
    const fake = await fakeLlm()
    fake.script({ content: "Done.", hold: 30 }, { content: "Second." }, { content: "spare" })
    const h = await makeHarness(fake)
    const { id } = await start(h)
    let sent: Promise<string>
    if (reply === "queued") {
      // The wake's spawn is held: the message waits behind it, for the turn after "hi".
      await asleep(h, id)
      const held = h.hold()
      const hi = h.harness.prompt(id, "hi")
      await held.entered
      sent = h.harness[send](id, "one more thing", { by: "lan" })
      held.release()
      await hi
    } else {
      await h.harness.prompt(id, "hi")
      await fake.waitForRequests(1)
      await replyRunning(h)
      sent = h.harness[send](id, "one more thing", { by: "lan" })
    }
    expect(await sent).toBe(reply)
    await fake.waitForRequests(1)
    fake.release()
    await waitFor(() => same(texts(h, id, "user"), ["hi", "one more thing"]) && status(h, id) === "idle", {
      what: "both messages answered",
    })
    expect(await authors(h, id)).toEqual({ hi: "ngocbh", "one more thing": "lan" })
  },
)

test("hooks see the session", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const seen: [string, unknown][] = []
  h.hooks.runStarted.push((_s, runId) => void seen.push(["runStarted", runId]))
  h.hooks.questionStored.push((q) => void seen.push(["questionStored", q.source]))
  h.hooks.runFinished.push((_s, _runId, result) => void seen.push(["runFinished", result?.status]))
  h.hooks.sessionEnded.push((s) => void seen.push(["sessionEnded", s.status]))
  h.hooks.answerCheck.push((_q, answer) => (answer === "darn" ? "no swearing" : null))
  fake.script(ASK_QUESTION, { content: "ok" })
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  const q = await card(h, id, "ask_question")
  const refused = await rejection(h.harness.answer(q.id, "darn", "text"))
  expect([refused.code, refused.message]).toEqual(["invalid_answer", "no swearing"])
  await h.harness.answer(q.id, "A", "option")
  await waitFor(() => same(texts(h, id), ["ok"]) && status(h, id) === "idle", { what: "the reply" })
  await h.harness.end(id)
  await waitFor(() => seen.some((s) => same(s, ["sessionEnded", "ended"])), { what: "session ended" })
  const runId = h.store.getSession(id)!.run_ids[0]
  expect(seen[0]).toEqual(["runStarted", runId])
  expect(seen.slice(-2)).toEqual([
    ["runFinished", "succeeded"],
    ["sessionEnded", "ended"],
  ])
  expect(seen).toContainEqual(["questionStored", "ask_question"])
})

test("esc racing the end of a reply leaves the run at its turn", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Done.", hold: true }, { content: "Next." }, { content: "spare" })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  fake.release()
  // Esc again and again as the reply ends and the next turn opens.
  for (let i = 0; i < 20; i++) await h.harness.interrupt(id)
  await waitFor(() => status(h, id) === "idle", { what: "the next turn" })
  await h.harness.interrupt(id)
  expect(await h.harness.prompt(id, "again")).toBe("turn")
  await waitFor(() => same(texts(h, id).slice(-1), ["Next."]), { what: "the next reply" })
})

test("a failing hook does not stop the session", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const broken = () => {
    throw new Error("boom")
  }
  h.hooks.questionStored.push(broken)
  h.hooks.runStarted.push(broken)
  h.hooks.runFinished.push(broken)
  h.hooks.sessionEnded.push(broken)
  fake.script({ content: "ok" })
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await waitFor(() => same(texts(h, id), ["ok"]) && status(h, id) === "idle", { what: "the reply" })
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
})

test("ask manager opens a work item and waits for the answer", async () => {
  const fake = await fakeLlm()
  fake.script(ASK_MANAGER, { content: "Thanks." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  const q = await card(h, id, "ask_question")
  expect(h.store.getWorkItem(q.work_item_id!)!.assignee).toBe("ngocbh")
  await h.harness.answer(q.id, "Yes", "text")
  await waitFor(() => same(texts(h, id).slice(-1), ["Thanks."]), { what: "the reply" })
  expect(h.store.getWorkItem(q.work_item_id!)!.status).toBe("done")
})

test("an end status hook picks the status of a normal end", async () => {
  const h = await makeHarness(await fakeLlm())
  const ended: string[] = []
  h.hooks.endStatus.push(
    () => null,
    (s) => (s.kind === "main" ? "debriefing" : null),
    () => "failed",
  )
  h.hooks.sessionEnded.push((s) => void ended.push(s.status))
  const { id } = await start(h)
  await h.harness.end(id)
  await waitFor(() => ended.length > 0, { what: "session ended" })
  const s = h.store.getSession(id)!
  expect([ended, s.status]).toEqual([["debriefing"], "debriefing"])
  expect(h.store.getWorkItem(s.work_item_id!)!.status).toBe("done")
})

test("a prompt check refuses a message before it reaches the session", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  h.hooks.promptCheck.push((_s, text) => (text === "/exit" ? "use /back" : null))
  fake.script({ content: "ok" })
  const { id } = await start(h)
  for (const call of [() => h.harness.prompt(id, "/exit"), () => h.harness.steer(id, "/exit")]) {
    const error = await rejection(call())
    expect([error.status, error.code, error.message]).toEqual([422, "refused", "use /back"])
  }
  expect(texts(h, id, "user")).toEqual([])
  expect(await h.harness.prompt(id, "hi")).toBe("turn")
  await waitFor(() => same(texts(h, id), ["ok"]), { what: "the reply" })
})

test("turn text takes only a str and skips the exit command", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const seen: string[] = []
  h.hooks.turnContext.push(
    (_s, text) => {
      seen.push(text)
      return 42 as unknown as string
    },
    (_s, text) => `<${text}>`,
  )
  fake.script({ content: "one" })
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await waitFor(() => same(texts(h, id), ["one"]) && status(h, id) === "idle", { what: "the reply" })
  // 42 isn't text, so the next result wins.
  expect(await asked(fake, 1)).toContain("<hi>")
  // The person typed the exit command.
  expect(await h.harness.prompt(id, MAIN_CHAT.exit)).toBe("turn")
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  expect(seen).toEqual(["hi"])
})

test("a main run offers toolbox workspace terminal codex claude github company and sop in that order", async () => {
  const h = await makeHarness(await fakeLlm())
  const s = await stored(h)
  const groups = (await h.harness.spec(s)).groups({ session: s, runId: "run-1" })
  expect(Object.entries(groups).map(([group, tools]) => [group, Object.keys(tools)])).toEqual([
    ["toolbox", ["fake__echo"]],
    ["workspace", ["read_file", "write_file", "edit_file", "list", "search"]],
    ["terminal", ["run", "type", "read", "interrupt", "close"]],
    // Empty: minh uses neither the codex harness nor the claude one.
    ["codex", []],
    ["claude", []],
    // Empty: minh isn't granted GitHub.
    ["github", []],
    ["company", ["ask_question", "answer_question", "create_work_item", "comment"]],
    // Empty: minh lists no SOP.
    ["sop", []],
  ])
})

test("an employee granted GitHub gets the github tool, which reads their folder's repository once the owner is signed in", async () => {
  const granted = person("minh", { tools: ["yian", "github"] })
  const h = await makeHarness(await fakeLlm(), { files: { "people/minh/person.yaml": granted } })
  const s = await stored(h)
  const { github } = (await h.harness.spec(s)).groups({ session: s, runId: "run-1" })
  expect(Object.keys(github!)).toEqual(["github"])
  // The folder is no checkout of a GitHub repository, so nothing is asked of GitHub or its CLI.
  await expect((async () => github!.github!.call({ path: "issues" }))()).rejects.toThrow("isn't a repository on github.com")
})

test("a main run of an employee who uses the codex harness offers the codex group's five tools", async () => {
  const h = await makeHarness(await fakeLlm(), { codex: true })
  const s = await stored(h)
  const groups = (await h.harness.spec(s)).groups({ session: s, runId: "run-1" })
  expect(Object.keys(groups.codex!)).toEqual(["start", "send", "interrupt", "stop", "history"])
})

test("a main run of an employee who uses the claude harness offers the claude group's five tools", async () => {
  const h = await makeHarness(await fakeLlm(), { claude: true })
  const s = await stored(h)
  const groups = (await h.harness.spec(s)).groups({ session: s, runId: "run-1" })
  expect(Object.keys(groups.claude!)).toEqual(["start", "send", "interrupt", "stop", "history"])
  expect(groups.codex).toEqual({})
})

test("the run spec keeps its tmp dir private under the session folder", async () => {
  const h = await makeHarness(await fakeLlm())
  const s = await stored(h)
  await h.harness.spec(s)
  const tmp = path.join(h.office.paths.office, "sessions", s.id, "tmp")
  expect(fs.statSync(tmp).mode & 0o777).toBe(0o700)
})

/** Adds `guards` to `h`'s office guards; each office gets its own guards object, so no other test sees them. */
function guard(h: Harness, guards: Harness["office"]["guards"]): void {
  Object.assign(h.office.guards, guards)
}

/** Spies on `fs.lstatSync` until the test ends; returns how many times it was asked about `p`. */
function lstatsOf(p: string): () => number {
  const lstat = spyOn(fs, "lstatSync")
  onTestFinished(() => lstat.mockRestore())
  return () => lstat.mock.calls.filter((c) => String(c[0]) === p).length
}

test("a spec build checks the folder once", async () => {
  const h = await makeHarness(await fakeLlm())
  // An absent PATH entry: only a workspace check looks it up, once per check.
  const marker = path.join(tempDir(), "marker-bin")
  guard(h, { path: [marker] })
  const s = await stored(h)
  const checks = lstatsOf(marker)
  await h.harness.spec(s)
  expect(checks()).toBe(1)
})

test("a create checks the folder twice", async () => {
  const h = await makeHarness(await fakeLlm())
  const marker = path.join(tempDir(), "marker-bin")
  guard(h, { path: [marker] })
  const checks = lstatsOf(marker)
  // Once before anything is written, and once as the first turn's spec is built.
  await start(h)
  expect(checks()).toBe(2)
})

test("a spec whose folder became unsafe is refused through the policy", async () => {
  const h = await makeHarness(await fakeLlm())
  guard(h, { path: [path.join(h.folder, "bin")] })
  const s = await stored(h)
  const error = await rejection(h.harness.spec(s))
  expect([error.status, error.code]).toEqual([422, "unsafe_workspace"])
  const onPath = "cwd can't be a workspace: it contains a folder on the office's PATH; use a project folder"
  expect(error.message).toBe(`${onPath} (the office log has the paths)`)
  expect(error.message).not.toContain(h.folder)
  const refused = `session ${s.id}: a session folder was refused`
  expect(h.logs.some((line) => line.includes(refused) && line.includes(fs.realpathSync(h.folder)))).toBe(true)

  // A folder failing both the workspace check and the overlap check keeps the workspace check's reason.
  const company = h.office.paths.company
  guard(h, { path: [path.join(company, "bin")] })
  const inCompany = await stored(h, { cwd: company })
  expect((await rejection(h.harness.spec(inCompany))).message).toBe(`${onPath} (the office log has the paths)`)
})

test("a spec whose folder is gone is invalid_body and makes no tmp dir", async () => {
  const h = await makeHarness(await fakeLlm())
  const s = await stored(h, { cwd: path.join(tempDir(), "gone") })
  const error = await rejection(h.harness.spec(s))
  expect([error.status, error.code]).toEqual([422, "invalid_body"])
  expect(fs.existsSync(path.join(h.office.paths.office, "sessions", s.id, "tmp"))).toBe(false)
})

test("a session records the resolved folder", async () => {
  const h = await makeHarness(await fakeLlm())
  const link = path.join(tempDir(), "link")
  fs.symlinkSync(h.folder, link)
  const s = await h.harness.startSession("minh", link)
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  const real = fs.realpathSync(h.folder)
  expect(s.cwd).toBe(real)
  expect(h.store.workedFolders("minh").map((f) => f.cwd)).toEqual([real])
})

test("a person with no tools list chats on yian", async () => {
  const h = await makeHarness(await fakeLlm(), { files: { "people/minh/person.yaml": person("minh", { tools: [] }) } })
  expect((await start(h)).harness).toBe("yian")
})

test("a chat starts on the picked connection and stores the connections own model as null", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { alt: "alt-model" } })
  const picks = [
    { connection: "alt", model: "other" },
    { connection: "alt", model: "alt-model" },
    { connection: "nope", model: "other" },
  ]
  const started = []
  for (const pick of picks) started.push(await start(h, pick))
  expect(started.map((s) => [s.connection, s.model])).toEqual([
    ["alt", "other"],
    ["alt", null],
    ["office", null],
  ])
})

test("a provider error at start fails the session", async () => {
  const h = await makeHarness(await fakeLlm())
  const file = h.office.connections.store.path
  fs.chmodSync(file, 0o644) // not private: the store is refused
  const ended = endings(h)
  const error = await rejection(h.harness.startSession("minh", h.folder))
  const [s, ...rest] = h.store.listSessions()
  expect(rest).toEqual([])
  expect([error.status, error.code]).toEqual([500, "start_failed"])
  // The provider error names the store's file: it goes to the office log, not to the caller.
  expect(error.message).toBe(`session ${s!.id} failed to start: its connection can't be used; see the office log`)
  expect(h.logs.some((line) => line.includes(file) && line.includes("private"))).toBe(true)
  expect(s!.status).toBe("failed")
  await waitFor(() => ended.length > 0, { what: "the session to end" })
  expect(ended).toEqual(["failed"])
  const late = await rejection(h.harness.prompt(s!.id, "hi"))
  expect(late.code).toBe("not_live")
})

test("a run that cant be set up fails the session and says so", async () => {
  const h = await makeHarness(await fakeLlm())
  const ended = endings(h)
  spyOn(h.store, "addSessionRun").mockImplementation(() => {
    throw new Error("disk full")
  })
  const error = await rejection(h.harness.startSession("minh", h.folder))
  expect([error.status, error.code]).toEqual([500, "start_failed"])
  expect(error.message).not.toContain("disk full")
  await waitFor(() => ended.length > 0, { what: "the session to end" })
  expect([h.store.listSessions().map((s) => s.status), ended]).toEqual([["failed"], ["failed"]])
})

test("a start that fails otherwise names the session but not the error", async () => {
  const h = await makeHarness(await fakeLlm())
  spyOn(h.registry, "spawn").mockRejectedValue(new Error("sentinel detail"))
  const error = await rejection(h.harness.startSession("minh", h.folder))
  const [s, ...rest] = h.store.listSessions()
  expect(rest).toEqual([])
  expect([error.status, error.code, s!.status]).toEqual([500, "start_failed", "failed"])
  expect(error.message).toContain(s!.id)
  expect(error.message).not.toContain("sentinel")
})

test("start names a person whose file doesnt load", async () => {
  const h = await makeHarness(await fakeLlm(), { files: { "people/minh/person.yaml": "handle: [\n" } })
  const error = await rejection(h.harness.startSession("minh", h.folder))
  expect([error.status, error.code, error.message]).toEqual([404, "not_found", "@minh's person.yaml doesn't load; run `opencorp doctor`"])
  expect(h.store.listSessions()).toEqual([])
})

test.each([
  ["unknown person", "nobody", null, "not_found"],
  ["human", "ngocbh", null, "not_an_agent"],
  ["relative cwd", "minh", "relative/path", "invalid_body"],
  ["root cwd", "minh", "/", "unsafe_workspace"],
] as const)("start refuses bad requests [%s]", async (_case, handle, cwd, code) => {
  const h = await makeHarness(await fakeLlm())
  const error = await rejection(h.harness.startSession(handle, cwd ?? h.folder))
  expect(error.code).toBe(code)
  // A 422 says which field failed, never its value; the reply keeps the reason and the office log has the paths.
  if (error.status === 422) {
    expect(error.message).not.toContain(handle)
    expect(error.message).not.toContain(cwd ?? h.folder)
  }
  if (code === "unsafe_workspace") {
    expect(h.logs.some((line) => line.includes("workspace / "))).toBe(true)
    expect(error.message).toBe(
      "cwd can't be a workspace: it contains the home directory; use a project folder (the office log has the paths)",
    )
  }
  expect(h.store.listSessions()).toEqual([])
  // Refused before anything of the session is written.
  expect(fs.existsSync(h.office.paths.runs)).toBe(false)
})

test.each([
  ["home", ""],
  ["company", "company"],
  ["office", "office"],
  ["office/runs", "office/runs"],
])("start refuses the offices own folders [%s]", async (_label, where) => {
  const h = await makeHarness(await fakeLlm())
  const paths = h.office.paths
  const cwd = path.join(paths.home, where)
  fs.mkdirSync(cwd, { recursive: true })
  const error = await rejection(h.harness.startSession("minh", cwd))
  expect([error.status, error.code]).toEqual([422, "unsafe_workspace"])
  // Why, without a path: the office log has those.
  expect(error.message).toBe(
    "cwd can't be a workspace: it overlaps the office's files; use a project folder (the office log has the paths)",
  )
  expect(h.logs.some((line) => line.includes(fs.realpathSync(cwd)))).toBe(true)
  expect(h.store.listSessions()).toEqual([])
  expect(!fs.existsSync(paths.runs) || fs.readdirSync(paths.runs).length === 0).toBe(true)
})

test("a codex chat is stored then handed to the codex sessions", async () => {
  const h = await makeHarness(await fakeLlm(), { codex: true })
  const start = spyOn(h.codex!.sessions, "start")
  const s = await h.harness.startSession("minh", h.folder, { harness: "codex", openedBy: "ngocbh" })
  expect(start.mock.calls.map(([row, options]) => [row.status, row.harness, options?.resume ?? false])).toEqual([
    ["starting", "codex", false],
  ])
  expect([s.harness, s.opened_by]).toEqual(["codex", "ngocbh"])
  expect(s.work_item_id).toBeTruthy()
})

test("yian needs a person who uses it", async () => {
  const files = { "people/minh/person.yaml": person("minh", { tools: ["codex"] }) }
  const h = await makeHarness(await fakeLlm(), { codex: true, files })
  const error = await rejection(h.harness.startSession("minh", h.folder))
  // A 422 says which field failed, never its value.
  expect([error.status, error.code, error.message]).toEqual([
    422,
    "unsupported_harness",
    "the person doesn't use the yian harness",
  ])
  expect(h.store.listSessions()).toEqual([])
})

test("codex needs the codex sessions", async () => {
  const h = await makeHarness(await fakeLlm(), { files: CODEX_PERSON })
  const error = await rejection(h.harness.startSession("minh", h.folder, { harness: "codex" }))
  expect([error.status, error.code]).toEqual([422, "unsupported_harness"])
})

test("codex needs a person who uses it", async () => {
  // minh's tools: [yian]
  const h = await makeHarness(await fakeLlm(), { codex: true, files: { "people/minh/person.yaml": person("minh") } })
  const error = await rejection(h.harness.startSession("minh", h.folder, { harness: "codex" }))
  expect([error.status, error.code]).toEqual([422, "unsupported_harness"])
})

test("a codex chat that cant be handed over fails with its id", async () => {
  const h = await makeHarness(await fakeLlm(), { codex: true })
  spyOn(h.codex!.sessions, "start").mockRejectedValue(new Error("sentinel"))
  const ended: string[] = []
  h.hooks.sessionEnded.push((s: SessionRecord) => void ended.push(s.status))
  const error = await rejection(h.harness.startSession("minh", h.folder, { harness: "codex" }))
  expect([error.status, error.code]).toEqual([500, "start_failed"])
  expect(error.message).not.toContain("sentinel")
  const [s, ...rest] = h.store.listSessions()
  expect(rest).toEqual([])
  expect([s!.status, ended]).toEqual(["failed", ["failed"]])
  expect(error.message).toContain(s!.id)
})

test("a codex session can not continue without the codex sessions", async () => {
  const h = await makeHarness(await fakeLlm())
  const stored = h.store.createSession(session({ harness: "codex", harness_session_id: "thr_1", status: "ended" }))
  const error = await rejection(h.harness.continueSession(stored.id, { by: "ngocbh" }))
  expect([error.status, error.code, error.message]).toEqual([
    422,
    "unsupported_harness",
    "the codex harness is not supported yet",
  ])
})

test("restore restores the chat sessions then the codex sessions", async () => {
  const h = await makeHarness(await fakeLlm(), { codex: true })
  const s = await start(h)
  await asleep(h, s.id)
  // Neither a Codex session nor an ended chat is a chat session's actor's to restore.
  h.store.createSession(session({ harness: "codex", harness_session_id: "thr_1", status: "idle" }))
  await stored(h, { status: "ended" })
  const order: string[] = []
  const restore = SessionActor.prototype.restore
  const actors = spyOn(SessionActor.prototype, "restore").mockImplementation(function (this: SessionActor) {
    order.push(this.sessionId)
    return restore.call(this)
  })
  onTestFinished(() => actors.mockRestore())
  spyOn(h.codex!.sessions, "restore").mockImplementation(async () => void order.push("codex"))
  await h.harness.restore()
  expect(order).toEqual([s.id, "codex"])
  expect([status(h, s.id), running(h.registry, s.id)]).toEqual(["idle", false])
})

test.each(["setCostCap", "setModel"] as const)(
  "a codex sessions cost cap and model are not supported without the codex sessions [%s]",
  async (call) => {
    const h = await makeHarness(await fakeLlm())
    // At a real commit: a raise is checked against who answers for the session there.
    const repo_commit = await h.office.git.head()
    const stored = h.store.createSession(session({ harness: "codex", harness_session_id: "thr_1", repo_commit }))
    const error = await rejection(
      call === "setCostCap"
        ? h.harness.setCostCap(stored.id, 5, { by: CEO })
        : h.harness.setModel(stored.id, "default", "gpt-x"),
    )
    expect([error.status, error.code]).toEqual([422, "not_supported"])
  },
)

test("close closes the workers even when the codex sessions fail to close", async () => {
  const h = await makeHarness(await fakeLlm(), { codex: true })
  spyOn(h.codex!.sessions, "closeAll").mockRejectedValueOnce(new Error("sentinel"))
  const workers = spyOn(h.harness.registry, "closeAll")
  await h.harness.closeAll()
  await h.harness.closeAll()
  expect(workers).toHaveBeenCalledTimes(1)
  expect(h.logs.filter((line) => line.includes("the codex sessions didn't close (Error)"))).toHaveLength(1)
  expect(h.logs.some((line) => line.includes("sentinel"))).toBe(false)
})

// --- the stop -------------------------------------------------------------------------------

/** Runs `fn` in place of `h`'s registry's next `closeAll`, which `fn` gets to call. */
function duringClose(h: Harness, fn: (close: () => Promise<void>) => Promise<void>): void {
  const close = h.registry.closeAll.bind(h.registry)
  h.registry.closeAll = async (...args) => {
    h.registry.closeAll = close
    await fn(() => close(...args))
  }
}

/** A worker request from a scripted worker's handlers: what it answers or rejects with. */
function request(call: () => unknown): Promise<unknown> {
  return Promise.resolve().then(call)
}

test("nothing the harness does touches the store after close all", async () => {
  const h = await makeHarness(await fakeLlm(), { prices: PRICES })
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const exited: unknown[] = []
  h.hooks.callEnded.push((...args) => void exited.push(args))
  await h.harness.closeAll()
  const stored = () =>
    JSON.stringify([h.store.getSession(s.id), h.store.getRun(s.run_ids[0]!), h.store.listWorkItems()])
  const before = stored()
  const { worker, handlers } = workers[0]!
  // A model call over the cap, then the worker's exit: each would write had the harness not stopped.
  callFinished(workers[0]!, "stub", { input_tokens: 6, output_tokens: 0 })
  handlers.exited(worker, 1)
  await Bun.sleep(50)
  expect(stored()).toBe(before)
  expect(exited).toEqual([])
})

test("close all refuses and cancels worker requests only once the channels are closed", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const toolbox: Record<string, OfficeTool> = {
    slow: { description: "Waits.", parameters: EMPTY, call: () => gate.then(() => "late") },
    quick: { description: "Answers.", parameters: EMPTY, call: () => "ok" },
  }
  const h = await makeHarness(await fakeLlm(), { groups: { toolbox } })
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  const call = (name: string, n: number) =>
    request(() => handlers.toolCall(worker, "toolbox", name, {}, `${s.run_ids[0]}/c${n}`))
  let answered: unknown = "unanswered"
  const slow = call("slow", 1).then((result) => (answered = result))
  const seen: unknown[] = []
  duringClose(h, async (close) => {
    // A request arriving before the workers' channels close is served; the office call in flight still runs.
    seen.push(await call("quick", 2), answered)
    await close()
  })
  let stopped = false
  const stopping = h.harness.closeAll().then(() => (stopped = true))
  expect(await slow).toBe(INTERRUPTED_CALL)
  expect(seen).toEqual(["ok", "unanswered"])
  await expect(call("quick", 3)).rejects.toThrow("the office is stopping")
  // The cut call's body still runs, and the stop waits for it.
  await Bun.sleep(50)
  expect(stopped).toBe(false)
  release()
  await stopping
})

test("a stopping harness refuses new worker requests", async () => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  await h.harness.closeAll()
  const asked = request(() => handlers.toolCall(worker, "company", "ask_question", ASKED, `${s.run_ids[0]}/c1`))
  await expect(asked).rejects.toThrow("the office is stopping")
  const echoed = request(() => handlers.toolCall(worker, "toolbox", "fake__echo", { text: "x" }, `${s.run_ids[0]}/c2`))
  await expect(echoed).rejects.toThrow("the office is stopping")
  expect(h.store.listQuestions({ sessionId: s.id, source: "ask_question" })).toEqual([])
})

test("an office stop leaves its sessions live for the next office", async () => {
  const fake = await fakeLlm()
  const working = { content: "Working", tool_calls: [ECHO], hold: true }
  fake.script(working, working, { content: "spare" })
  const h = await makeHarness(fake)
  const ended = endings(h)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  process.kill(-h.registry.get(id)!.pgid, "SIGKILL")
  // The first death gets its one retry, which resumes the reply.
  await fake.waitForRequests(2)
  expect(h.kinds).toEqual(["chat", "advance", "advance"])
  await h.office.stop()
  const s = h.store.getSession(id)!
  expect(LIVE).toContain(s.status)
  expect(h.store.getRun(s.run_ids.at(-1)!)?.endReason).toBeNull()
  expect(ended).toEqual([])
})

test("a message the worker took as the stop began is answered with its seq", async () => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const scripted = workers[0]!
  const sent = h.harness.prompt(s.id, "hi")
  await waitFor(() => scripted.deliveries.length === 1, { what: "the send" })
  duringClose(h, async (close) => {
    const id = scripted.deliveries[0]!.id
    scripted.handlers.deliverReply(scripted.worker, { type: "deliver_reply", id, seq: 3 })
    await close()
  })
  await h.harness.closeAll()
  // No node event came: the run isn't at its turn, so the message waits for one.
  expect(await sent).toBe("queued")
})

test("a wake at timer firing during the stop spawns nothing", async () => {
  const start = Date.parse("2026-10-25T00:00:00.000Z")
  const clock = { now: start }
  const sleeps: (() => void)[] = []
  const scheduler: Scheduler = {
    now: () => clock.now,
    sleep: (_ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason)
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
        sleeps.push(resolve)
      }),
  }
  const h = await makeHarness(await fakeLlm(), { scheduler })
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const deadline = new Date(start + 3_600_000).toISOString()
  const { worker, handlers } = workers[0]!
  handlers.result(worker, waitingResult(s.run_ids[0]!, [{ ...TAKE, deadline }]))
  handlers.exited(worker, 0)
  await waitFor(() => sleeps.length === 1, { what: "the timer" })
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  duringClose(h, async (close) => {
    await held
    await close()
  })
  // The stop has begun, the registry's close is held: the deadline comes.
  const stopping = h.harness.closeAll()
  clock.now = Date.parse(deadline)
  sleeps.at(-1)!()
  await waitFor(() => h.logs.some((line) => line.includes("a worker can't start (RegistryClosed)")), {
    what: "the wake refused",
  })
  release()
  await stopping
  expect(h.kinds).toEqual(["chat"])
})

test("a finished session leaves no actor for the stop", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const ended = endings(h)
  const { id } = await start(h)
  await h.harness.end(id)
  await waitFor(() => ended.length === 1 && h.registry.get(id) === undefined, { what: "the end" })
  const close = spyOn(SessionActor.prototype, "close")
  onTestFinished(() => close.mockRestore())
  await h.harness.closeAll()
  expect(close).not.toHaveBeenCalled()
})

test("a start racing the stop stores nothing", async () => {
  const h = await makeHarness(await fakeLlm())
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let entered!: () => void
  const opening = new Promise<void>((resolve) => (entered = resolve))
  const commit = h.office.git.commitHandEdits.bind(h.office.git)
  spyOn(h.office.git, "commitHandEdits").mockImplementation(async () => {
    entered()
    await held
    return commit()
  })
  const started = rejection(h.harness.startSession("minh", h.folder))
  await opening
  const stopping = h.harness.closeAll()
  release()
  const error = await started
  expect([error.status, error.code]).toEqual([503, "stopping"])
  await stopping
  expect(h.store.listSessions()).toEqual([])
  expect(h.store.listWorkItems()).toEqual([])
})

// --- the cost cap ---------------------------------------------------------------------------

/** `h`'s "raise the cost cap" work items, oldest first. */
function capItems(h: Harness): WorkItemRecord[] {
  return h.store
    .listWorkItems()
    .filter((item) => item.title.startsWith("Raise the cost cap"))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}

/** Whether session `sid` is held at its cap with `cost` spent and no worker running. */
function atTheHold(h: Harness, sid: string, cost: number): boolean {
  const s = h.store.getSession(sid)!
  return s.cost === cost && s.status === "waiting" && s.capped && !running(h.registry, sid)
}

/** A harness whose model costs $1 an input token, its `noop` tool answering once the cap stopped its worker. */
async function cappedHarness(fake: FakeLLM) {
  const gate = capGate()
  const h = await makeHarness(fake, { prices: PRICES, groups: gate.groups })
  return { h, gate }
}

test("a chat with no cost cap of its own or in the company never stops for cost", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "pricey", usage: { prompt_tokens: 6, completion_tokens: 0 } }, free("still going"))
  const h = await makeHarness(fake, { prices: PRICES, defaults: { cost_cap_usd: null } })
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await waitFor(() => same(texts(h, id), ["pricey"]) && status(h, id) === "idle", { what: "the $6 reply" })
  await h.harness.prompt(id, "again")
  await waitFor(() => same(texts(h, id), ["pricey", "still going"]) && status(h, id) === "idle", {
    what: "the reply past $5",
  })
  expect([h.store.getSession(id)!.cost, h.store.getSession(id)!.capped, capItems(h)]).toEqual([6, false, []])
})

test("a chat's subscription spend never counts toward its cap, and its key spend stops it at the cap", async () => {
  const fake = await fakeLlm()
  fake.script(...[1, 2].map((n) => ({ content: `reply ${n}`, usage: { prompt_tokens: 3, completion_tokens: 0 } })))
  const h = await makeHarness(fake, { prices: PRICES })
  const { id, run_ids } = await start(h)
  h.store.recordUsage({ sessionId: id, runId: run_ids.at(-1)!, model: "gpt-sub", usd: 10, subscription: true })
  await h.harness.prompt(id, "hi")
  await waitFor(() => same(texts(h, id), ["reply 1"]) && status(h, id) === "idle", { what: "the $3 reply" })
  expect([h.store.getSession(id)!.cost, h.store.getSession(id)!.capped, capItems(h)]).toEqual([13, false, []])
  await h.harness.prompt(id, "again")
  await waitFor(() => atTheHold(h, id, 16) && capItems(h).length === 1, { what: "the stop at $6 of key spend" })
  expect(capItems(h)[0]!.summary).toContain("reached its $5.00 cap (cost $6")
})

test("the cost cap holds turns until raised", async () => {
  const fake = await fakeLlm()
  fake.script(PRICEY, free("after the raise"), free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id } = await start(h)
  gate.watch(h)
  await h.harness.prompt(id, "hi")
  await waitFor(() => atTheHold(h, id, 6) && capItems(h).length === 1, { what: "the cut at the cap" })
  // The reply was cut, never its run stopped: a stop would end the run's background calls.
  expect([gate.cuts(), gate.stops()]).toEqual([1, 0])
  expect(state(h, id)).toEqual({ status: "waiting", waiting_on: [CEO], capped: true })
  expect(capItems(h)[0]!.assignee).toBe(CEO)
  const before = h.jobs.length
  expect(await h.harness.prompt(id, "held")).toBe("queued")
  expect(h.jobs.slice(before)).toMatchObject([{ kind: "advance", advance: false, deliver: [{ op: "send" }] }])
  const low = await rejection(h.harness.setCostCap(id, 6, { by: CEO }))
  expect(low.code).toBe("cap_too_low")
  await h.harness.setCostCap(id, 20, { by: CEO })
  await waitFor(() => same(texts(h, id).slice(-1), ["after the raise"]) && status(h, id) === "idle", {
    what: "the held turn",
  })
  expect(await asked(fake, 2)).toContain("held")
})

test("over the cap a message sent as the run starts waits for a raise", async () => {
  const fake = await fakeLlm()
  fake.script(free("Answered."))
  const h = await makeHarness(fake, { defaults: { cost_cap_usd: 0 } })
  const s = await h.harness.startSession("minh", h.folder)
  // At once, while the start's worker runs: its take must not read it.
  expect(await h.harness.prompt(s.id, "hi")).toBe("queued")
  await waitFor(() => atTheHold(h, s.id, 0), { what: "the hold at the cap" })
  expect(fake.requests()).toEqual([])
  await h.harness.setCostCap(s.id, 1, { by: CEO })
  await waitFor(() => same(texts(h, s.id), ["Answered."]) && status(h, s.id) === "idle", {
    what: "the reply after the raise",
  })
  expect(await asked(fake, 1)).toContain("hi")
})

test("esc over the cap right after a queued message leaves its reply to the raise", async () => {
  const fake = await fakeLlm()
  fake.script(PRICEY, free("Answered."), free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id } = await start(h)
  gate.watch(h)
  await h.harness.prompt(id, "hi")
  await waitFor(() => atTheHold(h, id, 6) && capItems(h).length === 1, { what: "the stop at the cap" })
  // Not awaited: the Esc lands while the job that only delivers it runs.
  const sent = h.harness.prompt(id, "please answer this")
  await h.harness.interrupt(id)
  expect(await sent).toBe("queued")
  await h.harness.setCostCap(id, 20, { by: CEO })
  await waitFor(() => same(texts(h, id).slice(-1), ["Answered."]) && status(h, id) === "idle", {
    what: "the held turn",
  })
  // The cap cut the first reply; Esc cut nothing of the held message's.
  expect(texts(h, id)).toEqual(["[interrupted]", "Answered."])
  expect(fake.requests()).toHaveLength(2)
  expect(await asked(fake, 2)).toContain("please answer this")
})

test("raising the cap closes its work item and going over again opens one", async () => {
  const fake = await fakeLlm()
  fake.script(...[0, 1, 2].map((n) => ({ content: `reply ${n}`, usage: { prompt_tokens: 6, completion_tokens: 1 } })))
  fake.script(free("spare"))
  const h = await makeHarness(fake, { prices: PRICES })
  const actors = actorsOf()
  const { id, work_item_id: parent } = await start(h)
  const statuses = () => capItems(h).map((item) => item.status)
  for (const [n, cap] of [
    [0, null],
    [1, 7],
    [2, 13],
  ] as const) {
    if (cap === null) await h.harness.prompt(id, "hi")
    else {
      // Held at the cap: sent, not advanced.
      expect(await h.harness.prompt(id, `more ${n}`)).toBe("queued")
      await h.harness.setCostCap(id, cap, { by: CEO })
      // Raising it closes the item.
      expect(statuses()).toEqual(Array(n).fill("done"))
    }
    await waitFor(() => atTheHold(h, id, 6 * (n + 1)) && statuses().length === n + 1, { what: `charge ${n}` })
    if (n < 2) {
      // Over again: one open item, however often the cap check runs.
      await actors.get(id)!.checkCap()
      expect(statuses()).toEqual([...Array(n).fill("done"), "open"])
    }
  }
  const items = capItems(h)
  expect(items.map((item) => item.status)).toEqual(["done", "done", "open"])
  expect(new Set(items.map((item) => item.parent_id))).toEqual(new Set([parent]))
})

test("a cap item belongs to one session even without a work item", async () => {
  const h = await makeHarness(await fakeLlm(), { prices: PRICES })
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  h.store.updateSession(s.id, { work_item_id: null })
  const t = now()
  const other = h.store.createWorkItem(
    WorkItem.parse({
      id: newId(),
      title: "Raise the cost cap of @someone's session",
      kind: "task",
      status: "open",
      requester: "p-x",
      parent_id: null,
      summary: "Session s-other reached its cap.",
      created_at: t,
      updated_at: t,
    }),
  )
  // A model call over the cap: the session opens its own item, not s-other's.
  callFinished(workers[0]!, "stub", { input_tokens: 6, output_tokens: 0 })
  await waitFor(() => capItems(h).length === 2, { what: "the cap item" })
  const mine = capItems(h).find((item) => item.id !== other.id)!
  expect(mine).toMatchObject({ status: "open", parent_id: null })
  expect(mine.summary).toStartWith(`Session ${s.id} `)
  expect(h.store.getWorkItem(other.id)).toEqual(other)
})

for (const [way, finish] of [
  ["end", (actor: SessionActor) => actor.end()],
  ["fail", (actor: SessionActor) => actor.fail()],
  ["abandon", (actor: SessionActor) => actor.abandon("gone")],
] as const) {
  test(`${way} on a session held at its cap cancels its cap item`, async () => {
    const fake = await fakeLlm()
    fake.script(PRICEY, free("spare"))
    const { h, gate } = await cappedHarness(fake)
    const actors = actorsOf()
    const { id } = await start(h)
    gate.watch(h)
    await h.harness.prompt(id, "hi")
    await waitFor(() => atTheHold(h, id, 6) && capItems(h).length === 1, { what: "the stop at the cap" })
    await finish(actors.get(id)!)
    await waitFor(() => !LIVE.includes(h.store.getSession(id)!.status), { what: "the session to finish" })
    // Nobody raised it: no cap is left to raise.
    expect(capItems(h).map((item) => item.status)).toEqual(["cancelled"])
  })
}

test("a message over the cap with no cap item opens one, and the end cancels it", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { defaults: { cost_cap_usd: 0 } })
  const { id } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => atTheHold(h, id, 0), { what: "the first turn, held at the cap" })
  expect(await h.harness.prompt(id, "hi")).toBe("queued")
  expect(capItems(h)).toMatchObject([
    { status: "open", assignee: CEO, title: "Raise the cost cap of @minh's session", parent_id: h.store.getSession(id)!.work_item_id },
  ])
  expect(capItems(h)[0]!.summary).toStartWith(`Session ${id} `)
  expect(await h.harness.prompt(id, "again")).toBe("queued")
  expect(capItems(h)).toHaveLength(1)
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  expect(capItems(h).map((item) => item.status)).toEqual(["cancelled"])
})

const SENTINEL = "sk-sentinel-7c2a51"

/** A harness on `fake` whose model key is `SENTINEL`. */
function keyed(fake: FakeLLM) {
  return makeHarness(fake, { llmConfig: { ...LLM_CONFIG, api_key: SENTINEL } })
}

test("the model key stays in the store: the job names the store and its connection, and neither it nor the env holds the key", async () => {
  const h = await keyed(await fakeLlm())
  const envs: unknown[] = []
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = (job, dir, handlers, options) => {
    envs.push(options?.env)
    return spawn(job, dir, handlers, options)
  }
  const s = await start(h)
  expect(h.jobs).toHaveLength(1)
  const [job] = h.jobs
  expect([job!.llm_config, job!.connections, job!.allow_connections]).toEqual([
    { connection: OFFICE, ...LLM_CONFIG },
    h.office.connections.store.path,
    [OFFICE],
  ])
  expect(JSON.stringify(h.jobs)).not.toContain(SENTINEL)
  expect(envs).toHaveLength(1)
  expect(JSON.stringify(envs)).not.toContain(SENTINEL)
  expect(JSON.stringify(h.store.getSession(s.id))).not.toContain(SENTINEL)
})

test("the model key appears in no frame event or office file", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const h = await keyed(fake)
  const frames: Frame[] = []
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = (job, dir, handlers, options) => {
    const record =
      (name: "event" | "stream" | "result" | "error") =>
      (worker: Worker, frame: Frame): void => {
        frames.push(frame)
        handlers[name](worker, frame)
      }
    const recorded = { ...handlers, event: record("event"), stream: record("stream") }
    return spawn(job, dir, { ...recorded, result: record("result"), error: record("error") }, options)
  }
  const live = spyOn(h.office.bus, "publishLive")
  const meta = spyOn(h.office.bus, "publishMeta")
  const hooked: unknown[] = []
  h.hooks.runFinished.push((...args) => void hooked.push(args))
  h.hooks.sessionEnded.push((...args) => void hooked.push(args))
  h.hooks.callEnded.push((...args) => void hooked.push(args))
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  // The next turn, not just the text: the text part is stored at its first chunk, before it ends.
  await waitFor(
    () =>
      (same(texts(h, id), ["ok"]) && status(h, id) === "idle") ||
      h.store.getSession(id)!.run_ids.length > 1 ||
      status(h, id) === "failed",
    { what: "the next turn or a failed run" },
  )
  await h.harness.closeAll()
  const hasKey = (value: unknown) =>
    JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? String(v) : v)).includes(SENTINEL)
  const leaks: string[] = []
  for (const frame of frames) if (hasKey(frame)) leaks.push(`frame ${frame.type} ${frame.name ?? ""}`)
  for (const [event] of [...live.mock.calls, ...meta.mock.calls]) if (hasKey(event)) leaks.push(`live ${event.type}`)
  // Where the key is kept.
  const keys = h.office.connections.store.path
  for (const root of [h.office.paths.home, h.folder]) {
    for (const rel of fs.readdirSync(root, { recursive: true }) as string[]) {
      const file = path.join(root, rel)
      // A file can go between the listing and its read, as the runs index's SQLite journal does.
      let content: Buffer
      try {
        if (file === keys || !fs.statSync(file).isFile()) continue
        content = fs.readFileSync(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      if (content.includes(SENTINEL)) leaks.push(`file ${rel}`)
    }
  }
  if (hasKey(hooked)) leaks.push("hook")
  if (fake.requests().some(hasKey)) leaks.push("model request")
  expect(leaks).toEqual([])
  expect(texts(h, id)).toEqual(["ok"])
})

test("a held session keeps a queued message until the cap is raised", async () => {
  const fake = await fakeLlm()
  fake.script(PRICEY, free("after the raise"), free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id } = await start(h)
  gate.watch(h)
  await h.harness.prompt(id, "hi")
  await waitFor(() => atTheHold(h, id, 6), { what: "the stop at the cap" })
  const before = h.jobs.length
  expect(await h.harness.prompt(id, "please continue")).toBe("queued")
  await waitFor(() => !running(h.registry, id), { what: "the delivering job to end" })
  // An unread send in the run's inbox: delivered, not advanced.
  expect(h.jobs.slice(before)).toMatchObject([{ kind: "advance", advance: false, deliver: [{ op: "send" }] }])
  expect(state(h, id)).toEqual({ status: "waiting", waiting_on: [CEO], capped: true })
  expect(fake.requests()).toHaveLength(1)
  await h.harness.setCostCap(id, 20, { by: CEO })
  await waitFor(() => same(texts(h, id).slice(-1), ["after the raise"]) && status(h, id) === "idle", {
    what: "the held turn",
  })
  expect(await asked(fake, 2)).toContain("please continue")
})

/** Sends "more" while the reply to "hi" runs, the fake holding its first model call, then lets the call go. */
async function steeredBeforeCut(h: Harness, fake: FakeLLM, id: string): Promise<void> {
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  expect(await h.harness.prompt(id, "more")).toBe("steer")
  fake.release()
}

/** How often `text` is in the model's request `n` (from 1). */
async function times(fake: FakeLLM, n: number, text: string): Promise<number> {
  return (await asked(fake, n)).split(text).length - 1
}

test("a turn that opens held keeps the messages queued before it", async () => {
  const fake = await fakeLlm()
  fake.script({ ...PRICEY, hold: 30 }, free("after the raise"), free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id } = await start(h)
  gate.watch(h)
  await steeredBeforeCut(h, fake, id)
  // The reply would read the message before its next model call: the cap's cut takes it back first, unread, and it
  // waits for the raise, shown as sent.
  await waitFor(() => atTheHold(h, id, 6) && same(texts(h, id, "user"), ["hi", "more"]), { what: "the hold" })
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(1)
  expect([gate.cuts(), gate.stops()]).toEqual([1, 0])
  await h.harness.setCostCap(id, 20, { by: CEO })
  await waitFor(() => same(texts(h, id).slice(-1), ["after the raise"]) && status(h, id) === "idle", {
    what: "the held turn",
  })
  // One turn reads it, once.
  expect(fake.requests()).toHaveLength(2)
  expect(await times(fake, 2, "more")).toBe(1)
  expect(texts(h, id, "user")).toEqual(["hi", "more"])
})

test.each(["die", "can't start"])(
  "a message the cap takes back waits though the workers that give it back %s: one reply after the raise",
  async (how) => {
    const fake = await fakeLlm()
    fake.script({ ...PRICEY, hold: 30 }, free("after the raise"), free("spare"))
    const { h, gate } = await cappedHarness(fake)
    const { id } = await start(h)
    gate.watch(h)
    const { registry } = h
    const spawn = registry.spawn.bind(registry)
    // One that dies is tried once more.
    let left = how === "die" ? 2 : 1
    registry.next = () => Promise.resolve(false)
    registry.spawn = async (...args) => {
      if (fake.requests().length === 0 || left-- <= 0) return spawn(...args)
      if (how === "can't start") throw new Error("no worker")
      const worker = await spawn(...args)
      process.kill(-worker.pgid, "SIGKILL")
      return worker
    }
    await steeredBeforeCut(h, fake, id)
    await waitFor(() => atTheHold(h, id, 6), { what: "the hold" })
    await Bun.sleep(1000)
    expect([status(h, id), fake.requests().length]).toEqual(["waiting", 1])
    await h.harness.setCostCap(id, 20, { by: CEO })
    await waitFor(() => same(texts(h, id).slice(-1), ["after the raise"]) && status(h, id) === "idle", {
      what: "the held turn",
    })
    expect(await times(fake, 2, "more")).toBe(1)
    await h.reopen()
    await h.harness.restore()
    await Bun.sleep(500)
    expect(fake.requests()).toHaveLength(2)
  },
)

test("messages the cap takes back go after a raise in the order they were sent, a queued one among them", async () => {
  const fake = await fakeLlm()
  fake.script({ ...PRICEY, hold: 30 }, free("after the raise"), free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id } = await start(h)
  gate.watch(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  expect(await h.harness.prompt(id, "steer one")).toBe("steer")
  expect(await h.harness.queue(id, "queued two", { by: CEO })).toBe("queued")
  expect(await h.harness.prompt(id, "steer three")).toBe("steer")
  fake.release()
  await waitFor(() => atTheHold(h, id, 6) && texts(h, id, "user").length === 4, { what: "the hold" })
  expect(texts(h, id, "user")).toEqual(["hi", "steer one", "queued two", "steer three"])
  expect(fake.requests()).toHaveLength(1)
  await h.harness.setCostCap(id, 20, { by: CEO })
  await waitFor(() => same(texts(h, id).slice(-1), ["after the raise"]) && status(h, id) === "idle", {
    what: "the held turn",
  })
  expect(fake.requests()).toHaveLength(2)
  const read = await asked(fake, 2)
  const at = (text: string) => read.indexOf(text)
  expect(at("steer one") < at("queued two") && at("queued two") < at("steer three")).toBe(true)
  for (const text of ["steer one", "queued two", "steer three"]) expect(await times(fake, 2, text)).toBe(1)
})

test("an image the cap's cut takes back goes back with its image: its sender reads it, and the turn after the raise sees it", async () => {
  const fake = await fakeLlm()
  fake.script({ ...PRICEY, hold: 30 }, free("after the raise"), free("spare"))
  const gate = capGate()
  const h = await makeHarness(fake, { prices: { "gpt-4o": PRICES.stub }, groups: gate.groups, llmConfig: SEES })
  const { id } = await start(h)
  gate.watch(h)
  await h.harness.prompt(id, "hi", { by: CEO })
  await fake.waitForRequests(1)
  await replyRunning(h)
  expect(await h.harness.steer(id, "look", { by: CEO, images: [IMAGE] })).toBe("steer")
  fake.release()
  await waitFor(() => atTheHold(h, id, 6) && same(texts(h, id, "user"), ["hi", "look"]), { what: "the hold" })
  expect(fake.requests()).toHaveLength(1)
  // Back in the run under a new id, unread, its image a file of the run its sender can read back.
  const back = (await h.harness.messages(id)).find((message) => message.parts.some((part) => part.type === "file"))!
  expect([back.unread, back.parts.map((part) => part.type)]).toEqual([true, ["text", "file"]])
  expect(await h.harness.file(id, back.id, 1, { by: CEO })).toMatchObject({ mime: IMAGE.mime, name: IMAGE.name })
  await h.harness.setCostCap(id, 20, { by: CEO })
  await waitFor(() => same(texts(h, id).slice(-1), ["after the raise"]) && status(h, id) === "idle", {
    what: "the held turn",
  })
  expect(lastImages(fake.requests().at(-1)!)).toEqual([dataUrl(IMAGE)])
})

test("the cap's cut takes back a queued message an earlier job of the run delivered, so no turn answers it over the cap", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Working", hold: true }, PRICEY, free("after the raise"), free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const records = spyOn(moves, "writeTakenBack")
  onTestFinished(() => records.mockRestore())
  const { id } = await start(h)
  gate.watch(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  expect(await h.harness.queue(id, "queued two", { by: CEO })).toBe("queued")
  await waitFor(() => texts(h, id, "user").includes("queued two"), { what: "the queued message in the run" })
  // The worker dies: its retry resumes the reply, delivers nothing, and its charge crosses the cap.
  gate.watch(h)
  process.kill(-h.registry.get(id)!.pgid, "SIGKILL")
  await waitFor(() => atTheHold(h, id, 6), { what: "the hold" })
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(2)
  // Recorded before the withdraws until it is back in the run, shown unread, so an office stop meanwhile loses none.
  const folder = h.office.paths.sessionDir(id)
  await waitFor(() => moves.readTakenBack(folder) === null, { what: "the record cleared" })
  expect(records.mock.calls).toEqual([[folder, h.store.getSession(id)!.run_ids.at(-1)!], [folder, null]])
  await h.harness.setCostCap(id, 20, { by: CEO })
  await waitFor(() => same(texts(h, id).slice(-1), ["after the raise"]) && status(h, id) === "idle", {
    what: "the held turn",
  })
  expect(fake.requests()).toHaveLength(3)
  expect(await times(fake, 3, "queued two")).toBe(1)
})

test("a message the reply read before the cap cut it stays read, and isn't sent again", async () => {
  const fake = await fakeLlm()
  const echoes = { tool_calls: [ECHO], usage: { prompt_tokens: 0, completion_tokens: 0 }, hold: 30 }
  fake.script(echoes, { ...PRICEY, match: "more" }, free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id } = await start(h)
  gate.watch(h)
  // The reply reads the steer before its second model call, whose charge crosses the cap.
  await steeredBeforeCut(h, fake, id)
  await waitFor(() => atTheHold(h, id, 6), { what: "the hold" })
  expect(await times(fake, 2, "more")).toBe(1)
  await h.harness.setCostCap(id, 20, { by: CEO })
  await waitFor(() => status(h, id) === "idle" && !running(h.registry, id), { what: "idle after the raise" })
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(2)
  expect(texts(h, id, "user")).toEqual(["hi", "more"])
  expect(gate.stops()).toBe(0)
})

test("End over the cap with a message the cut took back ends at once, with no model call", async () => {
  const fake = await fakeLlm()
  fake.script({ ...PRICEY, hold: 30 }, free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id } = await start(h)
  gate.watch(h)
  await steeredBeforeCut(h, fake, id)
  await waitFor(() => atTheHold(h, id, 6) && same(texts(h, id, "user"), ["hi", "more"]), { what: "the hold" })
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended" && !running(h.registry, id), { what: "the end" })
  expect(fake.requests()).toHaveLength(1)
})

test("End as the cap cuts the reply keeps the message the cut took back in the transcript, once, and calls no model", async () => {
  const fake = await fakeLlm()
  fake.script({ ...PRICEY, hold: 30 }, free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id } = await start(h)
  gate.watch(h)
  await steeredBeforeCut(h, fake, id)
  // End lands as the cut does, before the cut reply's worker rests and the message goes back.
  await waitFor(() => gate.cuts() === 1, { what: "the cut" })
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended" && !running(h.registry, id), { what: "the end" })
  // Shown once, never answered: End's take reads it with the close, as any message waiting when a chat ends.
  expect(texts(h, id, "user")).toEqual(["hi", "more"])
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(1)
})

test("End as the cap cuts the reply sends the message the cut took back after End's interrupt and before its close", async () => {
  const fake = await fakeLlm()
  fake.script({ ...PRICEY, hold: 30 }, free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id } = await start(h)
  gate.watch(h)
  await steeredBeforeCut(h, fake, id)
  await waitFor(() => gate.cuts() === 1, { what: "the cut" })
  // What End gives the run, in order: to the worker at work, or in the job it spawns.
  const named = (delivery: Delivery) =>
    delivery.op === "send" ? `send ${delivery.key?.split(":")[0]}` : `${delivery.op} ${"inbox" in delivery ? delivery.inbox : ""}`
  const worker = h.registry.get(id)
  const given: string[] = []
  if (worker !== undefined) {
    const deliver = worker.deliver.bind(worker)
    worker.deliver = (delivery) => {
      given.push(named(delivery))
      return deliver(delivery)
    }
  }
  const before = h.jobs.length
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended" && !running(h.registry, id), { what: "the end" })
  given.push(...h.jobs.slice(before).flatMap((job) => job.deliver.map(named)))
  // The interrupt stops a reply the message would start before its model call; the close then reads it unanswered.
  const at = (op: string) => given.findIndex((each) => each.startsWith(op))
  expect(at("interrupt")).toBeGreaterThanOrEqual(0)
  expect(at("interrupt") < at("send cap_held") && at("send cap_held") < at("close")).toBe(true)
  expect(texts(h, id, "user")).toEqual(["hi", "more"])
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(1)
})

test("a chat that ended over its cost cap shows each message its run never read as not sent", async () => {
  const fake = await fakeLlm()
  fake.script(PRICEY, free("spare"))
  const { h, gate } = await cappedHarness(fake)
  const { id, run_ids } = await start(h)
  gate.watch(h)
  await h.harness.prompt(id, "hi")
  await waitFor(() => atTheHold(h, id, 6), { what: "the hold" })
  // Over the cap it waits unread, in a job that only delivers.
  expect(await h.harness.prompt(id, "held")).toBe("queued")
  await waitFor(() => texts(h, id, "user").includes("held") && !running(h.registry, id), { what: "it in the run" })
  const runId = run_ids.at(-1)!
  /** The `unread`, `queued` and `not_sent` of each user message `read` holds, by its text. */
  const users = (read: readonly Message[]) =>
    Object.fromEntries(
      read
        .filter((m) => m.role === "user")
        .map((m) => [m.parts.find((p) => p.type === "text")?.text, [m.unread, m.queued, m.not_sent ?? null]]),
    )
  expect(users(await h.harness.messages(id))).toEqual({ hi: [false, false, null], held: [true, false, null] })
  // As End leaves a chat over its cap that it cancelled with no turn to read what waits.
  h.store.endRun(runId, ENDED_OVER_CAP)
  h.store.updateSession(id, { status: "ended", waiting_on: [], capped: false })
  const why = "the chat ended over its cost cap"
  const ended = { hi: [false, false, null], held: [false, false, why] }
  expect(users(await h.harness.messages(id))).toEqual(ended)
  expect(users((await h.harness.messagesPage(id, 50, null))!.messages)).toEqual(ended)
  // A chat that ended another way leaves its unread messages as they are.
  h.store.db.prepare("UPDATE runs SET end_reason = ? WHERE run_id = ?").run(WORKER_STOPPED, runId)
  expect(users(await h.harness.messages(id))).toEqual({ hi: [false, false, null], held: [true, false, null] })
})

// --- provider changes -----------------------------------------------------------------------

test("a turn after the office's login was saved again, of the same kind, moves its run to it", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Two." })
  const h = await makeHarness(fake, { llmConfig: { api_key: "sk-old-key-0123456789" } })
  const { id } = await start(h)
  await h.harness.prompt(id, "first")
  await waitFor(() => same(texts(h, id), ["One."]) && status(h, id) === "idle", { what: "the first reply" })
  await asleep(h, id)
  const before = h.jobs.length
  await resave(h, fake)
  expect(await h.harness.prompt(id, "second", { by: "lan" })).toBe("turn")
  await waitFor(() => same(texts(h, id), ["One.", "Two."]) && status(h, id) === "idle", {
    what: "the reply on the new connection",
  })
  expect(await authors(h, id)).toEqual({ first: "ngocbh", second: "lan" })
  const store = h.office.connections.store
  // Its first call finds the name holds another login, and the run is advanced again onto it.
  expect(h.jobs.slice(before).map((job) => [job.kind, job.connections, job.rebind])).toEqual([
    ["advance", store.path, {}],
    ["advance", store.path, { [OFFICE]: OFFICE }],
  ])
  expect(fake.authorizations().at(-1)).toBe(`Bearer ${store.secrets(store.require(OFFICE).id)[0]}`)
  expect(h.store.getSession(id)!.run_ids).toHaveLength(1)
  expect(texts(h, id, "user")).toEqual(["first", "second"])
})

test("a key rotated on the office's connection keeps the run, and its next call sends the new key", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Two." })
  const h = await makeHarness(fake, { llmConfig: { api_key: "sk-old-key-0123456789" } })
  const { id } = await start(h)
  await h.harness.prompt(id, "first")
  await waitFor(() => same(texts(h, id), ["One."]) && status(h, id) === "idle", { what: "the first reply" })
  const store = h.office.connections.store
  const before = store.require(OFFICE).id
  await store.add(OFFICE, fakeLogin(fake, { api_key: "sk-new-key-0123456789" }))
  expect(store.require(OFFICE).id).toBe(before)
  await h.harness.connectionsChanged()
  await h.harness.prompt(id, "second")
  await waitFor(() => same(texts(h, id), ["One.", "Two."]) && status(h, id) === "idle", { what: "the second reply" })
  expect(h.store.getSession(id)!.run_ids).toHaveLength(1)
  expect(fake.authorizations().at(0)).toBe("Bearer sk-old-key-0123456789")
  expect(fake.authorizations().at(-1)).toBe("Bearer sk-new-key-0123456789")
})

test("ending while another connection takes over ends the session", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "spare" })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await resave(h, fake)
  expect(await h.harness.prompt(id, "hi")).toBe("turn")
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
})

// --- failures -------------------------------------------------------------------------------

/** A `failed` result frame of run `runId`, failed with `failure`. */
function failedResult(runId: string, failure: Record<string, unknown>): Frame {
  return { type: "result", status: "failed", run_id: runId, output: null, failure, waits: [] }
}

test("a failed run says so and starts a new run", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500 }, { content: "Back." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await waitFor(() => h.store.getSession(id)!.run_ids.length === 2 && status(h, id) === "idle", {
    what: "the new run",
  })
  const [error, ...rest] = errors(h, id)
  expect(rest).toEqual([])
  expect(error).toStartWith("The reply failed (")
  expect(error).toEndWith('Your message is kept: send any message, such as "go on", to try again.')
  expect(texts(h, id)).toEqual([])
  // The notice is never in the transcript.
  expect((await h.harness.messages(id)).flatMap((m) => m.parts.filter((p) => p.type === "error"))).toEqual([])
  await h.harness.prompt(id, "again")
  await waitFor(() => same(texts(h, id).slice(-1), ["Back."]), { what: "the reply" })
})

test("a message sent during a reply that then fails is answered by the fresh run", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500, hold: true }, { content: "Got it." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  expect(await h.harness.prompt(id, "more")).toBe("steer")
  fake.release()
  // The reply failed at its first model call, so it never read the message, which moves to the fresh run.
  await waitFor(
    () => h.store.getSession(id)!.run_ids.length === 2 && same(texts(h, id), ["Got it."]) && status(h, id) === "idle",
    { what: "the fresh run's reply" },
  )
  expect(errors(h, id)).toHaveLength(1)
  expect(errors(h, id)[0]).toStartWith("The reply failed (")
  expect(await asked(fake, 2)).toContain("more")
})

/** The user messages a client that read session `sid` as `read` then holds after the live events `events`, merged as its
 *  store merges them, in id order: each as its id, text and whether it is unread. */
function heldUsers(read: readonly Message[], events: readonly LiveEvent[], sid: string): [string, string, unknown][] {
  const held = new Map(read.map((message) => [message.id, structuredClone(message)]))
  for (const { type, session_id, data } of events) {
    if (session_id !== sid) continue
    if (type === "message.removed") held.delete(data.id as string)
    if (type !== "message.updated") continue
    const { parts, ...rest } = structuredClone(data) as unknown as Message
    const local = held.get(rest.id)
    if (local === undefined) held.set(rest.id, { ...rest, parts })
    else Object.assign(local, rest, { parts: parts.length > 0 ? parts : local.parts })
  }
  return [...held.values()]
    .filter((message) => message.role === "user")
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((message) => [message.id, message.parts.map((part) => (part.type === "text" ? part.text : "")).join(""), message.unread])
}

test("a message the fresh run of a failed reply takes over replaces its old copy for clients, unread until read", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 500, hold: true }, { content: "Got it." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "hi")
  await fake.waitForRequests(1)
  await replyRunning(h)
  // A client that read the chat now, and every live event after.
  const read = await h.harness.messages(id)
  const from = h.lives.length
  expect(await h.harness.prompt(id, "more")).toBe("steer")
  const [old] = h.store.getSession(id)!.run_ids
  const [sent, said, unread] = heldUsers(read, h.lives.slice(from), id).at(-1)!
  expect([sent.startsWith(`${old}:`), said, unread]).toEqual([true, "more", true])
  fake.release()
  await waitFor(
    () => h.store.getSession(id)!.run_ids.length === 2 && same(texts(h, id), ["Got it."]) && status(h, id) === "idle",
    { what: "the fresh run's reply" },
  )
  const fresh = h.store.getSession(id)!.run_ids[1]!
  const shown = (await h.harness.messages(id)).filter((message) => message.role === "user")
  expect(shown.map((message) => [message.id.split(":")[0], message.unread])).toEqual([
    [old, false],
    [fresh, false],
  ])
  // The old copy is gone, and the fresh run's shows once, read.
  expect(heldUsers(read, h.lives.slice(from), id)).toEqual(heldUsers(shown, [], id))
})

test("a chat read that shows a message unread tells the live relay, so its read is always published", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Working", hold: true }, { content: "Rome." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await h.harness.prompt(id, "Plan the trip.")
  await fake.waitForRequests(1)
  await replyRunning(h)
  expect(await h.harness.prompt(id, "Also mention Rome.")).toBe("steer")
  const told = spyOn(h.live, "unreadShown")
  onTestFinished(() => told.mockRestore())
  const read = await h.harness.messages(id)
  const unread = read.filter((message) => message.unread).map((message) => message.id)
  expect(unread).toHaveLength(1)
  expect(told.mock.calls).toEqual([[h.store.getSession(id)!.run_ids.at(-1)!, unread[0]!]])
  // An ended session's runs are forgotten: a read of it holds nothing for the relay.
  const stored = h.store.getSession.bind(h.store)
  const ended = spyOn(h.store, "getSession").mockImplementation((sid) => {
    const found = stored(sid)
    return found && { ...found, status: "ended" }
  })
  told.mockClear()
  expect((await h.harness.messages(id)).filter((message) => message.unread)).toHaveLength(1)
  ended.mockRestore()
  expect(told.mock.calls).toEqual([])
  fake.release()
  await waitFor(() => same(texts(h, id).slice(-1), ["Rome."]) && status(h, id) === "idle", { what: "the reply" })
})

test("a chat's page is what the whole read cuts, and the relay hears which of it show unread", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "One." }, { content: "Two." }, { content: "Working", hold: true }, { content: "Rome." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  for (const [text, reply] of [["first", "One."], ["second", "Two."]]) {
    await h.harness.prompt(id, text)
    await waitFor(() => texts(h, id).includes(reply) && status(h, id) === "idle", { what: `the reply ${reply}` })
  }
  await h.harness.prompt(id, "Plan the trip.")
  await fake.waitForRequests(3)
  // The third reply's start, not the first's: the two turns before already started theirs.
  await replyRunning(h, 3)
  expect(await h.harness.prompt(id, "Also mention Rome.")).toBe("steer")
  const told = spyOn(h.live, "unreadShown")
  onTestFinished(() => told.mockRestore())
  const whole = await h.harness.messages(id)
  told.mockClear()
  const page = await h.harness.messagesPage(id, 2, null)
  expect(page).toEqual(pageOf(whole, 2, null))
  const unread = page!.messages.filter((message) => message.unread).map((message) => message.id)
  expect(unread).toHaveLength(1)
  expect(told.mock.calls).toEqual([[h.store.getSession(id)!.run_ids.at(-1)!, unread[0]!]])
  expect(await h.harness.messagesPage(id, 3, page!.next)).toEqual(pageOf(whole, 3, page!.next))
  expect(await h.harness.messagesPage(id, 3, `${h.store.getSession(id)!.run_ids[0]}:000000999999`)).toBeNull()
  fake.release()
  await waitFor(() => same(texts(h, id).slice(-1), ["Rome."]) && status(h, id) === "idle", { what: "the reply" })
})

test("a failed reply is no longer the running reply", async () => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const scripted = workers[0]!
  const { worker, handlers } = scripted
  /** Sends `text` and answers its delivery as the run taking it at `seq`; resolves to its reply. */
  const sent = async (text: string, seq: number) => {
    const reply = h.harness.prompt(s.id, text)
    await waitFor(() => scripted.deliveries.length === seq, { what: `the send of ${text}` })
    handlers.deliverReply(worker, { type: "deliver_reply", id: scripted.deliveries[seq - 1]!.id, seq })
    return reply
  }
  handlers.event(worker, { type: "event", name: "NodeStarted", data: { node_id: "chat#0/reply" } })
  expect(await sent("more", 1)).toBe("steer")
  const failure = { node_id: "chat#0/reply", message: "boom" }
  handlers.event(worker, { type: "event", name: "NodeFailed", data: { failure } })
  expect(await sent("again", 2)).not.toBe("steer")
})

test("run finished hooks never see the model key", async () => {
  const h = await keyed(await fakeLlm())
  const workers = scriptedWorker(h)
  const seen: Frame[] = []
  h.hooks.runFinished.push((_s, _runId, result) => void seen.push(result as Frame))
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  // Not the reply: a failed reply starts a fresh run, and this run's failure fails the session.
  const failure = {
    node_id: "chat",
    message: `1 validation error: api_key Input: '${SENTINEL}'`,
    details: [{ input: { api_key: SENTINEL } }, SENTINEL],
  }
  handlers.result(worker, failedResult(s.run_ids[0]!, failure))
  handlers.exited(worker, 1)
  await waitFor(() => seen.length === 1, { what: "the run's end" })
  expect(JSON.stringify(seen)).not.toContain(SENTINEL)
  const reported = seen[0]!.failure as typeof failure
  expect(reported.message).toBe("1 validation error: api_key Input: '[redacted]'")
  expect(reported.details).toEqual([{ input: { api_key: "[redacted]" } }, "[redacted]"])
})

test("a failed session says why without the model key", async () => {
  const h = await keyed(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  const message = `bad key ${SENTINEL} ${"x".repeat(900)}`
  const failure = { node_id: "chat", cause_type: "AuthenticationError", message }
  handlers.result(worker, failedResult(s.run_ids[0]!, failure))
  handlers.exited(worker, 1)
  await waitFor(() => status(h, s.id) === "failed", { what: "the failure" })
  const [error, ...rest] = errors(h, s.id)
  expect(rest).toEqual([])
  expect(error).toStartWith("The session failed (AuthenticationError: bad key [redacted] xxx")
  expect(error).not.toContain(SENTINEL)
  expect(error!.length).toBeLessThan(600)
  expect(error).toEndWith("Start a new chat.")
})

test("a session failed by yian's auth error names no file", async () => {
  const h = await keyed(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  // yian's store errors name the auth file, and a recorded failure keeps only the error's name, AuthError.
  const file = h.office.connections.store.path
  const message = `Credential storage at ${file} must be private to its owner; fix it with: chmod 600 ${file}`
  handlers.result(worker, failedResult(s.run_ids[0]!, { node_id: "chat", cause_type: "AuthError", message }))
  handlers.exited(worker, 1)
  await waitFor(() => status(h, s.id) === "failed", { what: "the failure" })
  expect(errors(h, s.id)).toEqual([`The session failed (AuthError: ${SIGN_IN_UNUSABLE}). Start a new chat.`])
})

test("a chat whose flow doesn't load says so, names the flow and says where to see why", async () => {
  const fake = await fakeLlm()
  // As it was before its model named a provider.
  const older = COMPACT_HISTORY.replace("provider: Optional(str), ", "").replace(/ +provider: .*\n/u, "")
  expect(older).not.toContain("provider:")
  const h = await makeHarness(fake, { files: { "shared/flows/compact_history.yaml": older } })
  const s = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, s.id) === "failed", { what: "the failure" })
  const [error, ...rest] = errors(h, s.id)
  expect(rest).toEqual([])
  expect(error).toStartWith("The session failed (LoadError: ")
  expect(error).toEndWith("). Its flow shared/flows/chat.yaml doesn't load: `opencorp doctor` says why. Start a new chat once it does.")
  expect(fake.requests()).toEqual([])
})

/** Prompts session `id` `n` times with a 7,000-character message, waiting for each reply: five such turns are over
 *  the template's 32,000-character budget, so the sixth turn folds the oldest. */
async function longTurns(h: Harness, id: string, n: number): Promise<void> {
  for (let k = 0; k < n; k++) {
    await h.harness.prompt(id, `p${k}`.padEnd(7000, "p"))
    await waitFor(() => texts(h, id).length === k + 1 && status(h, id) === "idle", { what: `reply ${k + 1}` })
  }
}

/** Waits until session `id`'s actor sees its summarizer run: the model getting the request shows only the worker's
 *  side, and a command sent after this finds the fold running. */
async function folding(h: Harness, id: string): Promise<void> {
  const runId = h.store.getSession(id)!.run_ids.at(-1)!
  const nodes = () => h.harness.live().runs.get(runId)?.nodes ?? []
  await waitFor(() => nodes().some((node) => staticPathOf(node) === MAIN_CHAT.summarizer), {
    what: "the fold",
  })
}

const OKS = Array.from({ length: 5 }, () => ({ content: "ok" }))
const SUMMARIZER = "You keep a running summary"
const SUMMARIZE = "chat#3/context/compacted/folded/summarize"

test.each([
  [500, 'Your message is kept: send any message, such as "go on", to try again.', true],
  [400, "What you sent since the last reply was left out: change it, or send it again.", false],
])("a fold that fails with a %d says so and starts a new run", async (error, ending, kept) => {
  const fake = await fakeLlm()
  fake.script(...OKS, { match: SUMMARIZER, error }, { match: SUMMARIZER, content: "SUMMARY" }, { content: "Back." })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await longTurns(h, id, 5)
  await h.harness.prompt(id, "sixth")
  await waitFor(() => h.store.getSession(id)!.run_ids.length === 2 && status(h, id) === "idle", {
    what: "the new run",
  })
  const [notice, ...rest] = errors(h, id)
  expect(rest).toEqual([])
  expect(notice).toStartWith("Summarizing the older messages failed (")
  expect(notice).toEndWith(ending)
  expect(h.logs.some((line) => line.includes("its context failed at chat/context/compacted/folded/summarize ("))).toBe(
    true,
  )
  await h.harness.prompt(id, "again")
  await waitFor(() => same(texts(h, id).slice(-1), ["Back."]), { what: "the reply" })
  expect(JSON.stringify(fake.requests().at(-1)!.messages).includes("sixth")).toBe(kept)
  const last = fake.requests().at(-1)!.messages as { role: string; content: unknown }[]
  // The summary leads the first user message: Yian's vLLM client joins the user turns after it, a blank line between.
  expect(last[0]!.role).toBe("system")
  expect(String(last[1]!.content).split("\n\n")[0]).toEndWith('"SUMMARY"')
  expect(last.at(-1)!.role).toBe("user")
  expect(String(last.at(-1)!.content)).toContain("again")
})

test("a finished turn over budget leaves the session idle", async () => {
  const fake = await fakeLlm()
  fake.script(...OKS)
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await longTurns(h, id, 5)
  await asleep(h, id)
  expect(status(h, id)).toBe("idle")
  expect(fake.requests()).toHaveLength(5)
})

test("esc during a fold stops it at once: the summary and the history stay as they were, and the reply calls no model", async () => {
  const fake = await fakeLlm()
  fake.script(...OKS, { match: SUMMARIZER, content: "S", hold: true }, { match: SUMMARIZER, content: "SUMMARY" }, {
    content: "Back.",
  })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await longTurns(h, id, 5)
  await h.harness.prompt(id, "sixth")
  await folding(h, id)
  expect(status(h, id)).toBe("busy")
  await h.harness.interrupt(id)
  // The summarizer's call is cut, never released.
  await waitFor(() => same(texts(h, id).slice(-1), ["[interrupted]"]) && status(h, id) === "idle", {
    what: "the stopped turn",
  })
  expect(fake.requests()).toHaveLength(6)
  // The reply's Stop first, then the summarizer's cut, then the reply cut by that Stop as it opened.
  const cuts = interrupts(runLog(h, id)).map((cut) => [cut.inbox, cut.nodes])
  expect(cuts).toEqual([
    ["messages", []],
    ["fold_stop", ["chat#5/context/compacted/folded/summarize"]],
    ["messages", ["chat#5/reply"]],
  ])
  // Nothing was folded: the next turn's fold reads the first turn again, with no summary yet.
  await h.harness.prompt(id, "again")
  await waitFor(() => same(texts(h, id).slice(-1), ["Back."]), { what: "the next reply" })
  const fold = JSON.stringify(fake.requests()[6]!.messages)
  expect(fold).toContain("You keep a running summary")
  expect(fold).toContain("p0")
  // The summary leads the first user message: Yian's vLLM client joins the user turns after it, a blank line between.
  const summary = String((fake.requests()[7]!.messages as { content: unknown }[])[1]!.content).split("\n\n")[0]
  expect(summary).toEndWith('"SUMMARY"')
})

test("esc on a fold whose connection was removed after it called its model ends the turn, though its worker died; the next turn and its fold run on the connection switched to, in the same run", async () => {
  const fake = await fakeLlm()
  // The fold's first call is cut short, which Yian records and tries again.
  const cut = { match: SUMMARIZER, content: "S", cut: true } as const
  fake.script(...OKS, cut, { match: SUMMARIZER, content: "S", hold: true }, { match: SUMMARIZER, content: "SUMMARY" }, {
    content: "Back.",
  })
  const h = await makeHarness(fake, { connections: { second: "stub-2", third: "stub-3" } })
  const { id } = await start(h, { connection: "second" })
  await longTurns(h, id, 5)
  await h.harness.prompt(id, "sixth")
  await fake.waitForRequests(7, 30_000)
  await folding(h, id)
  await h.office.connections.remove("second")
  // The worker dies with Esc's interrupts unread, so the next one, which can't have the connection, gets them.
  const worker = h.registry.get(id)!
  const delivered = spyOn(worker, "deliver")
  process.kill(-worker.pgid, "SIGSTOP")
  const esc = h.harness.interrupt(id)
  // Esc also moves the chat off the removed connection, which the worker is told first.
  const interrupts = () => delivered.mock.calls.filter(([delivery]) => delivery.op === "interrupt")
  await waitFor(() => interrupts().length === 2, { what: "Esc's interrupts" })
  process.kill(-worker.pgid, "SIGKILL")
  await esc
  await waitFor(() => same(texts(h, id).slice(-1), ["[interrupted]"]) && status(h, id) === "idle", {
    what: "the turn's end",
  })
  const ended = (kind: string) =>
    [...iterRunRecords(runLog(h, id), { kinds: ["node_step"] })].flatMap(({ nodeId, envelope }) => {
      const { step } = envelope.record as unknown as { step: { kind: string } }
      return step.kind === kind ? [nodeId] : []
    })
  // The fold had called its model, and ended on the interrupt; the reply never started its own.
  const fold = "chat#5/context/compacted/folded/summarize"
  expect(ended("model_call").filter((node) => node === fold)).toHaveLength(1)
  expect(ended("interrupted")).toContain(fold)
  expect(fake.requests()).toHaveLength(7)
  await h.harness.setModel(id, "third", "stub-3")
  await h.harness.prompt(id, "again")
  await waitFor(() => same(texts(h, id).slice(-1), ["Back."]) && status(h, id) === "idle", { what: "the next reply" })
  expect(fake.requests().slice(7).map((request) => request.model)).toEqual(["stub-3", "stub-3"])
  // Nothing was folded: the next turn's fold reads the first turn again.
  expect(JSON.stringify(fake.requests()[7]!.messages)).toContain("p0")
  expect([h.store.getSession(id)!.run_ids.length, errors(h, id)]).toEqual([1, []])
})

test("end during a fold ends without a reply call", async () => {
  const fake = await fakeLlm()
  fake.script(...OKS, { match: SUMMARIZER, content: "S", hold: true }, { content: "spare" })
  const h = await makeHarness(fake)
  const { id } = await start(h)
  await longTurns(h, id, 5)
  await h.harness.prompt(id, "sixth")
  await folding(h, id)
  await h.harness.end(id)
  fake.release()
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  expect(fake.requests()).toHaveLength(6)
})

test("a context failure before its turn took a message fails the session", async () => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  const failure = { node_id: "chat#0/context/compacted/folded/summarize", cause_type: "ProviderError", message: "boom" }
  handlers.result(worker, failedResult(s.run_ids[0]!, failure))
  handlers.exited(worker, 1)
  await waitFor(() => status(h, s.id) === "failed", { what: "the failure" })
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(errors(h, s.id).filter((e) => e.startsWith("Summarizing"))).toEqual([])
  expect(
    h.logs.some((line) =>
      line.includes("its run ended (failed at chat/context/compacted/folded/summarize: ProviderError)"),
    ),
  ).toBe(true)
})

test("a fresh run whose context fails before its take fails the session", async () => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  handlers.event(worker, { type: "event", name: "NodeSucceeded", data: { node_id: "chat#3/heard" } })
  handlers.result(worker, failedResult(s.run_ids[0]!, { node_id: SUMMARIZE, cause_type: "ProviderError", message: "a" }))
  handlers.exited(worker, 1)
  await waitFor(() => workers.length === 2, { what: "the fresh run" })
  const fresh = h.store.getSession(s.id)!.run_ids[1]!
  const second = workers[1]!
  const failure = { node_id: "chat#0/context/compacted/folded/summarize", cause_type: "ProviderError", message: "b" }
  second.handlers.result(second.worker, failedResult(fresh, failure))
  second.handlers.exited(second.worker, 1)
  await waitFor(() => status(h, s.id) === "failed", { what: "the failure" })
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(2)
  const [notice, ended, ...rest] = errors(h, s.id)
  expect(rest).toEqual([])
  expect(notice).toStartWith("Summarizing the older messages failed (")
  expect(ended).toStartWith("The session failed (")
  expect(
    h.logs.some((line) =>
      line.includes("its run ended (failed at chat/context/compacted/folded/summarize: ProviderError)"),
    ),
  ).toBe(true)
})

test("a context failure in another iteration than the take fails the session", async () => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  handlers.event(worker, { type: "event", name: "NodeSucceeded", data: { node_id: "chat#3/heard" } })
  const failure = { node_id: "chat#2/context/compacted/folded/summarize", cause_type: "ProviderError", message: "a" }
  handlers.result(worker, failedResult(s.run_ids[0]!, failure))
  handlers.exited(worker, 1)
  await waitFor(() => status(h, s.id) === "failed", { what: "the failure" })
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
})

test("a context failure other than the summarizer says the reply failed", async () => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  handlers.event(worker, { type: "event", name: "NodeSucceeded", data: { node_id: "chat#2/heard" } })
  const failure = { node_id: "chat#2/context", cause_type: "EvaluationError", message: "bad" }
  handlers.result(worker, failedResult(s.run_ids[0]!, failure))
  handlers.exited(worker, 1)
  await waitFor(() => workers.length === 2, { what: "the fresh run" })
  const [notice, ...rest] = errors(h, s.id)
  expect(rest).toEqual([])
  expect(notice).toStartWith("The reply failed (")
  expect(h.logs.some((line) => line.includes("its context failed at chat/context (EvaluationError)"))).toBe(true)
})

test.each([
  ["chat#0/route", "failed at chat/route: EvaluationError"],
  ["chat#0/x y\nSENTINEL", "failed at a node: EvaluationError"],
])("a failed run names its node and error type in the log [%s]", async (nodeId, said) => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  const failure = { node_id: nodeId, cause_type: "EvaluationError", message: "SENTINEL-TEXT" }
  handlers.result(worker, failedResult(s.run_ids[0]!, failure))
  handlers.exited(worker, 1)
  await waitFor(() => status(h, s.id) === "failed", { what: "the failure" })
  expect(h.logs.some((line) => line.includes(`its run ended (${said})`))).toBe(true)
  expect(h.logs.join("\n")).not.toContain("SENTINEL")
})

test("a failed runs log never names the model key in its node", async () => {
  const h = await keyed(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const { worker, handlers } = workers[0]!
  handlers.result(worker, failedResult(s.run_ids[0]!, { node_id: `chat#0/${SENTINEL}`, cause_type: "ProviderError" }))
  handlers.exited(worker, 1)
  await waitFor(() => status(h, s.id) === "failed", { what: "the failure" })
  expect(h.logs.some((line) => line.includes("its run ended (failed at a node: ProviderError)"))).toBe(true)
  expect(h.logs.join("\n")).not.toContain(SENTINEL)
})

test("a session whose worker keeps dying says so", async () => {
  const h = await makeHarness(await fakeLlm())
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  workers[0]!.handlers.exited(workers[0]!.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the retry" })
  workers[1]!.handlers.exited(workers[1]!.worker, 1)
  await waitFor(() => status(h, s.id) === "failed", { what: "the failure" })
  expect(errors(h, s.id)).toEqual([
    "The session failed (its worker stopped or couldn't start; see the office log). Start a new chat.",
  ])
})

/** Whether `nodes` holds a reply node. */
function replying(nodes: readonly string[] | undefined): boolean {
  return (nodes ?? []).some((n) => n.endsWith("/reply"))
}

test("the harness gives run logs its live runs", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello.", hold: true })
  const h = await makeHarness(fake)
  const s = await start(h)
  const runId = s.run_ids[0]!
  await h.harness.prompt(s.id, "hi")
  await fake.waitForRequests(1, 30_000)
  await waitFor(() => replying(h.harness.live().runs.get(runId)?.nodes), { what: "the reply's start" })
  expect(h.harness.live().runs.get(runId)!.status).toBe("running")
  // Its running nodes come only from the harness's memory.
  const listed = h.office.runs.page().runs.find((r) => r.run_id === runId)
  expect([listed?.status, replying(listed?.current_nodes)]).toEqual(["running", true])
  fake.release()
  await waitFor(() => status(h, s.id) === "idle", { what: "the next turn" })
})

test("the harness actors tell the office when their run changed", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello.", hold: true })
  const h = await makeHarness(fake)
  const sub = h.office.bus.subscribe(null, { types: ["run.updated"] })
  const s = await start(h)
  const runId = s.run_ids[0]!
  await h.harness.prompt(s.id, "hi")
  await fake.waitForRequests(1, 30_000)
  const seen: RunUpdated[] = []
  await waitFor(
    async () => {
      while (sub.queued > 0) {
        const item = await sub.next(0)
        if (item !== null && item !== PING) seen.push(item[1].data as RunUpdated)
      }
      return seen.some((u) => u.run_id === runId && replying(u.current_nodes))
    },
    { what: "the run's run.updated" },
  )
  fake.release()
  await waitFor(() => status(h, s.id) === "idle", { what: "the next turn" })
})

test("a profile manager spec has only the profile tools and no workspace", async () => {
  const h = await makeHarness(await fakeLlm())
  // Its folder is the company's own, which no chat's workspace may be: a profile manager has none to check.
  const s = await stored(h, { kind: "profile_manager", cwd: h.office.paths.company, status: "starting" })
  const spec = await h.harness.spec(s)
  expect([spec.flow, spec.workspace, spec.memories]).toEqual(["profile_manager.yaml", undefined, {}])
  // The office's own flow, written to the session's folder: its runs' code root.
  expect(spec.root).toBe(path.join(h.office.paths.sessionDir(s.id), "flow"))
  const groups = spec.groups({ session: s, runId: "run-1" })
  expect(Object.entries(groups).map(([group, tools]) => [group, Object.keys(tools)])).toEqual([
    ["profile", ["read", "propose_edit"]],
  ])
  expect(((await groups.profile!.read!.call({})) as { text: string }).text).toBe("# Minh, Engineer\n")
})

test("start run starts a stored starting session and refuses one that is not starting", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Hello." })
  const h = await makeHarness(fake)
  const s = await stored(h, { status: "starting" })
  const starting = h.harness.startRun(s.id)
  // Claimed at once: a second call while the first starts would start a second run.
  const twice = await rejection(h.harness.startRun(s.id))
  expect([twice.status, twice.code, twice.message]).toEqual([409, "live", `session ${s.id} is already starting`])
  const runId = await starting
  expect(h.store.getSession(s.id)!.run_ids).toEqual([runId])
  expect(h.store.getRun(runId)).toMatchObject({ driver: CEO, replacesRunId: null })
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  const again = await rejection(h.harness.startRun(s.id))
  expect([again.status, again.code, again.message]).toEqual([409, "live", `session ${s.id} is idle`])
  await h.harness.prompt(s.id, "hi")
  await waitFor(() => same(texts(h, s.id), ["Hello."]), { what: "the reply" })
  const missing = await rejection(h.harness.startRun(newId()))
  expect([missing.status, missing.code]).toEqual([404, "not_found"])
})

test("a reopened session starts a fresh run seeded from its last run and driven by its opener", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "First." }, { content: "Second." })
  const h = await makeHarness(fake, { files: LAN })
  const s = await start(h)
  const [first] = s.run_ids
  await h.harness.prompt(s.id, "remember-this-text")
  await waitFor(() => same(texts(h, s.id), ["First."]) && status(h, s.id) === "idle", { what: "the reply" })
  await h.harness.end(s.id)
  await waitFor(() => status(h, s.id) === "ended", { what: "the end" })
  await asleep(h, s.id)
  h.store.updateSession(s.id, { status: "starting", opened_by: "lan" })
  const second = await h.harness.startRun(s.id)
  expect(h.store.getSession(s.id)!.run_ids).toEqual([first!, second])
  expect(h.store.getRun(first!)!.driver).toBe(CEO)
  expect(h.store.getRun(second)).toMatchObject({ driver: "lan", replacesRunId: null })
  await waitFor(() => status(h, s.id) === "idle", { what: "the reopened run's turn" })
  await h.harness.prompt(s.id, "and now")
  // The second run's first model request holds the first run's turn.
  const request = await asked(fake, 2)
  expect(request).toContain("remember-this-text")
  expect(request).toContain("First.")
  await waitFor(() => same(texts(h, s.id), ["First.", "Second."]), { what: "the second reply" })
})

test("a reopened session whose pin was pruned still seeds its history", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "First." }, { content: "Second." })
  const h = await makeHarness(fake, { files: LAN })
  const s = await start(h)
  await h.harness.prompt(s.id, "remember-this-text")
  await waitFor(() => same(texts(h, s.id), ["First."]) && status(h, s.id) === "idle", { what: "the reply" })
  await h.harness.end(s.id)
  await waitFor(() => status(h, s.id) === "ended", { what: "the end" })
  await asleep(h, s.id)
  // HEAD moves on, so the ended session's pin is no one's.
  fs.appendFileSync(path.join(h.office.paths.company, "notes.md"), "later\n")
  await h.office.git.commit(["notes.md"], "notes")
  const pin = path.join(h.office.paths.worktrees, s.repo_commit)
  expect((await h.office.git.prune(() => [], { graceMs: 0 })).removed).toContain(s.repo_commit)
  expect(fs.existsSync(pin)).toBe(false)
  h.store.updateSession(s.id, { status: "starting", opened_by: "lan" })
  await h.harness.startRun(s.id)
  await waitFor(() => status(h, s.id) === "idle", { what: "the reopened run's turn" })
  expect(fs.existsSync(path.join(pin, ".opencorp-pin"))).toBe(true)
  await h.harness.prompt(s.id, "and now")
  const request = await asked(fake, 2)
  expect(request).toContain("remember-this-text")
  expect(request).toContain("First.")
})

test("a reopened session whose start fails leaves its earlier run untouched", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  const s = await start(h)
  const [first] = s.run_ids
  await h.harness.end(s.id)
  await waitFor(() => status(h, s.id) === "ended", { what: "the end" })
  await asleep(h, s.id)
  expect(h.store.getRun(first!)!.endReason).toBeNull()
  // Reopened in the office's own files: its spec is refused.
  h.store.updateSession(s.id, { status: "starting", cwd: h.office.paths.company })
  const error = await rejection(h.harness.startRun(s.id))
  expect([error.status, error.code]).toEqual([422, "unsafe_workspace"])
  expect(error.message).not.toContain(fs.realpathSync(h.office.paths.company))
  // The log line says which session's folder was refused.
  const company = fs.realpathSync(h.office.paths.company)
  expect(h.logs.some((line) => line.startsWith(`session ${s.id}: `) && line.includes(company))).toBe(true)
  expect(status(h, s.id)).toBe("failed")
  expect(h.store.getSession(s.id)!.run_ids).toEqual([first!])
  expect(h.store.getRun(first!)!.endReason).toBeNull()
})

test("a session whose flow fails to load fails with its run recorded as couldn't start", async () => {
  const flow = CHAT_FLOW.replace("kind: loop", "kind: bogus")
  expect(flow).not.toBe(CHAT_FLOW)
  const h = await makeHarness(await fakeLlm(), { files: { "shared/flows/chat.yaml": flow } })
  const errors = spyOn(console, "error")
  try {
    const s = await h.harness.startSession("minh", h.folder)
    const [runId] = s.run_ids
    await waitFor(() => status(h, s.id) === "failed", { what: "the session to fail" })
    // The worker's error frame failed it, not a spec the start refused.
    expect(h.kinds).toContain("chat")
    const ended = h.logs.find((line) => line.includes(`session ${s.id}: its run ended (error: `))
    expect(ended).toContain("was never made")
    expect(fs.existsSync(path.join(h.office.paths.runs, runId!, "log.jsonl"))).toBe(false)
    expect(h.store.getRun(runId!)).toMatchObject({ endReason: COULDNT_START, endedAt: expect.any(String) })
    expect(h.office.runs.page().runs.find((r) => r.run_id === runId)).toMatchObject({
      status: "failed",
      reason: COULDNT_START,
    })
    expect((await h.office.runs.detail(runId!)).run.status).toBe("failed")
    expect(errors.mock.calls.some((call) => String(call[0]).includes("has no recorded outcome"))).toBe(false)
  } finally {
    errors.mockRestore()
  }
})

/** The kinds of the records in run `runId`'s log. */
function recordKinds(h: Harness, runId: string): string[] {
  const log = path.join(h.office.paths.runs, runId, "log.jsonl")
  return fs.existsSync(log) ? [...iterRunRecords(log)].map((entry) => entry.kind) : []
}

test("abandon ends a live session with the reason and cancels its run", async () => {
  const h = await makeHarness(await fakeLlm())
  const ended = endings(h)
  const s = await start(h)
  const [runId] = s.run_ids
  await h.harness.abandon(s.id, CARD_CLOSED)
  expect(status(h, s.id)).toBe("ended")
  expect(h.store.getRun(runId!)!.endReason).toBe(CARD_CLOSED)
  await waitFor(() => recordKinds(h, runId!).includes("run_cancelled"), { what: "the run's cancel" })
  expect(ended).toEqual(["ended"])
  const late = await rejection(h.harness.abandon(s.id, CARD_CLOSED))
  expect([late.status, late.code]).toEqual([409, "not_live"])
})

test("a connection change releases the parked workers of its sessions only", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const onOffice = await start(h)
  const onSecond = await start(h, { connection: "second" })
  await waitFor(() => [onOffice, onSecond].every((s) => h.registry.get(s.id)?.parked === true), {
    what: "the workers to park",
  })
  const removed = h.registry.get(onSecond.id)!
  const kept = h.registry.get(onOffice.id)!
  await h.office.connections.remove("second")
  await h.harness.connectionsChanged()
  expect(removed.returncode).toBe(0)
  expect(h.registry.get(onSecond.id)).toBeUndefined()
  expect(h.registry.get(onOffice.id)).toBe(kept)
  expect(kept.parked).toBe(true)
})

test("the office stop leaves no parked worker", async () => {
  const h = await makeHarness(await fakeLlm())
  const s = await h.harness.startSession("minh", h.folder)
  await waitFor(() => h.registry.get(s.id)?.parked === true, { what: "the worker to park" })
  const worker = h.registry.get(s.id)!
  const began = performance.now()
  await h.harness.closeAll()
  expect(performance.now() - began).toBeLessThan(2000)
  // Let go, as an orphan: its run isn't stopped.
  expect(worker.returncode).toBe(EXIT_ORPHANED)
  expect(h.registry.get(s.id)).toBeUndefined()
  expect(livingWorkers().filter((w) => w.pid === worker.pid)).toEqual([])
  expect(status(h, s.id)).toBe("idle")
})
