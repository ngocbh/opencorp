/** The connection and model a chat runs on (Python's `tests/chat/test_session_model.py`). */
import fs from "node:fs"
import path from "node:path"
import { afterAll, describe, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import { iterRunRecords, type PoolCommitRecord, TypedValue } from "@ngocbh/yian/run"
import { OFFICE } from "@opencorp/protocol"
import { modelProblem } from "../../../src/models/check.ts"
import { LLM_CONFIG, type ScriptedReply } from "../../../src/testing/fake_llm.ts"
import { ProviderError } from "../../../src/models/provider.ts"
import { type Lister, TIMED_OUT, ownModels } from "../../../src/models/models.ts"
import { goneNote, providerNote, type SessionActor, reboundNote, refusedKey, reloginNote, stuckNote } from "../../../src/features/chat/session_actor.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { REBIND_REFUSED } from "../../../src/runtime/runs/outcomes.ts"
import type { SessionRecord } from "../../../src/runtime/store/store.ts"
import type { Delivery } from "../../../src/runtime/worker/job.ts"
import { RegistryClosed } from "../../../src/runtime/worker/spawn.ts"
import { person } from "../../company/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { CEO } from "../../server/helpers.ts"
import {
  ACCESS,
  ASK_QUESTION,
  beforeNextJob,
  breakConnection,
  type CalledConnection,
  callFinished,
  type ChatOffice,
  card,
  CHAT_FILES,
  chatOffice,
  errors,
  fakeLlm,
  fakeLogin,
  LAN,
  makeActor,
  makeHarness,
  MODELLESS_CHAT_FLOW,
  newSession,
  noWorkersLeft,
  OLDER_CHAT_FILES,
  olderOffice,
  REFRESH,
  relogin,
  replyRunning,
  resave,
  running,
  type ScriptedWorker,
  scriptedWorker,
  session,
  status,
  subscribe,
  texts,
  unreadDefault,
  waitingResult,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** The `/model` actions run `runId`'s log holds, in send order: each one's key and the model it chose. */
function modelActions(h: { office: { paths: { runs: string } } }, runId: string): [string, string][] {
  return fs
    .readFileSync(path.join(h.office.paths.runs, runId, "log.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.includes('"kind":"pool_commit"') && line.includes('"send_key":"') && line.includes('"/model"'))
    .map((line) => {
      const { send_key: key } = JSON.parse(line).payload as { send_key: string }
      return [key.split(":")[0]!, line.match(/"model":"([^"]+)"/)![1]!]
    })
}

/** The choices of the `/model` actions run `runId`'s log holds, in send order. */
function modelChoices(h: { office: { paths: { runs: string } } }, runId: string): unknown[] {
  return [...iterRunRecords(path.join(h.office.paths.runs, runId, "log.jsonl"), { kinds: ["pool_commit"] })].flatMap(({ envelope }) => {
    const value = (envelope.record as PoolCommitRecord).value
    const event = value === null ? null : TypedValue.fromWire(value).toObject()
    const [part] = ((event as { parts?: { tool?: string; arguments?: unknown }[] } | null)?.parts ?? [])
    return part?.tool === "/model" ? [part.arguments] : []
  })
}

/** Records the env of each spawn through `o`'s registry; returns them, in order. */
function recordEnvs(o: ChatOffice): Record<string, string>[] {
  const envs: Record<string, string>[] = []
  const spawn = o.registry.spawn.bind(o.registry)
  o.registry.spawn = (job, sessionDir, handlers, options) => {
    envs.push(options?.env ?? {})
    return spawn(job, sessionDir, handlers, options)
  }
  return envs
}

/** Reports a model call of `model` on `scripted`'s run that took `input` and gave `output` tokens, on `connection`
 *  (by default its job's). */
function modelCall(
  scripted: ScriptedWorker,
  model: string,
  input: number,
  output: number,
  connection?: CalledConnection | null,
): void {
  const usage = { input_tokens: input, output_tokens: output, total_tokens: input + output }
  callFinished(scripted, model, usage, { connection })
}

/** Waits for session `sid`'s first usage row; returns its model and price. */
async function charged(o: ChatOffice, sid: string): Promise<[string, number]> {
  await waitFor(() => o.office.store.listUsage(sid).length > 0, { what: "the charge" })
  const [usage] = o.office.store.listUsage(sid)
  return [usage!.model, usage!.usd]
}

type Harness = Awaited<ReturnType<typeof makeHarness>>

/** Company files in which minh's person.yaml asks for `model`. */
function wants(model: string): Record<string, unknown> {
  return { "people/minh/person.yaml": person("minh", { model }) }
}

/** Starts minh's chat in `h.folder` on `pick` and waits for its first turn; returns it as stored. */
async function start(h: Harness, pick: { connection?: string; model?: string } = {}): Promise<SessionRecord> {
  const s = await h.harness.startSession("minh", h.folder, pick)
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  return h.store.getSession(s.id)!
}

/** minh as `h`'s company has him now. */
async function minh(h: Harness) {
  return loadRepo(await h.office.git.pin(await h.office.git.head())).people.get("minh")!
}

/** A session's connection, model and note. */
function picked(s: SessionRecord): [string | null, string | null, string | null] {
  return [s.connection, s.model, s.model_note]
}

/** A choice's connection, model and note. */
function choice(c: { connection: string; model: string | null; note: string | null }) {
  return [c.connection, c.model, c.note]
}

/** Sends `text` to session `sid` through the harness and waits for its reply; returns the reply's text. */
async function tell(h: Harness, sid: string, text: string): Promise<string> {
  const n = texts(h, sid).length
  await h.harness.prompt(sid, text)
  await waitFor(() => texts(h, sid).length > n && status(h, sid) === "idle", { what: `the reply to ${text}` })
  return texts(h, sid).at(-1)!
}

/** Waits until session `sid`'s run is at rest, its worker gone or parked. */
async function rests(h: Harness, sid: string): Promise<void> {
  await waitFor(() => status(h, sid) === "idle" && !running(h.registry, sid), { what: "the chat at rest" })
}

/** Waits until session `sid`'s last reply is `reply` and it rests. */
async function settled(h: Harness, sid: string, reply: string): Promise<void> {
  await waitFor(() => texts(h, sid).at(-1) === reply, { what: `the reply ${reply}` })
  await rests(h, sid)
}

/** A side chat at rest on the question of a chat of minh's, whose one reply is "Quota."; with `updated`, opened on an
 *  older office's flow, which has since been updated and started again. */
async function sideChat(
  fake: Awaited<ReturnType<typeof fakeLlm>>,
  { updated = false, connections = {} }: { updated?: boolean; connections?: Record<string, string> } = {},
): Promise<{ h: Harness; side: string }> {
  const h = await makeHarness(fake, { questions: true, connections })
  if (updated) olderOffice(h)
  fake.script(ASK_QUESTION, { content: "Quota." })
  const { q } = await asking(h)
  const { id: side } = await h.office.cards!.openSide(q.id, "why?")
  await settled(h, side, "Quota.")
  if (updated) await h.reopen()
  return { h, side }
}

/** The connection and model of session `sid`'s current run, as its runs row records them. */
function recordOf(h: Harness, sid: string): [string | null, string | null] {
  const run = h.store.getRun(h.store.getSession(sid)!.run_ids.at(-1)!)!
  return [run.connection, run.model]
}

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

/** The text of each user turn in a model request, in order: Yian's vLLM client joins the user turns in a row into one
 *  message, a blank line between them, and no turn these tests send holds a blank line. */
function userTexts(request: Record<string, unknown>): string[] {
  return (request.messages as { role: string; content: unknown }[])
    .filter((m) => m.role === "user")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .flatMap((text) => text.split("\n\n"))
}

test("a new chat records the default connection and its own model", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  expect(picked(await h.harness.startSession("minh", h.folder))).toEqual(["office", null, null])
})

test("the requested pick wins", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" }, files: wants("stub") })
  fake.script({ content: "on two" })
  const s = await start(h, { connection: "second" })
  expect(picked(s)).toEqual(["second", null, null])
  expect(await tell(h, s.id, "hi")).toBe("on two")
  expect(fake.requests().at(-1)!.model).toBe("stub-2")
})

test("a requested model alone is on the default", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  await h.office.connections.setDefault("second")
  fake.script({ content: "on five" })
  const s = await start(h, { model: "stub-5" })
  expect(picked(s)).toEqual(["second", "stub-5", null])
  await tell(h, s.id, "hi")
  expect(fake.requests().at(-1)!.model).toBe("stub-5")
})

test("a pick equal to the connections own model is stored as null", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const s = await h.harness.startSession("minh", h.folder, { connection: "second", model: "stub-2" })
  expect(picked(s)).toEqual(["second", null, null])
})

test("an unknown requested connection falls through with a note", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const s = await h.harness.startSession("minh", h.folder, { connection: "gone", model: "stub-2" })
  expect(picked(s)).toEqual(["office", null, "Your last pick 'gone' isn't on this office; this chat uses office/stub."])
})

test("an unknown pick falls through to the persons model", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" }, files: wants("stub-2") })
  const s = await h.harness.startSession("minh", h.folder, { connection: "gone" })
  expect(picked(s)).toEqual([
    "second",
    null,
    "Your last pick 'gone' isn't on this office; this chat uses second/stub-2.",
  ])
})

test("person model resolves to a connection that lists it", async () => {
  const fake = await fakeLlm()
  // A fresh office: nothing is listed yet, so second is listed now.
  const h = await makeHarness(fake, {
    connections: { second: "stub-3" },
    listings: { second: ["stub-2", "stub-3"] },
    files: wants("stub-2"),
  })
  fake.script({ content: "on two" })
  const s = await start(h)
  expect(picked(s)).toEqual(["second", "stub-2", null])
  await tell(h, s.id, "hi")
  expect(fake.requests().at(-1)!.model).toBe("stub-2")
})

test("the default connection wins when two offer it", async () => {
  const h = await makeHarness(await fakeLlm(), {
    connections: { second: "stub-2", third: "stub-3" },
    listings: { second: ["stub-7"], third: ["stub-7"] },
    files: wants("stub-7"),
  })
  await h.office.connections.setDefault("third")
  expect(picked(await h.harness.startSession("minh", h.folder))).toEqual(["third", "stub-7", null])
})

test("after the default the others are tried by name", async () => {
  const h = await makeHarness(await fakeLlm(), {
    connections: { zed: "stub-2", abe: "stub-3" },
    listings: { zed: ["stub-7"], abe: ["stub-7"] },
    files: wants("stub-7"),
  })
  expect(picked(await h.harness.startSession("minh", h.folder))).toEqual(["abe", "stub-7", null])
})

test("after a default other than office the others are tried by name", async () => {
  const h = await makeHarness(await fakeLlm(), {
    connections: { zed: "stub-2", abe: "stub-3" },
    listings: { office: ["stub-7"], abe: ["stub-7"], zed: [] },
    files: wants("stub-7"),
  })
  await h.office.connections.setDefault("zed")
  expect(picked(await h.harness.startSession("minh", h.folder))).toEqual(["abe", "stub-7", null])
})

test("a pick that cant be used falls through with a note", async () => {
  const h = await makeHarness(await fakeLlm(), {
    connections: { second: "stub-2", third: "stub-3" },
    files: wants("stub-3"),
  })
  breakConnection(h, "second")
  const s = await h.harness.startSession("minh", h.folder, { connection: "second", model: "stub-5" })
  expect(picked(s)).toEqual([
    "third",
    null,
    "Your last pick 'second' can't be used on this office; this chat uses third/stub-3.",
  ])
  expect(h.logs.join("\n")).not.toContain(h.office.connections.dir)
})

test("a default that cant be read still takes the pick and the persons model", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" }, files: wants("stub-2") })
  unreadDefault(h)
  expect(choice(await h.harness.choose(await minh(h), "second", "stub-5"))).toEqual(["second", "stub-5", null])
  expect(choice(await h.harness.choose(await minh(h), null, null))).toEqual(["second", null, null])
  expect(h.logs.join("\n")).toContain("default connection can't be read")
  expect(h.logs.join("\n")).not.toContain(h.office.connections.dir)
})

test("a chat on the office because the default cant be read says so", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  unreadDefault(h)
  const s = await h.harness.startSession("minh", h.folder)
  expect(picked(s)).toEqual([
    "office",
    null,
    "The office's default connection can't be read; this chat uses office/stub.",
  ])
  // Picked, not fallen back on.
  expect(choice(await h.harness.choose(await minh(h), "office", null))).toEqual(["office", null, null])
  expect(choice(await h.harness.choose(await minh(h), null, "stub-5"))).toEqual([
    "office",
    "stub-5",
    "The office's default connection can't be read; this chat uses office/stub-5.",
  ])
})

/** A harness whose default connection is `third`, which can't be read (`more` adds connections). */
async function brokenDefault(more: Record<string, string> = {}, files: Record<string, unknown> = {}) {
  const h = await makeHarness(await fakeLlm(), { connections: { third: "stub-3", ...more }, files })
  await h.office.connections.setDefault("third")
  breakConnection(h, "third")
  return h
}

/** Whether `h`'s log says the default can't be used, and names none of the connections' files. */
function saysBroken(h: Harness): void {
  expect(h.logs.join("\n")).toContain("the office's default connection 'third' can't be used")
  expect(h.logs.join("\n")).not.toContain(h.office.connections.dir)
}

test("a default that cant be used gives way to the office with a note", async () => {
  const h = await brokenDefault()
  expect(choice(await h.harness.choose(await minh(h), null, null))).toEqual([
    "office",
    null,
    "The office's default connection 'third' can't be used; this chat uses office/stub.",
  ])
  // A pick of it falls back the same way, and says both.
  expect(choice(await h.harness.choose(await minh(h), "third", null))).toEqual([
    "office",
    null,
    "Your last pick 'third' can't be used on this office. The office's default connection 'third' can't be used; " +
      "this chat uses office/stub.",
  ])
  // A model picked alone is on the default, which is office now.
  expect(choice(await h.harness.choose(await minh(h), null, "stub-5"))).toEqual([
    "office",
    "stub-5",
    "The office's default connection 'third' can't be used; this chat uses office/stub-5.",
  ])
  saysBroken(h)
})

test("a default that cant be used leaves a working pick alone", async () => {
  const h = await brokenDefault({ second: "stub-2" })
  expect(choice(await h.harness.choose(await minh(h), "second", "stub-5"))).toEqual(["second", "stub-5", null])
  saysBroken(h)
})

test("a persons model no connection offers falls back past a default that cant be used", async () => {
  const h = await brokenDefault({}, wants("nowhere-1"))
  expect(choice(await h.harness.choose(await minh(h), null, null))).toEqual([
    "office",
    null,
    "@minh asks for nowhere-1, which no connection on this office offers. The office's default connection 'third' " +
      "can't be used; this chat uses office/stub.",
  ])
  saysBroken(h)
})

test("a chat whose default cant be used starts on the office and says so", async () => {
  const h = await brokenDefault()
  const s = await start(h)
  expect(picked(s)).toEqual([
    "office",
    null,
    "The office's default connection 'third' can't be used; this chat uses office/stub.",
  ])
  saysBroken(h)
})

test("a connection that cant be read offers nothing", async () => {
  const h = await makeHarness(await fakeLlm(), {
    connections: { zed: "stub-2", bad: "stub-1" },
    listings: { zed: ["stub-7"] },
    files: wants("stub-7"),
  })
  breakConnection(h, "bad")
  expect(picked(await h.harness.startSession("minh", h.folder))).toEqual(["zed", "stub-7", null])
  expect(h.logs).toContain("connection bad can't be read; a new chat doesn't start on it")
})

test("an unresolved person model falls back with a note", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" }, files: wants("stub-9") })
  expect(picked(await h.harness.startSession("minh", h.folder))).toEqual([
    "office",
    null,
    "@minh asks for stub-9, which no connection on this office offers; this chat uses office/stub.",
  ])
})

test("resolution has one deadline and falls back with a note", async () => {
  // Each listing alone fits the deadline; the two together don't.
  const slow: Lister = async (store, name, { deadlineMs }) => {
    await Bun.sleep(Math.min(600, deadlineMs))
    if (deadlineMs < 600) return ownModels(store.get(name)?.model ?? null, name, TIMED_OUT)
    return { connection: name, models: [{ id: "stub-8", name: null }], listed: true, error: null }
  }
  const h = await makeHarness(await fakeLlm(), {
    connections: { second: "stub-2" },
    lister: slow,
    chooseDeadlineMs: 1000,
    files: wants("stub-9"),
  })
  const began = performance.now()
  const chosen = await h.harness.choose(await minh(h), null, null)
  expect(performance.now() - began).toBeLessThan(3000)
  expect(choice(chosen)).toEqual([
    "office",
    null,
    "Couldn't check in time which connection offers stub-9; this chat uses office/stub.",
  ])
})

test("changing the default never moves an existing chat", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "still one" })
  const s = await start(h)
  await h.office.connections.setDefault("second")
  expect(await tell(h, s.id, "hi")).toBe("still one")
  expect(fake.requests().at(-1)!.model).toBe("stub")
  expect(picked(h.store.getSession(s.id)!)).toEqual(["office", null, null])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
})

test("a new chat on a second connection records it", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const s = await start(h, { connection: "second", model: "stub-5" })
  expect(recordOf(h, s.id)).toEqual(["second", "stub-5"])
})

test("a switch to another model of the chat's connection keeps its run, and the next turn runs on it", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script({ content: "on one" }, { content: "on two" })
  const s = await start(h)
  const runs = h.store.getSession(s.id)!.run_ids
  await tell(h, s.id, "first-turn-text")
  const pid = await parkedPid(h, s.id)
  expect(picked(await h.harness.setModel(s.id, OFFICE, "stub-2", { by: "ngocbh" }))).toEqual([OFFICE, "stub-2", null])
  // Nothing runs for the switch alone, and the parked worker stays for the next turn.
  expect(status(h, s.id)).toBe("idle")
  expect(h.registry.get(s.id)?.pid).toBe(pid)
  expect(await tell(h, s.id, "b")).toBe("on two")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "stub-2"])
  expect(h.registry.get(s.id)?.pid).toBe(pid)
  expect(h.store.getSession(s.id)!.run_ids).toEqual(runs)
  expect(recordOf(h, s.id)).toEqual([OFFICE, "stub-2"])
  // The model reads the switch as ngocbh's own action, before the message, with the turns before it.
  const [first, action, said] = userTexts(fake.requests()[1]!)
  expect(first).toContain("first-turn-text")
  expect(action).toContain('<authored_message author="ngocbh">')
  expect(action).toContain('"tool":"/model"')
  expect(said).toContain("b")
  // It shows as no message.
  expect(texts(h, s.id, "user")).toEqual(["first-turn-text", "b"])
  expect(h.store.getSession(s.id)!.model_note).toBeNull()
})

test("a switch of model during a reply lets it finish on the old model; the next turn runs on the new one", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script({ content: "Done on one.", hold: 30 }, { content: "on two" })
  const s = await start(h)
  await h.harness.prompt(s.id, "a")
  await fake.waitForRequests(1)
  await replyRunning(h)
  await h.harness.setModel(s.id, OFFICE, "stub-2")
  fake.release()
  await waitFor(() => texts(h, s.id).at(-1) === "Done on one." && status(h, s.id) === "idle", { what: "the reply" })
  expect(await tell(h, s.id, "b")).toBe("on two")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "stub-2"])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(recordOf(h, s.id)).toEqual([OFFICE, "stub-2"])
  expect(texts(h, s.id, "user")).toEqual(["a", "b"])
})

test("a switch back to the connection's own model is told to the run too", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script({ content: "on two" }, { content: "on one" })
  const s = await start(h)
  await h.harness.setModel(s.id, OFFICE, "stub-2")
  expect(await tell(h, s.id, "a")).toBe("on two")
  expect(picked(await h.harness.setModel(s.id, OFFICE, "stub"))).toEqual([OFFICE, null, null])
  expect(await tell(h, s.id, "b")).toBe("on one")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub-2", "stub"])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(recordOf(h, s.id)).toEqual([OFFICE, null])
})

test("a new actor after a switch of model goes on in the same run, on the new model, with no note", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "on two" })
  const h = await makeHarness(fake)
  const s = await start(h)
  const runs = h.store.getSession(s.id)!.run_ids
  await h.harness.setModel(s.id, OFFICE, "stub-2")
  await h.reopen()
  expect(await tell(h, s.id, "b")).toBe("on two")
  expect(fake.requests().at(-1)!.model).toBe("stub-2")
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids, stored.model_note]).toEqual([runs, null])
})

test("a switch of model while ask user waits keeps the question open, and the turn after the answer runs on it", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script(ASK_QUESTION, { content: "answered on one" }, { content: "on two" })
  const { s, q } = await asking(h)
  await h.harness.setModel(s.id, OFFICE, "stub-2")
  expect(h.store.getQuestion(q.id)?.status).toBe("open")
  expect(status(h, s.id)).toBe("waiting")
  await h.harness.answer(q.id, "A", "option")
  await waitFor(() => texts(h, s.id).at(-1) === "answered on one" && status(h, s.id) === "idle", { what: "the answer" })
  expect(await tell(h, s.id, "b")).toBe("on two")
  // The asking reply goes on on the model it started on.
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "stub", "stub-2"])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
})

/** A run's config on the office's OpenAI connection and `model`, as the summary record keys it. */
function onOffice(model: string) {
  return { connection: OFFICE, provider: "openai", model }
}

/** An OpenAI connection on `fake`'s Responses API, on gpt-5.5. */
function openaiAt(fake: { baseUrl: string }) {
  return { provider: "openai", base_url: `${fake.baseUrl}/v1`, api_key: "sk-test-summaries-0000", model: "gpt-5.5" }
}

/** Each Responses request's model and the reasoning it asked for (null: none). */
function reasoningAsked(fake: { requests(): Record<string, unknown>[] }): [unknown, unknown][] {
  return fake.requests().map((request) => [request.model, request.reasoning ?? null])
}

test("a chat on OpenAI asks for reasoning summaries; a switch keeps them, and one to a model that refused them asks for none, in the same run", async () => {
  const fake = await fakeLlm()
  const openai = openaiAt(fake)
  const h = await makeHarness(fake, { llmConfig: openai })
  await h.office.connections.refuseSummaries(onOffice("gpt-4.1"))
  fake.script(
    { api: "responses", content: "on one", reasoning: "Thinking." },
    { api: "responses", content: "on two" },
    { api: "responses", content: "on three" },
  )
  const s = await start(h)
  expect(await tell(h, s.id, "a")).toBe("on one")
  await h.harness.setModel(s.id, OFFICE, "gpt-5.4")
  expect(await tell(h, s.id, "b")).toBe("on two")
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  await h.harness.setModel(s.id, OFFICE, "gpt-4.1")
  expect(await tell(h, s.id, "c")).toBe("on three")
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(recordOf(h, s.id)).toEqual([OFFICE, "gpt-4.1"])
  const summary = { summary: "auto" }
  expect(reasoningAsked(fake)).toEqual([["gpt-5.5", summary], ["gpt-5.4", summary], ["gpt-4.1", null]])
})

/** The model check's request: its prompt is in every one. */
const CHECK = "Reply with the single word OK."
const REFUSAL = "Unsupported parameter: 'reasoning.summary' is not supported with this model."

/** `h`'s office running its model check in this process, against the fake. */
function checking(h: Harness): void {
  spyOn(h.office, "checkModel").mockImplementation((provider) => modelProblem(provider))
}

test("/model to a model that refuses reasoning summaries checks it first: the run asks it for none, no reply fails", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: openaiAt(fake) })
  checking(h)
  fake.script(
    // The chat's own model is checked before its first run.
    { api: "responses", match: CHECK, content: "OK", reasoning: "One word." },
    { api: "responses", match: "first-turn-text", content: "on one", reasoning: "Thinking." },
  )
  const s = await start(h)
  expect(await tell(h, s.id, "first-turn-text")).toBe("on one")
  fake.script(
    { api: "responses", match: '"summary":"auto"', error: 400, error_message: REFUSAL },
    { api: "responses", match: CHECK, content: "OK" },
    { api: "responses", match: "third-turn-text", content: "on three" },
  )
  await h.harness.setModel(s.id, OFFICE, "gpt-4.1")
  // Checked before the switch answered: the refusal is recorded, and a reply on it asks for none.
  expect(reasoningAsked(fake).slice(2)).toEqual([["gpt-4.1", { summary: "auto" }], ["gpt-4.1", null]])
  expect(h.office.connections.asksSummary(onOffice("gpt-4.1"))).toBe(false)
  expect(await tell(h, s.id, "third-turn-text")).toBe("on three")
  expect(errors(h, s.id)).toEqual([])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  const summary = { summary: "auto" }
  expect(reasoningAsked(fake)).toEqual([
    ["gpt-5.5", summary], ["gpt-5.5", summary], ["gpt-4.1", summary], ["gpt-4.1", null], ["gpt-4.1", null],
  ])
  // Each model is checked once: switching back and forth checks neither again.
  fake.script({ api: "responses", match: "fourth-turn-text", content: "on four" })
  await h.harness.setModel(s.id, OFFICE, "gpt-5.5")
  await h.harness.setModel(s.id, OFFICE, "gpt-4.1")
  expect(await tell(h, s.id, "fourth-turn-text")).toBe("on four")
  expect(fake.requests()).toHaveLength(6)
  expect(errors(h, s.id)).toEqual([])
})

test("/model to a model that gives reasoning summaries checks it once and keeps the run, the summary with it", async () => {
  const fake = await fakeLlm()
  const openai = openaiAt(fake)
  const h = await makeHarness(fake, { llmConfig: openai })
  checking(h)
  await h.office.connections.acceptSummaries(onOffice(openai.model))
  fake.script({ api: "responses", match: "first-turn-text", content: "on one" })
  const s = await start(h)
  expect(await tell(h, s.id, "first-turn-text")).toBe("on one")
  fake.script(
    { api: "responses", match: CHECK, content: "OK", reasoning: "One word." },
    { api: "responses", match: "second-turn-text", content: "on two", reasoning: "Thinking." },
  )
  await h.harness.setModel(s.id, OFFICE, "gpt-5.4")
  expect(await tell(h, s.id, "second-turn-text")).toBe("on two")
  const summary = { summary: "auto" }
  expect(reasoningAsked(fake)).toEqual([["gpt-5.5", summary], ["gpt-5.4", summary], ["gpt-5.4", summary]])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(h.office.connections.knowsSummary(onOffice("gpt-5.4"))).toBe(true)
})

test("a new chat on a model that refuses reasoning summaries is checked before its first run, whose replies ask for none", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { ...openaiAt(fake), model: "gpt-4.1" } })
  checking(h)
  fake.script(
    { api: "responses", match: '"summary":"auto"', error: 400, error_message: REFUSAL },
    { api: "responses", match: CHECK, content: "OK" },
    { api: "responses", match: "first-turn-text", content: "on one" },
  )
  const s = await start(h)
  expect(await tell(h, s.id, "first-turn-text")).toBe("on one")
  expect(reasoningAsked(fake)).toEqual([["gpt-4.1", { summary: "auto" }], ["gpt-4.1", null], ["gpt-4.1", null]])
  expect([errors(h, s.id), h.store.getSession(s.id)!.run_ids.length]).toEqual([[], 1])
})

test("a reply whose provider refused its reasoning summary says so, and the fresh run asks for none", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: openaiAt(fake) })
  const refusal = "Unsupported parameter: 'reasoning.summary' is not supported with this model."
  fake.script(
    { api: "responses", match: '"summary":"auto"', error: 400, error_message: refusal },
    { api: "responses", content: "Back." },
  )
  const s = await start(h)
  await h.harness.prompt(s.id, "hi")
  await waitFor(() => h.store.getSession(s.id)!.run_ids.length === 2 && status(h, s.id) === "idle", {
    what: "the fresh run",
  })
  const [error, ...rest] = errors(h, s.id)
  expect(rest).toEqual([])
  expect(error).toStartWith("The reply failed (")
  expect(error).toContain("reasoning.summary")
  expect(error).toEndWith(
    "What you sent since the last reply was left out: change it, or send it again. Its model doesn't give reasoning summaries, so the office no longer asks it for one.",
  )
  expect(await tell(h, s.id, "again")).toBe("Back.")
  expect(reasoningAsked(fake)).toEqual([["gpt-5.5", { summary: "auto" }], ["gpt-5.5", null]])
  expect(h.office.connections.asksSummary(onOffice("gpt-5.5"))).toBe(false)
})

test("a chat on a flow whose model input takes no connection keeps its model: a switch is refused", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: { "shared/flows/chat.yaml": MODELLESS_CHAT_FLOW } })
  fake.script({ content: "on one" }, { content: "still one" })
  const s = await start(h)
  await tell(h, s.id, "first-turn-text")
  const refused = await rejection(h.harness.setModel(s.id, OFFICE, "stub-2"))
  expect(refused).toMatchObject({ status: 409, code: "model_fixed" })
  expect(picked(h.store.getSession(s.id)!)).toEqual([OFFICE, null, null])
  expect(await tell(h, s.id, "b")).toBe("still one")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "stub"])
  const runs = h.store.getSession(s.id)!.run_ids
  expect(runs).toHaveLength(1)
  expect(runs.flatMap((runId) => modelActions(h, runId))).toEqual([])
})

test("the person who switched signs the run's /model action, even after a restart", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: LAN })
  fake.script({ content: "on two" })
  // Opened by lan, switched by the CEO: the switch is the CEO's.
  const s = await h.harness.startSession("minh", h.folder, { openedBy: "lan" })
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  expect((await h.harness.setModel(s.id, OFFICE, "stub-2", { by: CEO })).model_by).toBe(CEO)
  await h.reopen()
  expect(await tell(h, s.id, "b")).toBe("on two")
  expect(userTexts(fake.requests()[0]!).at(-2)).toContain(`<authored_message author="${CEO}">`)
})

test("the cost cap counts each turn at its own model's price", async () => {
  const fake = await fakeLlm()
  // stub is free; stub-2 costs $1 an input token, so its turn's 10 tokens pass the company's $5 cap.
  const prices = { stub: { input: 0, output: 0 }, "stub-2": { input: 1_000_000, output: 0 } }
  const h = await makeHarness(fake, { prices })
  fake.script({ content: "free" }, { content: "pricey" })
  const s = await start(h)
  await tell(h, s.id, "a")
  expect(h.store.getSession(s.id)!.cost).toBe(0)
  await h.harness.setModel(s.id, OFFICE, "stub-2")
  await h.harness.prompt(s.id, "b")
  await waitFor(() => h.store.listUsage(s.id).length === 2 && h.store.getSession(s.id)!.capped, {
    what: "the second turn's charge",
  })
  expect(h.store.listUsage(s.id).map((usage) => [usage.model, usage.usd])).toEqual([
    ["stub", 0],
    ["stub-2", 10],
  ])
  expect(h.store.getSession(s.id)!.cost).toBe(10)
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
})

test("a chat moved from a priced model to an unpriced one is partly unpriced, at its priced turns' cost", async () => {
  const fake = await fakeLlm()
  // stub costs $0.10 for its turn's 10 tokens; no list prices stub-2.
  const h = await makeHarness(fake, { prices: { stub: { input: 10_000, output: 0 } } })
  fake.script({ content: "priced" }, { content: "unpriced" })
  const s = await start(h)
  await tell(h, s.id, "a")
  expect(h.store.getSession(s.id)).toMatchObject({ cost: 0.1, unpriced: "none" })
  await h.harness.setModel(s.id, OFFICE, "stub-2")
  await tell(h, s.id, "b")
  await waitFor(() => h.store.listUsage(s.id).length === 2, { what: "the second turn's charge" })
  expect(h.store.listUsage(s.id).map((u) => [u.model, u.usd, u.unpriced])).toEqual([
    ["stub", 0.1, false],
    ["stub-2", 0, true],
  ])
  expect(h.store.getSession(s.id)).toMatchObject({ cost: 0.1, unpriced: "some" })
})

test("a switch to another connection takes effect on the next turn, in the same run", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "on one" }, { content: "on five" })
  const s = await start(h)
  await tell(h, s.id, "first-turn-text")
  const switched = await h.harness.setModel(s.id, "second", "stub-5")
  expect(picked(switched)).toEqual(["second", "stub-5", null])
  // Nothing restarts before the next turn.
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(await tell(h, s.id, "b")).toBe("on five")
  expect(fake.requests().at(-1)!.model).toBe("stub-5")
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(recordOf(h, s.id)).toEqual(["second", "stub-5"])
  // The run's history goes with it, and the switch is the person's action in it.
  expect(JSON.stringify(fake.requests().at(-1)!.messages)).toContain("first-turn-text")
  const actions = modelActions(h, h.store.getSession(s.id)!.run_ids[0]!).map(([, model]) => model)
  expect(actions).toEqual(["stub-5"])
})

test("a chat whose connection is removed while it rests, then switched to another, goes on in its run there", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2", third: "stub-3" } })
  fake.script({ content: "on two" }, { content: "on three" })
  const s = await start(h, { connection: "second" })
  expect(await tell(h, s.id, "first-turn-text")).toBe("on two")
  await h.office.connections.remove("second")
  await h.harness.setModel(s.id, "third", "stub-3")
  // The next turn binds only the connection it runs on, never the removed one the turns before it used: no fault.
  expect(await tell(h, s.id, "b")).toBe("on three")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub-2", "stub-3"])
  expect(JSON.stringify(fake.requests().at(-1)!.messages)).toContain("first-turn-text")
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids.length, stored.model_note, errors(h, s.id)]).toEqual([1, null, []])
  // On the connection's own model, which is stored as null.
  expect(recordOf(h, s.id)).toEqual(["third", null])
})

test("the office signs the /model action that moves a chat off its removed connection", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "on two" }, { content: "on the default" })
  const s = await start(h, { connection: "second" })
  expect(await tell(h, s.id, "a")).toBe("on two")
  await h.office.connections.remove("second")
  expect(await tell(h, s.id, "b")).toBe("on the default")
  const stored = h.store.getSession(s.id)!
  expect([stored.connection, stored.model_by, stored.run_ids.length]).toEqual([OFFICE, OFFICE, 1])
  expect(stored.model_note).toStartWith("Connection 'second' was removed; this chat now uses ")
  expect(userTexts(fake.requests().at(-1)!).join("\n")).toContain('<authored_message author="office">')
  const log = fs.readFileSync(path.join(h.office.paths.runs, stored.run_ids[0]!, "log.jsonl"), "utf8")
  const told = log.split("\n").filter((line) => line.includes('"send_key":"model:') && line.includes('"/model"'))
  expect(told.at(-1)).toContain('"by":{"kind":"host","name":"office"}')
})

test("after a restart, a fault on the connection its run started on pauses the chat, and Esc frees it for the one switched to", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2", third: "stub-3" } })
  fake.script(ASK_QUESTION, { content: "on five" })
  const { s, q } = await asking(h, { connection: "second" })
  await h.harness.setModel(s.id, "third", "stub-5")
  // The office stopped and started again, and the connection the asking reply runs on went.
  await h.reopen()
  await h.office.connections.remove("second")
  await h.harness.answer(q.id, "A", "option")
  await waitFor(() => status(h, s.id) === "waiting" && !running(h.registry, s.id), { what: "the pause" })
  expect(h.store.getSession(s.id)!.model_note).toBe(goneNote("second", "third/stub-5"))
  await h.harness.interrupt(s.id)
  await waitFor(() => status(h, s.id) === "idle", { what: "the turn's end" })
  expect(await tell(h, s.id, "b")).toBe("on five")
  expect(fake.requests().at(-1)!.model).toBe("stub-5")
  expect([h.store.getSession(s.id)!.run_ids.length, h.store.getQuestion(q.id)!.status]).toEqual([1, "consumed"])
})

test("Esc ends a reply whose connection was removed after its model call, and the next turn runs on the one switched to, in the same run", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2", third: "stub-3" } })
  fake.script({ content: "on two" }, ASK_QUESTION, { content: "on three" })
  const s = await start(h, { connection: "second" })
  expect(await tell(h, s.id, "first-turn-text")).toBe("on two")
  await h.harness.prompt(s.id, "stuck-turn-text")
  const q = await card(h, s.id, "ask_question")
  await h.office.connections.remove("second")
  await h.harness.interrupt(s.id)
  await waitFor(() => texts(h, s.id).at(-1) === "[interrupted]" && status(h, s.id) === "idle", { what: "the turn's end" })
  expect([h.store.getQuestion(q.id)!.status, h.store.getSession(s.id)!.run_ids.length]).toEqual(["consumed", 1])
  await h.harness.setModel(s.id, "third", "stub-3")
  expect(await tell(h, s.id, "b")).toBe("on three")
  // The ended reply called no model again, on any connection.
  expect(fake.requests().map((request) => request.model)).toEqual(["stub-2", "stub-2", "stub-3"])
  const asked = JSON.stringify(fake.requests().at(-1)!.messages)
  for (const text of ["first-turn-text", "stuck-turn-text"]) expect(asked).toContain(text)
  expect([h.store.getSession(s.id)!.run_ids.length, errors(h, s.id)]).toEqual([1, []])
})

test("only a chat's people switch its model: anyone else is refused, and nothing of the chat changes", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" }, files: LAN })
  const s = await start(h)
  const before = h.store.getSession(s.id)!
  // lan is neither its opener nor the CEO.
  const refused = await rejection(h.harness.setModel(s.id, "second", "stub-5", { by: "lan" }))
  expect([refused.status, refused.code, refused.message]).toEqual([
    403,
    "not_your_chat",
    expect.stringMatching(/^only @.+ may switch the model of this chat$/),
  ])
  const after = h.store.getSession(s.id)!
  expect([...picked(after), after.model_by]).toEqual([...picked(before), before.model_by])
  await h.harness.setModel(s.id, "second", "stub-5", { by: CEO })
  expect([...picked(h.store.getSession(s.id)!), h.store.getSession(s.id)!.model_by]).toEqual(["second", "stub-5", null, CEO])
})

test("only a side chat's question's addressee switches its model", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" }, questions: true, files: LAN })
  fake.script(ASK_QUESTION, { content: "Quota." })
  const { q } = await asking(h)
  const opened = await h.office.cards!.openSide(q.id, "why?")
  await waitFor(() => texts(h, opened.id).length === 1 && status(h, opened.id) === "idle", { what: "the side reply" })
  const before = picked(h.store.getSession(opened.id)!)
  const refused = await rejection(h.harness.setModel(opened.id, "second", "stub-5", { by: "lan" }))
  expect([refused.status, refused.code, refused.message]).toEqual([403, "forbidden", `only @${q.addressee} may chat about this question`])
  expect(picked(h.store.getSession(opened.id)!)).toEqual(before)
  expect(before[0]).not.toBe("second")
  await h.harness.setModel(opened.id, "second", "stub-5", { by: q.addressee })
  expect(h.store.getSession(opened.id)!.connection).toBe("second")
})

test("a side chat switched to another connection stays in its run, linked to the card's run", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" }, questions: true })
  fake.script(ASK_QUESTION, { content: "Quota." }, { content: "Per hour." })
  const { q } = await asking(h)
  const opened = await h.office.cards!.openSide(q.id, "why?")
  await waitFor(() => texts(h, opened.id).length === 1 && status(h, opened.id) === "idle", { what: "the side reply" })
  await h.harness.setModel(opened.id, "second", "stub-5")
  expect(await tell(h, opened.id, "how often?")).toBe("Per hour.")
  expect(fake.requests().at(-1)!.model).toBe("stub-5")
  const runs = h.store.getSession(opened.id)!.run_ids
  expect(runs).toHaveLength(1)
  const linked = (runId: string) => {
    const link = h.store.runLink(runId)
    return link && [link.parentRunId, link.parentNodeId, link.kind]
  }
  expect(runs.map(linked)).toEqual([[q.run_id, q.node_id, "side_chat"]])
  expect(h.store.childRuns([q.run_id]).get(q.run_id)).toEqual([...runs].sort())
})

test("a switch during a reply lets it finish on the old model", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "Done on one.", hold: 30 }, { content: "on two" })
  const s = await start(h)
  await h.harness.prompt(s.id, "a")
  await fake.waitForRequests(1)
  await h.harness.setModel(s.id, "second", "stub-2")
  fake.release()
  await waitFor(() => texts(h, s.id).at(-1) === "Done on one." && status(h, s.id) === "idle", { what: "the reply" })
  expect(fake.requests().map((r) => r.model)).toEqual(["stub"])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(await tell(h, s.id, "b")).toBe("on two")
  expect(fake.requests().at(-1)!.model).toBe("stub-2")
})

test(
  "a steer during a switched reply is read on the old model and the next message reaches the new model once",
  async () => {
    const fake = await fakeLlm()
    const h = await makeHarness(fake, { connections: { second: "stub-2" } })
    const echo = { name: "toolbox_fake__echo", arguments: { text: "x" } }
    fake.script(
      { content: "Working", tool_calls: [echo], hold: 30 },
      { content: "Done on one." },
      { content: "on two" },
    )
    const s = await start(h)
    const statuses: string[] = []
    onTestFinished(
      h.store.addListener((event) => {
        const data = event.data as { id?: string; status?: string }
        if (event.type === "session.updated" && data.id === s.id) statuses.push(data.status!)
      }),
    )
    await h.harness.prompt(s.id, "a")
    await fake.waitForRequests(1)
    await replyRunning(h)
    expect(await h.harness.prompt(s.id, "steered-1")).toBe("steer")
    await h.harness.setModel(s.id, "second", "stub-2")
    fake.release()
    await waitFor(() => texts(h, s.id).at(-1) === "Done on one." && status(h, s.id) === "idle", { what: "the reply" })
    // The running reply read it on the old model: a late steer.
    const [, read] = fake.requests()
    expect(read!.model).toBe("stub")
    expect(userTexts(read!).at(-1)).toContain("steered-1")
    expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
    // The next message, which no reply reads, reaches the new model once, in the same run.
    expect(await tell(h, s.id, "queued-1")).toBe("on two")
    const requests = fake.requests()
    expect(requests.at(-1)!.model).toBe("stub-2")
    expect(requests.filter((r) => JSON.stringify(r.messages).includes("queued-1"))).toEqual([requests.at(-1)!])
    expect(userTexts(requests.at(-1)!).at(-1)).toContain("queued-1")
    expect(statuses.filter((st) => st === "ending" || st === "ended")).toEqual([])
    expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  },
)

test("set model refuses ended sessions and unknown connections", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const s = await start(h)
  const unknown = await rejection(h.harness.setModel(s.id, "gone", "stub-2"))
  expect([unknown.status, unknown.code, unknown.message]).toEqual([
    422,
    "unknown_connection",
    "no such connection on this office",
  ])
  const missing = await rejection(h.harness.setModel("01J0000000000000000000000Z", "second", "stub-2"))
  expect([missing.status, missing.code]).toEqual([404, "not_found"])
  await h.harness.end(s.id)
  await waitFor(() => status(h, s.id) === "ended", { what: "the end" })
  const ended = await rejection(h.harness.setModel(s.id, "second", "stub-2"))
  expect([ended.status, ended.code]).toEqual([409, "not_live"])
  expect(picked(h.store.getSession(s.id)!)).toEqual(["office", null, null])
})

test("set model refuses a session that is ending", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "never", hold: 30 })
  const s = await start(h)
  await h.harness.prompt(s.id, "hi")
  await fake.waitForRequests(1)
  await h.harness.end(s.id)
  expect(status(h, s.id)).toBe("ending")
  const ending = await rejection(h.harness.setModel(s.id, "second", "stub-2"))
  expect([ending.status, ending.code]).toEqual([409, "ending"])
  fake.release()
  await waitFor(() => status(h, s.id) === "ended", { what: "the end" })
})

test("set model refuses a connection that cant be read without naming its file", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const s = await h.harness.startSession("minh", h.folder)
  breakConnection(h, "second", `${h.office.connections.store.path} can't be read`)
  const refused = await rejection(h.harness.setModel(s.id, "second", "stub-5"))
  expect([refused.status, refused.code]).toEqual([409, "connection_unusable"])
  expect(refused.message).toContain("second")
  expect(refused.message).not.toContain(h.office.connections.dir)
  expect(h.logs).toContain(`connection second can't be used; session ${s.id} stays where it is`)
  expect(picked(h.store.getSession(s.id)!)).toEqual(["office", null, null])
})

test("a prompt on a connection that can't be used answers 503 and the session stays live", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "on two" }, { content: "fixed" })
  const s = await start(h)
  await h.harness.setModel(s.id, "second", "stub-2")
  expect(await tell(h, s.id, "a")).toBe("on two")
  // The run call ends after the reply shows (its memory closes first); a prompt before then goes to the live run.
  await waitFor(() => !running(h.registry, s.id), { what: "the run call to end" })
  const fix = breakConnection(h, "second", "connection 'second': yian won't take this provider")
  const refused = await rejection(h.harness.prompt(s.id, "b"))
  expect([refused.status, refused.code]).toEqual([503, "cant_wake"])
  expect(refused.message).not.toContain(h.office.connections.dir)
  expect(status(h, s.id)).toBe("idle")
  const prefix = "its connection can't be used ("
  const line = h.logs.find((l) => l.includes(prefix))!
  expect(line).toContain(`${prefix}connection 'second': yian won't take this provider`)
  fix()
  expect(await tell(h, s.id, "c")).toBe("fixed")
})

test("set model clears the note", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const s = await h.harness.startSession("minh", h.folder, { connection: "gone" })
  expect(s.model_note).toBeTruthy()
  const seen: Record<string, unknown>[] = []
  onTestFinished(
    h.store.addListener((event) => {
      if (event.type === "session.updated") seen.push(event.data as Record<string, unknown>)
    }),
  )
  expect(picked(await h.harness.setModel(s.id, "second", "stub-5"))).toEqual(["second", "stub-5", null])
  const last = seen.at(-1)!
  expect([last.connection, last.model, last.model_note]).toEqual(["second", "stub-5", null])
})

test("set model to the connections own model stores null", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const s = await h.harness.startSession("minh", h.folder)
  expect(picked(await h.harness.setModel(s.id, "second", "stub-2"))).toEqual(["second", null, null])
  expect(picked(await h.harness.setModel(s.id, "office", "stub"))).toEqual(["office", null, null])
  expect(picked(await h.harness.setModel(s.id, "office", "stub-2"))).toEqual(["office", "stub-2", null])
})

test("a new actor after a switch to another connection wakes the run there", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "on two" })
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  const s = await start(h)
  const old = h.store.getSession(s.id)!.run_ids
  await h.harness.setModel(s.id, "second", "stub-2")
  // The office stopped and started again: its next message wakes the chat on the new connection.
  await h.reopen()
  expect(await tell(h, s.id, "b")).toBe("on two")
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids, stored.model_note]).toEqual([old, null])
  expect(recordOf(h, s.id)).toEqual(["second", null])
  expect(fake.requests().at(-1)!.model).toBe("stub-2")
})

// A switch on a live chat: the actor reacts to it.

/** Resolves once every job `actor` had queued has run: a command queued after them is refused. */
async function drained(actor: SessionActor): Promise<void> {
  await actor.answer("no-such-question", "x", "text").catch(() => {})
}

/** Waits for session `sid`'s worker to park; returns its pid. */
async function parkedPid(h: Harness, sid: string): Promise<number> {
  await waitFor(() => h.registry.get(sid)?.parked === true, { what: "the worker to park" })
  return h.registry.get(sid)!.pid
}

/** Whether process `pid` is alive. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("a switch to another connection keeps the parked worker until the next turn, which runs there in the same run", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "on five" })
  const s = await start(h)
  const runs = h.store.getSession(s.id)!.run_ids
  const pid = await parkedPid(h, s.id)
  await h.harness.setModel(s.id, "second", "stub-5")
  expect(h.registry.get(s.id)?.pid).toBe(pid)
  expect(await tell(h, s.id, "b")).toBe("on five")
  expect(fake.requests().map((r) => r.model)).toEqual(["stub-5"])
  expect(h.store.getSession(s.id)!.run_ids).toEqual(runs)
})

test("a switch to the same pick keeps the parked worker", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const s = await start(h)
  const pid = await parkedPid(h, s.id)
  expect(picked(await h.harness.setModel(s.id, "office", "stub"))).toEqual(["office", null, null])
  expect(h.registry.get(s.id)?.pid).toBe(pid)
  expect(alive(pid)).toBe(true)
})

test("a reply that finishes after a switch parks its worker, which runs the next turn on the new connection", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "Done on one.", hold: 30 }, { content: "on two" })
  const s = await start(h)
  await h.harness.prompt(s.id, "a")
  await fake.waitForRequests(1)
  await h.harness.setModel(s.id, "second", "stub-2")
  fake.release()
  await waitFor(() => texts(h, s.id).at(-1) === "Done on one." && status(h, s.id) === "idle", { what: "the reply" })
  await parkedPid(h, s.id)
  expect(await tell(h, s.id, "b")).toBe("on two")
  expect(fake.requests().map((r) => r.model)).toEqual(["stub", "stub-2"])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
})

test("a switch while the run hasn't answered the last one tells it the newest model, the connection's own included", async () => {
  const o = await chatOffice(await fakeLlm())
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const worker = workers[0]!
  await actor.setModel(OFFICE, "stub-2")
  await actor.setModel(OFFICE, "stub-3")
  await actor.setModel(OFFICE, null)
  const sent = actor.prompt("hi")
  await drained(actor)
  const told = (d: Delivery) => (d.op === "send" ? JSON.stringify(d.event).match(/"model":"([^"]+)"/)?.[1] : d.op)
  expect(worker.deliveries.map(told)).toEqual(["stub-2", "stub-3", "stub", undefined])
  expect(worker.deliveries.map((d) => (d.op === "send" ? d.inbox : d.op))).toEqual(["queued", "queued", "queued", "messages"])
  worker.deliveries.forEach((d, i) => {
    worker.handlers.deliverReply(worker.worker, { type: "deliver_reply", id: d.id, seq: 2 + i })
  })
  await sent
  // Each answered in order: the run holds the connection's own model, the last one told.
  expect(o.office.store.getRun(actor.runId!)?.model).toBeNull()
})

test("a chat whose flow fixes its connection keeps its run on that one, and waits for it when it goes", async () => {
  const fake = await fakeLlm()
  const files = { "shared/flows/chat.yaml": MODELLESS_CHAT_FLOW }
  const o = await chatOffice(fake, { files, connections: { second: "stub-2" } })
  const workers = scriptedWorker(o)
  const sid = await newSession(o, { connection: "second" })
  const actor = makeActor(o, sid, { checkMs: 20 })
  await actor.start()
  const runId = actor.runId!
  // Its flow takes no connection choice: its run may use only the connection it is on.
  expect(workers[0]!.job.allow_connections).toEqual(["second"])
  workers[0]!.handlers.result(workers[0]!.worker, waitingResult(runId))
  workers[0]!.handlers.exited(workers[0]!.worker, 0)
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the run at its turn" })
  // Its run can't move to the office's default, so the removal leaves it where it is.
  await o.office.connections.remove("second")
  void actor.prompt("b").catch(() => {})
  await waitFor(() => workers.length === 2, { what: "the next run call" })
  expect([workers[1]!.job.allow_connections, session(o, sid).connection]).toEqual([["second"], "second"])
  const take = (worker: ScriptedWorker) => {
    const sent = worker.given().find((d) => d.op === "send" && d.inbox === "messages")!
    worker.handlers.deliverReply(worker.worker, { type: "deliver_reply", id: sent.id, seq: 5 })
  }
  take(workers[1]!)
  const fault = { code: "provider.connection_missing", connection: "second", bound: true }
  const frame = { type: "error", message: "ConnectionFault", traceback: "", connection_fault: fault }
  workers[1]!.handlers.error(workers[1]!.worker, frame)
  workers[1]!.handlers.exited(workers[1]!.worker, 1)
  await waitFor(() => status(o, sid) === "waiting" && !actor.hasWorker, { what: "the pause" })
  expect(session(o, sid).model_note).toBe(goneNote("second", null))
  // Added again, its run moves to the login the name holds now.
  await fake.provider({ store: o.office.connections.store.path, name: "second", model: "stub-2" })
  await waitFor(() => workers.length === 3, { what: "the try again" })
  expect(workers[2]!.job).toMatchObject({ kind: "advance", run_id: runId, allow_connections: ["second"] })
  expect(workers[2]!.given()).toEqual([])
})

test("a message after a switch to another connection goes to the live run, after the switch", async () => {
  const o = await chatOffice(await fakeLlm(), { connections: { second: "stub-2" } })
  const workers = scriptedWorker(o)
  const sid = await newSession(o)
  const actor = makeActor(o, sid)
  await actor.start()
  const first = actor.runId!
  const worker = workers[0]!
  // The chat's run may use every connection of the office.
  expect(worker.job.allow_connections).toEqual([OFFICE, "second"])
  await actor.setModel("second", "stub-5")
  const sent = actor.prompt("hi")
  await drained(actor)
  const sends = worker.deliveries.map((d) => (d.op === "send" ? [d.inbox, JSON.stringify(d.event)] : [d.op]))
  expect(sends.map(([inbox]) => inbox)).toEqual(["queued", "messages"])
  expect(sends[0]![1]).toContain('"tool":"/model"')
  expect(sends[0]![1]).toContain('{"connection":"second","provider":"vllm","model":"stub-5","reasoning":null}')
  expect(sends[1]![1]).toContain('"hi"')
  worker.deliveries.forEach((d, i) => {
    worker.handlers.deliverReply(worker.worker, { type: "deliver_reply", id: d.id, seq: 2 + i })
  })
  expect(await sent).toBe("queued")
  expect(workers).toHaveLength(1)
  expect(session(o, sid).run_ids).toEqual([first])
  expect(o.office.store.getRun(first)).toMatchObject({ connection: "second", model: "stub-5", endReason: null })
})

test("a switch right after start runs the first turn on the new model", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "on five" })
  const s = await h.harness.startSession("minh", h.folder)
  await h.harness.setModel(s.id, "second", "stub-5")
  expect(await tell(h, s.id, "hi")).toBe("on five")
  expect(fake.requests().map((r) => r.model)).toEqual(["stub-5"])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(recordOf(h, s.id)).toEqual(["second", "stub-5"])
})

/** Starts minh's chat in `h` on `pick` and has the model ask its question; returns the session and the question. */
async function asking(h: Harness, pick: { connection?: string; model?: string } = {}) {
  const s = await start(h, pick)
  await h.harness.prompt(s.id, "hi")
  const q = await card(h, s.id, "ask_question")
  await waitFor(() => status(h, s.id) === "waiting" && h.registry.get(s.id)?.parked !== false, {
    what: "the run to wait on the question",
  })
  return { s, q }
}

test("a switch to another connection while ask user waits keeps the question open, and the turn after the answer runs there", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script(ASK_QUESTION, { content: "answered on one" }, { content: "on five" })
  const { s, q } = await asking(h)
  await h.harness.setModel(s.id, "second", "stub-5")
  expect(h.store.getQuestion(q.id)?.status).toBe("open")
  expect(status(h, s.id)).toBe("waiting")
  await h.harness.answer(q.id, "A", "option")
  await waitFor(() => texts(h, s.id).at(-1) === "answered on one" && status(h, s.id) === "idle", { what: "the answer" })
  expect(await tell(h, s.id, "b")).toBe("on five")
  // The asking reply goes on on the model it started on.
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "stub", "stub-5"])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
})

test("over the cap a switch with a question open takes the answer, and after a raise the run goes on there", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script(ASK_QUESTION, { content: "A it is." }, { content: "on five" })
  const { s, q } = await asking(h)
  // Over the company's $5 cap.
  h.store.updateSession(s.id, { cost: 6 })
  await h.harness.setModel(s.id, "second", "stub-5")
  expect((await h.harness.answer(q.id, "A", "option")).status).toBe("answered")
  await waitFor(() => h.store.getQuestion(q.id)?.status === "consumed" && !running(h.registry, s.id), {
    what: "the run to take the answer",
  })
  expect(fake.requests()).toHaveLength(1)
  await h.harness.setCostCap(s.id, 10, { by: CEO })
  await waitFor(() => texts(h, s.id).includes("A it is.") && status(h, s.id) === "idle", { what: "the reply" })
  expect(await tell(h, s.id, "b")).toBe("on five")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "stub", "stub-5"])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
})

test("End while ask user waits ends a chat whose connection is another login now, in the same run", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script(ASK_QUESTION)
  const { s, q } = await asking(h)
  await relogin(h, fake)
  await h.harness.end(s.id)
  await waitFor(() => status(h, s.id) === "ended", { what: "the session's end" })
  expect([h.store.getQuestion(q.id)!.status, h.store.getSession(s.id)!.run_ids.length]).toEqual(["consumed", 1])
  expect([fake.requests().length, errors(h, s.id)]).toEqual([1, []])
})

test("a session that fails before its fresh run starts leaves no card of the run it replaced open", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script(ASK_QUESTION)
  const { s, q } = await asking(h)
  // A fresh run replaces a run whose log is gone. Its worker never starts; nor does that of the one End starts.
  fs.rmSync(path.join(h.office.paths.runs, s.run_ids[0]!, "log.jsonl"))
  h.failNextSpawn()
  expect(await rejection(h.harness.answer(q.id, "A", "option"))).toMatchObject({ status: 409, code: "not_open" })
  h.failNextSpawn()
  await rejection(h.harness.end(s.id))
  expect([status(h, s.id), h.store.getSession(s.id)!.run_ids.length]).toEqual(["failed", 3])
  expect(h.store.getQuestion(q.id)!.status).toBe("stale")
})

test("an answer after the connection was saved again goes to its run, which moves to the new key", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { llmConfig: { ...LLM_CONFIG, api_key: "sk-test-old-0000" } })
  fake.script(ASK_QUESTION, { content: "answered" }, { content: "on the new key" })
  const { s, q } = await asking(h)
  await resave(h, fake)
  expect((await h.harness.answer(q.id, "A", "option")).status).toBe("answered")
  await waitFor(() => texts(h, s.id).at(-1) === "answered" && status(h, s.id) === "idle", { what: "the answer" })
  expect(await tell(h, s.id, "b")).toBe("on the new key")
  expect(h.store.getSession(s.id)!).toMatchObject({ run_ids: [expect.any(String)], model_note: reloginNote(OFFICE) })
  expect(fake.authorizations()).toEqual(["Bearer sk-test-old-0000", "Bearer sk-new-key-3f1a", "Bearer sk-new-key-3f1a"])
  expect(errors(h, s.id)).toEqual([])
})

test("a chat whose connection was added again as another kind of login goes on in the same run, its note saying so", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script(
    { content: "on one" },
    { api: "responses", content: "on openai" },
    { api: "responses", content: "still there" },
    { content: "on two" },
  )
  const s = await start(h)
  await tell(h, s.id, "first-turn-text")
  await relogin(h, fake)
  expect(await tell(h, s.id, "second-turn-text")).toBe("on openai")
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids.length, stored.model_note]).toEqual([1, reloginNote(OFFICE)])
  // The run started on the connection's provider then, and is told the one it is now.
  expect(h.jobs[0]!.inputs.model).toEqual({ connection: OFFICE, provider: "vllm", model: "stub", reasoning: null })
  expect(modelChoices(h, stored.run_ids[0]!)).toEqual([
    { connection: OFFICE, provider: "openai", model: "gpt-5.5", reasoning: { summary: "auto" } },
  ])
  expect(await tell(h, s.id, "third-turn-text")).toBe("still there")
  // It asks the new login for its own model, with the whole conversation.
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "gpt-5.5", "gpt-5.5"])
  const asked = JSON.stringify(fake.requests().at(-1)!.input)
  for (const text of ["first-turn-text", "second-turn-text", "third-turn-text"]) expect(asked.split(text)).toHaveLength(2)
  await h.harness.setModel(s.id, "second", "stub-2")
  expect(await tell(h, s.id, "fourth-turn-text")).toBe("on two")
  expect([h.store.getSession(s.id)!.run_ids.length, errors(h, s.id)]).toEqual([1, []])
})

test.each([
  ["the template's flows", CHAT_FILES, true],
  ["an older company's flows, whose choice names no provider", OLDER_CHAT_FILES, false],
])("a message queued before its chat's connection became another provider's isn't sent there on the old pick, on %s: a fresh run answers it on the new one", async (_, files, refused) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files })
  fake.script({ content: "on one", hold: true }, { api: "responses", content: "on openai" })
  const s = await start(h)
  await h.harness.prompt(s.id, "first-turn-text")
  await fake.waitForRequests(1)
  await h.harness.queue(s.id, "queued-turn-text")
  await relogin(h, fake)
  fake.release()
  await settled(h, s.id, "on openai")
  expect(texts(h, s.id)).toEqual(["on one", "on openai"])
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "gpt-5.5"])
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids.length, stored.model_note, errors(h, s.id)]).toEqual([2, reboundNote(OFFICE), []])
  // Yian refuses the run's move for a pick that names its provider; the office asks for none when it names none.
  expect(h.logs.includes(`session ${s.id}: its run can't move to connection "office" (rebind.provider)`)).toBe(refused)
})

test("a fold at work when its connection becomes another provider's, on an older company's flows: a fresh run answers the message there", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: OLDER_CHAT_FILES })
  const s = await start(h)
  for (let n = 0; n < 5; n++) {
    fake.script({ content: `reply ${n}` })
    await tell(h, s.id, `turn ${n} ${"x".repeat(8000)}`)
  }
  fake.script({ content: "the summary", hold: true }, { api: "responses", content: "the new summary" }, { api: "responses", content: "on openai" })
  await h.harness.prompt(s.id, `after-the-fold ${"x".repeat(8000)}`)
  await fake.waitForRequests(6)
  expect(JSON.stringify(fake.requests()[5])).toContain("running summary of a conversation")
  await relogin(h, fake)
  fake.release()
  await settled(h, s.id, "on openai")
  // Nothing was asked of the new provider on the old model, and the message was asked once.
  expect(fake.requests().slice(5).map((request) => request.model)).toEqual(["stub", "gpt-5.5", "gpt-5.5"])
  expect(JSON.stringify(fake.requests().at(-1)!.input).split("after-the-fold")).toHaveLength(2)
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids.length, stored.model_note, errors(h, s.id)]).toEqual([2, reboundNote(OFFICE), []])
})

test("a pick whose connection became another provider's before its first reply: nothing is sent on it, and a fresh run answers the message once", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script({ content: "on one", hold: true }, { api: "responses", content: "there" }, { api: "responses", content: "still there" })
  const s = await start(h)
  await h.harness.prompt(s.id, "a")
  await fake.waitForRequests(1)
  await h.harness.setModel(s.id, "second", "stub-2")
  await h.harness.queue(s.id, "queued-turn-text")
  await relogin(h, fake, "second")
  fake.release()
  await settled(h, s.id, "there")
  expect(texts(h, s.id)).toEqual(["on one", "there"])
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids.length, stored.model_note, errors(h, s.id)]).toEqual([2, reboundNote("second"), []])
  expect(h.store.getRun(stored.run_ids[0]!)!.endReason).toBe(REBIND_REFUSED)
  expect(await tell(h, s.id, "b")).toBe("still there")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "gpt-5.5", "gpt-5.5"])
  expect(JSON.stringify(fake.requests().at(-1)!.input).split("queued-turn-text")).toHaveLength(2)
})

test("a login changed as a chat's first message starts its reply: a fresh run answers the message once", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script({ api: "responses", content: "there" })
  const s = await start(h)
  await rests(h, s.id)
  beforeNextJob(h, () => relogin(h, fake))
  await h.harness.prompt(s.id, "first-turn-text")
  await settled(h, s.id, "there")
  expect([texts(h, s.id, "user"), texts(h, s.id)]).toEqual([["first-turn-text"], ["there"]])
  expect(fake.requests().map((request) => request.model)).toEqual(["gpt-5.5"])
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids.length, stored.model_note, errors(h, s.id)]).toEqual([2, reboundNote(OFFICE), []])
})

test("two changes of login in a row before a reply starts: the last fresh run answers the message, once", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script({ content: "there" }, { content: "still there" })
  const s = await start(h)
  await rests(h, s.id)
  beforeNextJob(h, async () => {
    await relogin(h, fake)
    // As the fresh run starts, the connection is the first provider's again.
    beforeNextJob(h, () => resave(h, fake))
  })
  await h.harness.prompt(s.id, "first-turn-text")
  await settled(h, s.id, "there")
  expect([texts(h, s.id, "user"), texts(h, s.id)]).toEqual([["first-turn-text"], ["there"]])
  expect([fake.requests().length, h.store.getSession(s.id)!.run_ids.length, errors(h, s.id)]).toEqual([1, 3, []])
  expect(await tell(h, s.id, "second-turn-text")).toBe("still there")
  for (const text of ["first-turn-text", "second-turn-text"]) {
    expect(JSON.stringify(fake.requests().at(-1)!.messages).split(text)).toHaveLength(2)
  }
})

test("a chat on an older company's flows, whose choice names no provider, switches and takes a new key in the same run, but another provider's login in a fresh one", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: OLDER_CHAT_FILES, connections: { second: "stub-2" } })
  fake.script(
    { content: "on one" },
    { content: "on two" },
    { content: "on a new key" },
    { api: "responses", content: "on openai" },
    { api: "responses", content: "still there" },
  )
  const s = await start(h)
  expect(await tell(h, s.id, "first-turn-text")).toBe("on one")
  await h.harness.setModel(s.id, "second", "stub-2")
  expect(await tell(h, s.id, "b")).toBe("on two")
  await h.harness.setModel(s.id, OFFICE, "stub")
  await resave(h, fake)
  expect(await tell(h, s.id, "c")).toBe("on a new key")
  const { run_ids: runs, model_note: note } = h.store.getSession(s.id)!
  expect([runs.length, note]).toEqual([1, reloginNote(OFFICE)])
  await relogin(h, fake)
  expect(await tell(h, s.id, "d")).toBe("on openai")
  expect(await tell(h, s.id, "e")).toBe("still there")
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids.length, stored.model_note, errors(h, s.id)]).toEqual([2, reboundNote(OFFICE), []])
  for (const { inputs } of h.jobs) expect(inputs.model ?? {}).not.toHaveProperty("provider")
  for (const choice of modelChoices(h, runs[0]!)) expect(choice).not.toHaveProperty("provider")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "stub-2", "stub", "gpt-5.5", "gpt-5.5"])
  expect(JSON.stringify(fake.requests().at(-1)!.input).split("first-turn-text")).toHaveLength(2)
})

test("Esc as a reply is tried again on its connection's new login stops it: nothing is sent, and the next message is answered", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script({ content: "on one" }, { content: "on a new key" })
  const s = await start(h)
  expect(await tell(h, s.id, "a")).toBe("on one")
  await rests(h, s.id)
  await resave(h, fake)
  await h.harness.prompt(s.id, "b")
  await waitFor(() => OFFICE in (h.jobs.at(-1)!.rebind ?? {}) && running(h.registry, s.id), { what: "the try again" })
  expect(status(h, s.id)).toBe("busy")
  await h.harness.interrupt(s.id, { by: CEO })
  await rests(h, s.id)
  await Bun.sleep(300)
  expect([texts(h, s.id), fake.requests().length]).toEqual([["on one", "[interrupted]"], 1])
  expect(await tell(h, s.id, "c")).toBe("on a new key")
  expect([h.store.getSession(s.id)!.run_ids.length, errors(h, s.id)]).toEqual([1, []])
})

test("a reply at work on an older company's flows when its connection becomes another provider's pauses; once Esc ends it, the chat goes on in a fresh run", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: OLDER_CHAT_FILES })
  fake.script(ASK_QUESTION, { api: "responses", content: "there" })
  const { s, q } = await asking(h)
  await relogin(h, fake)
  await h.harness.answer(q.id, "A", "option")
  await waitFor(() => h.store.getSession(s.id)!.model_note === stuckNote(OFFICE) && !running(h.registry, s.id), { what: "the pause" })
  expect([status(h, s.id), fake.requests().length]).toEqual(["waiting", 1])
  await h.harness.interrupt(s.id, { by: CEO })
  await waitFor(() => status(h, s.id) === "idle" && !running(h.registry, s.id), { what: "the reply's end" })
  expect(await tell(h, s.id, "go on")).toBe("there")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "gpt-5.5"])
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids.length, stored.model_note]).toEqual([2, reboundNote(OFFICE)])
})

/** The chat flow `flow` with its reply's connection, provider and model written as `lines` say. */
function writes(flow: string, lines: readonly string[]): Record<string, string> {
  const block = /(\n {6}reply:\n {8}kind: agent\n {8}llm_config:\n)(?: {10}connection: .*\n {10}provider: .*\n {10}model: .*\n)/u
  if (!block.test(flow)) throw new Error("the chat flow's reply no longer names its connection, provider and model")
  return { "shared/flows/chat.yaml": flow.replace(block, (_, head: string) => head + lines.map((line) => `          ${line}\n`).join("")) }
}

const PICKED = ["connection: ${sorted.output.model?.connection}", "provider: vllm", "model: ${sorted.output.model?.model}"]

describe.each([
  ["its connection and provider", writes(MODELLESS_CHAT_FLOW, ["connection: office", "provider: vllm", "model: stub"]), false],
  ["its provider alone", writes(MODELLESS_CHAT_FLOW, ["provider: vllm", "model: stub"]), false],
  ["the provider of a pick", writes(CHAT_FILES["shared/flows/chat.yaml"]!, PICKED), true],
])("a chat whose flow writes %s", (_what, files, picks) => {
  test("pauses in its run when the connection becomes another provider's, with a note of what helps, and goes on once the login is back", async () => {
    const fake = await fakeLlm()
    const h = await makeHarness(fake, { files })
    fake.script({ content: "one" }, { content: "two" }, { content: "three" })
    const s = await start(h)
    expect(await tell(h, s.id, "first-turn-text")).toBe("one")
    await relogin(h, fake)
    await h.harness.prompt(s.id, "second-turn-text")
    const note = providerNote(OFFICE, "vllm", { picks })
    await waitFor(() => h.store.getSession(s.id)!.model_note === note && !running(h.registry, s.id), { what: "the pause" })
    expect([status(h, s.id), fake.requests().length, errors(h, s.id)]).toEqual(["waiting", 1, [note]])
    // An office start finds it as it was, and says nothing twice.
    await h.reopen()
    await h.harness.restore()
    await waitFor(() => status(h, s.id) === "waiting" && !running(h.registry, s.id), { what: "the pause again" })
    expect([errors(h, s.id), fake.requests().length]).toEqual([[note], 1])
    await resave(h, fake)
    await settled(h, s.id, "two")
    expect(await tell(h, s.id, "third-turn-text")).toBe("three")
    const asked = JSON.stringify(fake.requests().at(-1)!.messages)
    for (const text of ["first-turn-text", "second-turn-text"]) expect(asked.split(text)).toHaveLength(2)
    const stored = h.store.getSession(s.id)!
    expect([stored.run_ids.length, stored.model_note, errors(h, s.id)]).toEqual([1, reloginNote(OFFICE), [note]])
  })

  test("pauses the same way with a reply at work, and Esc there leaves the next message waiting for the login too", async () => {
    const fake = await fakeLlm()
    const h = await makeHarness(fake, { files })
    fake.script(ASK_QUESTION, { content: "two" })
    const { s, q } = await asking(h)
    await relogin(h, fake)
    await h.harness.answer(q.id, "A", "option")
    const note = providerNote(OFFICE, "vllm", { picks })
    const paused = () => h.store.getSession(s.id)!.model_note === note && status(h, s.id) === "waiting"
    await waitFor(() => paused() && !running(h.registry, s.id), { what: "the pause" })
    await h.harness.interrupt(s.id, { by: CEO })
    await waitFor(() => status(h, s.id) === "idle" && !running(h.registry, s.id), { what: "the reply's end" })
    await h.harness.prompt(s.id, "next")
    await waitFor(() => paused() && !running(h.registry, s.id), { what: "the pause of the next reply" })
    expect([fake.requests().length, h.store.getSession(s.id)!.run_ids.length]).toEqual([1, 1])
    await resave(h, fake)
    await settled(h, s.id, "two")
    expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  })
})

test("a reply at work whose login is removed says which provider its flow writes, also once that name is another provider's, and finishes on that provider's", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, {
    files: writes(CHAT_FILES["shared/flows/chat.yaml"]!, PICKED),
    connections: { second: "stub-2" },
  })
  fake.script(ASK_QUESTION, { content: "two" })
  const { s, q } = await asking(h, { connection: "second" })
  await h.office.connections.store.remove("second")
  await h.harness.answer(q.id, "A", "option")
  const note = (removed: boolean) => providerNote("second", "vllm", { picks: true, removed })
  const paused = (removed: boolean) => () =>
    h.store.getSession(s.id)!.model_note === note(removed) && status(h, s.id) === "waiting" && !running(h.registry, s.id)
  await waitFor(paused(true), { what: "the pause on the login gone" })
  const login = { provider: "openai", model: "gpt-5.5", api_key: "sk-test-relogin-0000", base_url: `${fake.baseUrl}/v1` }
  await h.office.connections.store.add("second", fakeLogin(fake, login))
  await waitFor(paused(false), { what: "the pause on another provider's" })
  expect([errors(h, s.id), fake.requests().length]).toEqual([[note(true), note(false)], 1])
  await h.office.connections.store.remove("second")
  await fake.provider({ store: h.office.connections.store.path, name: "second", model: "stub-2" })
  await settled(h, s.id, "two")
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
})

test("the note of a chat that waits for a provider its flow writes", () => {
  const change = "To use another provider, change `provider:` in the flow and start a new chat."
  const pick =
    "You can also try another vllm connection with /model: that ends the reply, so send a new message after it."
  const runsOnly = "This chat waits: an agent of its flow runs only on vllm, and"
  const back = "The chat goes on once 'c' is a login for vllm."
  expect([
    providerNote("c", "vllm", { picks: true }),
    providerNote("c", "vllm"),
    providerNote("c", "vllm", { removed: true }),
    providerNote("env:HOSTED_VLLM_API_KEY", "vllm", { removed: true }),
    providerNote("env:", "vllm", { removed: true }),
    providerNote("c", "vllm", { only: true }),
  ]).toEqual([
    `${runsOnly} connection 'c' is another provider's. ${back} ${pick} ${change}`,
    `${runsOnly} connection 'c' is another provider's. ${back} ${change}`,
    `${runsOnly} connection 'c' isn't on this office. ${back} ${change}`,
    `${runsOnly} this office has no login it can use. A default login for vllm helps, unless the flow asks for a key ` +
      `from the environment: no run gets one. ${change}`,
    `${runsOnly} this office has no login it can use. The chat goes on once there is a default login for vllm. ${change}`,
    `${runsOnly} it may use only this chat's own connection, 'c'. The chat goes on once 'c' is the default login for ` +
      `vllm. ${change}`,
  ])
})

const OPENAI = { provider: "openai", model: "gpt-5.5", api_key: "sk-test-relogin-0000" }

test("a chat whose flow writes a provider the office has no default login for waits, and starts its reply once there is one", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: writes(CHAT_FILES["shared/flows/chat.yaml"]!, ["provider: openai", "model: gpt-5.5"]) })
  const { store } = h.office.connections
  const login = fakeLogin(fake, { ...OPENAI, base_url: `${fake.baseUrl}/v1` })
  // The default goes, and one that isn't the default stays.
  for (const name of ["first", "second"]) await store.add(name, login)
  await store.remove("first")
  fake.script({ api: "responses", content: "one" })
  const s = await start(h)
  await h.harness.prompt(s.id, "first-turn-text")
  const note = providerNote("env:OPENAI_API_KEY", "openai", { removed: true })
  await waitFor(() => h.store.getSession(s.id)!.model_note === note && !running(h.registry, s.id), { what: "the pause" })
  expect([status(h, s.id), errors(h, s.id), fake.requests().length]).toEqual(["waiting", [note], 0])
  await store.setDefault("second", { providerOnly: true })
  await settled(h, s.id, "one")
  expect([h.store.getSession(s.id)!.run_ids.length, h.store.getSession(s.id)!.model_note]).toEqual([1, null])
})

test("a pause on a connection the flow writes for another agent than the reply's offers no pick", async () => {
  const fake = await fakeLlm()
  const compact = CHAT_FILES["shared/flows/compact_history.yaml"]!
  const block = /( {8}llm_config:\n)(?: {10}connection: .*\n {10}provider: .*\n {10}model: .*\n {10}openai: .*\n)/u
  const cheap = compact
    .replace(block, "$1          connection: cheap\n          provider: vllm\n          model: stub-2\n")
    .replace("budget: !int 32000", "budget: !int 1")
    .replace("keep: !int 4", "keep: !int 1")
  const h = await makeHarness(fake, {
    files: { ...CHAT_FILES, "shared/flows/compact_history.yaml": cheap },
    connections: { cheap: "stub-2" },
  })
  fake.script({ content: "one" }, { content: "two" })
  const s = await start(h)
  await tell(h, s.id, "first-turn-text")
  await tell(h, s.id, "second-turn-text")
  const before = fake.requests().length
  await relogin(h, fake, "cheap")
  await h.harness.prompt(s.id, "third-turn-text")
  const note = providerNote("cheap", "vllm")
  await waitFor(() => h.store.getSession(s.id)!.model_note === note && !running(h.registry, s.id), { what: "the pause" })
  expect([status(h, s.id), errors(h, s.id), fake.requests().length]).toEqual(["waiting", [note], before])
})

test("a pick of the provider its flow writes ends the reply that waits for it, and the next message runs on the pick", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, {
    files: writes(CHAT_FILES["shared/flows/chat.yaml"]!, PICKED),
    connections: { second: "stub-2" },
  })
  fake.script({ content: "one" }, { content: "two" }, { content: "three" })
  const s = await start(h)
  await tell(h, s.id, "first-turn-text")
  await relogin(h, fake)
  await h.harness.prompt(s.id, "second-turn-text")
  await waitFor(() => status(h, s.id) === "waiting" && !running(h.registry, s.id), { what: "the pause" })
  await h.harness.setModel(s.id, "second", "stub-2")
  await waitFor(() => status(h, s.id) === "idle" && !running(h.registry, s.id), { what: "the reply's end" })
  expect(fake.requests()).toHaveLength(1)
  expect(await tell(h, s.id, "go on")).toBe("two")
  expect(JSON.stringify(fake.requests().at(-1)!.messages)).toContain("second-turn-text")
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "stub-2"])
})

/** Checks that chat `sid`'s one model request since `from` answers `queued-turn-text` after the reply to
 *  `first-turn-text` that Esc stopped, each text there once, and that its last reply is `there`. */
async function answeredOnce(h: Harness, fake: Awaited<ReturnType<typeof fakeLlm>>, sid: string): Promise<void> {
  await settled(h, sid, "there")
  expect(texts(h, sid)).toEqual(["[interrupted]", "there"])
  expect(texts(h, sid, "user")).toEqual(["first-turn-text", "queued-turn-text"])
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "gpt-5.5"])
  const asked = JSON.stringify(fake.requests()[1]!.input)
  for (const text of ["first-turn-text", "queued-turn-text"]) expect(asked.split(text)).toHaveLength(2)
  const stored = h.store.getSession(sid)!
  expect([stored.run_ids.length, stored.model_note]).toEqual([2, reboundNote(OFFICE)])
}

test.each([
  ["the template's", {}],
  ["an older company's", OLDER_CHAT_FILES],
])("Esc in a reply after its connection became another provider's, on %s flows: a fresh run answers what waited behind it, once, and the stopped reply stays stopped", async (_flows, files) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files })
  fake.script({ content: "cut", hold: true }, { api: "responses", content: "there" }, { api: "responses", content: "more" })
  const s = await start(h)
  await h.harness.prompt(s.id, "first-turn-text")
  await fake.waitForRequests(1)
  await h.harness.queue(s.id, "queued-turn-text")
  await relogin(h, fake)
  await h.harness.interrupt(s.id, { by: CEO })
  await answeredOnce(h, fake, s.id)
})

test("Esc in a chat paused on an older company's flows: a fresh run answers what waited behind the stopped reply, once", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: OLDER_CHAT_FILES })
  fake.script(ASK_QUESTION, { api: "responses", content: "there" }, { api: "responses", content: "more" })
  const s = await start(h)
  await h.harness.prompt(s.id, "first-turn-text")
  const q = await card(h, s.id, "ask_question")
  await h.harness.queue(s.id, "queued-turn-text")
  await relogin(h, fake)
  await h.harness.answer(q.id, "A", "option")
  await waitFor(() => h.store.getSession(s.id)!.model_note === stuckNote(OFFICE) && !running(h.registry, s.id), { what: "the pause" })
  await h.harness.interrupt(s.id, { by: CEO })
  await answeredOnce(h, fake, s.id)
})

test.each([false, true])("an office that stops after it replaced a run, before the fresh one's worker starts, starts it again, after an Esc only with the next message: it answers what waits, once [Esc before: %p]", async (esc) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: OLDER_CHAT_FILES })
  fake.script({ content: "first", hold: true }, { api: "responses", content: "there" }, { api: "responses", content: "more" })
  const s = await start(h)
  await h.harness.prompt(s.id, "first-turn-text")
  await fake.waitForRequests(1)
  await h.harness.queue(s.id, "queued-turn-text")
  await relogin(h, fake)
  let stopped: Promise<unknown> | null = null
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = async (job, ...rest) => {
    if (job.kind !== "chat" || stopped !== null) return spawn(job, ...rest)
    stopped = h.reopen()
    throw new RegistryClosed()
  }
  if (esc) await h.harness.interrupt(s.id, { by: CEO })
  else fake.release()
  await waitFor(() => stopped !== null, { what: "the office's stop" })
  await stopped
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(2)
  const spawned = spyOn(h.registry, "spawn")
  await h.harness.restore()
  expect(spawned).toHaveBeenCalledTimes(esc ? 0 : 1)
  if (esc) {
    expect(texts(h, s.id, "user")).toEqual(["first-turn-text", "queued-turn-text"])
    await h.harness.prompt(s.id, "go on")
  }
  await settled(h, s.id, "there")
  expect(texts(h, s.id)).toEqual([esc ? "[interrupted]" : "first", "there"])
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", "gpt-5.5"])
  const asked = JSON.stringify(fake.requests()[1]!.input)
  expect(["queued-turn-text", "go on"].map((text) => asked.split(text).length - 1)).toEqual([1, esc ? 1 : 0])
  expect([h.store.getSession(s.id)!.run_ids.length, errors(h, s.id)]).toEqual([3, []])
})

test("a chat at rest whose connection signs in another way now goes on in the same run, its note saying so", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  fake.script({ content: "with no key" }, { content: "with a key" }, { content: "still there" })
  const s = await start(h)
  expect(await tell(h, s.id, "first-turn-text")).toBe("with no key")
  await resave(h, fake)
  expect(await tell(h, s.id, "b")).toBe("with a key")
  expect(await tell(h, s.id, "c")).toBe("still there")
  expect(fake.authorizations().map((key) => key === "Bearer sk-new-key-3f1a")).toEqual([false, true, true])
  const stored = h.store.getSession(s.id)!
  expect([stored.run_ids.length, stored.model_note, errors(h, s.id)]).toEqual([1, reloginNote(OFFICE), []])
  expect(JSON.stringify(fake.requests().at(-1)!.messages).split("first-turn-text")).toHaveLength(2)
})

test("a side chat at rest goes on in the same run when its connection signs in another way, or is another provider's", async () => {
  const fake = await fakeLlm()
  const { h, side } = await sideChat(fake)
  fake.script({ content: "with a key" }, { api: "responses", content: "on openai" })
  await resave(h, fake)
  expect(await tell(h, side, "b")).toBe("with a key")
  expect(h.store.getSession(side)!.model_note).toBe(reloginNote(OFFICE))
  await relogin(h, fake)
  expect(await tell(h, side, "c")).toBe("on openai")
  expect(fake.requests().slice(2).map((request) => request.model)).toEqual(["stub", "gpt-5.5"])
  const stored = h.store.getSession(side)!
  expect([stored.run_ids.length, stored.model_note, errors(h, side)]).toEqual([1, reloginNote(OFFICE), []])
})

test("a side chat open at an update keeps its older flow: a new key keeps its run, another provider's login gets a fresh one, a queued message with it", async () => {
  const fake = await fakeLlm()
  const { h, side } = await sideChat(fake, { updated: true })
  fake.script({ content: "with a key", hold: true }, { api: "responses", content: "on openai" }, { api: "responses", content: "still there" })
  await resave(h, fake)
  await h.harness.prompt(side, "b")
  await fake.waitForRequests(3)
  expect(h.store.getSession(side)!.run_ids).toHaveLength(1)
  await h.harness.queue(side, "queued-turn-text")
  await relogin(h, fake)
  fake.release()
  await settled(h, side, "on openai")
  expect(texts(h, side)).toEqual(["Quota.", "with a key", "on openai"])
  const stored = h.store.getSession(side)!
  expect([stored.run_ids.length, stored.model_note, errors(h, side)]).toEqual([2, reboundNote(OFFICE), []])
  // The fresh run is on the office's flow, which names the provider.
  expect(h.jobs.at(-1)!.kind === "chat" ? h.jobs.at(-1)!.inputs.model : null).toMatchObject({ provider: "openai", model: "gpt-5.5" })
  expect(await tell(h, side, "c")).toBe("still there")
  expect(fake.requests().slice(2).map((request) => request.model)).toEqual(["stub", "gpt-5.5", "gpt-5.5"])
})

test("a side chat's login changed as its message starts its reply: a fresh run answers the message once", async () => {
  const fake = await fakeLlm()
  const { h, side } = await sideChat(fake, { connections: { second: "stub-2" } })
  fake.script({ api: "responses", content: "there" })
  await h.harness.setModel(side, "second", "stub-2")
  beforeNextJob(h, () => relogin(h, fake, "second"))
  await h.harness.prompt(side, "b")
  await settled(h, side, "there")
  expect(texts(h, side)).toEqual(["Quota.", "there"])
  expect(fake.requests().slice(2).map((request) => request.model)).toEqual(["gpt-5.5"])
  const stored = h.store.getSession(side)!
  expect([stored.run_ids.length, stored.model_note, errors(h, side)]).toEqual([2, reboundNote("second"), []])
})

test.each(["Esc", "/model"])("a reply at work when its connection becomes another kind of login pauses; %s ends it, and the chat goes on in the same run", async (how) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  fake.script(ASK_QUESTION, how === "Esc" ? { api: "responses", content: "there" } : { content: "there" })
  const { s, q } = await asking(h)
  await relogin(h, fake)
  await h.harness.answer(q.id, "A", "option")
  await waitFor(() => h.store.getSession(s.id)!.model_note === stuckNote(OFFICE) && !running(h.registry, s.id), { what: "the pause" })
  expect(status(h, s.id)).toBe("waiting")
  if (how === "Esc") await h.harness.interrupt(s.id, { by: CEO })
  else await h.harness.setModel(s.id, "second", "stub-2")
  await waitFor(() => status(h, s.id) === "idle" && !running(h.registry, s.id), { what: "the reply's end" })
  expect(await tell(h, s.id, "go on")).toBe("there")
  // Nothing of the stuck reply was asked of the new login.
  expect(fake.requests().map((request) => request.model)).toEqual(["stub", how === "Esc" ? "gpt-5.5" : "stub-2"])
  expect(h.store.getSession(s.id)!.run_ids).toHaveLength(1)
  expect(errors(h, s.id)).toEqual([stuckNote(OFFICE)])
})

test("a chat whose flow fixes its connection goes on in a fresh run once that is another kind of login, its note saying why", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: { "shared/flows/chat.yaml": MODELLESS_CHAT_FLOW } })
  fake.script({ content: "on one" }, { api: "responses", content: "answered there" }, { api: "responses", content: "on openai" })
  const s = await start(h)
  await tell(h, s.id, "first-turn-text")
  await relogin(h, fake)
  // The turn took the message, then stopped on the name: the fresh run answers it.
  await h.harness.prompt(s.id, "cut-turn-text")
  await waitFor(() => texts(h, s.id).length === 2 && status(h, s.id) === "idle", { what: "the fresh run's answer" })
  const stored = h.store.getSession(s.id)!
  const [old, fresh] = stored.run_ids.map((runId) => h.store.getRun(runId)!)
  expect([old!.endReason, fresh!.replacesRunId]).toEqual([REBIND_REFUSED, old!.runId])
  expect(texts(h, s.id)).toEqual(["on one", "answered there"])
  expect(stored.model_note).toBe(reboundNote(OFFICE))
  expect(stored.model_note).toContain("connection 'office' holds another kind of login now")
  expect(await tell(h, s.id, "again-turn-text")).toBe("on openai")
  // The fresh run's seeded history carried the conversation over.
  const asked = JSON.stringify(fake.requests().at(-1)!.input)
  for (const text of ["first-turn-text", "cut-turn-text", "again-turn-text"]) expect(asked.split(text)).toHaveLength(2)
  expect(errors(h, s.id)).toEqual([])
})

// Subscriptions.

test("a subscription chat runs on its own sign in without a key", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake)
  await subscribe(h)
  // No worker runs: one would call chatgpt.com.
  scriptedWorker(h)
  const envs = recordEnvs(h)
  const s = await h.harness.startSession("minh", h.folder, { connection: "chatgpt" })
  const [job] = h.jobs
  const [env] = envs
  expect(h.jobs).toHaveLength(1)
  // The job names the office's store and its connections; the sign-in stays in the store. A chat may use every
  // connection its person may switch to.
  expect([job!.connections, job!.allow_connections]).toEqual([h.office.connections.store.path, [OFFICE, "chatgpt"]])
  // Its choice carries the reasoning summary every run on OpenAI asks for, and the run's own config none.
  expect(job!.llm_config).toEqual({ connection: "chatgpt", provider: "openai", model: "gpt-sub" })
  expect(job!.inputs.model).toEqual({ connection: "chatgpt", provider: "openai", model: "gpt-sub", reasoning: { summary: "auto" } })
  for (const text of [JSON.stringify(env), JSON.stringify(job!.llm_config), h.logs.join("\n")]) {
    expect(text).not.toContain(ACCESS)
    expect(text).not.toContain(REFRESH)
  }
  expect(picked(h.store.getSession(s.id)!)).toEqual(["chatgpt", null, null])
  expect(fake.requests()).toEqual([])
})

test.each([
  ["priced in its file", { "gpt-sub": { input: 1, output: 2 } }, {}, 3],
  ["priced by a key", {}, { "gpt-sub": { input: 2, output: 4 } }, 6],
] as const)("a subscription's usage counts what the API would charge, toward its cap only [%s]", async (_case, own, key, usd) => {
  const h = await makeHarness(await fakeLlm())
  if (Object.keys(key).length > 0) await h.office.connections.setPrices(h.office.connections.store.get(OFFICE)!.id, key)
  await subscribe(h, "chatgpt", own)
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder, { connection: "chatgpt" })
  modelCall(workers[0]!, "gpt-sub", 1_000_000, 1_000_000)
  const [model, price] = await charged(h, s.id)
  expect(model).toBe("gpt-sub")
  expect(price).toBeCloseTo(usd)
  expect(h.store.getSession(s.id)!.cost).toBeCloseTo(usd)
  expect(h.store.getSession(s.id)!.subscription_cost).toBeCloseTo(usd)
  // The subscription itself pays nothing.
  expect(h.store.listUsage(s.id).map((u) => u.subscription)).toEqual([true])
  expect(h.store.costsSince("2000-01-01T00:00:00.000Z").people).toEqual({})
  expect(h.store.getSession(s.id)!.unpriced).toBe("none")
})

test("a subscription whose model no list prices counts $0 and its session is unpriced", async () => {
  const h = await makeHarness(await fakeLlm())
  await subscribe(h)
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder, { connection: "chatgpt" })
  modelCall(workers[0]!, "gpt-sub", 1_000_000, 1_000_000)
  expect(await charged(h, s.id)).toEqual(["gpt-sub", 0])
  expect(h.store.listUsage(s.id).map((u) => [u.subscription, u.unpriced])).toEqual([[true, true]])
  await waitFor(() => h.store.getSession(s.id)!.unpriced === "all", { what: "the session marked unpriced" })
  expect(h.store.getSession(s.id)).toMatchObject({ cost: 0, subscription_cost: 0 })
})

test("a subscription whose connection breaks as its run starts is still counted as one", async () => {
  const h = await makeHarness(await fakeLlm())
  await subscribe(h)
  h.office.connections.callPrices = () => {
    throw new ProviderError("the connection can't be read")
  }
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder, { connection: "chatgpt" })
  modelCall(workers[0]!, "gpt-sub", 1_000_000, 0)
  expect(await charged(h, s.id)).toEqual(["gpt-sub", 0])
  expect(h.store.listUsage(s.id).map((u) => [u.subscription, u.unpriced])).toEqual([[true, true]])
})

test("a subscription chat priced past the cap is never held: a background call's end starts a model call", async () => {
  const o = await chatOffice(await fakeLlm())
  await subscribe(o, "chatgpt", { "gpt-sub": { input: 15, output: 75 } })
  const workers = scriptedWorker(o)
  const sid = await newSession(o, { connection: "chatgpt" })
  const actor = makeActor(o, sid)
  await actor.start()
  const first = workers[0]!
  // A million tokens at $15, past the company's $5 cap at the API's price, which a subscription never pays.
  modelCall(first, "gpt-sub", 1_000_000, 0)
  await charged(o, sid)
  first.handlers.result(first.worker, { ...waitingResult(actor.runId!), kept: true })
  first.handlers.parked(first.worker)
  await waitFor(() => session(o, sid).status === "idle", { what: "the session at rest" })
  expect(session(o, sid).capped).toBe(false)
  // A command's end lands from the parked worker: no cap holds it, so it wakes the agent.
  const end = { type: "background", kind: "end", handle: "h1", quiet: false, seq: 9, outcome: "done" }
  first.handlers.background(first.worker, end)
  await waitFor(() => workers.length === 2, { what: "the note's job" })
  expect(workers[1]!.job).toMatchObject({ kind: "advance", advance: true, hold_notes: false })
})

test("a subscription run is recorded on it and resumed and learned from on the same sign in", async () => {
  const h = await makeHarness(await fakeLlm())
  await subscribe(h, "chatgpt", { "gpt-sub": { input: 15, output: 75 } })
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder, { connection: "chatgpt" })
  const runId = s.run_ids.at(-1)!
  expect(recordOf(h, s.id)).toEqual(["chatgpt", null])
  // The worker is killed: its retry advances the same run on the same sign-in.
  workers[0]!.handlers.exited(workers[0]!.worker, 1)
  await waitFor(() => workers.length === 2, { what: "the retry" })
  expect(workers[1]!.job).toMatchObject({ kind: "advance", run_id: runId })
  const store = h.office.connections.store.path
  expect(h.jobs.map((job) => [job.kind, job.connections])).toEqual([
    ["chat", store],
    ["advance", store],
  ])
  // Counted as the API would charge on the retried run too.
  modelCall(workers[1]!, "gpt-sub", 1_000_000, 0)
  expect(await charged(h, s.id)).toEqual(["gpt-sub", 15])
})

test("a chat moved off a subscription is charged on the key for its unpriced models", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  await subscribe(h)
  fake.script({ content: "on two", usage: { prompt_tokens: 100_000, completion_tokens: 0 } })
  const s = await start(h, { connection: "chatgpt" })
  await h.harness.setModel(s.id, "second", "stub-2")
  expect(await tell(h, s.id, "b")).toBe("on two")
  expect(await charged(h, s.id)).toEqual(["stub-2", 0])
  expect(h.store.listUsage(s.id).map((u) => [u.subscription, u.unpriced])).toEqual([[false, true]])
})

test("a connection removed as its chat starts is priced as a key", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const workers = scriptedWorker(h)
  const connections = h.office.connections
  const second = { name: "second", id: connections.store.get("second")!.id }
  const resolve = connections.resolve.bind(connections)
  const calls: (string | null)[] = []
  connections.resolve = async (name, model) => {
    const provider = await resolve(name, model)
    calls.push(name)
    // The spawn's resolve, after the start checked it can be used: removed between resolving it and pricing it.
    if (calls.filter((c) => c === "second").length === 2) await connections.remove("second")
    return provider
  }
  const s = await h.harness.startSession("minh", h.folder, { connection: "second" })
  expect(h.store.getSession(s.id)!.connection).toBe("second")
  expect(await connections.names()).not.toContain("second")
  modelCall(workers[0]!, "unpriced", 100_000, 0, second)
  expect(await charged(h, s.id)).toEqual(["unpriced", 0])
  expect(h.store.listUsage(s.id).map((u) => [u.subscription, u.unpriced])).toEqual([[false, true]])
})

test("a connection added again as its chat starts: the run's calls count at the login it started on", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  const workers = scriptedWorker(h)
  const connections = h.office.connections
  const second = { name: "second", id: connections.store.get("second")!.id }
  await connections.setPrices(second.id, { "stub-2": { input: 2, output: 0 } })
  const resolve = connections.resolve.bind(connections)
  let resolved = 0
  connections.resolve = async (name, model) => {
    const provider = await resolve(name, model)
    // The spawn's resolve, after the start checked it can be used: added again, priced anew, before it is priced.
    if (name === "second" && ++resolved === 2) {
      await connections.remove("second")
      const again = await fake.provider({ store: connections.store.path, name: "second", model: "stub-2" })
      await connections.setPrices(again.id!, { "stub-2": { input: 7, output: 0 } })
    }
    return provider
  }
  const s = await h.harness.startSession("minh", h.folder, { connection: "second" })
  modelCall(workers[0]!, "stub-2", 1_000_000, 0, second)
  expect(await charged(h, s.id)).toEqual(["stub-2", 2])
})

test("each model call counts at the prices of the connection it ran on, and its usage row names it", async () => {
  const prices = { stub: { input: 1, output: 0 } }
  const h = await makeHarness(await fakeLlm(), { prices, connections: { second: "stub-2" } })
  const connections = h.office.connections
  const second = { name: "second", id: connections.store.get("second")!.id }
  await connections.setPrices(second.id, { "stub-2": { input: 2, output: 0 } })
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  // The run started on office; its second call ran on another connection.
  modelCall(workers[0]!, "stub", 1_000_000, 0)
  modelCall(workers[0]!, "stub-2", 1_000_000, 0, second)
  await waitFor(() => h.store.listUsage(s.id).length === 2, { what: "both charges" })
  expect(h.store.listUsage(s.id).map((u) => [u.model, u.usd, u.connectionId])).toEqual([
    ["stub", 1, connections.store.get(OFFICE)!.id],
    ["stub-2", 2, second.id],
  ])
  expect(h.store.getSession(s.id)).toMatchObject({ cost: 3, unpriced: "none" })
})

test("a model call on a connection no longer here counts at models.dev's prices for its provider, as a key's", async () => {
  const h = await makeHarness(await fakeLlm())
  const providers = { openai: { "gpt-x": { input: 3, output: 0 } } }
  fs.writeFileSync(path.join(h.office.connections.office, "prices.json"), JSON.stringify({ providers }))
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const gone = { name: "chatgpt", id: "c-removed" }
  const usage = { input_tokens: 1_000_000, output_tokens: 0 }
  callFinished(workers[0]!, "gpt-x", usage, { connection: gone, provider: "openai" })
  expect(await charged(h, s.id)).toEqual(["gpt-x", 3])
  expect(h.store.listUsage(s.id).map((u) => [u.subscription, u.unpriced, u.connectionId])).toEqual([
    [false, false, "c-removed"],
  ])
  expect(h.logs.filter((line) => line.includes("no longer on this office"))).toHaveLength(1)
  // Counted toward the cap like any key's call.
  expect(h.store.getSession(s.id)!.cost).toBe(3)
})

test("a model call that names no connection counts at the prices of the connection its run started on, logged", async () => {
  const h = await makeHarness(await fakeLlm(), { prices: { stub: { input: 1, output: 0 } } })
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  modelCall(workers[0]!, "stub", 1_000_000, 0, null)
  expect(await charged(h, s.id)).toEqual(["stub", 1])
  const office = h.office.connections.store.get(OFFICE)!.id
  expect(h.store.listUsage(s.id).map((u) => [u.unpriced, u.connectionId])).toEqual([[false, office]])
  expect(h.store.getSession(s.id)!.cost).toBe(1)
  expect(h.logs.some((line) => line.includes("names no connection"))).toBe(true)
})

/** A model call of a million input tokens on `connection`, of provider openai, as the worker reports it. */
function onOpenai(scripted: ScriptedWorker, connection: CalledConnection): void {
  callFinished(scripted, "stub-2", { input_tokens: 1_000_000, output_tokens: 0 }, { connection, provider: "openai" })
}

test("a call whose connection can't be read counts at models.dev's prices, and the next read prices the next call", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const providers = { openai: { "stub-2": { input: 5, output: 0 } } }
  fs.writeFileSync(path.join(h.office.connections.office, "prices.json"), JSON.stringify({ providers }))
  const connections = h.office.connections
  const second = { name: "second", id: connections.store.get("second")!.id }
  await connections.setPrices(second.id, { "stub-2": { input: 2, output: 0 } })
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  const callPrices = connections.callPrices.bind(connections)
  connections.callPrices = () => {
    throw new ProviderError("the connections can't be read")
  }
  onOpenai(workers[0]!, second)
  await waitFor(() => h.store.listUsage(s.id).length === 1, { what: "the first charge" })
  connections.callPrices = callPrices
  onOpenai(workers[0]!, second)
  onOpenai(workers[0]!, second)
  await waitFor(() => h.store.listUsage(s.id).length === 3, { what: "every charge" })
  expect(h.store.listUsage(s.id).map((u) => [u.usd, u.subscription, u.connectionId])).toEqual([
    [5, false, second.id],
    [2, false, second.id],
    [2, false, second.id],
  ])
  expect(h.logs.filter((line) => line.includes("can't be read; it counts at models.dev's prices"))).toHaveLength(1)
})

test("a call whose pricing fails is still recorded, at models.dev's prices as a key's, and counts toward the cap", async () => {
  const h = await makeHarness(await fakeLlm(), { connections: { second: "stub-2" } })
  const providers = { openai: { "stub-2": { input: 5, output: 0 } } }
  fs.writeFileSync(path.join(h.office.connections.office, "prices.json"), JSON.stringify({ providers }))
  const connections = h.office.connections
  const second = { name: "second", id: connections.store.get("second")!.id }
  const workers = scriptedWorker(h)
  const s = await h.harness.startSession("minh", h.folder)
  connections.callPrices = () => {
    throw new TypeError("a bug")
  }
  onOpenai(workers[0]!, second)
  expect(await charged(h, s.id)).toEqual(["stub-2", 5])
  expect(h.store.listUsage(s.id).map((u) => [u.subscription, u.unpriced, u.connectionId])).toEqual([
    [false, false, second.id],
  ])
  expect(h.store.getSession(s.id)!.cost).toBe(5)
  expect(h.logs.some((line) => line.includes("can't be priced (TypeError)"))).toBe(true)
})

test("a refused key says which connection to check", async () => {
  const fake = await fakeLlm()
  fake.script({ error: 401 }, { error: 500 })
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  const s = await h.harness.startSession("minh", h.folder, { connection: "second" })
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  await h.harness.prompt(s.id, "hi")
  await waitFor(() => h.store.getSession(s.id)!.run_ids.length === 2 && status(h, s.id) === "idle", {
    what: "the new run",
  })
  const [error, ...rest] = errors(h, s.id)
  expect(rest).toEqual([])
  expect(error).toEndWith("Your message is kept: send any message, such as \"go on\", to try again. Check connection 'second', or pick another model with /model.")
  await h.harness.prompt(s.id, "again")
  await waitFor(() => errors(h, s.id).length === 2, { what: "the second failure" })
  // A failure that isn't the key says nothing of it.
  expect(errors(h, s.id)[1]).not.toContain("/model")
})

/** The end of a failure's line in the chat: its message stays for the next try, or was left out. */
const KEPT = 'Your message is kept: send any message, such as "go on", to try again.'
const LEFT_OUT = "What you sent since the last reply was left out: change it, or send it again."

test.each<[string, ScriptedReply, string, string]>([
  [
    "a key with no access",
    { error: 403, error_message: "no access" },
    "permission",
    `${KEPT} Check connection 'second', or pick another model with /model.`,
  ],
  [
    "a spent budget",
    {
      error: 403,
      error_message: "Key limit exceeded: 401 (auth) of 400.",
      error_metadata: { limit_source: "openrouter_key_limit" },
    },
    "quota",
    KEPT,
  ],
  [
    "a flagged message",
    {
      error: 403,
      error_message: "Flagged: what is a 401 (auth)?",
      error_metadata: { reasons: ["violence"], flagged_input: "what is a 401 (auth)?" },
    },
    "refused",
    LEFT_OUT,
  ],
  [
    "a request over the rate limit's size",
    { error: 429, error_message: "Request too large: Limit 400, Requested 401. The tokens must be reduced." },
    "context_length",
    LEFT_OUT,
  ],
])("%s says to check the connection only when it refused the key, and keeps the message only when that isn't at fault", async (_what, reply, kind, end) => {
  const fake = await fakeLlm()
  fake.script(reply)
  const h = await makeHarness(fake, { connections: { second: "stub-2" } })
  const s = await h.harness.startSession("minh", h.folder, { connection: "second" })
  await waitFor(() => status(h, s.id) === "idle", { what: "the first turn" })
  await h.harness.prompt(s.id, "hi")
  await waitFor(() => h.store.getSession(s.id)!.run_ids.length === 2 && status(h, s.id) === "idle", {
    what: "the new run",
  })
  const why = `ProviderError: vllm returned HTTP ${reply.error} (${kind}): ${reply.error_message}`
  expect(errors(h, s.id)).toEqual([`The reply failed (${why}). ${end}`])
  // None is tried again.
  expect(fake.requests()).toHaveLength(1)
})

test("a refused key is told by the failure's code", () => {
  expect(refusedKey({ code: "provider.auth" })).toBe(true)
  expect(refusedKey({ code: "provider.auth_storage" })).toBe(true)
  expect(refusedKey({ code: "provider.quota", message: "openrouter returned HTTP 403 (quota): 401 (auth)" })).toBe(false)
  expect(refusedKey({})).toBe(false)
})
