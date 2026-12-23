/** An employee's terminal, through the chat harness: each command runs in a pipes shell in the session's workspace,
 *  listed as the session's instrument with its record in the session's `terminal/` folder; the owner's Ctrl-C, Esc and
 *  End stop what they should, and a command the agent was told is running goes on. Commands run in the sandbox. */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import { stringify } from "yaml"
import type { Instrument, ToolPart } from "@opencorp/protocol"
import type { ScriptedReply } from "../../../src/testing/fake_llm.ts"
import { EmployeeTerminal, recordedCommand } from "../../../src/features/chat/terminal.ts"
import { sessionOption } from "../../../src/runtime/questions/approval.ts"
import { InstrumentRecord, readRecord } from "../../../src/tools/terminal/record.ts"
import { decidedFor } from "../../../src/tools/terminal/terminal.ts"
import { Instruments } from "../../../src/runtime/sessions/instruments.ts"
import { OfficeProxy } from "../../../src/runtime/sandbox/proxy.ts"
import { resolveTools } from "../../../src/runtime/service/programs.ts"
import type { WorkspaceTools } from "../../../src/tools/workspace.ts"
import { person } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { shortDir, tempDir, waitFor } from "../../helpers.ts"
import { question, session } from "../../runtime/store/helpers.ts"
import { ended, ownSleepers, sandboxAvailable } from "../../runtime/sandbox/helpers.ts"
import { fakePipes, json, permissions } from "../../tools/terminal/helpers.ts"
import { fakeLlm, type HarnessOffice, makeHarness, noWorkersLeft, running, status, texts, toolResults } from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

/** Commands run only where a sandbox can start. */
const sandboxed = test.if(sandboxAvailable())

/** Words only the chat's requests hold, from its system prompt, so a check's request never takes the employee's. */
const CHAT = "You work in the office alongside"

type Fake = Awaited<ReturnType<typeof fakeLlm>>

/** The employee's call of terminal tool `tool` with `args`, as call `id`, in reply to a request holding `after` (by
 *  default any of the chat's). */
function term(id: string, tool: string, args: Record<string, unknown>, after = CHAT): ScriptedReply {
  return { match: after, tool_calls: [{ id, name: `terminal_${tool}`, arguments: args }] }
}

/** The employee's words once call `id`'s result reached them. */
function said(id: string, content: string): ScriptedReply {
  return { match: `"tool_call_id":"${id}"`, content }
}

/** Auto's check's verdict on `command`. */
function verdict(command: string, answer: "run" | "ask", reason: string): ScriptedReply {
  return { match: `<command>\\n${command}\\n</command>`, tool_calls: [{ name: "Record", arguments: { verdict: answer, reason } }] }
}

/** Call `id`'s result as the model read it: the terminal's JSON reply. */
function result(fake: Fake, id: string): Record<string, unknown> | undefined {
  const content = raw(fake, id)
  return content === undefined ? undefined : JSON.parse(content)
}

/** The text the model read as tool call `id`'s result, if it read one. */
function raw(fake: Fake, id: string): string | undefined {
  return fake
    .requests()
    .flatMap((r) => (r.messages as { role: string; tool_call_id?: string; content?: string }[]) ?? [])
    .find((m) => m.role === "tool" && m.tool_call_id === id)?.content
}

/** A rules file of minh's allowing each pattern. */
function allowing(...patterns: string[]): Record<string, string> {
  const rules = patterns.map((pattern) => ({ effect: "allow", kind: "command", pattern }))
  return { "people/minh/rules.yaml": stringify({ rules }) }
}

/** Starts minh's chat in `h.folder`, opened by the CEO, and waits for its first turn; returns its id. */
async function chat(h: HarnessOffice): Promise<string> {
  const { id } = await h.harness.startSession("minh", h.folder, { openedBy: CEO })
  await waitFor(() => status(h, id) === "idle", { what: "the first turn" })
  return id
}

/** Waits until session `id` is idle with `text` among its replies. */
async function replied(h: HarnessOffice, id: string, text: string): Promise<void> {
  await waitFor(() => texts(h, id).includes(text) && status(h, id) === "idle", { what: `the reply ${text}` })
}

/** Session `id`'s instruments, as the office lists them. */
function listed(h: HarnessOffice, id: string): Instrument[] {
  return h.office.instruments.list(id)
}

/** The folder of session `id`'s shell `shell`'s record. */
function recordOf(h: HarnessOffice, id: string, shell: string): string {
  return path.join(h.office.paths.sessionDir(id), "terminal", shell)
}

/** Writes a line to fifo `fifo` and closes it, ending a reader's `cat`, once the reader holds it open: until then a
 *  nonblocking open for writing fails with ENXIO. */
async function release(fifo: string): Promise<void> {
  const open = (): { fd: number } | null => {
    try {
      return { fd: fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENXIO") return null
      throw error
    }
  }
  const { fd } = await waitFor(open, { what: `a reader of ${path.basename(fifo)}` })
  try {
    fs.writeSync(fd, "go\n")
  } finally {
    fs.closeSync(fd)
  }
}

/** The tool parts of session `id`'s messages. */
async function tools(h: HarnessOffice, id: string): Promise<ToolPart[]> {
  return (await h.harness.messages(id)).flatMap((m) => m.parts.filter((p): p is ToolPart => p.type === "tool"))
}

sandboxed("an employee's command runs in a pipes shell listed as the session's instrument, its record in the session's terminal folder", async () => {
  const fake = await fakeLlm()
  fake.script(term("call_echo", "run", { command: "echo hello-there", why: "greets" }), said("call_echo", "Said it."))
  const h = await makeHarness(fake)
  const id = await chat(h)
  await h.harness.prompt(id, "say hello")
  await replied(h, id, "Said it.")
  expect(result(fake, "call_echo")).toMatchObject({ shell: "shell 1", status: "idle", exit: 0, output: "$ echo hello-there\nhello-there\n" })
  const [shell] = listed(h, id)
  expect(shell).toMatchObject({
    session_id: id, kind: "terminal", name: "shell 1", driver: "minh", profile: "workspace", interactive: false,
    size: null, status: "idle", command: null,
  })
  // Its record, in the session's own terminal folder.
  expect(readRecord(recordOf(h, id, shell!.id))).toMatchObject({
    id: shell!.id, name: "shell 1", profile: "workspace", driver: "minh", state: "running",
    commands: [{ command: "echo hello-there", by: "minh", exit: 0 }],
  })
  expect(fs.readFileSync(path.join(recordOf(h, id, shell!.id), "output.log"), "utf8")).toContain("hello-there")
  // The office published it and its output as live events.
  const events = h.lives.filter((e) => e.session_id === id)
  expect(events.some((e) => e.type === "instrument.updated" && (e.data as Instrument).id === shell!.id)).toBe(true)
  expect(events.some((e) => e.type === "instrument.output")).toBe(true)
  // The run's log keeps the call, the gate's note on why it ran, and the reply.
  const [call] = await toolResults(h, id)
  expect(call).toMatchObject({ name: "terminal_run", arguments: { command: "echo hello-there" }, closed: null })
  expect(call!.note).toBeString()
})

sandboxed("the approver's Ctrl-C in the shell stops its command, and its end note wakes the agent", async () => {
  const fake = await fakeLlm()
  fake.script(
    term("call_sleep", "run", { command: "sleep 30.71", why: "waits", wait: 1 }),
    said("call_sleep", "It's running."),
    { match: "`sleep 30.71` ended with no exit code", content: "It ended." },
  )
  const h = await makeHarness(fake, { files: allowing("sleep *") })
  const id = await chat(h)
  await h.harness.prompt(id, "wait a while")
  await replied(h, id, "It's running.")
  // It moved to the background after its second, signed by its shell's commands.
  expect(raw(fake, "call_sleep")).toStartWith("Still running in the background as `shell 1 cmd 1`")
  const [shell] = listed(h, id)
  expect(shell).toMatchObject({ status: "running", command: "sleep 30.71" })
  const sleeping = await ownSleepers("30.71")
  expect(sleeping).toHaveLength(1)
  // The instrument route's Ctrl-C, which only the approver may send.
  h.office.instruments.get(id, shell!.id)!.interrupt()
  expect(await ended(sleeping)).toBe(true)
  await replied(h, id, "It ended.")
  expect(listed(h, id)[0]?.status).toBe("idle")
})

sandboxed("Esc stops the agent, and the command its call waited on moves to the background and runs on", async () => {
  const fake = await fakeLlm()
  fake.script(term("call_sleep", "run", { command: "sleep 30.72", why: "waits", wait: 120 }))
  const h = await makeHarness(fake, { files: allowing("sleep *") })
  const id = await chat(h)
  await h.harness.prompt(id, "wait a while")
  await waitFor(() => listed(h, id)[0]?.status === "running", { what: "the command" })
  const sleeping = await ownSleepers("30.72")
  expect(sleeping).toHaveLength(1)
  await h.harness.interrupt(id)
  await waitFor(() => status(h, id) === "idle" && !running(h.registry, id), { what: "the turn's end" })
  const [tool] = await tools(h, id)
  expect(tool).toMatchObject({ tool: "terminal_run", state: "completed" })
  expect(String(tool!.output)).toStartWith("Still running in the background as `shell 1 cmd 1`")
  expect(listed(h, id).map((s) => s.status)).toEqual(["running"])
  expect(fake.requests()).toHaveLength(1)
  // End stops it: the run's end cancels its background calls, and the shells close.
  await h.harness.end(id)
  expect(await ended(sleeping)).toBe(true)
  const shell = h.office.paths.sessionDir(id)
  const [record] = fs.readdirSync(path.join(shell, "terminal"))
  const commands = () => readRecord(path.join(shell, "terminal", record!))!.commands
  await waitFor(() => commands()[0]?.exit !== undefined, { what: "its exit in the record" })
  expect(commands()).toMatchObject([{ exit: null }])
})

test("a command that ends after the agent's next turn has begun keeps the run and call it started in", async () => {
  const dir = tempDir()
  const pipes = fakePipes(dir)
  const folder = path.join(dir, "session")
  const terminal = new EmployeeTerminal({
    shells: pipes.shells,
    sessionId: "S1",
    person: "minh",
    folder,
    instruments: new Instruments(() => {}),
    mode: () => "auto",
  })
  // Each run's gate let its command run, as an allow rule does.
  const { perms } = permissions({ mode: "ask" })
  const allowed = (command: string) => {
    const plan = terminal.plan("run", { command, why: "x" })
    if (!plan.decide) throw new Error("the terminal has nothing to decide")
    return decidedFor(plan, false)
  }
  const ledger = new Map([
    ["r1/n/1/0", allowed("make long")],
    ["r2/n/1/0", allowed("echo next")],
  ])
  const gated = { ...perms, decided: (callId: string | undefined) => ledger.get(callId ?? "") ?? null }
  terminal.bind(gated)
  const run = terminal.tools().run
  expect(json(await run.call({ command: "make long", why: "x", wait: 0 }, { callId: "r1/n/1/0" }))).toMatchObject({
    status: "running",
  })
  // The next turn's run is built while the command goes on: what it runs is its own.
  terminal.bind(gated)
  expect(json(await run.call({ command: "echo next", why: "x" }, { callId: "r2/n/1/0" }))).toMatchObject({ exit: 0 })
  pipes.end("make long", 0)
  const records = path.join(folder, "terminal")
  const commands = () =>
    fs.readdirSync(records).flatMap((id) => readRecord(path.join(records, id))!.commands)
      .map(({ command, run, call, exit }) => ({ command, run, call, exit }))
      .sort((a, b) => a.command.localeCompare(b.command))
  await waitFor(() => commands().every((c) => c.exit === 0), { what: "the long command's end" })
  expect(commands()).toEqual([
    { command: "echo next", run: "r2", call: "r2/n/1/0", exit: 0 },
    { command: "make long", run: "r1", call: "r1/n/1/0", exit: 0 },
  ])
  await terminal.close()
})

sandboxed("a command the agent was told is running goes on after Esc, and the agent reads it later", async () => {
  const fake = await fakeLlm()
  // It runs until the test writes to the fifo `gate`.
  const command = "cat gate && echo finished"
  fake.script(
    term("call_run", "run", { command, why: "takes a while", wait: 0 }),
    term("call_wait", "read", { shell: "shell 1", wait: 120 }, `"tool_call_id":"call_run"`),
    // After Esc its end note waits for the person's next message, and goes with it: one turn reads both.
    term("call_later", "read", { shell: "shell 1", wait: 30 }, "is it done"),
    said("call_later", "It finished."),
  )
  // The order that raced: Esc lands while the agent's read is on its way to the terminal, which holds it until the
  // test releases it, once Esc is done.
  let arrived = false
  let letThrough!: () => void
  const held = new Promise<void>((resolve) => (letThrough = resolve))
  const own = EmployeeTerminal.prototype.tools
  const spy = spyOn(EmployeeTerminal.prototype, "tools").mockImplementation(function (this: EmployeeTerminal) {
    const shells = own.call(this)
    const read = shells.read
    const call: typeof read.call = async (args, options) => {
      if (args.wait === 120) {
        arrived = true
        await held
      }
      return await read.call(args, options)
    }
    return { ...shells, read: { ...read, call } }
  })
  onTestFinished(() => spy.mockRestore())
  const h = await makeHarness(fake, { files: allowing("cat *") })
  const gate = path.join(h.folder, "gate")
  execFileSync("mkfifo", [gate], { env: { PATH: "/usr/bin:/bin" } })
  const id = await chat(h)
  await h.harness.prompt(id, "start it")
  const reading = async () => (await tools(h, id)).some((p) => p.call_id === "call_wait" && p.state === "running")
  await waitFor(reading, { what: "the agent's read" })
  await waitFor(() => arrived, { what: "the agent's read at the office" })
  // Esc cuts off the read, even one that reaches the terminal after it, never the command its run's reply said is
  // running.
  await h.harness.interrupt(id)
  letThrough()
  await waitFor(() => status(h, id) === "idle" && !running(h.registry, id), { what: "the turn's end" })
  expect(listed(h, id)[0]).toMatchObject({ status: "running", command })
  await release(gate)
  await waitFor(() => listed(h, id)[0]?.status === "idle", { timeout: 15_000, what: "the command's end" })
  await h.harness.prompt(id, "is it done?")
  await replied(h, id, "It finished.")
  const later = result(fake, "call_later")!
  expect(later).toMatchObject({ shell: "shell 1", status: "idle", exit: 0 })
  expect(later.output).toContain("finished")
  // The note and the message reached the model together, the note once.
  const read = JSON.stringify(fake.requests().at(-2)!.messages)
  expect(read).toContain("is it done?")
  expect(read.split(`\`${command}\` ended, exit 0`)).toHaveLength(2)
  // Its record got its exit when it ended, after the agent's wait.
  expect(readRecord(recordOf(h, id, listed(h, id)[0]!.id))!.commands).toMatchObject([{ command, exit: 0 }])
})

sandboxed("End closes the session's shells and removes their listings", async () => {
  const fake = await fakeLlm()
  fake.script(term("call_sleep", "run", { command: "sleep 30.75", why: "waits", wait: 0 }), said("call_sleep", "Started."))
  const h = await makeHarness(fake, { files: allowing("sleep *") })
  const id = await chat(h)
  await h.harness.prompt(id, "start it")
  await replied(h, id, "Started.")
  const [shell] = listed(h, id)
  expect(shell).toMatchObject({ status: "running" })
  const sleeping = await ownSleepers("30.75")
  expect(sleeping).toHaveLength(1)
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  expect(await ended(sleeping)).toBe(true)
  await waitFor(() => listed(h, id).length === 0, { what: "the listing's removal" })
  expect(h.lives.some((e) => e.type === "instrument.removed" && e.session_id === id)).toBe(true)
  expect(readRecord(recordOf(h, id, shell!.id))!.state).toBe("ended")
})

sandboxed("the approvals' re-check reads the terminal's where, and a shell's start doesn't loop through the actor", async () => {
  const fake = await fakeLlm()
  const [a, b] = ["make && touch a.txt", "make && touch b.txt"]
  fake.script(
    { match: CHAT, tool_calls: [a, b].map((command, i) => ({ id: `call_${i}`, name: "terminal_run", arguments: { command, why: "builds" } })) },
    verdict(a, "ask", "runs the build"),
    verdict(b, "ask", "runs the build"),
    { match: `"tool_call_id":"call_1"`, content: "Built both." },
  )
  const h = await makeHarness(fake)
  fs.writeFileSync(path.join(h.folder, "Makefile"), "all:\n\ttrue\n")
  const id = await chat(h)
  await h.harness.prompt(id, "build it twice")
  const open = () => h.store.listQuestions({ sessionId: id, status: "open", source: "approval" })
  // The reply's later call waits behind the open card, as yian holds it.
  await waitFor(() => open().length === 1 && status(h, id) === "waiting", { what: "the first card" })
  // Auto's check was told the shell runs on the workspace profile, in the session's folder.
  const asked = fake.requests().map((r) => JSON.stringify(r.messages)).filter((text) => text.includes("<command>"))
  expect(asked).toHaveLength(1)
  expect(asked[0]).toContain("<profile>workspace</profile>")
  expect(asked[0]).toContain(`<folder>${h.folder}</folder>`)
  const first = open().find((q) => q.approval!.action === a)!
  await h.harness.answer(first.id, sessionOption(["make"]), "option", { by: CEO })
  await replied(h, id, "Built both.")
  // With make allowed, b's touch is a file operation in the workspace the terminal's sandbox writes, so the gate let
  // it run once a's card was answered: on the SSH-only reading, which writes nothing, it would have asked.
  expect([fs.existsSync(path.join(h.folder, "a.txt")), fs.existsSync(path.join(h.folder, "b.txt"))]).toEqual([true, true])
  const results = await toolResults(h, id)
  const of = (command: string) => results.find((r) => r.arguments?.command === command)!
  expect([of(a).releaseNote, of(b).note]).toEqual([`approved by @${CEO}`, "an allow rule"])
})

sandboxed("terminal_type into the workspace shell is refused", async () => {
  const fake = await fakeLlm()
  fake.script(
    term("call_echo", "run", { command: "echo ready", why: "starts a shell" }),
    term("call_type", "type", { shell: "shell 1", text: "y", why: "answers" }, `"tool_call_id":"call_echo"`),
    said("call_type", "It takes no input."),
  )
  const h = await makeHarness(fake)
  const id = await chat(h)
  await h.harness.prompt(id, "answer it")
  await replied(h, id, "It takes no input.")
  expect(result(fake, "call_type")).toMatchObject({ shell: "shell 1", refused: "this shell takes no input" })
  expect(h.store.listQuestions({ sessionId: id })).toEqual([])
})

test("a call's recorded command is found by its id; none holding it means it never started, unless a record can't be read", () => {
  const folder = tempDir()
  const records = path.join(folder, "terminal")
  // No shell yet, so no folder.
  expect(recordedCommand(folder, "r/n/1/0")).toBeNull()
  fs.mkdirSync(records, { mode: 0o700 })
  const record = new InstrumentRecord(path.join(records, "sh_1"), {
    id: "sh_1", name: "shell 1", kind: "terminal", profile: "workspace", driver: "minh", started: "2026-12-13T00:00:00Z",
  })
  record.command("make all", "minh", "r/n/1/0")
  expect(recordedCommand(folder, "r/n/1/0")).toMatchObject({ shell: "shell 1", command: { command: "make all" } })
  expect(recordedCommand(folder, "r/n/2/0")).toBeNull()
  // One that can't be read, or has no meta.json, may hold the call.
  const broken = path.join(records, "sh_2")
  fs.mkdirSync(broken, { mode: 0o700 })
  expect(recordedCommand(folder, "r/n/2/0")).toBeUndefined()
  fs.writeFileSync(path.join(broken, "meta.json"), "{")
  expect(recordedCommand(folder, "r/n/2/0")).toBeUndefined()
  expect(recordedCommand(folder, "r/n/1/0")).toMatchObject({ shell: "shell 1" })
  record.end("ended")
})

sandboxed("a host list's commands take the session's office proxy route, and End releases it", async () => {
  const fake = await fakeLlm()
  fake.script(term("call_env", "run", { command: "echo $HTTPS_PROXY", why: "checks" }), said("call_env", "Checked."))
  const network = { hosts: ["registry.npmjs.org", "https://bad"], localhost: false }
  const h = await makeHarness(fake, {
    files: { ...allowing("echo *"), "people/minh/person.yaml": person("minh", { permissions: { network } }) },
  })
  const proxy = new OfficeProxy({ dir: shortDir, tools: resolveTools({ PATH: process.env.PATH }), track: () => () => {}, log: () => {} })
  onTestFinished(() => proxy.stop())
  const leases: { session: string; hosts: unknown; releases: number }[] = []
  h.office.proxy = {
    lease: (session, grant) => {
      const lease = { session, hosts: grant.rules, releases: 0 }
      leases.push(lease)
      const real = proxy.lease(session, grant)
      return {
        route: () => real.route(),
        onBlocked: (listener) => real.onBlocked(listener),
        hangUps: () => real.hangUps(),
        release: async () => {
          lease.releases += 1
          await real.release()
        },
      }
    },
    stop: () => proxy.stop(),
  }
  const id = await chat(h)
  await h.harness.prompt(id, "check the proxy")
  await replied(h, id, "Checked.")
  const port = process.platform === "linux" ? 3128 : "\\d+"
  expect(result(fake, "call_env")).toMatchObject({
    exit: 0,
    output: expect.stringMatching(new RegExp(`^\\$ echo \\$HTTPS_PROXY\nhttp://${id}:[\\w-]{43}@127\\.0\\.0\\.1:${port}\n$`)),
  })
  const [lease] = leases.filter((l) => l.session === id)
  expect(lease!.hosts).toEqual([{ kind: "name", name: "registry.npmjs.org", port: null }])
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  await waitFor(() => leases.filter((l) => l.session === id).every((l) => l.releases >= 1), { what: "the release" })
})

sandboxed("a host list's commands fail closed in an office with no proxy", async () => {
  const fake = await fakeLlm()
  fake.script(term("call_env", "run", { command: "echo hi", why: "checks" }), said("call_env", "Tried."))
  const network = { hosts: ["registry.npmjs.org"] }
  const h = await makeHarness(fake, {
    files: { ...allowing("echo *"), "people/minh/person.yaml": person("minh", { permissions: { network } }) },
  })
  const id = await chat(h)
  await h.harness.prompt(id, "try it")
  await replied(h, id, "Tried.")
  expect(raw(fake, "call_env")).toContain("a host list needs the office proxy")
  expect(raw(fake, "call_env")).not.toContain("hi\n")
})

/** Makes `h`'s owner one whose home, a temp folder, holds `files`, with `bin` in it on their PATH; returns the home. */
function ownHome(h: HarnessOffice, files: Record<string, string>): string {
  const home = fs.realpathSync(tempDir())
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(home, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text, { mode: 0o755 })
  }
  Object.assign(h.office.guards, { home, path: [path.join(home, "bin")] })
  return home
}

/** Open reads and `deny_read` hold on macOS alone. */
const ON_MAC = process.platform === "darwin"

/** A company where minh may write the project, with `filesystem`'s lists, and `cat` runs unasked. */
function listing(filesystem: Record<string, unknown>): Record<string, unknown> {
  const permissions = { filesystem: { write: "workspace", ...filesystem }, network: false }
  return { "people/minh/person.yaml": person("minh", { permissions }), ...allowing("cat *") }
}

sandboxed("an employee's commands reach the folders their permissions list, and the model is told of them", async () => {
  const root = fs.realpathSync(tempDir())
  const [data, out] = [path.join(root, "data"), path.join(root, "out")]
  for (const dir of [data, out]) fs.mkdirSync(dir)
  fs.writeFileSync(path.join(data, "a"), "listed-text")
  const fake = await fakeLlm()
  fake.script(
    term("call_read", "run", { command: `cat ${data}/a`, why: "reads" }), said("call_read", "Read."),
    term("call_write", "run", { command: `touch ${out}/b`, why: "writes" }, "write it"), said("call_write", "Wrote."),
  )
  const h = await makeHarness(fake, { files: listing({ allow_read: [data], allow_write: [out] }) })
  const id = await chat(h)
  await h.harness.prompt(id, "read it")
  await replied(h, id, "Read.")
  expect(result(fake, "call_read")).toMatchObject({ exit: 0, output: expect.stringContaining("listed-text") })
  // Unasked, as a file made in the workspace is.
  await h.harness.prompt(id, "write it")
  await replied(h, id, "Wrote.")
  expect(result(fake, "call_write")).toMatchObject({ exit: 0 })
  expect(fs.existsSync(path.join(out, "b"))).toBe(true)
  expect(JSON.stringify(fake.requests()[0]!.tools)).toContain("which the owner listed for you")
})

sandboxed("a listing the sandbox refuses opens no folder, is logged, and the chat still runs", async () => {
  const data = fs.realpathSync(tempDir())
  fs.writeFileSync(path.join(data, "a"), "listed-text")
  const fake = await fakeLlm()
  fake.script(term("call_read", "run", { command: `cat ${data}/a`, why: "reads" }), said("call_read", "Tried."))
  const h = await makeHarness(fake, { files: listing({ allow_read: [data, `${data}/`] }) })
  const id = await chat(h)
  await h.harness.prompt(id, "read it")
  await replied(h, id, "Tried.")
  expect(result(fake, "call_read")!.exit).not.toBe(0)
  expect(h.logs.join("\n")).toContain("the terminal opens none of @minh's listed folders")
})

test.if(ON_MAC && sandboxAvailable())("with read: system commands read the owner's home and run their tools, but reach nothing hidden", async () => {
  const fake = await fakeLlm()
  // A script, so the sandbox alone keeps the hidden files out: a command that names one asks first.
  fake.script(term("call_read", "run", { command: "sh read.sh", why: "reads" }), said("call_read", "Read."))
  const h = await makeHarness(fake, {
    files: {
      ...listing({ read: "system", deny_read: ["~/private"] }),
      ...allowing("sh read.sh"),
      "company.yaml": stringify({ name: "test-corp", ceo: CEO, sandbox: { deny_read: ["~/shared"] } }),
    },
  })
  const home = ownHome(h, {
    "notes/a": "ordinary-text", "bin/owned-tool": "#!/bin/sh\necho tool-ran\n",
    ".ssh/id": "hidden-text", "private/k": "hidden-text", "shared/k": "hidden-text",
  })
  fs.writeFileSync(
    path.join(h.folder, "read.sh"),
    "cat ~/notes/a; owned-tool; for f in .ssh/id private/k shared/k; do cat ~/$f || echo no $f; done; touch ~/new\n",
  )
  const id = await chat(h)
  await h.harness.prompt(id, "read it")
  await replied(h, id, "Read.")
  const { output } = result(fake, "call_read") as { output: string }
  for (const text of ["ordinary-text", "tool-ran", "no .ssh/id", "no private/k", "no shared/k"]) expect(output).toContain(text)
  expect(output).not.toContain("hidden-text")
  expect(fs.existsSync(path.join(home, "new"))).toBe(false)
  expect(JSON.stringify(fake.requests())).toContain("read the rest of the machine")
})

/** A company whose minh reads the machine, hidden from `own` and, with everyone, from `company`. */
function hiding(own: string[], company: string[] = []): Record<string, unknown> {
  return {
    ...listing({ read: "system", deny_read: own }),
    "company.yaml": stringify({ name: "test-corp", ceo: CEO, sandbox: { deny_read: company } }),
  }
}

/** The sandbox of a stored session of minh's in `h`'s folder, of kind `kind`. */
async function sandboxOf(h: HarnessOffice, kind: "main" | "side" | "ask") {
  const at = { cwd: h.folder, repo_commit: await h.office.git.head() }
  const main = h.store.createSession(session(at))
  const asked = kind === "ask" ? h.store.addQuestion(question(main.id)) : undefined
  const s = kind === "main" ? main : h.store.createSession(session({ ...at, kind, question_id: asked?.id ?? null }))
  return ((await h.harness.spec(s)).workspace as WorkspaceTools).pipes().sandbox
}

test.each(["main", "side", "ask"] as const)("the sandbox of a %s session hides what the company and the person's deny_read name", async (kind) => {
  const h = await makeHarness(await fakeLlm(), { files: hiding(["~/private"], ["~/shared"]), platform: "darwin" })
  const home = ownHome(h, { "private/k": "", "shared/k": "" })
  const sandbox = await sandboxOf(h, kind)
  expect([...sandbox.denied].sort()).toEqual([path.join(home, "private"), path.join(home, "shared")])
  // Only a session that acts reads the rest of the machine.
  expect(sandbox.open !== null).toBe(kind === "main")
})

test("without read: system a chat still hides its deny_read, and reads only its folder", async () => {
  const h = await makeHarness(await fakeLlm(), { files: listing({ deny_read: ["~/private"] }), platform: "darwin" })
  const home = ownHome(h, { "private/k": "" })
  const sandbox = await sandboxOf(h, "main")
  expect([sandbox.denied, sandbox.open]).toEqual([[path.join(home, "private")], null])
})

test.each([
  ["company", hiding([], ["not-absolute"])],
  ["person", hiding(["not-absolute"])],
])("a chat whose %s deny_read can't be held is refused, writing nothing, and the log alone names the path", async (_by, files) => {
  const h = await makeHarness(await fakeLlm(), { files, platform: "darwin" })
  ownHome(h, {})
  const error = await h.harness.startSession("minh", h.folder, { openedBy: CEO }).catch((e: unknown) => e)
  expect(error).toMatchObject({ status: 422, code: "lint_failed" })
  expect((error as Error).message).not.toContain("not-absolute")
  expect(h.logs.join("\n")).toContain("not-absolute")
  expect(h.store.listSessions()).toEqual([])
  // One stored before the path went wrong gets no sandbox either.
  await expect(sandboxOf(h, "main")).rejects.toMatchObject({ status: 422, code: "lint_failed" })
})

test("a chat in a folder deny_read hides is refused, and one beside it starts", async () => {
  const h = await makeHarness(await fakeLlm(), { files: hiding(["~/private"]), platform: "darwin" })
  const home = ownHome(h, { "private/project/k": "", "project/k": "" })
  const start = (dir: string) => h.harness.startSession("minh", path.join(home, dir), { openedBy: CEO })
  await expect(start("private/project")).rejects.toMatchObject({ status: 422, code: "unsafe_workspace" })
  expect(h.store.listSessions()).toEqual([])
  expect((await start("project")).cwd).toBe(path.join(home, "project"))
})

test("off macOS neither setting is applied, and the log says so once a session", async () => {
  const h = await makeHarness(await fakeLlm(), { files: hiding(["~/private"]), platform: "linux" })
  ownHome(h, { "private/k": "" })
  const sandbox = await sandboxOf(h, "main")
  expect([sandbox.denied, sandbox.open]).toEqual([[], null])
  expect(h.logs.filter((line) => line.includes("aren't applied on this platform"))).toHaveLength(1)
})
