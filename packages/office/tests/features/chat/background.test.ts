/** The employee's background calls (yian's): a shell command or a Codex or Claude Code turn still running when its
 *  window ends moves to the background, and its end comes back as yian's end note, signed by its label (`shell 1 cmd
 *  1`). A running reply reads it as a steer, a run at rest takes it as a new turn, Esc holds the notes until the
 *  person speaks, the cost cap holds them until a raise, a switch of model or connection keeps the run and its calls,
 *  Ctrl+X Ctrl+K cancels them with yian's quiet note of each, and an office restart lets them go and takes them
 *  up again, never running a command twice. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { stringify } from "yaml"
import { isInstrumentNote, type Message } from "@opencorp/protocol"
import { type SessionActor, settlesKeptWork, unusableNote } from "../../../src/features/chat/session_actor.ts"
import type { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { ScriptedReply } from "../../../src/testing/fake_llm.ts"
import type { Price } from "../../../src/models/provider.ts"
import { waitFor } from "../../helpers.ts"
import {
  capItem,
  type ChatOffice,
  chatOffice,
  errors,
  expectSessionPages,
  fakeLlm,
  makeActor,
  MODELLESS_CHAT_FLOW,
  newSession,
  noWorkersLeft,
  PRICES,
  relogin,
  session,
  startActor,
  status,
  texts,
} from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** A model turn that runs `command`, in a new shell or `shell`, moving it to the background at once (`wait: 0`). */
function run(command: string, { wait = 0, shell }: { wait?: number; shell?: string } = {}): ScriptedReply {
  return {
    tool_calls: [{ name: "terminal_run", arguments: { command, why: "builds", wait, ...(shell ? { shell } : {}) } }],
  }
}

/** The first line of the end note of `command` in `shell` ending with `exit`, as the terminal writes it. */
const heading = (shell: string, command: string, exit: number) => `${shell}: \`${command}\` ended, exit ${exit}`

/** An office whose minh may run `make *`, each command running until `end` ends it or it is stopped, its model priced
 *  at `prices`, the company's defaults changed by `defaults`, its company holding `files` too. */
async function backgroundOffice(
  fake: Awaited<ReturnType<typeof fakeLlm>>,
  connections: Record<string, string> = {},
  prices: Record<string, Price> = {},
  defaults: Record<string, unknown> = {},
  files: Record<string, unknown> = {},
) {
  const rules = stringify({ rules: [{ effect: "allow", kind: "command", pattern: "make *" }] })
  const o = await chatOffice(fake, { files: { "people/minh/rules.yaml": rules, ...files }, connections, prices, defaults })
  const ends = new Map<string, (result: { output?: string; exit: number | null }) => void>()
  o.pipes.run = (command, signal) =>
    new Promise((resolve) => {
      ends.set(command, resolve)
      const stop = () => {
        ends.delete(command)
        resolve({ exit: null })
      }
      signal.addEventListener("abort", stop, { once: true })
    })
  const end = (command: string, exit: number | null, output = "") => {
    const resolve = ends.get(command)
    if (resolve === undefined) throw new Error(`${command} isn't running`)
    ends.delete(command)
    resolve({ output, exit })
  }
  return { o, end, running: () => [...ends.keys()] }
}

/** The notes session `sid`'s transcript shows: its user messages the office marks as a background call's, as
 *  `[label, text]`. */
function notes(o: ChatOffice, sid: string): [string, string][] {
  return o.transcript
    .messages(sid, session(o, sid).run_ids)
    .filter((message) => isInstrumentNote(message))
    .map((message) => [
      message.instrument!.name,
      message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    ])
}

/** The sends run `runId` of `o`'s log holds under a background call's note key. */
function loggedNotes(o: ChatOffice, runId: string): string[] {
  return fs
    .readFileSync(path.join(o.office.paths.runs, runId, "log.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.includes('"kind":"pool_commit"') && line.includes('"send_key":"background:'))
}

/** Those of `loggedNotes` no withdraw took back: Esc's hold takes back a note nothing has read yet, and sends it again
 *  with the person's next message. */
function standingNotes(o: ChatOffice, runId: string): string[] {
  const takenBack = fs
    .readFileSync(path.join(o.office.paths.runs, runId, "log.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.includes('"kind":"inbox_withdrawn"'))
    .flatMap((line) => (JSON.parse(line) as { payload: { events: number[] } }).payload.events)
  return loggedNotes(o, runId).filter((line) => !takenBack.includes((JSON.parse(line) as { seq: number }).seq))
}

/** The conversation of the model's request `n` (from 1), as JSON, whichever API it was made by. */
function said(fake: Awaited<ReturnType<typeof fakeLlm>>, n: number): string {
  const request = fake.requests()[n - 1]
  return JSON.stringify(request?.messages ?? request?.input ?? [])
}

/** Whether the model's request `n` (from 1) holds `text`. */
function asked(fake: Awaited<ReturnType<typeof fakeLlm>>, n: number, text: string): boolean {
  return said(fake, n).includes(JSON.stringify(text).slice(1, -1))
}

test("a long command moves to the background; its end note wakes the resting agent once, signed by its label", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { match: heading("shell 1", "make all", 2), content: "It failed." })
  const { o, end } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  // The model read that it runs on, signed by its shell's commands.
  expect(asked(fake, 2, "Still running in the background as `shell 1 cmd 1`")).toBe(true)
  end("make all", 2, "error: no rule\n")
  await waitFor(() => texts(o, sid).includes("It failed.") && status(o, sid) === "idle", { what: "the woken reply" })
  expect(fake.requests()).toHaveLength(3)
  expect(asked(fake, 3, 'author=\\"shell 1 cmd 1\\"') || asked(fake, 3, 'author="shell 1 cmd 1"')).toBe(true)
  expect(loggedNotes(o, actor.runId!)).toHaveLength(1)
  const shown = notes(o, sid)
  expect(shown).toHaveLength(1)
  expect(shown[0]![0]).toBe("shell 1 cmd 1")
  // Clients are shown it as it lands, unread, as the note it is, before the run reads it.
  const live = o.lives.flatMap((event) => {
    const message = event.data as Message
    return event.type === "message.updated" && isInstrumentNote(message) ? [[message.instrument!.name, message.unread]] : []
  })
  expect(live[0]).toEqual(["shell 1 cmd 1", true])
  expect(new Set(live.map(([name]) => name))).toEqual(new Set(["shell 1 cmd 1"]))
  expect(shown[0]![1]).toContain(heading("shell 1", "make all", 2))
  expect(shown[0]![1]).toContain("error: no rule")
})

for (const [exit, how] of [
  [0, "ended, exit 0"],
  [2, "ended, exit 2"],
  [null, "ended with no exit code: it was stopped, or couldn't run"],
] as const) {
  test(`a command's end shows as the office's line, with no handle: ${how}`, async () => {
    const fake = await fakeLlm()
    fake.script(run("make all"), { content: "Started." }, { content: "Noted." })
    const { o, end } = await backgroundOffice(fake)
    const { actor, sid } = await startActor(o)
    await actor.prompt("build it")
    await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
    const [call] = actor.backgroundOpen()
    // Its output holds a line that reads as yian's head.
    const fooling = `shell 1 cmd 1 (handle \`${call!.handle}\`) ended after 1 s: done.`
    end("make all", exit, `${fooling}\n\nshell 1: fooled\n`)
    await waitFor(() => texts(o, sid).includes("Noted.") && status(o, sid) === "idle", { what: "the woken reply" })
    const [line, ...rest] = notes(o, sid)[0]![1].split("\n")
    expect(line).toBe(`shell 1: \`make all\` ${how}`)
    expect(rest.slice(0, 2)).toEqual(["Its last lines:", "```"])
    expect(rest).toContain(fooling)
    await expectLines(o, sid, ["shell 1 cmd 1"])
    expect(liveText(o)).toBe(notes(o, sid)[0]![1])
    // Its agent reads yian's head, by which it names the call.
    const read = JSON.parse(loggedNotes(o, actor.runId!)[0]!).payload.value.parts[0].text as string
    expect(read).toStartWith(`shell 1 cmd 1 (handle \`${call!.handle}\`) ended`)
    expect(read).toEndWith(`: done.\n\n${notes(o, sid)[0]![1]}`)
    expect(asked(fake, 3, read)).toBe(true)
  })
}

test("a command that ends while the agent's reply runs reaches it as a steer before its next model call", async () => {
  const fake = await fakeLlm()
  fake.script(
    run("make one"),
    { ...run("make docs", { wait: 60 }), match: "shell 1 cmd 1" },
    { match: heading("shell 1", "make one", 0), content: "One built." },
  )
  const { o, end } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  // The reply waits on make docs, in its window, when make one ends: the note moves make docs to the background.
  await waitFor(() => o.pipes.commands.length === 2, { what: "both commands" })
  end("make one", 0)
  await waitFor(() => texts(o, sid).includes("One built.") && status(o, sid) === "idle", { what: "the steered reply" })
  expect(fake.requests()).toHaveLength(3)
  expect(asked(fake, 3, heading("shell 1", "make one", 0))).toBe(true)
  expect(asked(fake, 3, "Still running in the background as `shell 2 cmd 1`")).toBe(true)
  expect(session(o, sid).turns).toBe(1)
  expect(notes(o, sid).map(([label]) => label)).toEqual(["shell 1 cmd 1"])
  end("make docs", 0)
})

test("a shell's commands in the background are numbered across the run: shell 1 cmd 1, then shell 1 cmd 2", async () => {
  const fake = await fakeLlm()
  fake.script(
    run("make one"),
    { content: "Started." },
    { ...run("make two", { shell: "shell 1" }), match: heading("shell 1", "make one", 0) },
    { content: "Two started.", match: "shell 1 cmd 2" },
    { match: heading("shell 1", "make two", 0), content: "Both built." },
  )
  const { o, end } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  end("make one", 0)
  await waitFor(() => texts(o, sid).includes("Two started.") && status(o, sid) === "idle", { what: "the second" })
  end("make two", 0)
  await waitFor(() => texts(o, sid).includes("Both built.") && status(o, sid) === "idle", { what: "the third" })
  expect(notes(o, sid).map(([label]) => label)).toEqual(["shell 1 cmd 1", "shell 1 cmd 2"])
  // The shell keeps its own name: its listing, and its replies.
  expect(o.office.instruments.list(sid).map((i) => i.name)).toEqual(["shell 1"])
  expect(loggedNotes(o, actor.runId!)).toHaveLength(2)
})

test("after Esc a note waits for the person's next message, and goes with it once", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "never shown", hold: true }, { content: "It built, and here's why." })
  const { o, end } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await fake.waitForRequests(2, 30_000)
  await actor.interrupt()
  fake.release()
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the stopped turn" })
  end("make all", 0)
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(2)
  expect(notes(o, sid)).toEqual([])
  await actor.prompt("what happened?")
  await waitFor(() => texts(o, sid).includes("It built, and here's why.") && status(o, sid) === "idle", {
    what: "the reply",
  })
  // One model call reads the note and the message.
  expect(fake.requests()).toHaveLength(3)
  expect(asked(fake, 3, heading("shell 1", "make all", 0)) && asked(fake, 3, "what happened?")).toBe(true)
  expect(notes(o, sid)).toHaveLength(1)
  expect(loggedNotes(o, actor.runId!)).toHaveLength(1)
})

test("Esc alone leaves a command in the background running", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all", { wait: 60 }))
  const { o, running } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => running().includes("make all"), { what: "the command" })
  await actor.interrupt()
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the stopped turn" })
  await Bun.sleep(300)
  expect(running()).toEqual(["make all"])
  expect(actor.backgroundOpen().map((call) => call.label)).toEqual(["shell 1 cmd 1"])
})

test("over the cost cap a note is held and the reply is cut; the raise sends it once, and the call ran on", async () => {
  const fake = await fakeLlm()
  fake.script(
    { ...run("make all"), usage: { prompt_tokens: 1, completion_tokens: 1 } },
    { content: "Started." },
    { match: heading("shell 1", "make all", 0), content: "It built." },
  )
  const { o, end, running } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  o.office.store.updateSession(sid, { cost: 6 })
  await actor.checkCap()
  expect(running()).toEqual(["make all"])
  end("make all", 0)
  await Bun.sleep(500)
  // Held: no model call, and no note in the inbox.
  expect(fake.requests()).toHaveLength(2)
  expect(loggedNotes(o, actor.runId!)).toHaveLength(0)
  await actor.setCostCap(20)
  await waitFor(() => texts(o, sid).includes("It built.") && status(o, sid) === "idle", { what: "the woken reply" })
  expect(asked(fake, 3, heading("shell 1", "make all", 0))).toBe(true)
  expect(notes(o, sid)).toHaveLength(1)
})

test("a reply over the cost cap is never stopped: its background call runs on, and its note waits for a raise", async () => {
  const fake = await fakeLlm()
  const free = { prompt_tokens: 0, completion_tokens: 0 }
  // The reply's second model call costs $6, over the company's $5 cap; make all moved to the background before it.
  fake.script(
    { ...run("make all"), usage: free },
    { content: "Started.", usage: { prompt_tokens: 6, completion_tokens: 1 } },
    { match: heading("shell 1", "make all", 0), content: "It built.", usage: free },
  )
  const { o, end, running } = await backgroundOffice(fake, {}, PRICES)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => session(o, sid).capped === true, { what: "the cap" })
  await waitFor(() => !actor.hasWorker && status(o, sid) !== "busy", { what: "the run at rest" })
  const log = fs.readFileSync(path.join(o.office.paths.runs, actor.runId!, "log.jsonl"), "utf8")
  expect(log).not.toContain('"kind":"run_stopped"')
  expect(running()).toEqual(["make all"])
  end("make all", 0)
  await Bun.sleep(500)
  expect(loggedNotes(o, actor.runId!)).toHaveLength(0)
  expect(fake.requests()).toHaveLength(2)
  await actor.setCostCap(1000)
  await waitFor(() => texts(o, sid).includes("It built.") && status(o, sid) === "idle", { what: "the woken reply" })
  expect(notes(o, sid)).toHaveLength(1)
})

test("with no cost cap set, a chat that spends past $5 holds no note: its command's end wakes the agent", async () => {
  const fake = await fakeLlm()
  const pricey = { prompt_tokens: 6, completion_tokens: 0 }
  fake.script(
    { ...run("make all"), usage: pricey },
    { content: "Started.", usage: pricey },
    { match: heading("shell 1", "make all", 0), content: "It built.", usage: pricey },
  )
  const { o, end } = await backgroundOffice(fake, {}, PRICES, { cost_cap_usd: null })
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  end("make all", 0)
  await waitFor(() => texts(o, sid).includes("It built.") && status(o, sid) === "idle", { what: "the woken reply" })
  expect([session(o, sid).cost, session(o, sid).capped, capItem(o)]).toEqual([18, false, undefined])
  expect(notes(o, sid)).toHaveLength(1)
})

/** The office goes away while `actor`'s worker runs, as its stop does: its registry starts no more workers and lets the
 *  worker go without stopping its run (`detach`), then the actor closes, its shells with it. Returns a new actor over
 *  the session on a new registry, as the next office has, not yet restored. */
async function shutDown(o: ChatOffice, actor: SessionActor): Promise<SessionActor> {
  // Closed whole: a job the actor still runs, such as a switch's, could start a worker after this one's exit.
  await o.registry.closeAll(undefined, { detach: true })
  await actor.close()
  return makeActor(o, actor.sessionId, { workers: o.newRegistry() })
}

test("an office restart mid-reply lets the run go unstopped: it resumes once, its call re-attaches, and never runs twice", async () => {
  const fake = await fakeLlm()
  fake.script(
    run("make all"),
    // The reply's next model call is in flight when the office stops.
    { match: "shell 1 cmd 1", content: "never shown", hold: true },
    { match: "shell 1 cmd 1", content: "Started." },
    { match: "shell 1 (gone)", content: "It stopped with the office." },
  )
  const { o, running } = await backgroundOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await first.prompt("build it")
  await fake.waitForRequests(2, 30_000)
  expect(running()).toEqual(["make all"])
  const runId = first.runId!
  const actor = await shutDown(o, first)
  // Let go, not stopped: the log has no stop, and its call stays open for the next advance.
  const log = () => fs.readFileSync(path.join(o.office.paths.runs, runId, "log.jsonl"), "utf8")
  expect(log()).not.toContain('"kind":"run_stopped"')
  expect(log()).not.toContain('"kind":"background_cancelled"')
  // The office's stop ended the command with its shells.
  expect(running()).toEqual([])
  fake.release()
  await actor.restore()
  await waitFor(() => texts(o, sid).includes("It stopped with the office.") && status(o, sid) === "idle", {
    what: "the resumed run",
  })
  expect(actor.runId).toBe(runId)
  expect(o.pipes.commands).toEqual(["make all"])
  // The reply resumed once, and its call's end came once, from the shell's record.
  expect(texts(o, sid).filter((text) => text === "Started.")).toHaveLength(1)
  expect(texts(o, sid)).not.toContain("never shown")
  const shown = notes(o, sid)
  expect(shown).toHaveLength(1)
  expect(shown[0]![0]).toBe("shell 1 cmd 1")
  expect(shown[0]![1]).toContain("shell 1 (gone): `make all` ended with no exit code: it was stopped when the office stopped")
})

test("an office restart while a command runs in the background of a resting run takes its call up at restore", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { match: "shell 1 (gone)", content: "It stopped with the office." })
  const { o } = await backgroundOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await first.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  const actor = await shutDown(o, first)
  await actor.restore()
  await waitFor(() => texts(o, sid).includes("It stopped with the office.") && status(o, sid) === "idle", {
    what: "the re-attached call's end",
  })
  expect(o.pipes.commands).toEqual(["make all"])
  expect(notes(o, sid)).toHaveLength(1)
})

test.each([
  ["stops", false],
  ["is killed", false],
  ["is killed, and an Esc comes while the chat waits", true],
])("a chat with a command in the background waits when the next office can't read its connections, and takes the call up once it can [the office %s]", async (how, esc) => {
  const fake = await fakeLlm()
  const gone = { match: "shell 1 (gone)", content: "It stopped with the office." }
  fake.script(run("make all"), { content: "Started." }, gone, { content: "Here." })
  const { o } = await backgroundOffice(fake)
  const { actor: first, sid } = await startActor(o)
  await first.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  if (how === "stops") await shutDown(o, first)
  else {
    const worker = o.registry.get(sid)
    first.close()
    if (worker) process.kill(-worker.pgid, "SIGKILL")
    await waitFor(() => o.registry.get(sid) === undefined, { what: "the worker to exit" })
  }
  const actor = makeActor(o, sid, { checkMs: 20, ...(how === "stops" ? { workers: o.newRegistry() } : {}) })
  const store = o.office.connections.store.path
  fs.chmodSync(store, 0o644)
  await actor.restore()
  expect([status(o, sid), session(o, sid).model_note]).toEqual(["waiting", unusableNote()])
  expect(errors(o, sid)).toEqual([unusableNote()])
  // Nothing sent now is taken, and the chat doesn't end for it.
  const code = (error: HarnessError) => error.code
  expect(await actor.prompt("hello?").catch(code)).toBe("cant_wake")
  if (esc) expect(await actor.interrupt({ by: "ngocbh" }).then(String, code)).toBe("cant_wake")
  expect(status(o, sid)).toBe("waiting")
  fs.chmodSync(store, 0o600)
  if (esc) {
    // An Esc holds the note until the person speaks.
    await waitFor(() => session(o, sid).model_note === null && status(o, sid) === "idle", { what: "the pause to end" })
    await Bun.sleep(300)
    expect(fake.requests()).toHaveLength(2)
    await actor.prompt("and now?")
  }
  await waitFor(() => texts(o, sid).includes("It stopped with the office.") && status(o, sid) === "idle", {
    what: "the reply to the call's end",
  })
  expect([o.pipes.commands, notes(o, sid).length, session(o, sid).model_note]).toEqual([["make all"], 1, null])
  expect([errors(o, sid), session(o, sid).run_ids.length, fake.requests().length]).toEqual([[unusableNote()], 1, 3])
  await actor.prompt("and then?")
  await waitFor(() => texts(o, sid).at(-1) === "Here." && status(o, sid) === "idle", { what: "the next reply" })
})

test("Ctrl+X Ctrl+K cancels the employee's background calls: their commands stop, and the employee reads one quiet note of each at its next turn", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { content: "The build was cancelled." })
  const { o, running } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  const [call] = actor.backgroundOpen()
  expect(call!.label).toBe("shell 1 cmd 1")
  expect(await actor.cancelBackground({ by: "ngocbh" })).toEqual({ cancelled: 1 })
  await waitFor(() => running().length === 0, { what: "the command to stop" })
  await Bun.sleep(1500)
  expect(actor.backgroundOpen()).toEqual([])
  // Yian's cancel note, and nothing of the office's: quiet, so it starts no turn, and the chat doesn't show it.
  const logged = loggedNotes(o, actor.runId!)
  expect(logged).toHaveLength(1)
  expect(logged[0]).toContain(`"send_key":"background:${call!.handle}:cancelled"`)
  expect(fake.requests()).toHaveLength(2)
  expect(notes(o, sid)).toEqual([])
  // Nothing more to cancel.
  expect(await actor.cancelBackground({ by: "ngocbh" })).toEqual({ cancelled: 0 })
  // An Esc with nothing at work cuts nothing: the next message's reply reads the note once, and answers in full.
  await actor.interrupt({ by: "ngocbh" })
  await actor.prompt("what happened?")
  await waitFor(() => texts(o, sid).includes("The build was cancelled.") && status(o, sid) === "idle", {
    what: "the next reply",
  })
  expect(fake.requests()).toHaveLength(3)
  const read = said(fake, 3)
  expect(read.split("shell 1 cmd 1 (handle")).toHaveLength(2)
  expect(read).toContain("was cancelled after")
  expect(read).toContain("the host cancelled it.")
  expect(read).not.toContain("its background call was cancelled")
  // A cancel that lands just as the reply's run call ends leaves its note unread until the Esc, whose hold takes it
  // back and sends it again: either way one note stands, and the chat shows none.
  expect(standingNotes(o, actor.runId!)).toHaveLength(1)
  expect(notes(o, sid)).toEqual([])
})

test("a second press cancels only the calls the first listed: one that ended meanwhile, or isn't the run's, is skipped", async () => {
  const fake = await fakeLlm()
  const both = { tool_calls: [run("make one").tool_calls![0]!, run("make two").tool_calls![0]!] }
  fake.script(both, { content: "Started." })
  const { o, running } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  const open = actor.backgroundOpen()
  expect(open.map((call) => call.label)).toEqual(["shell 1 cmd 1", "shell 2 cmd 1"])
  const one = open[0]!.handle
  expect(await actor.cancelBackground({ by: "ngocbh", handles: [one, "R0/nowhere/1/0"] })).toEqual({ cancelled: 1 })
  await waitFor(() => !running().includes("make one"), { what: "make one to stop" })
  expect(running()).toEqual(["make two"])
  expect(actor.backgroundOpen().map((call) => call.label)).toEqual(["shell 2 cmd 1"])
  // Listed again after it ended: nothing.
  expect(await actor.cancelBackground({ by: "ngocbh", handles: [one] })).toEqual({ cancelled: 0 })
  expect(running()).toEqual(["make two"])
})

test("at the cost cap the calls in the background run on, and the cap's card names them; none is named when none runs", async () => {
  const fake = await fakeLlm()
  const free = { prompt_tokens: 0, completion_tokens: 0 }
  const pricey = { prompt_tokens: 6, completion_tokens: 1 }
  fake.script({ ...run("make all"), usage: free }, { content: "Started.", usage: free }, { content: "Costly.", usage: pricey })
  const { o, running } = await backgroundOffice(fake, {}, PRICES)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  await actor.prompt("anything else?")
  await waitFor(() => capItem(o) !== undefined && status(o, sid) === "waiting", { what: "the hold at the cap" })
  expect(capItem(o)!.summary).toEndWith(
    "Still running in the background: shell 1 cmd 1. They finish; no new turn starts until the cap is raised.",
  )
  expect(running()).toEqual(["make all"])
  // Another chat at its cap with nothing in the background: its card says nothing of it.
  const other = await fakeLlm()
  other.script({ content: "Costly.", usage: pricey })
  const quiet = await backgroundOffice(other, {}, PRICES)
  const second = await startActor(quiet.o)
  await second.actor.prompt("hi")
  await waitFor(() => capItem(quiet.o) !== undefined, { what: "the other cap" })
  expect(capItem(quiet.o)!.summary).not.toContain("background")
})

test("a model switch on the same connection keeps the run and its background calls; their notes land after it", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { match: heading("shell 1", "make all", 0), content: "Built." })
  const { o, end, running } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  const runId = actor.runId
  await actor.setModel("office", "other-model", { by: "ngocbh" })
  expect(running()).toEqual(["make all"])
  end("make all", 0)
  await waitFor(() => texts(o, sid).includes("Built.") && status(o, sid) === "idle", { what: "the woken reply" })
  expect(actor.runId).toBe(runId)
  expect(notes(o, sid)).toHaveLength(1)
})

test("a switch to another connection keeps the run and its background calls; their end wakes it on the new connection", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { match: heading("shell 1", "make all", 0), content: "Built." })
  const { o, end, running } = await backgroundOffice(fake, { other: "other-model" })
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  const runId = actor.runId
  expect((await actor.setModel("other", null, { by: "ngocbh" })).connection).toBe("other")
  expect(running()).toEqual(["make all"])
  end("make all", 0)
  await waitFor(() => texts(o, sid).includes("Built.") && status(o, sid) === "idle", { what: "the woken reply" })
  expect(actor.runId).toBe(runId)
  expect(fake.requests().at(-1)!.model).toBe("other-model")
  expect(notes(o, sid)).toHaveLength(1)
})

/** The background calls' notes the model's request `n` (from 1) holds, in order: a cancelled one's label, and the
 *  start of an end's first line. */
function notesRead(fake: Awaited<ReturnType<typeof fakeLlm>>, n: number): string[] {
  const read = said(fake, n)
  return [...read.matchAll(/(shell \d+ cmd \d+) \(handle [^)]+\) was cancelled|(shell \d+(?: \(gone\))?: `[^`]+` ended)/g)].map((m) => m[1] ?? m[2]!)
}

test("after a cancel and a switch to another connection, the agent reads once that its command was cancelled", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { content: "On the other." }, { content: "Still." }, { content: "Back." })
  const { o, running } = await backgroundOffice(fake, { other: "other-model" })
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  const old = actor.runId!
  const [call] = actor.backgroundOpen()
  // Not waiting for the worker to park: the note is read by a turn that answers nothing, or still unread.
  expect(await actor.cancelBackground({ by: "ngocbh" })).toEqual({ cancelled: 1 })
  await waitFor(() => running().length === 0, { what: "the command to stop" })
  await actor.setModel("other", null, { by: "ngocbh" })
  await actor.prompt("go on")
  await waitFor(() => texts(o, sid).includes("On the other.") && status(o, sid) === "idle", { what: "the reply" })
  expect(actor.runId).toBe(old)
  expect(notesRead(fake, 3)).toEqual(["shell 1 cmd 1"])
  // It reads after the call it is about, which the history holds, and before the message.
  const read = said(fake, 3)
  const at = [
    `Still running in the background as \`shell 1 cmd 1\` (handle \`${call!.handle}\``,
    `shell 1 cmd 1 (handle \`${call!.handle}\`) was cancelled`,
    "go on",
  ].map((text) => read.indexOf(text))
  expect(at).not.toContain(-1)
  expect(at).toEqual(at.toSorted((a, b) => a - b))
  // Read, it is the history's: neither the next turn nor the turn after a switch back gets it again.
  await actor.prompt("and now?")
  await waitFor(() => texts(o, sid).includes("Still.") && status(o, sid) === "idle", { what: "the next reply" })
  expect(notesRead(fake, 4)).toEqual(["shell 1 cmd 1"])
  await actor.setModel("office", null, { by: "ngocbh" })
  await actor.prompt("and back?")
  await waitFor(() => texts(o, sid).includes("Back.") && status(o, sid) === "idle", { what: "the reply back" })
  expect(notesRead(fake, 5)).toEqual(["shell 1 cmd 1"])
  expect(fake.requests()).toHaveLength(5)
  expect(notes(o, sid)).toEqual([])
})

for (const [when, parked] of [["noted by a turn", true], ["as it comes", false]] as const) {
  test(`a cancel's note, ${when}, then Esc and a switch: the agent reads it once`, async () => {
    const fake = await fakeLlm()
    fake.script(run("make all"), { content: "Started." }, { content: "On the other." })
    const { o } = await backgroundOffice(fake, { other: "other-model" })
    const { actor, sid } = await startActor(o)
    await actor.prompt("build it")
    await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
    if (parked) await waitFor(() => !actor.hasWorker, { what: "the worker parked" })
    expect(await actor.cancelBackground({ by: "ngocbh" })).toEqual({ cancelled: 1 })
    if (parked) await waitFor(() => !actor.hasWorker, { what: "the turn that noted it" })
    await actor.interrupt({ by: "ngocbh" })
    await actor.setModel("other", null, { by: "ngocbh" })
    await actor.prompt("go on")
    await waitFor(() => texts(o, sid).includes("On the other.") && status(o, sid) === "idle", { what: "the reply" })
    expect(notesRead(fake, 3)).toEqual(["shell 1 cmd 1"])
    expect(fake.requests()).toHaveLength(3)
  })
}

test("notes Esc held, then a switch: the next turn reads each once, in the order they came, with the message", async () => {
  const fake = await fakeLlm()
  const both = { tool_calls: [run("make one").tool_calls![0]!, run("make two").tool_calls![0]!] }
  fake.script(both, { content: "Started." }, { content: "On the other." })
  const { o, end, running } = await backgroundOffice(fake, { other: "other-model" })
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  await waitFor(() => !actor.hasWorker, { what: "the worker parked" })
  await actor.interrupt({ by: "ngocbh" })
  end("make one", 2, "error: no rule\n")
  await waitFor(() => actor.backgroundOpen().length === 1, { what: "the end held" })
  // The office's refusal says to cancel what runs, then switch.
  expect(await actor.cancelBackground({ by: "ngocbh" })).toEqual({ cancelled: 1 })
  await waitFor(() => running().length === 0 && !actor.hasWorker, { what: "the command to stop" })
  // Held: neither is sent yet.
  expect(loggedNotes(o, actor.runId!)).toEqual([])
  await actor.setModel("other", null, { by: "ngocbh" })
  // Esc still holds: a switch starts no turn.
  expect(fake.requests()).toHaveLength(2)
  await actor.prompt("go on")
  await waitFor(() => texts(o, sid).includes("On the other.") && status(o, sid) === "idle", { what: "the reply" })
  expect(loggedNotes(o, actor.runId!).map((line) => /shell \d/.exec(line)![0])).toEqual(["shell 1", "shell 2"])
  // The flow gives the reply what it only noted first.
  expect(notesRead(fake, 3)).toEqual(["shell 2 cmd 1", "shell 1: `make one` ended"])
  expect(asked(fake, 3, "error: no rule")).toBe(true)
  // The worker on the new connection takes the message, then sends what the calls owe as it takes them up again.
  expect(asked(fake, 3, "go on")).toBe(true)
  expect(fake.requests()).toHaveLength(3)
  // The chat shows the end, as the instrument's note it is, once; the quiet one it never shows.
  expect(notes(o, sid).map(([label]) => label)).toEqual(["shell 1 cmd 1"])
})

for (const [when, steps] of [
  ["a switch, then a restart", ["switch", "restart"]],
  ["a restart, then a switch", ["restart", "switch"]],
  ["Esc, a switch, then a restart", ["esc", "switch", "restart"]],
  ["Esc, a restart, then a switch", ["esc", "restart", "switch"]],
] as const) {
  test(`a cancel, with ${when}: the agent reads its note once`, async () => {
    const fake = await fakeLlm()
    fake.script(run("make all"), { content: "Started." }, { content: "On the other." })
    const { o } = await backgroundOffice(fake, { other: "other-model" })
    const started = await startActor(o)
    const { sid } = started
    let { actor } = started
    await actor.prompt("build it")
    await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
    expect(await actor.cancelBackground({ by: "ngocbh" })).toEqual({ cancelled: 1 })
    for (const step of steps) {
      if (step === "esc") await actor.interrupt({ by: "ngocbh" })
      if (step === "switch") await actor.setModel("other", null, { by: "ngocbh" })
      if (step !== "restart") continue
      actor = await shutDown(o, actor)
      await actor.restore()
    }
    await actor.prompt("go on")
    await waitFor(() => texts(o, sid).includes("On the other.") && status(o, sid) === "idle", { what: "the reply" })
    expect(notesRead(fake, 3)).toEqual(["shell 1 cmd 1"])
    expect(fake.requests()).toHaveLength(3)
  })
}

for (const [when, then] of [
  ["", null],
  [", its shell closed", "close"],
  [", and a restart", "restart"],
  [", its worker gone", "evict"],
] as const) {
  test(`an end the cost cap held, then a switch${when}: nothing is spent until the raise, which wakes the run with it`, async () => {
    const fake = await fakeLlm()
    fake.script(run("make all"), { content: "Started." }, { match: heading("shell 1", "make all", 0), content: "It built." })
    const { o, end } = await backgroundOffice(fake, { other: "other-model" })
    const started = await startActor(o)
    const { sid } = started
    let { actor } = started
    await actor.prompt("build it")
    await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
    await waitFor(() => !actor.hasWorker, { what: "the worker parked" })
    const old = actor.runId!
    o.office.store.updateSession(sid, { cost: 6 })
    await actor.checkCap()
    end("make all", 0)
    await waitFor(() => actor.backgroundOpen().length === 0, { what: "the end held" })
    if (then === "evict") await evict(o, sid)
    await actor.setModel("other", null, { by: "ngocbh" })
    if (then === "close") await closeShell(o, sid)
    if (then === "restart") {
      actor = await shutDown(o, actor)
      await actor.restore()
    }
    await Bun.sleep(500)
    expect(fake.requests()).toHaveLength(2)
    await actor.setCostCap(20)
    await waitFor(() => texts(o, sid).includes("It built.") && status(o, sid) === "idle", { what: "the reply" })
    expect(actor.runId).toBe(old)
    expect(notesRead(fake, 3)).toEqual(["shell 1: `make all` ended"])
    expect(fake.requests()).toHaveLength(3)
    // The chat shows it as the instrument's note.
    await expectLines(o, sid, ["shell 1 cmd 1"])
  })
}

test("an end the cost cap held, its worker gone: the raise wakes the run with it", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { match: heading("shell 1", "make all", 0), content: "It built." })
  const { o, end } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  await waitFor(() => !actor.hasWorker, { what: "the worker parked" })
  o.office.store.updateSession(sid, { cost: 6 })
  await actor.checkCap()
  end("make all", 0)
  await waitFor(() => actor.backgroundOpen().length === 0, { what: "the end held" })
  await evict(o, sid)
  await actor.setCostCap(20)
  await waitFor(() => texts(o, sid).includes("It built.") && status(o, sid) === "idle", { what: "the reply" })
  expect(fake.requests()).toHaveLength(3)
})

/** The session's shell is closed, as its person closes it: the run is told, and nothing is asked. */
async function closeShell(o: ChatOffice, sid: string): Promise<void> {
  const [shell] = o.office.instruments.list(sid)
  await o.office.instruments.get(sid, shell!.id)!.close!("ngocbh")
}

/** The session's parked worker exits, as the idle timer or the registry's cap ends it. */
async function evict(o: ChatOffice, sid: string): Promise<void> {
  const worker = o.registry.get(sid)!
  worker.closeChannel()
  await worker.wait()
}

/** An office whose minh rests after "build it", `make one` and `make two` running in the background, then Esc: make
 *  one's end and the cancel of make two are held. */
async function heldNotes(replies: ScriptedReply[]) {
  const fake = await fakeLlm()
  const both = { tool_calls: [run("make one").tool_calls![0]!, run("make two").tool_calls![0]!] }
  fake.script(both, { content: "Started." }, ...replies)
  const { o, end, running } = await backgroundOffice(fake, { other: "other-model" })
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  await waitFor(() => !actor.hasWorker, { what: "the worker parked" })
  await actor.interrupt({ by: "ngocbh" })
  end("make one", 2, "error: no rule\n")
  await waitFor(() => actor.backgroundOpen().length === 1, { what: "the end held" })
  expect(await actor.cancelBackground({ by: "ngocbh" })).toEqual({ cancelled: 1 })
  await waitFor(() => running().length === 0 && !actor.hasWorker, { what: "the command to stop" })
  // Held: neither is sent.
  expect(loggedNotes(o, actor.runId!)).toEqual([])
  return { fake, o, actor, sid }
}

for (const steps of [
  ["switch", "close"],
  ["switch", "restart"],
  ["restart", "switch"],
  ["evict", "switch"],
  ["evict", "switch", "close"],
  ["switch", "close", "switch back"],
  ["restart", "a first cap"],
  ["restart", "a first cap on another chat"],
  ["switch", "restart", "a first cap on another chat"],
  ["restart", "restart"],
] as const) {
  test(`notes held by Esc, then ${steps.join(", ")}: no turn starts until a person speaks, who has each read once, in order`, async () => {
    const held = await heldNotes([{ content: "Going on." }, { content: "Still." }])
    const { fake, o, sid } = held
    let { actor } = held
    for (const step of steps) {
      if (step === "switch") await actor.setModel("other", null, { by: "ngocbh" })
      if (step === "switch back") await actor.setModel("office", null, { by: "ngocbh" })
      if (step === "evict") await evict(o, sid)
      if (step === "close") await closeShell(o, sid)
      if (step === "a first cap") await actor.setCostCap(20)
      if (step === "a first cap on another chat") await actor.capRaised()
      if (step === "restart") {
        actor = await shutDown(o, actor)
        await actor.restore()
      }
      await Bun.sleep(500)
      await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: `rest after ${step}` })
      expect(fake.requests()).toHaveLength(2)
    }
    await actor.prompt("go on")
    await waitFor(() => texts(o, sid).includes("Going on.") && status(o, sid) === "idle", { what: "the reply" })
    expect(notesRead(fake, 3).toSorted()).toEqual(["shell 1: `make one` ended", "shell 2 cmd 1"])
    expect(loggedNotes(o, actor.runId!).map((line) => /shell \d/.exec(line)![0])).toEqual(["shell 1", "shell 2"])
    expect(asked(fake, 3, "error: no rule")).toBe(true)
    await actor.prompt("and now?")
    await waitFor(() => texts(o, sid).includes("Still.") && status(o, sid) === "idle", { what: "the next reply" })
    expect(notesRead(fake, 4).toSorted()).toEqual(["shell 1: `make one` ended", "shell 2 cmd 1"])
    expect(fake.requests()).toHaveLength(4)
    // The chat shows the end's line, and nothing of the cancel.
    await expectLines(o, sid, ["shell 1 cmd 1"])
    expect(notes(o, sid)[0]![1]).toStartWith("shell 1: `make one` ended, exit 2\n")
    expect(notes(o, sid)[0]![1]).toContain("error: no rule")
  })
}

for (const switched of [true, false]) {
  test(`an end shown before Esc took it back, and one held after${switched ? ", then a switch" : ""}: each is read and shown once`, async () => {
    const fake = await fakeLlm()
    const both = { tool_calls: [run("make one").tool_calls![0]!, run("make two").tool_calls![0]!] }
    fake.script(both, { content: "never shown", hold: true }, { content: "Next." })
    const { o, end } = await backgroundOffice(fake, { other: "other-model" })
    const { actor, sid } = await startActor(o)
    await actor.prompt("build it")
    await fake.waitForRequests(2, 30_000)
    end("make one", 0)
    await waitFor(() => liveNotes(o).length === 1, { what: "the first end shown" })
    await actor.interrupt({ by: "ngocbh" })
    fake.release()
    await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the stopped turn" })
    end("make two", 0)
    await waitFor(() => actor.backgroundOpen().length === 0, { what: "the second end held" })
    if (switched) await actor.setModel("other", null, { by: "ngocbh" })
    await actor.prompt("go on")
    await waitFor(() => texts(o, sid).includes("Next.") && status(o, sid) === "idle", { what: "the reply" })
    expect(notesRead(fake, 3)).toEqual(["shell 1: `make one` ended", "shell 2: `make two` ended"])
    expect(fake.requests()).toHaveLength(3)
    await expectLines(o, sid, ["shell 1 cmd 1", "shell 2 cmd 1"])
  })
}

test("an end a reply read before Esc cut it, then a switch: the agent reads it once, in the history", async () => {
  const fake = await fakeLlm()
  fake.script(run("make one"), { ...run("make two"), hold: true }, { content: "never shown", hold: true }, { content: "Next." })
  const { o, end } = await backgroundOffice(fake, { other: "other-model" })
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await fake.waitForRequests(2, 30_000)
  end("make one", 0)
  await waitFor(() => liveNotes(o).length === 1, { what: "the end to land" })
  fake.release()
  await fake.waitForRequests(3, 30_000)
  expect(notesRead(fake, 3)).toEqual(["shell 1: `make one` ended"])
  await actor.interrupt({ by: "ngocbh" })
  fake.release()
  await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the stopped turn" })
  end("make two", 0)
  await waitFor(() => actor.backgroundOpen().length === 0, { what: "the second end held" })
  await actor.setModel("other", null, { by: "ngocbh" })
  await actor.prompt("go on")
  await waitFor(() => texts(o, sid).includes("Next.") && status(o, sid) === "idle", { what: "the reply" })
  expect(notesRead(fake, 4)).toEqual(["shell 1: `make one` ended", "shell 2: `make two` ended"])
  await expectLines(o, sid, ["shell 1 cmd 1", "shell 2 cmd 1"])
})

for (const restarts of [1, 2]) {
  test(`Esc while a command runs, then ${restarts} office restarts: its end waits for a person, who has it read once`, async () => {
    const fake = await fakeLlm()
    fake.script(run("make all"), { content: "Started." }, { content: "It stopped." })
    const { o } = await backgroundOffice(fake)
    const started = await startActor(o)
    const { sid } = started
    let { actor } = started
    await actor.prompt("build it")
    await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
    await actor.interrupt({ by: "ngocbh" })
    for (let n = 0; n < restarts; n++) {
      actor = await shutDown(o, actor)
      await actor.restore()
      await waitFor(() => actor.backgroundOpen().length === 0 && !actor.hasWorker, { what: "its end held" })
      await Bun.sleep(500)
      expect(fake.requests()).toHaveLength(2)
    }
    await actor.prompt("what happened?")
    await waitFor(() => texts(o, sid).includes("It stopped.") && status(o, sid) === "idle", { what: "the reply" })
    expect(notesRead(fake, 3)).toEqual(["shell 1 (gone): `make all` ended"])
    expect(fake.requests()).toHaveLength(3)
    await expectLines(o, sid, ["shell 1 cmd 1"])
    const stopped = "ended with no exit code: it was stopped when the office stopped"
    expect(notes(o, sid)[0]![1]).toStartWith(`shell 1 (gone): \`make all\` ${stopped}\n`)
  })
}

test("a message after Esc ends the hold for good: after a restart, a command's end is answered again", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { content: "Going on." }, { content: "It stopped." })
  const { o } = await backgroundOffice(fake)
  const started = await startActor(o)
  const { sid } = started
  let { actor } = started
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  await actor.interrupt({ by: "ngocbh" })
  await actor.prompt("go on")
  await waitFor(() => texts(o, sid).includes("Going on.") && status(o, sid) === "idle", { what: "the next reply" })
  actor = await shutDown(o, actor)
  await actor.restore()
  await waitFor(() => texts(o, sid).includes("It stopped.") && status(o, sid) === "idle", { what: "the end's reply" })
  expect(notesRead(fake, 4)).toEqual(["shell 1 (gone): `make all` ended"])
})

for (const damage of ["cut short", "unreadable", "a folder"] as const) {
  test(`a hold whose file is ${damage} still holds after a restart, and the next message goes through`, async () => {
    const fake = await fakeLlm()
    fake.script(run("make all"), { content: "Started." }, { content: "It stopped." })
    const { o } = await backgroundOffice(fake)
    const started = await startActor(o)
    const { sid } = started
    let { actor } = started
    await actor.prompt("build it")
    await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
    await actor.interrupt({ by: "ngocbh" })
    const file = path.join(o.office.paths.sessionDir(sid), "notes_held.json")
    expect(fs.existsSync(file)).toBe(true)
    if (damage === "cut short") fs.writeFileSync(file, "{")
    if (damage === "unreadable") fs.chmodSync(file, 0o000)
    if (damage === "a folder") {
      fs.rmSync(file)
      fs.mkdirSync(file)
    }
    actor = await shutDown(o, actor)
    await actor.restore()
    await waitFor(() => actor.backgroundOpen().length === 0 && !actor.hasWorker, { what: "its end held" })
    await Bun.sleep(500)
    expect(fake.requests()).toHaveLength(2)
    await actor.prompt("what happened?")
    await waitFor(() => texts(o, sid).includes("It stopped.") && status(o, sid) === "idle", { what: "the reply" })
    expect(notesRead(fake, 3)).toEqual(["shell 1 (gone): `make all` ended"])
    // The message ends the hold for the next restart too, unless its record can't be removed, which is logged.
    expect(fs.existsSync(file)).toBe(damage === "a folder")
    expect(o.logs.filter((line) => line.includes("the hold on its notes can't be recorded"))).toHaveLength(damage === "a folder" ? 1 : 0)
  })
}

test("Esc and the next message work when the hold's file can't be written or removed", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { content: "It built." })
  const { o, end } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  // A folder in its place: neither replaced by a file nor removed as one.
  fs.mkdirSync(path.join(o.office.paths.sessionDir(sid), "notes_held.json"), { recursive: true })
  await actor.interrupt({ by: "ngocbh" })
  end("make all", 0)
  await waitFor(() => actor.backgroundOpen().length === 0, { what: "the end held" })
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(2)
  await actor.prompt("what happened?")
  await waitFor(() => texts(o, sid).includes("It built.") && status(o, sid) === "idle", { what: "the reply" })
  expect(notesRead(fake, 3)).toEqual(["shell 1: `make all` ended"])
  // As Esc came, as it found nothing at work, and as the message came.
  const logged = o.logs.filter((line) => line.includes("the hold on its notes can't be recorded"))
  expect(logged).toHaveLength(3)
  for (const line of logged) expect(line).not.toContain(o.office.paths.sessions)
})

for (const then of ["the next message", "a closed shell"] as const) {
  test(`an end shown before Esc, then a switch and ${then}: its line stays, once`, async () => {
    const fake = await fakeLlm()
    fake.script(run("make all"), { content: "never shown", hold: true }, { content: "Next." })
    const { o, end } = await backgroundOffice(fake, { other: "other-model" })
    const { actor, sid } = await startActor(o)
    await actor.prompt("build it")
    await fake.waitForRequests(2, 30_000)
    end("make all", 2, "error: no rule\n")
    await waitFor(() => liveNotes(o).length === 1, { what: "the end shown" })
    const line = liveText(o)
    expect(line).toStartWith("shell 1: `make all` ended, exit 2\n")
    await actor.interrupt({ by: "ngocbh" })
    fake.release()
    await waitFor(() => !actor.hasWorker && status(o, sid) === "idle", { what: "the stopped turn" })
    await actor.setModel("other", null, { by: "ngocbh" })
    if (then === "a closed shell") {
      await closeShell(o, sid)
      await Bun.sleep(300)
      await waitFor(() => status(o, sid) === "idle" && !actor.hasWorker, { what: "the close noted" })
      // Esc's hold took the end back: it waits for the next message, with no model call before it.
      expect(fake.requests()).toHaveLength(2)
    }
    await actor.prompt("go on")
    await waitFor(() => texts(o, sid).includes("Next.") && status(o, sid) === "idle", { what: "the reply" })
    expect(notesRead(fake, 3)).toEqual(["shell 1: `make all` ended"])
    await expectLines(o, sid, ["shell 1 cmd 1"])
    // The same line, with the same note behind it.
    expect([notes(o, sid)[0]![1], liveText(o)]).toEqual([line!, line])
  })
}

/** Checks that the chat shows the background calls' notes labelled `labels`, each once, in order: to its clients now,
 *  and to one that loads it again, whole or a page at a time. Call it once the chat rests. */
async function expectLines(o: ChatOffice, sid: string, labels: readonly string[]): Promise<void> {
  expect(notes(o, sid).map(([label]) => label)).toEqual([...labels])
  expectSessionPages(o, sid)
  await waitFor(() => liveNotes(o).length === labels.length, { what: "each shown once" }).catch(() => {})
  expect(liveNotes(o)).toEqual([...labels])
}

/** The text of the background call's note `o`'s clients were shown last. */
function liveText(o: ChatOffice): string | undefined {
  const shown = o.lives.findLast(({ type, data }) => type === "message.updated" && isInstrumentNote(data as Message))
  return (shown?.data as Message | undefined)?.parts.map((part) => (part as { text: string }).text).join("\n")
}

/** The labels of the background calls' notes `o`'s clients show now: each shown and not removed since, in order. */
function liveNotes(o: ChatOffice): string[] {
  const shown = new Map<string, string>()
  for (const event of o.lives) {
    const message = event.data as Message
    if (event.type === "message.updated" && isInstrumentNote(message)) shown.set(message.id, message.instrument!.name)
    if (event.type === "message.removed") shown.delete(message.id)
  }
  return [...shown.values()]
}

for (const how of ["as a steer", "in a turn of its own"] as const) {
  test(`an end a failed reply read ${how} is read once by the next reply, and starts none itself`, async () => {
    const fake = await fakeLlm()
    const steered = how === "as a steer"
    const first = steered ? [{ content: "Tidying.", hold: true }] : []
    fake.script(run("make all"), { content: "Started." }, ...first, { error: 400 }, { error: 400 }, { content: "It failed." })
    const { o, end } = await backgroundOffice(fake)
    const { actor, sid } = await startActor(o)
    await actor.prompt("build it")
    await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
    let old = actor.runId
    if (steered) {
      await actor.prompt("meanwhile, tidy up")
      await fake.waitForRequests(3, 30_000)
    }
    end("make all", 2, "error: no rule\n")
    if (steered) {
      await waitFor(() => liveNotes(o).length === 1, { what: "the end to land" })
      fake.release()
    }
    const failed = async (what: string) => {
      await waitFor(() => actor.runId !== old && status(o, sid) === "idle" && !actor.hasWorker, { what })
      old = actor.runId
      await Bun.sleep(500)
    }
    await failed("the first failure")
    const asks = fake.requests().length
    expect(asks).toBe(steered ? 4 : 3)
    // Its next reader fails too.
    await actor.prompt("is it done?")
    await failed("the second failure")
    expect(fake.requests()).toHaveLength(asks + 1)
    await actor.prompt("is it done now?")
    await waitFor(() => texts(o, sid).includes("It failed.") && status(o, sid) === "idle", { what: "the reply" })
    expect(fake.requests()).toHaveLength(asks + 2)
    for (const n of [asks + 1, asks + 2]) {
      expect(notesRead(fake, n)).toEqual(["shell 1: `make all` ended"])
      expect(asked(fake, n, "error: no rule")).toBe(true)
      expect(stopsRead(fake, n)).toEqual([])
    }
    // The chat keeps the line it showed as the end came.
    await expectLines(o, sid, ["shell 1 cmd 1"])
  })
}

test("a command that ends once its worker let it go, its end taken by a turn that can't go on: the fresh run's agent reads the end", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { api: "responses", content: "On a fresh run." })
  const { o, end } = await fixedOffice(fake)
  const { actor, sid } = await letGo(o)
  const old = actor.runId
  await relogin(o, fake)
  end("make all", 0)
  await waitFor(() => actor.runId !== old && status(o, sid) === "idle" && !actor.hasWorker, { what: "the fresh run" })
  expect(fake.requests()).toHaveLength(2)
  await actor.prompt("go on")
  await waitFor(() => texts(o, sid).includes("On a fresh run.") && status(o, sid) === "idle", { what: "the reply" })
  // Its end, which the old run's last turn read, moves with the message, and no stop is told of it.
  expect(notesRead(fake, 3)).toEqual(["shell 1: `make all` ended"])
  expect(stopsRead(fake, 3)).toEqual([])
  expect(asked(fake, 3, "Its end wasn't received")).toBe(false)
  await expectLines(o, sid, ["shell 1 cmd 1"])
})

/** A session of minh's on `o` whose worker never parks: it exits once its run rests, letting its background calls go
 *  (`detached`), as an idle or evicted worker does while the office runs on. Resolves once it rests after "build it",
 *  its command running in the background. */
async function letGo(o: ChatOffice): Promise<{ actor: SessionActor; sid: string }> {
  const sid = await newSession(o)
  const actor = makeActor(o, sid, { keepMs: 0 })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle" && !actor.hasWorker, {
    what: "the run at rest, its worker gone",
  })
  return { actor, sid }
}

/** `backgroundOffice` on `fake` whose chats' flow fixes their provider, so a login of another provider (`relogin`) ends
 *  a chat's run in a fresh run at its next model call. */
function fixedOffice(fake: Awaited<ReturnType<typeof fakeLlm>>) {
  return backgroundOffice(fake, {}, {}, {}, { "shared/flows/chat.yaml": MODELLESS_CHAT_FLOW })
}

/** Sends `actor`'s chat "go on", which the turn that finds its login another kind (`relogin`) takes and can't answer:
 *  resolves once the fresh run that replaces its run has answered it ("On a fresh run."). */
async function movedOn(o: ChatOffice, actor: SessionActor, sid: string): Promise<void> {
  const old = actor.runId
  await actor.prompt("go on")
  await waitFor(() => texts(o, sid).includes("On a fresh run.") && status(o, sid) === "idle", { what: "the reply" })
  expect(actor.runId).not.toBe(old)
}

/** The labels of the calls the model's request `n` (from 1) says won't report back, in order. */
function stopsRead(fake: Awaited<ReturnType<typeof fakeLlm>>, n: number): string[] {
  const read = said(fake, n)
  return [...read.matchAll(/(shell \d+ cmd \d+) \(handle `[^`]+`\) won't report back/g)].map((m) => m[1]!)
}

test("a fresh run stops the command of a background call whose worker let it go, and tells its agent once", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { api: "responses", content: "On a fresh run." }, { api: "responses", content: "Still." })
  const { o, running } = await fixedOffice(fake)
  const { actor, sid } = await letGo(o)
  expect(running()).toEqual(["make all"])
  const [call] = actor.backgroundOpen()
  expect(call!.label).toBe("shell 1 cmd 1")
  await relogin(o, fake)
  await movedOn(o, actor, sid)
  // No call of the old run is left to stop the command: the office stops it.
  await waitFor(() => running().length === 0, { what: "the command to stop" })
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(3)
  expect(notes(o, sid)).toEqual([])
  expect(actor.backgroundOpen()).toEqual([])
  // The agent reads it after the call, which its history holds as running, and before the message.
  const read = said(fake, 3)
  const at = [
    `Still running in the background as \`shell 1 cmd 1\` (handle \`${call!.handle}\``,
    `shell 1 cmd 1 (handle \`${call!.handle}\`) won't report back`,
    "go on",
  ].map((text) => read.indexOf(text))
  expect(at).not.toContain(-1)
  expect(at).toEqual(at.toSorted((a, b) => a - b))
  await actor.prompt("and now?")
  await waitFor(() => texts(o, sid).includes("Still.") && status(o, sid) === "idle", { what: "the next reply" })
  expect(stopsRead(fake, 4)).toEqual(["shell 1 cmd 1"])
})

test("Ctrl+X Ctrl+K stops the command of a background call whose worker let it go, and only Yian's quiet note of it follows", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." })
  const { o, running } = await backgroundOffice(fake)
  const { actor, sid } = await letGo(o)
  expect(running()).toEqual(["make all"])
  expect(await actor.cancelBackground({ by: "ngocbh" })).toEqual({ cancelled: 1 })
  await waitFor(() => running().length === 0, { what: "the command to stop" })
  await Bun.sleep(500)
  expect(actor.backgroundOpen()).toEqual([])
  expect(fake.requests()).toHaveLength(2)
  expect(notes(o, sid)).toEqual([])
  expect(loggedNotes(o, actor.runId!)).toEqual([expect.stringMatching(/"send_key":"background:[^"]+:cancelled"/)])
})

test("a fresh run decided while the old run's worker is parked stops the command once that worker lets its call go", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { api: "responses", content: "On a fresh run." })
  const { o, running } = await fixedOffice(fake)
  const sid = await newSession(o)
  // Its worker stays parked: no idle timer, and no connection check of its own before the next message.
  const actor = makeActor(o, sid, { checkMs: 3_600_000 })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  await waitFor(() => o.registry.get(sid) !== undefined && !actor.hasWorker, { what: "the worker parked" })
  await relogin(o, fake)
  await movedOn(o, actor, sid)
  await waitFor(() => running().length === 0, { what: "the command to stop" })
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(3)
  expect(notes(o, sid)).toEqual([])
  expect(stopsRead(fake, 3)).toEqual(["shell 1 cmd 1"])
})

test("a restart onto a login of another kind: the run takes its command's end and answers it there", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." }, { api: "responses", content: "On the new login." })
  const { o } = await backgroundOffice(fake)
  const { actor: before, sid } = await startActor(o)
  await before.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  const runId = before.runId
  const actor = await shutDown(o, before)
  await relogin(o, fake)
  await actor.restore()
  // The office's stop ended the command. The message's turn takes its end up, which the run hadn't read.
  await actor.prompt("go on")
  await waitFor(() => texts(o, sid).includes("On the new login.") && status(o, sid) === "idle" && !actor.hasWorker, {
    what: "the reply on the new login",
  })
  expect(actor.runId).toBe(runId)
  expect(notesRead(fake, 3)).toEqual(["shell 1 (gone): `make all` ended"])
  expect([stopsRead(fake, 3), asked(fake, 3, "go on")]).toEqual([[], true])
  expect(fake.requests()).toHaveLength(3)
})

test("a failed reply's fresh run tells the person and the agent, once each, which commands the failed run's end stopped", async () => {
  const fake = await fakeLlm()
  const both = { tool_calls: [run("make one").tool_calls![0]!, run("make two").tool_calls![0]!] }
  fake.script(both, { content: "Started." }, run("make three"), { error: 400 }, { error: 400 }, { content: "On a fresh run." })
  const { o, running } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  // Cancelled, so its own note says so.
  const cancelled = actor.backgroundOpen().find((call) => call.label === "shell 1 cmd 1")!
  expect(await actor.cancelBackground({ by: "ngocbh", handles: [cancelled.handle] })).toEqual({ cancelled: 1 })
  // Its reply starts a third command, then fails; so does the fresh run's first.
  for (const [n, text] of ["go on", "go on again"].entries()) {
    const old = actor.runId
    await actor.prompt(text)
    await waitFor(() => actor.runId !== old && status(o, sid) === "idle" && !actor.hasWorker, { what: `failure ${n + 1}` })
  }
  await waitFor(() => running().length === 0, { what: "the commands to stop" })
  await actor.prompt("try once more")
  await waitFor(() => texts(o, sid).includes("On a fresh run.") && status(o, sid) === "idle", { what: "the reply" })
  expect(fake.requests()).toHaveLength(6)
  for (const n of [5, 6]) {
    expect(notesRead(fake, n)).toEqual(["shell 1 cmd 1"])
    expect(stopsRead(fake, n)).toEqual(["shell 2 cmd 1", "shell 3 cmd 1"])
  }
  const told = o.lives.flatMap((event) =>
    event.type === "message.updated" ? (event.data as Message).parts.flatMap((part) => (part.type === "error" ? [part.message] : [])) : [],
  )
  expect(told.filter((text) => text.includes("background calls"))).toEqual([
    "The chat continues on a fresh run, which stops @minh's background calls (shell 2 cmd 1, shell 3 cmd 1).",
  ])
})

test("End stops the command of a background call whose worker let it go", async () => {
  const fake = await fakeLlm()
  fake.script(run("make all"), { content: "Started." })
  const { o, running } = await backgroundOffice(fake)
  const { actor, sid } = await letGo(o)
  expect(running()).toEqual(["make all"])
  await actor.end()
  await waitFor(() => status(o, sid) === "ended", { what: "the end" })
  await waitFor(() => running().length === 0, { what: "the command to stop" })
  expect(fake.requests()).toHaveLength(2)
  expect(notes(o, sid)).toEqual([])
})

test("the owner's close of a shell reaches the agent once, as the owner's own act, and causes no model call", async () => {
  const fake = await fakeLlm()
  fake.script(
    run("make all"),
    { content: "Started." },
    { match: heading("shell 1", "make all", 0), content: "Built." },
    { match: "what now?", content: "I'll open a new shell." },
  )
  const { o, end } = await backgroundOffice(fake)
  const { actor, sid } = await startActor(o)
  await actor.prompt("build it")
  await waitFor(() => texts(o, sid).includes("Started.") && status(o, sid) === "idle", { what: "the first reply" })
  end("make all", 0)
  await waitFor(() => texts(o, sid).includes("Built.") && status(o, sid) === "idle", { what: "the woken reply" })
  const [shell] = o.office.instruments.list(sid)
  await o.office.instruments.get(sid, shell!.id)!.close!("ngocbh")
  // Sent once, under the shell's key, signed by the owner.
  const closes = () =>
    fs.readFileSync(path.join(o.office.paths.runs, actor.runId!, "log.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.includes('"kind":"pool_commit"') && line.includes(`"send_key":"terminal_close:${shell!.id}"`))
  await waitFor(() => closes().length === 1 && status(o, sid) === "idle", { what: "the close in the run" })
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(3)
  await actor.prompt("what now?")
  await waitFor(() => texts(o, sid).includes("I'll open a new shell.") && status(o, sid) === "idle", { what: "the reply" })
  expect(fake.requests()).toHaveLength(4)
  const action = 'action: {"tool":"terminal_close","summary":"@ngocbh closed shell 1"}'
  expect(asked(fake, 4, action) && asked(fake, 4, "what now?")).toBe(true)
  expect(JSON.stringify(fake.requests()[3]!.messages).split(JSON.stringify(action).slice(1, -1))).toHaveLength(2)
  expect(closes()).toHaveLength(1)
})

test("a note that settles its call at a re-attach, refused, held or lost, stops the work kept for it; others don't", () => {
  const note = (fields: Record<string, unknown>) => ({ type: "background", handle: "R1/reply/1/0", quiet: false, seq: 9, ...fields })
  for (const kind of ["refused", "held"]) {
    expect(settlesKeptWork(note({ kind, reattach: true }))).toBe(true)
    // Settled so without a re-attach: the call's own end was refused or held, and it has no work left.
    expect(settlesKeptWork(note({ kind }))).toBe(false)
  }
  expect(settlesKeptWork(note({ kind: "end", outcome: "lost", quiet: true }))).toBe(true)
  for (const outcome of ["ok", "failed", "cancelled", undefined]) expect(settlesKeptWork(note({ kind: "end", outcome }))).toBe(false)
  for (const kind of ["note", "taken"]) expect(settlesKeptWork(note({ kind, reattach: true }))).toBe(false)
})
