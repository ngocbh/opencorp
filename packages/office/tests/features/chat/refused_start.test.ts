/** A fresh run whose start is refused for a connection its flow asks for: the chat waits, and loses nothing. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { stringify } from "yaml"
import { OFFICE } from "@opencorp/protocol"
import { nothingHeld, readHeld } from "../../../src/features/chat/moves.ts"
import { CHECK_MS, goneNote, providerNote } from "../../../src/features/chat/session_actor.ts"
import { COULDNT_START } from "../../../src/runtime/runs/outcomes.ts"
import { type Job, MESSAGE_MOVED, SEED_GIVEN } from "../../../src/runtime/worker/job.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { CEO } from "../../server/helpers.ts"
import {
  ASK_QUESTION,
  card,
  CHAT_FILES,
  type ChatOffice,
  chatOffice,
  errors,
  fakeLlm,
  FIXED,
  type HarnessOffice,
  makeActor,
  makeHarness,
  MODELLESS_CHAT_FLOW,
  newSession,
  noWorkersLeft,
  OLDER_CHAT_FILES,
  relogin,
  resave,
  running,
  session,
  startActor,
  status,
  texts,
  writes,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

type Fake = Awaited<ReturnType<typeof fakeLlm>>

/** The office's connection, as the note of a chat whose flow writes vllm for it says. */
const NOTE = providerNote(OFFICE, "vllm")

/** The chat's flows, which take no `/model` pick. */
const MODELLESS = { ...CHAT_FILES, "shared/flows/chat.yaml": MODELLESS_CHAT_FLOW }

/** What chat `sid` shows of its people's messages: each one's text, and whether it was read. */
async function states(h: HarnessOffice, sid: string): Promise<[string, string][]> {
  return (await h.harness.messages(sid)).flatMap((m): [string, string][] => {
    const [part] = m.parts
    if (m.role !== "user" || part?.type !== "text") return []
    return [[part.text, m.not_sent ? "not sent" : m.unread ? "unread" : "read"]]
  })
}

/** How often each of `texts` is in the model's last request. */
function read(fake: Fake, texts: string[]): number[] {
  const request = fake.requests().at(-1)!
  const asked = JSON.stringify(request.messages ?? request.input)
  return texts.map((text) => asked.split(text).length - 1)
}

async function paused(h: HarnessOffice, sid: string, note = NOTE): Promise<void> {
  const waits = () => status(h, sid) === "waiting" && session(h, sid).model_note === note && !running(h.registry, sid)
  await waitFor(waits, { what: "the pause" })
}

/** Runs `change`, which has paused chat `sid` try another start, and waits until that one has been refused too: the pause
 *  shows the same all along. */
async function refusedAgain(h: HarnessOffice, sid: string, change: () => Promise<unknown>): Promise<void> {
  let ended = 0
  h.hooks.callEnded.push(() => void ended++)
  await change()
  await waitFor(() => ended > 0, { what: "the next start" })
  await paused(h, sid)
}

async function rests(h: HarnessOffice, sid: string): Promise<void> {
  await waitFor(() => status(h, sid) === "idle" && !running(h.registry, sid), { what: "the chat at rest" })
}

/** Whether each run of chat `sid` has a log, and how its log says it ended. */
function runs(h: ChatOffice | HarnessOffice, sid: string): (string | null)[] {
  return session(h, sid).run_ids.map((id) => {
    const log = path.join(h.office.paths.runs, id, "log.jsonl")
    if (!fs.existsSync(log)) return null
    return /"kind":"run_(cancelled|failed|succeeded)"/u.exec(fs.readFileSync(log, "utf8"))?.[1] ?? "open"
  })
}

async function reopened(h: HarnessOffice): Promise<void> {
  await h.reopen()
  await h.harness.restore()
}

/** A chat that answered `first-text`, then waits with `second-text`: its login is another provider's now, its run
 *  can't move there, and the start of its fresh run was refused. */
async function refused({ files = FIXED, connections = {} }: { files?: Record<string, string>; connections?: Record<string, string> } = {}) {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files, connections })
  fake.script({ content: "first-reply" }, { content: "second-reply" }, { content: "third-reply" })
  const { id: sid } = await h.harness.startSession("minh", h.folder)
  await rests(h, sid)
  await h.harness.prompt(sid, "first-text")
  await waitFor(() => texts(h, sid).length === 1, { what: "the first reply" })
  await rests(h, sid)
  await relogin(h, fake)
  await h.harness.prompt(sid, "second-text")
  await paused(h, sid)
  return { fake, h, sid }
}

/** Has Yian refuse to resume the run of `h`'s next advance: its files come from another folder than it started with. */
function cantResume(h: Pick<HarnessOffice, "registry">): void {
  const { registry } = h
  const other = path.join(tempDir(), "pin")
  let done = false
  for (const way of ["spawn", "next"] as const) {
    const go = registry[way].bind(registry) as (...args: unknown[]) => Promise<never>
    registry[way] = async (...args: unknown[]) => {
      const n = way === "spawn" ? 0 : 1
      const job = args[n] as Job
      if (!done && job.kind === "advance") {
        done = true
        fs.cpSync(job.pin, other, { recursive: true })
        args[n] = { ...job, pin: other }
      }
      return go(...args)
    }
  }
}

/** Kills the worker of `h`'s next fresh run once that run's log exists, before the office hears that it started, or
 *  with `reads` once it read a message, or its log has that text, its cancel of the run logged at `old` undone as if
 *  the kill had come first; runs `now` then. Those of the next `times` fresh runs die so. The returned function says
 *  whether all have. */
function killUncancelled(
  h: Pick<HarnessOffice, "registry">,
  old: string,
  reads: boolean | string,
  now: () => void,
  times = 1,
): () => boolean {
  let kills = 0
  const spawn = h.registry.spawn.bind(h.registry)
  // The first is said only after the cancel.
  const unheard: unknown[] = [SEED_GIVEN, ...(reads ? [] : ["RunStarted", MESSAGE_MOVED])]
  h.registry.spawn = async (job, dir, handlers, options) => {
    if (kills === times) return spawn(job, dir, handlers, options)
    const before = fs.readFileSync(old)
    const { event } = handlers
    if (job.kind === "chat") {
      handlers.event = (worker, frame) => void (!unheard.includes(frame.name) && event.call(handlers, worker, frame))
    }
    const worker = await spawn(job, dir, handlers, options)
    const look = () => {
      const log = fs.existsSync(job.log) ? fs.readFileSync(job.log, "utf8") : ""
      const due = typeof reads === "string" ? log.includes(reads) : !reads || /"node_succeeded".*\/heard/u.test(log)
      if (log === "" || !due) return void setImmediate(look)
      kills += 1
      process.kill(-worker.pgid, "SIGKILL")
      // Until it writes no more.
      Bun.sleepSync(100)
      fs.writeFileSync(old, before)
      now()
    }
    if (job.kind === "chat") look()
    return worker
  }
  return () => kills === times
}

test.each(["", "over an office restart", "after a second start is refused"])(
  "a chat whose fresh run can't start waits for the login, then answers what waited once, with its history [%s]",
  async (then) => {
    const { fake, h, sid } = await refused()
    expect([runs(h, sid), errors(h, sid), fake.requests().length]).toEqual([["open", null], [NOTE], 1])
    if (then === "over an office restart") {
      await reopened(h)
      await paused(h, sid)
    } else if (then !== "") {
      await refusedAgain(h, sid, () => relogin(h, fake))
      expect(session(h, sid).run_ids.length).toBe(3)
    }
    expect([errors(h, sid), runs(h, sid)[0]]).toEqual([[NOTE], "open"])
    await resave(h, fake)
    await waitFor(() => texts(h, sid).length === 2, { what: "the reply" })
    await rests(h, sid)
    expect([texts(h, sid), read(fake, ["first-text", "first-reply", "second-text"])]).toEqual([["first-reply", "second-reply"], [1, 1, 1]])
    expect(await states(h, sid)).toEqual([["first-text", "read"], ["second-text", "read"]])
    expect([fake.requests().length, session(h, sid).model_note, errors(h, sid)]).toEqual([2, null, [NOTE]])
    // Only the start that went through cancelled the run before.
    const ends = runs(h, sid)
    expect([ends[0], ends.at(-1), ends.slice(1, -1).every((end) => end === null)]).toEqual(["cancelled", "open", true])
    expect(readHeld(h.office.paths.sessionDir(sid))).toEqual(nothingHeld())
  },
)

test("messages sent while the chat waits are kept, over an office restart too, one can be taken back, and the rest is answered in order", async () => {
  const { fake, h, sid } = await refused()
  for (const text of ["third-text", "fourth-text"]) expect(await h.harness.prompt(sid, text)).toBe("queued")
  expect(await h.harness.queue(sid, "fifth-text", { by: CEO })).toBe("queued")
  await paused(h, sid)
  const waits = (await h.harness.messages(sid)).find((m) => m.parts.some((part) => part.type === "text" && part.text === "fourth-text"))!
  await h.harness.withdraw(sid, waits.id, { by: CEO })
  const left = ["third-text", "fifth-text"]
  const shown = [["first-text", "read"], ["second-text", "read"], ...left.map((text) => [text, "unread"])] as [string, string][]
  expect(await states(h, sid)).toEqual(shown)
  await reopened(h)
  await paused(h, sid)
  expect(await states(h, sid)).toEqual(shown)
  await resave(h, fake)
  await waitFor(() => read(fake, left).every((n) => n === 1), { what: "the replies" })
  await rests(h, sid)
  const asked = JSON.stringify(fake.requests().at(-1)!.messages)
  const order = ["first-text", "second-text", ...left].map((text) => asked.indexOf(text))
  expect(order).toEqual(order.toSorted((a, b) => a - b))
  expect(read(fake, ["first-text", "second-text", "fourth-text", ...left])).toEqual([1, 1, 0, 1, 1])
  expect((await states(h, sid)).every(([, state]) => state === "read")).toBe(true)
  // The note shows again with each message.
  expect([errors(h, sid), runs(h, sid)[0]]).toEqual([[NOTE, NOTE, NOTE, NOTE], "cancelled"])
})

test("a message sent while nothing has changed since the refusal starts no run, and the note shows again; one sent after a change tries at once", async () => {
  const { fake, h, sid } = await refused()
  const before = session(h, sid).run_ids
  for (const text of ["third-text", "fourth-text"]) expect(await h.harness.prompt(sid, text)).toBe("queued")
  await Bun.sleep(300)
  expect([session(h, sid).run_ids, errors(h, sid), status(h, sid)]).toEqual([before, [NOTE, NOTE, NOTE], "waiting"])
  // Another login that can't start it either: one try, then messages wait again.
  await refusedAgain(h, sid, () => relogin(h, fake))
  expect(await h.harness.prompt(sid, "fifth-text")).toBe("queued")
  expect(session(h, sid).run_ids.length).toBe(before.length + 1)
  await resave(h, fake)
  await h.harness.prompt(sid, "sixth-text")
  const all = ["second-text", "third-text", "fourth-text", "fifth-text", "sixth-text"]
  await waitFor(() => read(fake, all).every((n) => n === 1), { what: "the reply" })
  await rests(h, sid)
  expect([runs(h, sid)[0], session(h, sid).run_ids.length, errors(h, sid).length]).toEqual(["cancelled", before.length + 2, 4])
})

test.each([true, false])("after an office restart one start is tried, whatever the login is by then, and messages wait again if it is refused [the login changed while the office was stopped: %p]", async (back) => {
  const { fake, h, sid } = await refused()
  await h.harness.prompt(sid, "third-text")
  const before = session(h, sid).run_ids.length
  await h.reopen()
  if (back) {
    await resave(h, fake)
    await h.harness.restore()
  } else {
    await refusedAgain(h, sid, () => h.harness.restore())
    expect(await h.harness.prompt(sid, "fourth-text")).toBe("queued")
    expect(session(h, sid).run_ids.length).toBe(before + 1)
    await resave(h, fake)
  }
  const all = ["first-text", "second-text", "third-text", ...(back ? [] : ["fourth-text"])]
  await waitFor(() => read(fake, all).every((n) => n === 1), { what: "the reply" })
  await rests(h, sid)
  expect([session(h, sid).run_ids.length, fake.requests().length]).toEqual([before + (back ? 1 : 2), 2])
  expect((await states(h, sid)).map(([, state]) => state)).toEqual(all.map(() => "read"))
})

test.each([false, true])("after an Esc while the chat waits, nothing is answered until the next message [sent before the login is back: %p]", async (early) => {
  const { fake, h, sid } = await refused()
  await h.harness.prompt(sid, "third-text")
  await h.harness.interrupt(sid, { by: CEO })
  // It waits for no login any more: the next message tries again.
  await rests(h, sid)
  expect(session(h, sid).model_note).toBeNull()
  if (early) {
    await h.harness.prompt(sid, "go on")
    await paused(h, sid)
  }
  await resave(h, fake)
  if (!early) {
    await Bun.sleep(CHECK_MS + 300)
    await rests(h, sid)
    expect([fake.requests().length, texts(h, sid), session(h, sid).run_ids.length]).toEqual([1, ["first-reply"], 2])
    await h.harness.prompt(sid, "go on")
  }
  const all = ["first-text", "second-text", "third-text", "go on"]
  await waitFor(() => read(fake, all).every((n) => n === 1), { what: "the reply" })
  await rests(h, sid)
  expect((await states(h, sid)).map(([, state]) => state)).toEqual(["read", "read", "read", "read"])
  expect(errors(h, sid)).toEqual(early ? [NOTE, NOTE, NOTE] : [NOTE, NOTE])
})

test("an Esc between a start's refusal and its worker's exit gives the wait up too", async () => {
  const { fake, h, sid } = await refused()
  const spawn = h.registry.spawn.bind(h.registry)
  let exit: (() => void) | null = null
  h.registry.spawn = (job, dir, handlers, options) => {
    const { exited } = handlers
    handlers.exited = (worker, code) => void (exit = () => exited.call(handlers, worker, code))
    return spawn(job, dir, handlers, options)
  }
  await relogin(h, fake)
  await waitFor(() => exit !== null, { what: "the next start's refusal" })
  expect(status(h, sid)).toBe("busy")
  const esc = h.harness.interrupt(sid, { by: CEO })
  await Bun.sleep(100)
  h.registry.spawn = spawn
  exit!()
  await esc
  await rests(h, sid)
  expect(session(h, sid).model_note).toBeNull()
  await resave(h, fake)
  await Bun.sleep(CHECK_MS + 300)
  await rests(h, sid)
  expect([fake.requests().length, session(h, sid).run_ids.length, errors(h, sid)]).toEqual([1, 3, [NOTE]])
  await h.harness.prompt(sid, "go on")
  await waitFor(() => texts(h, sid).length === 2, { what: "the reply" })
  await rests(h, sid)
  expect(read(fake, ["first-text", "second-text", "go on"])).toEqual([1, 1, 1])
  expect(await states(h, sid)).toEqual([["first-text", "read"], ["second-text", "read"], ["go on", "read"]])
})

test.each([
  ["the login comes back, then a raise", ["login", "raise"]],
  ["a raise, then the login comes back", ["raise", "login"]],
  ["a raise, an office restart, then the login comes back", ["raise", "restart", "login"]],
])("over the cost cap, an Esc gives the wait for a login up too, and a raise sends what waits all the same [%s]", async (_, steps) => {
  const { fake, h, sid } = await refused()
  await h.harness.prompt(sid, "third-text")
  h.store.updateSession(sid, { cost: 10 })
  await h.harness.interrupt(sid, { by: CEO })
  await waitFor(() => !running(h.registry, sid), { what: "the Esc" })
  expect(session(h, sid).model_note).toBeNull()
  const go = {
    login: () => resave(h, fake),
    raise: () => h.harness.setCostCap(sid, 10_000, { by: CEO }),
    restart: () => reopened(h),
  }
  const last = steps.at(-1)
  for (const step of steps as (keyof typeof go)[]) {
    await go[step]()
    if (step === last) break
    // Over the cap nothing starts, and after the raise the chat says again what it waits for.
    if (steps.indexOf("raise") <= steps.indexOf(step)) await paused(h, sid)
    else await Bun.sleep(CHECK_MS + 300)
    expect([step, fake.requests().length, running(h.registry, sid)]).toEqual([step, 1, false])
  }
  await waitFor(() => texts(h, sid).length === 2, { what: "the reply" })
  await rests(h, sid)
  expect(read(fake, ["first-text", "second-text", "third-text"])).toEqual([1, 1, 1])
  expect((await states(h, sid)).every(([, state]) => state === "read")).toBe(true)
  expect([runs(h, sid)[0], session(h, sid).model_note]).toEqual(["cancelled", null])
  expect(readHeld(h.office.paths.sessionDir(sid))).toEqual(nothingHeld())
})

test("End while the chat waits ends it: what its runs never read shows as not sent, and the run before is cancelled", async () => {
  const { fake, h, sid } = await refused()
  await h.harness.prompt(sid, "third-text")
  await h.harness.end(sid)
  await waitFor(() => status(h, sid) === "ended", { what: "the end" })
  expect(session(h, sid).model_note).toBeNull()
  await waitFor(() => runs(h, sid)[0] === "cancelled", { what: "the run's cancel" })
  expect(await states(h, sid)).toEqual([["first-text", "read"], ["second-text", "read"], ["third-text", "not sent"]])
  expect([fake.requests().length, errors(h, sid)]).toEqual([1, [NOTE, NOTE]])
})

test("a cost cap reached while the chat waits holds its fresh run until a raise, which then waits for the login", async () => {
  const { fake, h, sid } = await refused()
  h.store.updateSession(sid, { cost: 6 })
  expect(await h.harness.prompt(sid, "third-text")).toBe("queued")
  const n = session(h, sid).run_ids.length
  await refusedAgain(h, sid, () => h.harness.setCostCap(sid, 10_000, { by: CEO }))
  expect(session(h, sid).run_ids.length).toBe(n + 1)
  await resave(h, fake)
  await waitFor(() => read(fake, ["second-text", "third-text"]).every((n) => n === 1), { what: "the reply" })
  await rests(h, sid)
  expect((await states(h, sid)).every(([, state]) => state === "read")).toBe(true)
})

test("a pick while the chat waits: its fresh run answers what waited on the pick, once", async () => {
  const { fake, h, sid } = await refused({ connections: { second: "stub-2" } })
  await h.harness.setModel(sid, "second", "stub-2")
  await paused(h, sid)
  await resave(h, fake)
  await waitFor(() => texts(h, sid).length === 2, { what: "the reply" })
  await rests(h, sid)
  const { model } = fake.requests().at(-1)!
  expect([model, fake.requests().length, read(fake, ["first-text", "second-text"])]).toEqual(["stub-2", 2, [1, 1]])
  expect(errors(h, sid)).toEqual([NOTE])
})

test("a question the run before asked is closed as its fresh run can't start, and takes no answer", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: FIXED })
  fake.script(ASK_QUESTION, { content: "second-reply" })
  const { id: sid } = await h.harness.startSession("minh", h.folder)
  await h.harness.prompt(sid, "first-text")
  const q = await card(h, sid, "ask_question")
  await waitFor(() => status(h, sid) === "waiting" && !running(h.registry, sid), { what: "the question" })
  await relogin(h, fake)
  cantResume(h)
  // Not as a message, which would answer the question.
  await h.harness.queue(sid, "second-text", { by: CEO })
  await paused(h, sid)
  expect([runs(h, sid), h.store.getQuestion(q.id)!.status]).toEqual([["open", null], "stale"])
  await reopened(h)
  await paused(h, sid)
  expect(await h.harness.answer(q.id, "A", "option").then(String, (error) => error.code)).toBe("not_open")
  await paused(h, sid)
  await resave(h, fake)
  await waitFor(() => texts(h, sid).length === 1, { what: "the reply" })
  await rests(h, sid)
  expect(h.store.getQuestion(q.id)!.status).toBe("stale")
  // Its first message stays with the question its reply asked, and comes again after that.
  expect([runs(h, sid)[0], read(fake, ["first-text", "second-text"])]).toEqual(["cancelled", [2, 1]])
})

/** An office whose person `minh` may run `make`, as a command that runs until it is stopped; `works` says whether it
 *  still does. */
async function building(fake: Fake, files: Record<string, string>) {
  const rules = stringify({ rules: [{ effect: "allow", kind: "command", pattern: "make *" }] })
  const o = await chatOffice(fake, { files: { ...files, "people/minh/rules.yaml": rules } })
  let works = false
  o.pipes.run = (_command, signal) =>
    new Promise((resolve) => {
      works = true
      signal.addEventListener("abort", () => ((works = false), resolve({ exit: null })), { once: true })
    })
  return { o, works: () => works }
}

const BUILD = { name: "terminal_run", arguments: { command: "make all", why: "builds", wait: 0 } }
const STOPS = "The chat continues on a fresh run, which stops @minh's background calls (shell 1 cmd 1)."

test.each([false, true])("a fresh run whose worker dies before the office hears that it started stops what the run before left open, said once [the office goes too: %p]", async (office) => {
  const fake = await fakeLlm()
  const { o, works } = await building(fake, OLDER_CHAT_FILES)
  fake.script({ tool_calls: [BUILD] }, { content: "Started." }, ASK_QUESTION, { api: "responses", content: "Back." })
  const sid = await newSession(o)
  const first = makeActor(o, sid, { keepMs: 0, checkMs: 20 })
  let actor = first
  await actor.start()
  await actor.prompt("build it")
  await waitFor(
    () => texts(o, sid).includes("Started.") && status(o, sid) === "idle" && !actor.hasWorker,
    { what: "the run at rest" },
  )
  await actor.prompt("ask me")
  const q = await card(o, sid, "ask_question")
  await waitFor(() => status(o, sid) === "waiting" && !actor.hasWorker, { what: "the question" })
  await relogin(o, fake)
  cantResume(o)
  const old = path.join(o.office.paths.runs, session(o, sid).run_ids[0]!, "log.jsonl")
  const killed = killUncancelled(o, old, false, () => office && first.close())
  void actor.queue("go on", { by: CEO }).catch(() => {})
  await waitFor(killed, { what: "the kill" })
  if (office) {
    await waitFor(() => o.registry.get(sid) === undefined, { what: "the worker to exit" })
    actor = makeActor(o, sid, { keepMs: 0, checkMs: 20 })
    await actor.restore()
  }
  await waitFor(
    () => texts(o, sid).includes("Back.") && status(o, sid) === "idle" && !actor.hasWorker,
    { what: "the reply" },
  )
  expect([works(), errors(o, sid), runs(o, sid)[0]]).toEqual([false, [STOPS], "cancelled"])
  expect(o.office.store.getQuestion(q.id)!.status).toBe("stale")
  expect(await actor.answer(q.id, "A", "option").then(String, (error) => error.code)).toBe("not_open")
})

test("a chat that fails as its fresh runs' workers die before they cancel the run before has that run cancelled", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: OLDER_CHAT_FILES })
  fake.script({ content: "first-reply" })
  const { id: sid } = await h.harness.startSession("minh", h.folder)
  await h.harness.prompt(sid, "first-text")
  await waitFor(() => texts(h, sid).length === 1, { what: "the first reply" })
  await rests(h, sid)
  await relogin(h, fake)
  const old = path.join(h.office.paths.runs, session(h, sid).run_ids[0]!, "log.jsonl")
  killUncancelled(h, old, false, () => {}, 2)
  void h.harness.prompt(sid, "second-text").catch(() => {})
  await waitFor(() => status(h, sid) === "failed", { what: "the failure" })
  expect(session(h, sid).run_ids).toHaveLength(3)
  await waitFor(() => runs(h, sid)[0] === "cancelled", { what: "the cancel" })
})

test("a replaced run whose cancel fails is cancelled at the next office start that can, and never goes on", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: OLDER_CHAT_FILES })
  fake.script({ content: "first-reply" }, { api: "responses", content: "second-reply" })
  const { id: sid } = await h.harness.startSession("minh", h.folder)
  await h.harness.prompt(sid, "first-text")
  await waitFor(() => texts(h, sid).length === 1 && status(h, sid) === "idle", { what: "the first reply" })
  await rests(h, sid)
  const [first] = session(h, sid).run_ids
  const log = path.join(h.office.paths.runs, first!, "log.jsonl")
  let size = 0
  await relogin(h, fake)
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = async (job, ...rest) => {
    if (job.kind === "chat") {
      size = fs.statSync(log).size
      fs.chmodSync(log, 0o444)
    }
    return spawn(job, ...rest)
  }
  await h.harness.prompt(sid, "second-text")
  await waitFor(() => texts(h, sid).length === 2, { what: "the second reply" })
  await rests(h, sid)
  const recorded = () => readHeld(h.office.paths.sessionDir(sid))
  expect([recorded(), fs.statSync(log).size]).toEqual([{ ...nothingHeld(), uncancelled: [first!] }, size])
  await reopened(h)
  expect([recorded().uncancelled, fs.statSync(log).size]).toEqual([[first!], size])
  fs.chmodSync(log, 0o644)
  await reopened(h)
  expect([recorded(), runs(h, sid)]).toEqual([nothingHeld(), ["cancelled", "open"]])
  expect([fake.requests().length, texts(h, sid)]).toEqual([2, ["first-reply", "second-reply"]])
})

test("a command in the background of the run before runs on while the chat waits; the fresh run that starts stops it, said once", async () => {
  const fake = await fakeLlm()
  const { o, works } = await building(fake, FIXED)
  fake.script({ tool_calls: [BUILD] }, { content: "Started." }, { content: "Back." }, { content: "Still." })
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { keepMs: 0, checkMs: 20 })
  await actor.start()
  await actor.prompt("build it")
  await waitFor(
    () => texts(o, sid).includes("Started.") && status(o, sid) === "idle" && !actor.hasWorker,
    { what: "the run at rest" },
  )
  await relogin(o, fake)
  await actor.prompt("go on")
  const waits = () => status(o, sid) === "waiting" && session(o, sid).model_note === NOTE && !actor.hasWorker
  await waitFor(waits, { what: "the pause" })
  expect([works(), errors(o, sid)]).toEqual([true, [NOTE]])
  await resave(o, fake)
  await waitFor(() => texts(o, sid).includes("Back.") && status(o, sid) === "idle", { what: "the reply" })
  await waitFor(() => !works(), { what: "the command to stop" })
  await actor.prompt("and now?")
  await waitFor(() => texts(o, sid).includes("Still.") && status(o, sid) === "idle", { what: "the next reply" })
  expect(errors(o, sid)).toEqual([NOTE, STOPS])
  expect([fake.requests().length, read(fake, ["won't report back", "go on"])]).toEqual([4, [1, 1]])
})

test.each([
  ["the office, before that has read any", false, true],
  ["the office, once that has read some", true, true],
  ["its worker, once that has read some", true, false],
])("the run a fresh run replaced is cancelled though a kill came first, of %s, and nothing is answered twice", async (_what, reads, office) => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: OLDER_CHAT_FILES })
  fake.script({ content: "first-reply" })
  const { actor: first, sid } = await startActor(h)
  await first.prompt("first-text")
  await waitFor(() => texts(h, sid).length === 1 && status(h, sid) === "idle" && !running(h.registry, sid), { what: "the first reply" })
  const old = path.join(h.office.paths.runs, session(h, sid).run_ids[0]!, "log.jsonl")
  fake.script({ api: "responses", content: "second-reply", hold: true }, { api: "responses", content: "second-reply" })
  await relogin(h, fake)
  const killed = killUncancelled(h, old, reads, () => office && first.close())
  await first.prompt("second-text").catch(() => {})
  await waitFor(killed, { what: "the kill" })
  expect(runs(h, sid).slice(0, 2)).toEqual(["open", "open"])
  if (office) {
    await waitFor(() => h.registry.get(sid) === undefined, { what: "the worker to exit" })
    await makeActor(h, sid).restore()
  }
  fake.release()
  await waitFor(() => texts(h, sid).length === 2 && status(h, sid) === "idle" && !running(h.registry, sid), { what: "the reply" })
  expect([runs(h, sid)[0], read(fake, ["first-text", "second-text"])]).toEqual(["cancelled", [1, 1]])
  expect([texts(h, sid), errors(h, sid)]).toEqual([["first-reply", "second-reply"], []])
})

test.each([
  ["its connection and provider", ["connection: office", "provider: vllm", "model: stub"], NOTE],
  ["its provider alone", ["provider: vllm", "model: stub"], providerNote(OFFICE, "vllm", { only: true })],
])("a chat whose reply failed as its login became another provider's waits for it, its flow writing %s", async (_what, lines, note) => {
  const files = { ...CHAT_FILES, "shared/flows/chat.yaml": writes(MODELLESS_CHAT_FLOW, "\n      reply:", lines) }
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files })
  fake.script({ content: "one" }, { error: 401, hold: true }, { content: "two" }, { content: "three" })
  const { id: sid } = await h.harness.startSession("minh", h.folder)
  await h.harness.prompt(sid, "first-text")
  await waitFor(() => texts(h, sid).length === 1 && status(h, sid) === "idle", { what: "the first reply" })
  await h.harness.prompt(sid, "second-text")
  await fake.waitForRequests(2)
  await relogin(h, fake)
  fake.release()
  // The failed reply keeps its message, and the fresh run that was to answer it can't start.
  await paused(h, sid, note)
  await h.harness.prompt(sid, "third-text")
  expect(errors(h, sid).slice(1)).toEqual([note, note])
  await resave(h, fake)
  const all = ["first-text", "second-text", "third-text"]
  await waitFor(() => read(fake, all).every((n) => n === 1) && texts(h, sid).length === 2, { what: "the reply" })
  await rests(h, sid)
  expect([fake.requests().length, (await states(h, sid)).map(([, state]) => state)]).toEqual([3, ["read", "read", "read"]])
  expect(session(h, sid).run_ids.map((id) => h.store.getRun(id)!.endReason)).not.toContain("worker stopped")
})

test.each([
  ["a login that is gone", CHAT_FILES, ["connection: second"], goneNote("second", null)],
  ["it and its provider", CHAT_FILES, ["connection: second", "provider: vllm"], providerNote("second", "vllm", { removed: true })],
  ["only a provider", CHAT_FILES, ["provider: vllm"], providerNote("env:", "vllm")],
  ["only a provider, and takes no pick", MODELLESS, ["provider: vllm"], providerNote(OFFICE, "vllm", { only: true })],
  ["a login it may not use", MODELLESS, ["connection: second"], null],
  ["a login it may not use and its provider", MODELLESS, ["connection: second", "provider: vllm"], null],
])("after a failed reply, a chat whose flow names %s waits for what can come back, else fails", async (_what, files, lines, note) => {
  const compact = "shared/flows/compact_history.yaml"
  const flows = { ...files, [compact]: writes(files[compact]!, "kind: agent", [...lines, "model: stub-2"]) }
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: flows, connections: { second: "stub-2" } })
  fake.script({ content: "first-reply" }, { error: 401, hold: true }, { content: "second-reply" })
  const { id: sid } = await h.harness.startSession("minh", h.folder, { connection: "second" })
  await h.harness.prompt(sid, "first-text")
  await waitFor(() => texts(h, sid).length === 1 && status(h, sid) === "idle", { what: "the first reply" })
  await h.harness.prompt(sid, "second-text")
  await fake.waitForRequests(2)
  await h.office.connections.store.remove("second")
  // The chat moves to the office's own.
  if (!lines.includes("connection: second")) await relogin(h, fake)
  fake.release()
  if (note === null) {
    await waitFor(() => status(h, sid) === "failed", { what: "the failure" })
    expect(errors(h, sid).at(-1)).toContain(
      "asks for the connection 'second'; a run may use only its own connection, 'office'). This chat runs on " +
        "'office', and the office has no 'second': add it and start a new chat on it, or take that agent's " +
        "`connection:` out of the flow and start a new chat.",
    )
    expect(session(h, sid).run_ids.length).toBe(2)
    return
  }
  await paused(h, sid, note)
  expect(await h.harness.prompt(sid, "third-text")).toBe("queued")
  await paused(h, sid, note)
  if (lines.includes("connection: second")) {
    await fake.provider({ store: h.office.connections.store.path, name: "second", model: "stub-2" })
  } else await resave(h, fake)
  await waitFor(() => texts(h, sid).length === 2, { what: "the reply" })
  await rests(h, sid)
  expect(read(fake, ["first-text", "second-text", "third-text"])).toEqual([1, 1, 1])
  expect([fake.requests().length, errors(h, sid).slice(1)]).toEqual([3, [note, note]])
})

/** A chat whose reply to `second-text` failed as its login became another provider's, and whose fresh run can't start:
 *  `third-text`, which came during that reply, waits unread in the failed run. */
async function unreadBefore() {
  const reply = ["connection: office", "provider: vllm", "model: stub"]
  const fake = await fakeLlm()
  const files = { ...CHAT_FILES, "shared/flows/chat.yaml": writes(MODELLESS_CHAT_FLOW, "\n      reply:", reply) }
  const h = await makeHarness(fake, { files })
  fake.script({ content: "first-reply" }, { error: 401, hold: true }, { content: "second-reply" })
  const { id: sid } = await h.harness.startSession("minh", h.folder)
  await h.harness.prompt(sid, "first-text")
  await waitFor(() => texts(h, sid).length === 1 && status(h, sid) === "idle", { what: "the first reply" })
  await h.harness.prompt(sid, "second-text")
  await fake.waitForRequests(2)
  expect(await h.harness.queue(sid, "third-text", { by: CEO })).toBe("queued")
  await relogin(h, fake)
  fake.release()
  await paused(h, sid)
  const start = [["first-text", "read"], ["second-text", "read"]] as [string, string][]
  expect(await states(h, sid)).toEqual([...start, ["third-text", "unread"]])
  return { fake, h, sid, start }
}

test.each(["", "over an office restart", "then End"])("a message unread in the run before can be taken back while the chat waits, and no fresh run is given it [%s]", async (then) => {
  const { fake, h, sid, start } = await unreadBefore()
  const { id } = (await h.harness.messages(sid)).at(-1)!
  await h.harness.withdraw(sid, id, { by: CEO })
  expect(await h.harness.withdraw(sid, id, { by: CEO }).then(String, (error) => error.code)).toBe("already_withdrawn")
  expect(await states(h, sid)).toEqual(start)
  if (then === "then End") {
    await h.harness.end(sid)
    await waitFor(() => status(h, sid) === "ended", { what: "the end" })
    expect(await states(h, sid)).toEqual(start)
    return
  }
  if (then !== "") await refusedAgain(h, sid, () => reopened(h))
  expect(await states(h, sid)).toEqual(start)
  expect(await h.harness.prompt(sid, "fourth-text")).toBe("queued")
  await resave(h, fake)
  await waitFor(() => texts(h, sid).length === 2, { what: "the reply" })
  await rests(h, sid)
  expect(read(fake, ["first-text", "second-text", "third-text", "fourth-text"])).toEqual([1, 1, 0, 1])
  expect(await states(h, sid)).toEqual([...start, ["fourth-text", "read"]])
})

test("messages sent while the chat waits are answered once though the office dies as their fresh run gets them", async () => {
  const fake = await fakeLlm()
  const o = await chatOffice(fake, { files: FIXED })
  fake.script({ content: "first-reply" }, { content: "second-reply" })
  const sid = await newSession(o)
  const first = makeActor(o, sid, { keepMs: 0, checkMs: 20 })
  await first.start()
  await first.prompt("first-text")
  await waitFor(
    () => texts(o, sid).length === 1 && status(o, sid) === "idle" && !first.hasWorker,
    { what: "the first reply" },
  )
  await relogin(o, fake)
  await first.prompt("second-text")
  await waitFor(
    () => status(o, sid) === "waiting" && session(o, sid).model_note === NOTE && !first.hasWorker,
    { what: "the pause" },
  )
  for (const text of ["third-text", "fourth-text"]) expect(await first.queue(text, { by: CEO })).toBe("queued")
  const old = path.join(o.office.paths.runs, session(o, sid).run_ids[0]!, "log.jsonl")
  const killed = killUncancelled(o, old, "fourth-text", () => first.close())
  await resave(o, fake)
  await waitFor(killed, { what: "the kill" })
  await waitFor(() => o.registry.get(sid) === undefined, { what: "the worker to exit" })
  const actor = makeActor(o, sid, { keepMs: 0, checkMs: 20 })
  await actor.restore()
  await waitFor(
    () => texts(o, sid).length === 2 && status(o, sid) === "idle" && !actor.hasWorker,
    { what: "the reply" },
  )
  expect(read(fake, ["first-text", "second-text", "third-text", "fourth-text"])).toEqual([1, 1, 1, 1])
  expect([runs(o, sid)[0], readHeld(o.office.paths.sessionDir(sid))]).toEqual(["cancelled", nothingHeld()])
})

test("after an Esc, a message unread in the run before is answered only with the next one", async () => {
  const { fake, h, sid, start } = await unreadBefore()
  await h.harness.interrupt(sid, { by: CEO })
  await rests(h, sid)
  await resave(h, fake)
  await Bun.sleep(CHECK_MS + 300)
  await rests(h, sid)
  expect([fake.requests().length, await states(h, sid)]).toEqual([2, [...start, ["third-text", "unread"]]])
  // Nor does a cap set while the chat isn't over one free anything.
  await h.harness.setCostCap(sid, 10_000, { by: CEO })
  await rests(h, sid)
  expect([fake.requests().length, await states(h, sid)]).toEqual([2, [...start, ["third-text", "unread"]]])
  await h.harness.prompt(sid, "go on")
  const all = ["first-text", "second-text", "third-text", "go on"]
  await waitFor(() => read(fake, all).every((n) => n === 1) && texts(h, sid).length === 2, { what: "the reply" })
  await rests(h, sid)
  expect((await states(h, sid)).every(([, state]) => state === "read")).toBe(true)
})

test("over the cost cap, a raise after an Esc sends a message unread in the run before too", async () => {
  const { fake, h, sid } = await unreadBefore()
  h.store.updateSession(sid, { cost: 10 })
  await h.harness.interrupt(sid, { by: CEO })
  await resave(h, fake)
  await Bun.sleep(CHECK_MS + 300)
  expect([fake.requests().length, running(h.registry, sid)]).toEqual([2, false])
  await h.harness.setCostCap(sid, 10_000, { by: CEO })
  await waitFor(() => texts(h, sid).length === 2, { what: "the reply" })
  await rests(h, sid)
  expect(read(fake, ["first-text", "second-text", "third-text"])).toEqual([1, 1, 1])
})

test("after an Esc, a shell its person closes in the run before starts no fresh run", async () => {
  const fake = await fakeLlm()
  const { o, works } = await building(fake, FIXED)
  fake.script({ tool_calls: [BUILD] }, { content: "Started." }, { content: "Back." })
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { keepMs: 0, checkMs: 20 })
  await actor.start()
  await actor.prompt("build it")
  await waitFor(
    () => texts(o, sid).includes("Started.") && status(o, sid) === "idle" && !actor.hasWorker,
    { what: "the run at rest" },
  )
  await relogin(o, fake)
  await actor.prompt("go on")
  await waitFor(
    () => status(o, sid) === "waiting" && session(o, sid).model_note === NOTE && !actor.hasWorker,
    { what: "the pause" },
  )
  await actor.interrupt({ by: CEO })
  await resave(o, fake)
  const [shell] = o.office.instruments.list(sid)
  await o.office.instruments.get(sid, shell!.id)!.close!("ngocbh")
  await waitFor(() => !works(), { what: "the command to stop" })
  await Bun.sleep(300)
  expect([fake.requests().length, session(o, sid).run_ids.length, status(o, sid)]).toEqual([2, 2, "idle"])
  await actor.prompt("and now?")
  await waitFor(() => texts(o, sid).includes("Back.") && status(o, sid) === "idle", { what: "the reply" })
  expect(read(fake, ["go on", "and now?"])).toEqual([1, 1])
})

test("a chat whose run before lost its log waits too when its fresh run can't start, over an office restart as well", async () => {
  const { fake, h, sid } = await refused()
  // As if the log had gone before that start: the fresh run has no history to take over.
  fs.rmSync(path.join(h.office.paths.runs, session(h, sid).run_ids[0]!, "log.jsonl"))
  expect(await h.harness.prompt(sid, "third-text")).toBe("queued")
  await refusedAgain(h, sid, () => relogin(h, fake))
  await refusedAgain(h, sid, () => reopened(h))
  await resave(h, fake)
  await waitFor(() => read(fake, ["third-text"])[0] === 1, { what: "the reply" })
  await rests(h, sid)
  // Said once: the message it was to answer went with that log.
  const lost = errors(h, sid).filter((error) => error.startsWith("The model can't see this chat's earlier messages"))
  expect([lost.length, readHeld(h.office.paths.sessionDir(sid))]).toEqual([1, nothingHeld()])
})

test("a chat whose first run can't start fails, as it has nothing to wait with", async () => {
  const fake = await fakeLlm()
  const h = await makeHarness(fake, { files: FIXED })
  await relogin(h, fake)
  const { id: sid } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, sid) === "failed", { what: "the failure" })
  expect(session(h, sid).run_ids.map((id) => h.store.getRun(id)!.endReason)).toEqual([COULDNT_START])
})

test("a chat that can't start for a login its flow names, which it may not use, says which one to start a new chat on", async () => {
  const compact = "shared/flows/compact_history.yaml"
  const second = writes(MODELLESS[compact]!, "kind: agent", ["connection: second", "model: stub-2"])
  const files = { ...MODELLESS, [compact]: second }
  const h = await makeHarness(await fakeLlm(), { files, connections: { second: "stub-2" } })
  const { id: sid } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, sid) === "failed", { what: "the failure" })
  expect(errors(h, sid).at(-1)).toContain(
    "This chat runs on 'office': start a new chat on 'second', or take that agent's `connection:` out of the flow " +
      "and start a new chat.",
  )
})
