/** What an office start resumes after the office went down: a chat's reply once more, an SOP or ask thread's step twice
 *  more, then nothing by itself; an ordinary restart counts for nothing. */
import fs from "node:fs"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { CRASHED_NOTE, unanswered } from "../../../src/features/chat/session_actor.ts"
import { nothingHeld, readHeld, writeHeld } from "../../../src/features/chat/moves.ts"
import { writePrivate } from "../../../src/util/private_files.ts"
import { person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { waitFor } from "../../helpers.ts"
import {
  errors, fakeLlm, type HarnessOffice, LAN, makeHarness, neverStarted, noWorkersLeft, runLog, running, status, texts,
} from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

type Fake = Awaited<ReturnType<typeof fakeLlm>>

/** An SOP whose first agent drafts, and whose second checks the draft. */
const TWO_STEPS = `id: two
name: two
input:
  task: !str
nodes:
  draft:
    kind: agent
    input: {task: "\${input.task}"}
    output: !str
    prompt: "\${task}"
  check:
    kind: agent
    input: {draft: "\${draft.output}"}
    output: !str
    prompt: "Check \${draft}"
output: \${check.output}
`

/** An office whose minh has the SOP `two`, and kai, who answers minh's questions. */
const office = (fake: Fake) =>
  makeHarness(fake, {
    files: {
      ...LAN,
      "people/kai/person.yaml": person("minh", { handle: "kai", name: "Kai" }),
      "people/minh/person.yaml": person("minh", {
        manager: "kai",
        sops: [{ flow: "two.yaml" }],
      }),
      "people/minh/two.yaml": TWO_STEPS,
    },
    questions: true,
  })

/** The office goes down and starts again. */
async function crash(h: HarnessOffice): Promise<void> {
  await h.reopen()
  await h.harness.restore({ crashed: true })
}
/** The office stops in order and starts again. */
async function restart(h: HarnessOffice): Promise<void> {
  await h.reopen()
  await h.harness.restore()
}

/** Waits for session `id` to rest idle. */
const rests = (h: HarnessOffice, id: string) =>
  waitFor(() => status(h, id) === "idle" && !running(h.registry, id), { what: "the chat at rest" })
const until = (h: HarnessOffice, id: string, want: string) =>
  waitFor(() => status(h, id) === want, { what: `${id} to be ${want}` })
/** A chat of minh's in `h`, at its first turn. */
async function chatIn(h: HarnessOffice): Promise<string> {
  const { id } = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await rests(h, id)
  return id
}
const note = (h: HarnessOffice, id: string) => h.store.getSession(id)!.model_note
const runs = (h: HarnessOffice, id: string) => h.store.getSession(id)!.run_ids.length
/** How often the model's last request holds each of `said`. */
const read = (fake: Fake, said: string[]) => {
  const asked = JSON.stringify(fake.requests().at(-1)!.messages)
  return said.map((text) => asked.split(text).length - 1)
}
const LOST = { content: "lost", hold: true }
const STEP = { content: "Looking.", tool_calls: [{ name: "toolbox_stub", arguments: {} }] }

test("a chat's reply is tried once more after a crash, then rests and says so; a message goes on from its steps, its tries counted anew", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const id = await chatIn(h)
  fake.script(STEP, LOST, LOST)
  await h.harness.prompt(id, "rome", { by: CEO })
  await fake.waitForRequests(2)
  await crash(h)
  await fake.waitForRequests(3)
  // An ordinary restart leaves the count as it is.
  fake.script(LOST)
  await restart(h)
  await fake.waitForRequests(4)
  expect([note(h, id), errors(h, id)]).toEqual([null, []])
  await crash(h)
  await rests(h, id)
  expect([note(h, id), errors(h, id)]).toEqual([CRASHED_NOTE, [CRASHED_NOTE]])
  // It rests over any start, and says so once.
  await restart(h)
  await crash(h)
  await rests(h, id)
  expect([fake.requests().length, runs(h, id), errors(h, id).length]).toEqual([4, 1, 1])
  fake.script(LOST, LOST)
  await h.harness.prompt(id, "go on", { by: CEO })
  await fake.waitForRequests(5)
  expect(read(fake, ["rome", "Looking.", "[this turn was cut off here]", "go on"])).toEqual([1, 1, 1, 1])
  expect([note(h, id), runs(h, id)]).toEqual([null, 2])
  await crash(h)
  await fake.waitForRequests(6)
  fake.release()
  await waitFor(() => texts(h, id).includes("lost"), { what: "the reply" })
  await rests(h, id)
  expect(readHeld(h.office.paths.sessionDir(id))).toEqual(nothingHeld())
})

test("the same unread message at rest gets one retry after a crash, then waits for its person", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const id = await chatIn(h)
  fake.script({ content: "first" }, LOST, LOST, LOST)
  await h.harness.prompt(id, "begin", { by: CEO })
  await fake.waitForRequests(1)
  await rests(h, id)
  await h.harness.prompt(id, "new task", { by: CEO })
  await fake.waitForRequests(2)
  await h.reopen()
  // Cut the log where the message has arrived but its turn hasn't taken it.
  const log = runLog(h, id)
  const lines = fs.readFileSync(log, "utf8").split("\n")
  const sent = lines.findLastIndex((line) => line.includes('"__start__.') && line.includes('"new task"'))
  expect(sent).toBeGreaterThan(0)
  const waiting = lines.slice(0, sent + 1).join("\n") + "\n"
  for (const [crashed, requests] of [[true, 3], [false, 4]] as const) {
    fs.writeFileSync(log, waiting)
    await h.harness.restore({ crashed })
    await fake.waitForRequests(requests)
    await h.reopen()
  }
  fs.writeFileSync(log, waiting)
  await h.harness.restore({ crashed: true })
  expect(note(h, id)).toBe(CRASHED_NOTE)
  await rests(h, id)
  await restart(h)
  await rests(h, id)
  expect(fake.requests()).toHaveLength(4)
  fake.script({ content: "done" })
  await h.harness.prompt(id, "continue", { by: CEO })
  await fake.waitForRequests(5)
  await rests(h, id)
  expect(read(fake, ["new task", "continue"])).toEqual([1, 1])
  expect(note(h, id)).toBeNull()
})

test("a chat's reply that finished a call since the crash before counts from none, in the same step", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const id = await chatIn(h)
  fake.script(STEP, LOST)
  await h.harness.prompt(id, "rome", { by: CEO })
  await fake.waitForRequests(2)
  for (const n of [4, 6]) {
    fake.script(STEP, LOST)
    await crash(h)
    await fake.waitForRequests(n)
  }
  expect(note(h, id)).toBeNull()
})

test("a raise for a chat that rests after crashes outlasts the office going down before it started anything", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const id = await chatIn(h)
  fake.script(LOST, LOST)
  await h.harness.prompt(id, "rome", { by: CEO })
  await fake.waitForRequests(1)
  await crash(h)
  await fake.waitForRequests(2)
  await crash(h)
  await rests(h, id)
  // Over the company's $5 cap, the message waits for a raise.
  h.store.updateSession(id, { cost: 6 })
  expect(await h.harness.prompt(id, "go on", { by: CEO })).toBe("queued")
  // The office goes down right after it recorded the raise.
  await h.reopen()
  const folder = h.office.paths.sessionDir(id)
  writeHeld(folder, { ...readHeld(folder), raised: true })
  h.store.updateSession(id, { cost_cap_usd: 10_000 })
  fake.script({ content: "Here." })
  await h.harness.restore({ crashed: true })
  await waitFor(() => texts(h, id).includes("Here."), { what: "the reply" })
  expect(read(fake, ["rome", "go on"])).toEqual([1, 1])
})

test("Esc or End in a chat that rests after crashes starts no reply", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const [esc, end] = [await chatIn(h), await chatIn(h)]
  fake.script(LOST, LOST, LOST, LOST)
  for (const id of [esc, end]) await h.harness.prompt(id, "rome", { by: CEO })
  await fake.waitForRequests(2)
  await crash(h)
  await fake.waitForRequests(4)
  await crash(h)
  await h.harness.interrupt(esc, { by: CEO })
  await h.harness.end(end, { by: CEO })
  await until(h, end, "ended")
  await rests(h, esc)
  expect(fake.requests()).toHaveLength(4)
  expect(note(h, end)).toBeNull()
  fake.script({ content: "Here." })
  await h.harness.prompt(esc, "oslo", { by: CEO })
  await waitFor(() => texts(h, esc).includes("Here."), { what: "the reply" })
})

test("three crashes before an admitted SOP starts fail the thread even as the run id changes", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  fake.script(LOST, LOST, LOST, LOST)
  const { id } = await h.harness.startSop("two", { task: "Plan it." }, { by: CEO, handle: "minh", cwd: h.folder })
  // Each retry gets a new run. An orderly restart in between doesn't count.
  for (const [n, crashed] of [true, false, true, true].entries()) {
    await fake.waitForRequests(n + 1)
    await h.reopen()
    const run = h.store.getSession(id)!.run_ids.at(-1)!
    if (n === 2) {
      // The log ends inside its run start.
      const log = runLog(h, id)
      fs.writeFileSync(log, fs.readFileSync(log, "utf8").split("\n")[0]! + "\n")
    } else neverStarted(h.office, run)
    await h.harness.restore({ crashed })
  }
  expect(status(h, id)).toBe("failed")
  expect(h.store.getSession(id)!.result).toBe("Failed: the office went down three times while starting this thread.")
  expect(runs(h, id)).toBe(4)
})

test("an SOP thread's step is tried twice more, then fails its thread, named; a step that ended starts the count over", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const id = await chatIn(h)
  fake.script(LOST)
  const thread = await h.harness.startSop("two", { task: "Plan it." }, { by: CEO, handle: "minh", cwd: h.folder })
  await fake.waitForRequests(1)
  for (let n = 2; n <= 3; n++) {
    fake.script(LOST)
    await crash(h)
    await fake.waitForRequests(n)
  }
  // The first step ends, and the second is cut off as often.
  fake.script(LOST)
  fake.release()
  await fake.waitForRequests(4)
  for (let n = 5; n <= 6; n++) {
    fake.script(LOST)
    await crash(h)
    await fake.waitForRequests(n)
  }
  await crash(h)
  await until(h, thread.id, "failed")
  const why = "Failed: the office went down three times at the same step (check)."
  expect(h.store.getSession(thread.id)!.result).toBe(why)
  expect([fake.requests().length, status(h, id)]).toEqual([6, "idle"])
})

test("a crash that cut a chat's reply off doesn't count for an SOP thread's step: the chat rests first", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const id = await chatIn(h)
  fake.script(LOST, LOST)
  await h.harness.prompt(id, "rome", { by: CEO })
  const thread = await h.harness.startSop("two", { task: "Plan it." }, { by: CEO, handle: "minh", cwd: h.folder })
  await fake.waitForRequests(2)
  // Twice with both, then with the thread alone, which the third of those fails.
  for (const n of [4, 5, 6, 7]) {
    fake.script(LOST, LOST)
    await crash(h)
    await fake.waitForRequests(n)
  }
  expect(note(h, id)).toBe(CRASHED_NOTE)
  await crash(h)
  await until(h, thread.id, "failed")
  expect(fake.requests()).toHaveLength(7)
})

test("a thread that nothing runs, as its connection is gone, isn't failed by any crash", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  fake.script(LOST, LOST)
  const thread = await h.harness.startSop("two", { task: "Plan it." }, { by: CEO, handle: "minh", cwd: h.folder })
  await fake.waitForRequests(1)
  const { store } = h.office.connections
  const saved = fs.readFileSync(store.path)
  await h.reopen()
  await store.remove("office")
  for (let n = 0; n < 4; n++) await crash(h)
  expect(status(h, thread.id)).toBe("waiting")
  await writePrivate(store.path, saved)
  await h.harness.connectionsChanged()
  await fake.waitForRequests(2)
})

test("an ask thread that the office goes down with three times hands its question to the chat's person, saying so", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const id = await chatIn(h)
  const ask = { name: "company_ask_question", arguments: { question: "Which db?", to: "@kai" } }
  fake.script({ match: "ask kai", tool_calls: [ask] }, { match: "asks you this", ...LOST })
  await h.harness.prompt(id, "ask kai", { by: CEO })
  for (let n = 3; n <= 4; n++) {
    await fake.waitForRequests(n - 1)
    fake.script(LOST)
    await crash(h)
  }
  await fake.waitForRequests(4)
  const q = h.store.listQuestions({ sessionId: id })[0]!
  await crash(h)
  await waitFor(() => h.store.getQuestion(q.id)!.addressee === CEO, { what: "the question back" })
  expect(h.store.getQuestion(q.id)!.fallback_note).toStartWith(
    unanswered("kai", "Failed: the office went down three times at the same step ("),
  )
  expect(fake.requests()).toHaveLength(4)
})

/** Has the office of `h` go down as the next fresh run's worker starts: before that run's log is there, or with
 *  `logged`, once it is, before the run has read anything. */
function downAtFreshRun(h: HarnessOffice, logged: boolean): Promise<void> {
  const down = Promise.withResolvers<void>()
  const spawn = h.registry.spawn.bind(h.registry)
  h.registry.spawn = async (job, ...rest) => {
    const worker = await spawn(job, ...rest)
    const look = () => {
      if (logged && !(fs.existsSync(job.log) && fs.readFileSync(job.log, "utf8").includes('"node_started"'))) {
        return void setImmediate(look)
      }
      void h.harness.closeAll()
      process.kill(-worker.pgid, "SIGKILL")
      down.resolve()
    }
    if (job.kind === "chat") look()
    return worker
  }
  return down.promise
}

test.each([false, true])("a fresh run that the office goes down with before it read anything is tried once more, its log there: %p", async (logged) => {
  const fake = await fakeLlm()
  fake.script({ error: 500 })
  const h = await office(fake)
  const id = await chatIn(h)
  let down = downAtFreshRun(h, logged)
  await h.harness.prompt(id, "rome", { by: CEO })
  await down
  await h.reopen()
  down = downAtFreshRun(h, logged)
  await h.harness.restore({ crashed: true })
  await down
  const made = runs(h, id)
  for (let n = 0; n < 2; n++) {
    await crash(h)
    await rests(h, id)
    expect([runs(h, id), note(h, id)]).toEqual([made, CRASHED_NOTE])
  }
  fake.script({ content: "Here." })
  await h.harness.prompt(id, "go on", { by: CEO })
  await waitFor(() => texts(h, id).includes("Here."), { what: "the reply" })
  expect([fake.requests().length, read(fake, ["rome", "go on"]), note(h, id)]).toEqual([2, [1, 1], null])
})
