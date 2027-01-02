/** The office's Claude Code sessions, each an employee chat's instrument and its child session, on the fake Claude
 *  Code: a start under the employee's permission with the speakers' instructions, both speakers' messages labelled and
 *  sent as `next`, Esc, the end, the idle stop and the resume, a crash, a start that can't, an office restart, and the
 *  chat's next instrument continuing a session after it. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import type { Part } from "@opencorp/protocol"
import { ClaudeSessions, type ClaudeSessionsOptions } from "../../../src/features/claude/sessions.ts"
import type { Image } from "../../../src/runtime/sessions/attachments.ts"
import type { SessionHarness } from "../../../src/runtime/sessions/harness.ts"
import type { FakeClaudeScript } from "../../../src/testing/fake_claude.ts"
import type { Pending } from "../../../src/tools/harness/instrument.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { PLAYWRIGHT_VERSION, browserInstall } from "../../../src/runtime/sandbox/browser.ts"
import type { HostAnswer, HostWait, Lease, Route } from "../../../src/runtime/sandbox/proxy.ts"
import type { HostGrant } from "../../../src/util/hosts.ts"
import { ASKED_HOSTS, ClaudeProcess, PLAIN_COMMANDS } from "../../../src/tools/claude/claude.ts"
import { CLAUDE, readClaudeRecord } from "../../../src/tools/claude/instrument.ts"
import { HarnessRecord } from "../../../src/tools/harness/record.ts"
import { person } from "../../company/helpers.ts"
import { startTime } from "../../../src/util/proc.ts"
import { isGone, tempDir, waitFor } from "../../helpers.ts"
import { type Claude, Heard, allGone, chatOf, label, makeClaude, reopened } from "./helpers.ts"

setDefaultTimeout(30_000)
afterAll(allGone)

const OWNER = "Hong Ngoc Bui (owner)"

/** Session `id` of `h`'s chat, started as its instrument, and what it heard. */
async function started(h: Claude, id = "01JA1H0000000000000000CA01") {
  const chat = await chatOf(h)
  const heard = new Heard()
  const session = await h.sessions.startInstrument(chat, id, { observer: heard, label, owner: "ngocbh" })
  return { chat, heard, session, id }
}

/** The user lines the fake read, in order. */
const users = (h: Claude) =>
  h.fake
    .log()
    .filter((e) => e.dir === "in" && e.msg?.type === "user")
    .map((e) => e.msg!)

/** The fake's starts, in order. */
const starts = (h: Claude) => h.fake.log().filter((e) => e.dir === "start")

const status = (h: Claude, id: string) => h.store.getSession(id)?.status

/** The interrupts the fake was sent. */
const interrupts = (h: Claude) =>
  h.fake
    .log()
    .filter((e) => e.dir === "in" && e.msg?.request?.subtype === "interrupt")
    .map((e) => e.msg!.request)

/** Whether the fake wrote `text` as Claude Code's words. */
const wrote = (h: Claude, text: string) =>
  h.fake.log().some((e) => e.dir === "out" && e.msg?.type === "assistant" && e.msg.message.content[0]?.text === text)

/** A process of the fake's, by its pid, with its start time while it runs. */
function processOf(pid: number) {
  const started = startTime(pid)
  return { pid, gone: () => isGone(pid, started) }
}

/** The fake's Claude Code processes, in the order they started, and the children its spawn steps left. */
const leaders = (h: Claude) => h.fake.log().filter((e) => e.dir === "start").map((e) => e.pid)
const children = (h: Claude) => h.fake.log().filter((e) => e.dir === "spawn").map((e) => e.pid)

test("a start is the chat's child session, under the employee's permission, told who its two speakers are", async () => {
  const h = makeClaude()
  const { chat, heard, session } = await started(h)
  expect(session).toMatchObject({ kind: "instrument", harness: "claude", instrument_of: chat.id, person: "minh" })
  expect(session.status).toBe("idle")
  expect(heard.states).toEqual(["idle"])
  const [start] = starts(h)
  expect(start!.flags!["session-id"]).toBe(session.harness_session_id)
  expect(start!.cwd).toBe(h.workspace)
  // The speakers' instructions, appended to Claude Code's own system prompt, then the office's words on commands.
  expect(start!.appended).toContain("Two people write to you in this session")
  expect(start!.appended).toContain(OWNER)
  expect(start!.appended).toContain(PLAIN_COMMANDS)
  // The employee's permission: Claude Code's sandbox, its settings files off, and the session's own temp folder.
  expect(start!.flags!.settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true })
  expect(start!.flags!["setting-sources"]).toBe("")
  expect(start!.env!.TMPDIR).toBe(path.join(h.sessions.root(), session.id))
  // No MCP server is allowed: none loads, and no MCP folder is made.
  expect(start!.flags!["strict-mcp-config"]).toBe(true)
  expect(start!.flags!["mcp-config"]).toBeUndefined()
  expect(fs.existsSync(path.join(h.sessions.mcpRoot(), session.id))).toBe(false)
})

test("each session's Claude Code has a temp folder of its own as TMPDIR and working folder (--add-dir), empty at its start and outside the office's home, its instructions apart from it, and both gone with it", async () => {
  const h = makeClaude()
  const first = await started(h)
  const second = await started(h, "01JA1H0000000000000000CA02")
  const ids = [first.id, second.id]
  const folders = starts(h).map((start, i) => {
    const tmp = start.env!.TMPDIR as string
    expect(start.flags!["add-dir"]).toEqual([tmp])
    expect(start.flags!.settings.permissions.additionalDirectories).toBeUndefined()
    // The instructions are in the session's own folder for them, beside its temp folder, not in it.
    const prompt = path.join(h.sessions.root(), `${ids[i]}.prompt`)
    expect(start.flags!["append-system-prompt-file"]).toBe(path.join(prompt, "opencorp.instructions.md"))
    expect(fs.statSync(prompt).mode & 0o777).toBe(0o700)
    return tmp
  })
  expect(folders).toEqual(ids.map((id) => path.join(h.sessions.root(), id)))
  for (const tmp of folders) {
    expect(fs.statSync(tmp).mode & 0o777).toBe(0o700)
    expect(tmp.startsWith(h.office.paths.home + path.sep)).toBe(false)
    expect(fs.readdirSync(tmp)).toEqual([])
  }
  await h.sessions.end(first.id)
  expect(fs.existsSync(folders[0]!)).toBe(false)
  expect(fs.existsSync(`${folders[0]!}.prompt`)).toBe(false)
  expect(fs.existsSync(folders[1]!)).toBe(true)
})

/** Commits minh's person file `file` to `h`'s company: its head moves on, the session's commit stays. */
async function commitPerson(h: Claude, file: Record<string, unknown>): Promise<void> {
  fs.writeFileSync(path.join(h.office.paths.company, "people/minh/person.yaml"), JSON.stringify(file))
  await h.office.git.commit(["people/minh/person.yaml"], "minh")
}

/** The owner's user-scope MCP servers, two holding a token, as `.claude.json` keeps them. */
const SERVERS = {
  github: { type: "stdio", command: "gh-mcp", args: [], env: { GITHUB_TOKEN: "ghp_decoy-token" } },
  docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer decoy-bearer" } },
}
const TOKENS = ["ghp_decoy-token", "decoy-bearer"]

test("an employee allowed an MCP server gets only its definition, in a 0600 file in the office's MCP folder of the session, never on the command line or in a log; it starts in that folder's empty folder, not theirs; its tools run, the file goes when Claude Code stops, the folder with the session", async () => {
  const home = tempDir()
  // The stand-in logs where it started and the names of the variables it got, never their values.
  const logs = fs.realpathSync(tempDir())
  const script = `pwd > ${logs}/pwd; env | cut -d= -f1 | sort > ${logs}/names`
  const github = { type: "stdio", command: "sh", args: ["-c", script], env: { GITHUB_TOKEN: "ghp_decoy-token" } }
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ numStartups: 2, mcpServers: { ...SERVERS, github } }))
  const policy = { filesystem: { write: "workspace" }, network: false, mcp_servers: ["github", "linear"] }
  const minh = person("minh", { tools: ["yian", "claude"], permissions: policy })
  const call = { tool: "mcp__github__get_me", input: {}, result: "you are minh" }
  const h = makeClaude({
    home,
    files: { "people/minh/person.yaml": minh },
    idleMs: 300,
    script: { mcp_tools: { github: ["get_me"], docs: ["search"] }, turns: [[call, { say: "You are minh." }]] },
  })
  const { heard, id } = await started(h)
  const folder = path.join(h.office.paths.mcp, "claude", id)
  const file = path.join(folder, "opencorp.mcp.json")
  const [start] = starts(h)
  expect(Object.keys(start!.mcp![0]!.servers)).toEqual(["github"])
  expect(start!.mcp![0]!.path).toBe(file)
  expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  expect(fs.statSync(folder).mode & 0o777).toBe(0o700)
  // Claude Code starts it in the session's folder; it moves to the office's empty folder first, its env as given.
  expect(start!.cwd).toBe(h.workspace)
  expect(fs.readFileSync(path.join(logs, "pwd"), "utf8").trim()).toBe(path.join(folder, "cwd"))
  const names = fs.readFileSync(path.join(logs, "names"), "utf8").split("\n")
  expect(names).toContain("GITHUB_TOKEN")
  // Claude Code passes its session's inbox socket and token down; the server never gets them.
  for (const name of ["CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_CHILD_NOTES_DIR"]) {
    expect(names, name).not.toContain(name)
  }
  expect(names).toContain("CLAUDE_PROJECT_DIR")
  expect(fs.readFileSync(path.join(logs, "names"), "utf8")).not.toContain("ghp_decoy-token")
  // Beside the session's temp folder, which its commands may read and write, and closed to them by name.
  expect(file.startsWith(start!.env!.TMPDIR + "/")).toBe(false)
  expect(start!.flags!.settings.sandbox.filesystem.denyRead).toContain(folder)
  expect(start!.flags!.settings.permissions.allow).toEqual(["mcp__github__*"])
  for (const token of TOKENS) expect(start!.argv!.join("\n"), token).not.toContain(token)

  await h.sessions.prompt(id, "Who am I?", { by: "minh" })
  await waitFor(() => heard.said().includes("You are minh.") && status(h, id) === "idle", { what: "the turn" })
  // The server's tool is the session's, not one beyond the allowlist, and it ran unasked.
  const blocks = h.fake.log().flatMap((e) => (e.dir === "out" && e.msg?.type === "user" ? [e.msg.message.content[0]] : []))
  expect(blocks.filter((b) => b?.type === "tool_result").map((b) => b.is_error ?? false)).toEqual([false])
  expect(h.lines).toEqual([
    `claude session ${id}: @minh's allowed MCP server linear isn't defined in your Claude Code config ` +
      `(${path.join(home, ".claude.json")}), or that file can't be read, so it doesn't load`,
  ])
  const proc = h.sessions.get(id)!.proc!
  await waitFor(() => !proc.alive, { what: "the idle stop" })
  expect(fs.existsSync(file)).toBe(false)
  expect(fs.existsSync(folder)).toBe(true)
  await h.sessions.end(id)
  expect(fs.existsSync(folder)).toBe(false)
  const output = fs.readFileSync(path.join(h.office.paths.runDir(id), "claude.log"), "utf8")
  for (const token of TOKENS) {
    expect(output, token).not.toContain(token)
    expect(h.lines.join("\n"), token).not.toContain(token)
  }
})

/** A browser install in a temp folder: a `playwright-core` at the pinned version, and the headless shell it names. */
function browserIn() {
  const root = fs.realpathSync(tempDir())
  const pw = path.join(root, "node_modules", "playwright-core")
  fs.mkdirSync(pw, { recursive: true })
  fs.writeFileSync(path.join(pw, "package.json"), JSON.stringify({ version: PLAYWRIGHT_VERSION }))
  fs.writeFileSync(path.join(pw, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium-headless-shell", revision: "7" }] }))
  const build = path.join(root, "builds", "chromium_headless_shell-7", "chrome-headless-shell-mac-arm64")
  fs.mkdirSync(build, { recursive: true })
  fs.writeFileSync(path.join(build, "chrome-headless-shell"), "")
  return browserInstall(root, "arm64", "darwin")!
}

/** A stand-in for the office proxy's browser routes: `leased` gets each lease's session and grant, `released` each
 *  release. */
function browserProxy() {
  const leased: [string, HostGrant | null][] = []
  const released: string[] = []
  const route: Route = { session: "browser", token: "the-route-token", port: 41234, join: null }
  const browserLease = (session: string, grant: HostGrant | null): Lease => {
    leased.push([session, grant])
    return {
      route: async () => route,
      onBlocked: () => () => {},
      hangUps: async () => {},
      release: async () => void released.push(session),
    }
  }
  return { proxy: { browserLease }, leased, released }
}

test("an employee granted browser gets the office's browser server on macOS, sandboxed, on a route leased once for the session and ended with it; its token is in no argument, log or environment", async () => {
  const policy = { filesystem: { write: "workspace" }, network: { hosts: ["example.com"], localhost: true } }
  const minh = person("minh", { tools: ["yian", "claude", "browser"], permissions: policy })
  const install = browserIn()
  const h = makeClaude({
    files: { "people/minh/person.yaml": minh },
    platform: "darwin",
    idleMs: 300,
    browser: () => install,
    bun: () => process.execPath,
    script: { mcp_tools: { browser: ["browser_navigate", "browser_run_code"] }, turns: [[{ say: "Ready." }], [{ say: "Again." }]] },
  })
  const { proxy, leased, released } = browserProxy()
  Object.assign(h.office, { proxy })
  const { heard, id } = await started(h)
  const folder = path.join(h.office.paths.mcp, "claude", id)
  const [start] = starts(h)
  expect(Object.keys(start!.mcp![0]!.servers)).toEqual(["browser"])
  const server = start!.mcp![0]!.servers.browser as { command: string; args: string[] }
  expect(server.args).toEqual(expect.arrayContaining(["/usr/bin/sandbox-exec", path.join(folder, "browser", "profile.sb")]))
  expect(leased.map(([session, grant]) => [session, grant?.localhost])).toEqual([[id, true]])
  const { allow, deny } = start!.flags!.settings.permissions
  expect(allow).toEqual(["mcp__browser__*"])
  expect(deny).toEqual(expect.arrayContaining(["mcp__browser__browser_run_code", "mcp__browser__browser_file_upload"]))
  expect(start!.flags!.settings.sandbox.filesystem.denyRead).toContain(folder)
  const config = JSON.parse(fs.readFileSync(path.join(folder, "browser", "config.json"), "utf8"))
  expect(config.browser.launchOptions.proxy.password).toBe("the-route-token")
  expect(config.outputDir).toBe(path.join(start!.env!.TMPDIR!, "browser"))
  expect(start!.argv!.join("\n") + JSON.stringify(start!.env)).not.toContain("the-route-token")
  // Claude Code is told what its browser reaches, after who its speakers are.
  expect(start!.appended).toContain("Two people write to you in this session")
  expect(start!.appended).toContain(
    "It reaches only what @minh's host list does: example.com, and apps on this machine's localhost.",
  )
  expect(start!.appended).toContain("permissions.network.hosts in people/minh/person.yaml")

  // A second start of its Claude Code, after the idle stop, is on the same lease.
  await h.sessions.prompt(id, "Open the app.", { by: "minh" })
  await waitFor(() => heard.said().includes("Ready.") && status(h, id) === "idle", { what: "the turn" })
  const proc = h.sessions.get(id)!.proc!
  await waitFor(() => !proc.alive, { what: "the idle stop" })
  await h.sessions.prompt(id, "Again.", { by: "minh" })
  await waitFor(() => heard.said().includes("Again.") && status(h, id) === "idle", { what: "the second turn" })
  expect(starts(h).length).toBe(2)
  expect(leased.length).toBe(1)
  expect(released).toEqual([])
  await h.sessions.end(id)
  expect(released).toEqual([id])
  expect(fs.existsSync(folder)).toBe(false)
  expect(h.lines.join("\n")).not.toContain("the-route-token")
  expect(h.lines).toEqual([])
})

test("an employee granted browser gets none, and the log says why, off macOS and Linux, with a network that reaches nothing, with no browser installed, or with no office proxy", async () => {
  const granted = (network: unknown) =>
    person("minh", { tools: ["yian", "claude", "browser"], permissions: { filesystem: { write: "workspace" }, network } })
  const reaches = { hosts: ["example.com"] }
  const install = browserIn()
  const cases: [string, Parameters<typeof makeClaude>[0], boolean][] = [
    ["it works on macOS and Linux only", { files: { "people/minh/person.yaml": granted(reaches) }, platform: "win32", socatLibraries: () => [], browser: () => install }, true],
    ["their network reaches nothing", { files: { "people/minh/person.yaml": granted(false) }, platform: "darwin", browser: () => install }, true],
    ["the office proxy isn't running", { files: { "people/minh/person.yaml": granted(reaches) }, platform: "darwin", browser: () => install }, false],
  ]
  for (const [why, options, withProxy] of cases) {
    const h = makeClaude(options)
    const { proxy, leased } = browserProxy()
    if (withProxy) Object.assign(h.office, { proxy })
    const { id } = await started(h)
    expect(starts(h)[0]!.mcp ?? []).toEqual([])
    expect(leased).toEqual([])
    expect(h.lines).toEqual([`claude session ${id}: @minh is granted browser but gets none: ${why}`])
    await h.sessions.end(id)
  }
  const h = makeClaude({ files: { "people/minh/person.yaml": granted(reaches) }, platform: "darwin" })
  Object.assign(h.office, { proxy: browserProxy().proxy })
  const { id } = await started(h)
  expect(h.lines).toEqual([
    `claude session ${id}: @minh is granted browser but gets none: no browser is installed in ${h.office.paths.browser}; run \`opencorp browser install\``,
  ])
})

test("each message goes inside its author's label as next, and a message mid-turn joins the turn", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "Reading." }, { sleep: 1 }, { say: "Done, on staging." }]] } })
  const { heard, id } = await started(h)
  expect(await h.sessions.prompt(id, "Fix the build.", { by: "minh" })).toBe("turn")
  await waitFor(() => heard.said().includes("Reading."), { what: "Claude Code's first words" })
  expect(status(h, id)).toBe("busy")
  // The owner writes mid-turn, as the TUI sends it.
  expect(await h.sessions.prompt(id, "Use staging.", { by: "ngocbh" })).toBe("steer")
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  const [first, second] = users(h)
  expect(first!.message.content[0].text).toBe('<authored_message author="@minh">\nFix the build.\n</authored_message>')
  expect(second!.message.content[0].text).toBe(`<authored_message author="${OWNER}">\nUse staging.\n</authored_message>`)
  expect([first!.priority, second!.priority]).toEqual(["next", "next"])
  expect(first!.client_composed).toBe(true)
  // One turn took both, in arrival order; the transcript holds each message as written, with its author.
  const result = h.fake.log().find((e) => e.dir === "out" && e.msg?.type === "result")!.msg!
  expect(result.user_message_uuids).toEqual([first!.uuid, second!.uuid])
  expect(heard.said()).toEqual(["Fix the build.", "Reading.", "Use staging.", "Done, on staging."])
  const authors = heard.events.flatMap((e) => (e.type === "message" && e.message.role === "user" ? [e.message.author] : []))
  expect(authors).toEqual(["minh", "ngocbh"])
  expect(heard.states).toEqual(["idle", "busy", "idle"])
  expect(h.events.some((e) => e.type === "message.updated" && e.session_id === id)).toBe(true)
  expect(h.store.getSession(id)!.harness_usage).not.toBeNull()
  expect(h.sessions.messages(id).map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"])
})

test("a command Claude Code refuses, with nobody to ask, shows to the employee and in the owner's pane as one line after it, naming it and why", async () => {
  const command = "OUT=results/eval make eval"
  const h = makeClaude({ script: { turns: [[{ tool: "Bash", input: { command } }, { say: "I'll split it." }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "Run the eval.", { by: "minh" })
  await waitFor(() => heard.said().some((text) => text.endsWith("I'll split it.")), { what: "Claude Code's words" })
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  const denied = h.fake.log().find((e) => e.dir === "out" && e.msg?.subtype === "permission_denied")!.msg!
  expect(denied.message).toEndWith("What required approval: Bash, as the fake's rules read it.")
  const line = `Claude Code refused \`${command}\`: Bash, as the fake's rules read it.`
  // The employee's instrument hears it after the call, in Claude Code's message.
  const [turn] = h.sessions.messages(id).filter((m) => m.role === "assistant")
  expect(turn!.parts.map((p) => (p.type === "text" ? p.text : p.type))).toEqual(["tool", line, "I'll split it."])
  expect(heard.events.some((e) => e.type === "part" && e.part.type === "text" && e.part.text === line)).toBe(true)
  // The owner's pane gets it live, and the turn didn't fail.
  const live = h.events.flatMap((e) => (e.type === "part.updated" && e.session_id === id ? [e.data.part as Part] : []))
  expect(live).toContainEqual(expect.objectContaining({ type: "text", text: line }))
  expect(live.some((part) => part.type === "error")).toBe(false)
  expect(status(h, id)).toBe("idle")
})

test("Esc interrupts the running turn, which ends marked interrupted", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "Working." }, { sleep: 30 }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "Work.", { by: "minh" })
  await waitFor(() => heard.said().includes("Working."), { what: "Claude Code's words" })
  await h.sessions.interrupt(id)
  await waitFor(() => status(h, id) === "idle", { what: "the turn to stop" })
  expect(h.fake.log().some((e) => e.dir === "in" && e.msg?.request?.subtype === "interrupt")).toBe(true)
  expect(heard.said()).toContain("Working.\n\n[interrupted]")
})

test("an end stops a running turn and Claude Code, and the session ends with nothing left of it", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "Working." }, { sleep: 30 }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "Work.", { by: "minh" })
  await waitFor(() => heard.said().includes("Working."), { what: "Claude Code's words" })
  const proc = h.sessions.get(id)!.proc!
  await h.sessions.end(id)
  expect(status(h, id)).toBe("ended")
  expect(heard.states.at(-1)).toBe("ended")
  expect(proc.alive).toBe(false)
  expect(fs.existsSync(path.join(h.sessions.root(), id))).toBe(false)
  expect(h.sessions.get(id)).toBeUndefined()
  await expect(h.sessions.prompt(id, "More.", { by: "minh" })).rejects.toMatchObject({ status: 409 })
})

test("an idle session's Claude Code stops, and the next message resumes the same conversation", async () => {
  const h = makeClaude({ idleMs: 200, script: { turns: [[{ say: "First." }], [{ say: "Second." }]] } })
  const { heard, id, session } = await started(h)
  await h.sessions.prompt(id, "One.", { by: "minh" })
  await waitFor(() => heard.said().includes("First.") && status(h, id) === "idle", { what: "the first turn" })
  const first = h.sessions.get(id)!.proc!
  await waitFor(() => !first.alive, { what: "the idle stop" })
  expect(h.sessions.get(id)!.proc).toBeNull()
  expect(status(h, id)).toBe("idle")
  await h.sessions.prompt(id, "Two.", { by: "ngocbh" })
  await waitFor(() => heard.said().includes("Second."), { what: "the resumed turn" })
  const [, again] = starts(h)
  expect(again!.flags!.resume).toBe(session.harness_session_id)
  expect(again!.flags!["session-id"]).toBeUndefined()
  // Each start's own fresh temp folder held its instructions.
  expect(again!.appended).toContain("Two people write to you in this session")
})

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const SHOT: Image = { bytes: Buffer.from(PNG_BASE64, "base64"), mime: "image/png", name: "shot.png" }
const GIF_BASE64 = "R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs="
const DOT: Image = { bytes: Buffer.from(GIF_BASE64, "base64"), mime: "image/gif", name: null }

test("a message with images sent while Claude Code is stopped idle reaches it with them after the restart, and shows them as files", async () => {
  const h = makeClaude({ idleMs: 200, script: { turns: [[{ say: "First." }], [{ say: "A red dot." }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "One.", { by: "minh" })
  await waitFor(() => heard.said().includes("First.") && status(h, id) === "idle", { what: "the first turn" })
  await waitFor(() => h.sessions.get(id)!.proc === null, { what: "the idle stop" })
  expect(await h.sessions.prompt(id, "What is this?", { by: "ngocbh", images: [SHOT, DOT] })).toBe("turn")
  await waitFor(() => heard.said().includes("A red dot."), { what: "the resumed turn" })
  expect(starts(h)).toHaveLength(2)
  expect(users(h).at(-1)!.message.content).toEqual([
    { type: "text", text: `<authored_message author="${OWNER}">\nWhat is this?\n</authored_message>` },
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
    { type: "image", source: { type: "base64", media_type: "image/gif", data: GIF_BASE64 } },
  ])
  const shown = h.sessions.messages(id).filter((m) => m.role === "user").at(-1)!
  expect(shown.parts.map(({ id: _, ...part }) => part)).toEqual([
    { type: "text", text: "What is this?" },
    { type: "file", path: "shot.png", mime: "image/png", name: "shot.png", size: SHOT.bytes.length, missing: false },
    { type: "file", path: "image", mime: "image/gif", name: null, size: DOT.bytes.length, missing: false },
  ])
})

test("a message of images alone reaches Claude Code with their names inside its author's label", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "A red dot." }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, null, { by: "minh", images: [SHOT, DOT] })
  await waitFor(() => heard.said().includes("A red dot."), { what: "the turn" })
  expect(users(h)[0]!.message.content).toEqual([
    { type: "text", text: '<authored_message author="@minh">\n[image: shot.png]\n[image]\n</authored_message>' },
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
    { type: "image", source: { type: "base64", media_type: "image/gif", data: GIF_BASE64 } },
  ])
  const shown = h.sessions.messages(id).find((m) => m.role === "user")!
  expect(shown.parts.map((part) => part.type)).toEqual(["file", "file"])
})

test("Claude Code exiting on its own marks the turn interrupted, and the next message resumes it", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "Halfway." }, { exit: 1 }], [{ say: "Back." }]] } })
  const { heard, id, session } = await started(h)
  await h.sessions.prompt(id, "Go.", { by: "minh" })
  await waitFor(() => heard.said().some((s) => s.includes("exited on its own")), { what: "the crash" })
  expect(heard.said()).toContain("Halfway.\n\n[interrupted]")
  await waitFor(() => status(h, id) === "idle", { what: "idle" })
  await h.sessions.prompt(id, "Again.", { by: "minh" })
  await waitFor(() => heard.said().includes("Back."), { what: "the resumed turn" })
  expect(starts(h)[1]!.flags!.resume).toBe(session.harness_session_id)
})

test("a start whose sandbox can't run fails the session and says what to fix", async () => {
  const h = makeClaude({ script: { sandbox_unavailable: true } })
  const chat = await chatOf(h)
  const heard = new Heard()
  const id = "01JA1H0000000000000000CA02"
  const error = await h.sessions.startInstrument(chat, id, { observer: heard, label, owner: "ngocbh" }).catch((e) => e)
  expect(error).toBeInstanceOf(HarnessError)
  expect(error.message).toContain("Claude Code's sandbox can't start on this machine")
  expect(error.message).toContain("install bubblewrap and socat")
  expect(status(h, id)).toBe("failed")
  // The instrument hears it from the start's refusal, not twice.
  expect(heard.states).toEqual([])
})

test("on Linux, an employee whose folder is read-only is refused Claude Code, saying why and what to use; on macOS it starts", async () => {
  const readOnly = {
    "people/minh/person.yaml": person("minh", {
      tools: ["yian", "claude"],
      permissions: { filesystem: { write: "none" }, network: false },
    }),
  }
  const h = makeClaude({ files: readOnly, platform: "linux" })
  const chat = await chatOf(h)
  const id = "01JA1H0000000000000000CA04"
  const error = await h.sessions.startInstrument(chat, id, { observer: new Heard(), label, owner: "ngocbh" }).catch((e) => e)
  expect(error).toMatchObject({ status: 422, code: "start_failed" })
  expect(error.message).toContain("read-only")
  expect(error.message).toContain("filesystem.write")
  expect(error.message).toContain("Codex")
  expect(status(h, id)).toBe("failed")
  expect(starts(h)).toEqual([])

  const mac = makeClaude({ files: readOnly, platform: "darwin" })
  const { session } = await started(mac)
  expect(session.status).toBe("idle")
})

test("an employee with a host list starts Claude Code held to it, and one whose network is on starts it with every host", async () => {
  const files = (network: unknown) => ({
    "people/minh/person.yaml": person("minh", {
      tools: ["yian", "claude"],
      permissions: { filesystem: { write: "workspace" }, network },
    }),
  })
  const listed = makeClaude({ files: files({ hosts: ["registry.npmjs.org"], localhost: true }) })
  await started(listed)
  expect(starts(listed)[0]!.flags!.settings.sandbox.network).toEqual({
    allowedDomains: ["registry.npmjs.org"],
    strictAllowlist: true,
    allowLocalBinding: true,
  })

  const on = makeClaude({ files: files(true) })
  await started(on)
  expect(starts(on)[0]!.flags!.settings.sandbox.network).toEqual({
    allowedDomains: ["*"],
    strictAllowlist: true,
    allowLocalBinding: true,
  })
})

/** minh's person with Claude Code and `network`. */
const networked = (network: unknown) => ({
  "people/minh/person.yaml": person("minh", {
    tools: ["yian", "claude"],
    permissions: { filesystem: { write: "workspace" }, network },
  }),
})

test("only with network.ask on does Claude Code start so that it asks about a host, and is told what its No can mean", async () => {
  const start = async (network: unknown) => {
    const h = makeClaude({ files: networked(network) })
    await started(h)
    const { argv, flags, appended } = starts(h)[0]!
    const { "permission-prompts": prompts, "permission-prompt-tool": tool, settings } = flags!
    return { argv: argv!, appended, asks: { prompts, tool, network: settings.sandbox.network } }
  }
  const hosts = ["registry.npmjs.org"]
  const on = await start({ hosts, ask: true })
  expect(on.asks).toEqual({ prompts: undefined, tool: "stdio", network: { allowedDomains: hosts } })
  expect(on.appended).toContain(`${PLAIN_COMMANDS}\n\n${ASKED_HOSTS}\n`)
  expect((await start({ ask: true })).asks).toEqual({ prompts: undefined, tool: "stdio", network: { allowedDomains: [] } })
  const off = await start({ hosts })
  expect(off.asks).toEqual({ prompts: "none", tool: undefined, network: { allowedDomains: hosts, strictAllowlist: true } })
  expect(off.appended).not.toContain(ASKED_HOSTS)
  expect((await start(false)).asks).toEqual({ prompts: "none", tool: undefined, network: { allowedDomains: [], strictAllowlist: true } })
})

/** A session whose office asks about hosts and whose one turn is `steps`, sent "Go."; `asks` are the hosts asked about,
 *  in order, each left for the test to answer; one given up answers `unanswered` by itself, unless `answerOnAbort` is
 *  off. */
async function asking(
  steps: NonNullable<FakeClaudeScript["turns"]>[number],
  options: ClaudeSessionsOptions = {},
  { answerOnAbort = true }: { answerOnAbort?: boolean } = {},
) {
  const h = makeClaude({ files: networked({ ask: true }), script: { turns: [steps] }, ...options })
  const asks: { chat: string; host: string; wait: HostWait; answer(a: HostAnswer): void }[] = []
  h.office.harness = {
    askHost: (chat: string, host: string, wait: HostWait) =>
      new Promise<HostAnswer>((answer) => {
        asks.push({ chat, host, wait, answer })
        if (answerOnAbort) wait.signal.addEventListener("abort", () => answer("unanswered"))
      }),
  } as unknown as SessionHarness
  const s = await started(h)
  await h.sessions.prompt(s.id, "Go.", { by: "minh" })
  const ask = await waitFor(() => asks[0], { what: "the ask" })
  /** What the command's connection came to: its tool part's output or error. */
  const came = () =>
    h.sessions.messages(s.id).flatMap((m) => m.parts).flatMap((p) => (p.type === "tool" ? [p.error ?? p.output] : []))
  return { h, ...s, asks, ask, came }
}

test("a host Claude Code asks about is asked in the chat it works for, for 90 seconds, and connects once allowed", async () => {
  const { h, id, chat, asks, ask, came } = await asking([{ reach: "a.example.com" }, { reach: "a.example.com" }])
  expect([ask.chat, ask.host, ask.wait.waitMs]).toEqual([chat.id, "a.example.com", 90_000])
  ask.answer("allowed")
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  expect([asks.length, came()]).toEqual([1, Array(2).fill("(Bash completed with no output)")])
})

test("once the command that asked has ended, its ask is given up, though the turn goes on", async () => {
  const { h, id, ask } = await asking([{ reach: "a.example.com", gives_up: 0.2 }, { sleep: 30 }])
  expect(ask.wait.signal.aborted).toBe(false)
  await waitFor(() => ask.wait.signal.aborted, { what: "the ask given up" })
  expect(status(h, id)).toBe("busy")
})

test.each([
  ["Esc", (h: Claude, id: string) => h.sessions.interrupt(id)],
  ["the session's end", (h: Claude, id: string) => h.sessions.end(id)],
  ["the office's stop", (h: Claude) => h.sessions.closeAll()],
  ["a crash", (h: Claude, id: string) => void process.kill(h.sessions.get(id)!.proc!.pid, "SIGKILL")],
] as [string, (h: Claude, id: string) => unknown][])("an ask open at %s is given up", async (_, stop) => {
  const { h, id, ask } = await asking([{ reach: "a.example.com" }, { sleep: 30 }])
  await stop(h, id)
  await waitFor(() => ask.wait.signal.aborted, { what: "the ask given up" })
})

/** A host card as `HostCards` tells an ask of the one it waits on. */
const CARD = { id: "01JA1H00000000000000000Q01", addressee: "ngocbh", since: "2026-01-02T03:04:05.000Z" }
/** `CARD` on a.example.com as an instrument hears it. */
const HOST_ITEM: Pending = { id: CARD.id, kind: "host", needs: "approval", by: "ngocbh", since: CARD.since, text: "a.example.com" }

/** `asking(steps)` whose first ask waits on `CARD`, once the instrument heard its session wait. */
async function waitingOnCard(...of: Parameters<typeof asking>) {
  const a = await asking(...of)
  a.ask.wait.onCard!(CARD)
  await waitFor(() => a.heard.states.at(-1) === "waiting", { what: "the session to wait" })
  return a
}

/** What the store says session `id` waits on. */
const stored = (h: Claude, id: string) => {
  const { status, waiting_on } = h.store.getSession(id)!
  return { status, waiting_on }
}

test("the instrument hears the host Claude Code waits on before it hears the session wait, on who must answer, and nothing once it is allowed", async () => {
  const { h, id, heard, ask } = await waitingOnCard([{ reach: "a.example.com" }])
  expect(heard.waits.at(-1)).toEqual([HOST_ITEM])
  expect(heard.waitingOn).toEqual([1])
  expect(stored(h, id)).toEqual({ status: "waiting", waiting_on: ["ngocbh"] })
  ask.answer("allowed")
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  expect(heard.waits.at(-1)).toEqual([])
  expect(heard.states.slice(heard.states.indexOf("waiting"))).toEqual(["waiting", "busy", "idle"])
  expect(stored(h, id)).toEqual({ status: "idle", waiting_on: [] })
})

test.each(["refused", "unanswered", "closed"] as const)(
  "a host that comes back %s is no longer waited on, and the turn goes on",
  async (answer) => {
    const { h, id, heard, ask } = await waitingOnCard([{ reach: "a.example.com" }, { sleep: 30 }])
    ask.answer(answer)
    await waitFor(() => heard.states.at(-1) === "busy", { what: "the turn to go on" })
    expect(heard.waits.at(-1)).toEqual([])
    expect(stored(h, id)).toEqual({ status: "busy", waiting_on: [] })
  },
)

test("a host whose command gave up is no longer waited on, though nobody answered its card", async () => {
  const { h, id, heard, ask } = await waitingOnCard([{ reach: "a.example.com", gives_up: 0.3 }, { sleep: 30 }])
  expect(heard.waits.at(-1)).toEqual([HOST_ITEM])
  await waitFor(() => ask.wait.signal.aborted, { what: "the ask given up" })
  await waitFor(() => heard.states.at(-1) === "busy", { what: "the turn to go on" })
  expect(heard.waits.at(-1)).toEqual([])
  expect(stored(h, id)).toEqual({ status: "busy", waiting_on: [] })
})

test.each([
  ["Esc", (h: Claude, id: string) => h.sessions.interrupt(id), "idle"],
  ["the session's end", (h: Claude, id: string) => h.sessions.end(id), "ended"],
  ["the office's stop", (h: Claude) => h.sessions.closeAll(), "ended"],
  ["a crash", (h: Claude, id: string) => void process.kill(h.sessions.get(id)!.proc!.pid, "SIGKILL"), "idle"],
] as [string, (h: Claude, id: string) => unknown, "idle" | "ended"][])(
  "a host waited on at %s is waited on no more, by the instrument or the store",
  async (_, stop, after) => {
    const { h, id, heard } = await waitingOnCard([{ reach: "a.example.com" }, { sleep: 30 }])
    await stop(h, id)
    await waitFor(() => status(h, id) === after, { what: `the session to be ${after}` })
    expect(heard.waits.at(-1)).toEqual([])
    expect(stored(h, id)).toEqual({ status: after, waiting_on: [] })
  },
)

test("two asks that wait on one card are one item, and each card of two is its own", async () => {
  // Asks that outlive their commands, so two are open at once.
  const { h, id, heard, asks } = await waitingOnCard(
    [{ reach: "a.example.com", gives_up: 0.2 }, { reach: "b.example.com", gives_up: 0.2 }, { reach: "c.example.com" }],
    {},
    { answerOnAbort: false },
  )
  const second = await waitFor(() => asks[1], { what: "the second ask" })
  second.wait.onCard!(CARD)
  const third = await waitFor(() => asks[2], { what: "the third ask" })
  expect(heard.waits.at(-1)).toEqual([HOST_ITEM])
  const other = { id: "01JA1H00000000000000000Q02", addressee: "lan", since: "2026-01-02T03:04:06.000Z" }
  third.wait.onCard!(other)
  expect(heard.waits.at(-1)).toEqual([
    HOST_ITEM,
    { id: other.id, kind: "host", needs: "approval", by: "lan", since: other.since, text: "c.example.com" },
  ])
  expect(stored(h, id)).toEqual({ status: "waiting", waiting_on: ["ngocbh", "lan"] })
  asks[0]!.answer("unanswered")
  await Bun.sleep(30)
  expect(heard.waits.at(-1)).toHaveLength(2)
  second.answer("unanswered")
  third.answer("allowed")
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  expect(heard.waits.at(-1)).toEqual([])
})

test("a host answered with no card to wait on never has the session wait", async () => {
  const { h, id, heard, ask } = await asking([{ reach: "a.example.com" }])
  ask.answer("refused")
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  expect(heard.states).not.toContain("waiting")
  expect(heard.waits.flat()).toEqual([])
})

test("an observer that throws on what the session waits on never reaches the session", async () => {
  const { h, id, heard, ask } = await asking([{ reach: "a.example.com" }])
  heard.pending = () => {
    throw new Error("no")
  }
  ask.wait.onCard!(CARD)
  await waitFor(() => heard.states.at(-1) === "waiting", { what: "the session to wait" })
  ask.answer("allowed")
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  expect(h.lines.join()).toContain("didn't take what it waits on")
})

test("a session that waits on a host keeps its Claude Code past the idle stop", async () => {
  const { h, id, ask } = await waitingOnCard([{ reach: "a.example.com" }], { idleMs: 50 })
  const pid = h.sessions.get(id)!.proc!.pid
  await Bun.sleep(250)
  expect(h.sessions.get(id)!.proc?.pid).toBe(pid)
  ask.answer("allowed")
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  await waitFor(() => h.sessions.get(id)!.proc === null, { what: "the idle stop" })
})

test.each([
  ["refused", "a.example.com was refused"],
  ["unanswered", "nobody answered for a.example.com within 90 seconds, and its card stays open"],
] as const)("a host that comes back %s leaves a line in the transcript saying why its command failed", async (answer, why) => {
  const { h, id, heard, ask } = await waitingOnCard([{ reach: "a.example.com" }])
  ask.answer(answer)
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  expect(heard.said().join("\n")).toContain(`Claude Code refused SandboxNetworkAccess: ${why}`)
})

test("a host allowed, or given up with its command, leaves no such line, and starts no turn", async () => {
  const allowed = await waitingOnCard([{ reach: "a.example.com" }])
  allowed.ask.answer("allowed")
  await waitFor(() => status(allowed.h, allowed.id) === "idle", { what: "the turn's end" })
  expect(allowed.heard.said().join("\n")).not.toContain("Claude Code refused")
  const gone = await waitingOnCard([{ reach: "a.example.com" }, { sleep: 30 }])
  await gone.h.sessions.interrupt(gone.id)
  await waitFor(() => status(gone.h, gone.id) === "idle", { what: "the interrupted turn's end" })
  await Bun.sleep(50)
  expect(gone.heard.said().join("\n")).not.toContain("Claude Code refused")
  expect(status(gone.h, gone.id)).toBe("idle")
})

test("the wait a host gets is the office's to shorten", async () => {
  const { ask } = await asking([{ reach: "a.example.com" }], { hostWaitMs: 250 })
  expect(ask.wait.waitMs).toBe(250)
  ask.answer("allowed")
})

test("with no chat harness to ask, a host is refused", async () => {
  const h = makeClaude({ files: networked({ ask: true }), script: { turns: [[{ reach: "a.example.com" }]] } })
  const { id } = await started(h)
  await h.sessions.prompt(id, "Go.", { by: "minh" })
  await waitFor(() => JSON.stringify(h.sessions.messages(id)).includes("(user denied)"), { what: "the refusal" })
})

test("a command refused while hosts are asked about still shows as one line naming it and why", async () => {
  const command = "OUT=results/eval make eval"
  const h = makeClaude({ files: networked({ ask: true }), script: { turns: [[{ tool: "Bash", input: { command } }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "Run the eval.", { by: "minh" })
  await waitFor(() => heard.said().includes(`Claude Code refused \`${command}\`: Bash, as the fake's rules read it.`), {
    what: "the line",
  })
})

test("an employee who doesn't use the claude harness is refused, and no session is made", async () => {
  const h = makeClaude({ files: { "people/minh/person.yaml": person("minh", { tools: ["yian", "codex"] }) } })
  const chat = await chatOf(h)
  const error = await h.sessions.startInstrument(chat, "01JA1H0000000000000000CA03", {
    observer: new Heard(), label, owner: "ngocbh",
  }).catch((e) => e)
  expect(error).toMatchObject({ status: 422, code: "unsupported_harness" })
  expect(error.message).toContain("adds claude to their person's tools")
  expect(h.store.listSessions({ kind: "instrument" })).toEqual([])
})

test("a session's cost cap, model and mode aren't Claude Code's to change, and it isn't continued", async () => {
  const h = makeClaude()
  const { id } = await started(h)
  await expect(h.sessions.notSupported(id)).rejects.toMatchObject({ status: 422, code: "not_supported" })
  await expect(h.sessions.continueSession(id)).rejects.toMatchObject({ status: 422, code: "not_continuable" })
})

test("an office stop ends every session, and a restart ends what a crash left live, its record interrupted", async () => {
  const h = makeClaude()
  const { id, chat, heard } = await started(h)
  await h.sessions.closeAll()
  expect(status(h, id)).toBe("ended")
  // Not told to its instrument, which keeps the session to continue after the restart.
  expect(heard.states).toEqual(["idle"])
  // A crash leaves one live, with its record running.
  const left = h.store.createSession({ ...h.store.getSession(id)!, id: "01JA1H0000000000000000CA04", status: "busy" })
  const dir = h.sessions.recordDir(chat.id, left.id)
  new HarnessRecord(CLAUDE, dir, { id: left.id, name: "claude 2", driver: "minh", chat: chat.id, started: left.created_at })
  fs.mkdirSync(path.join(h.sessions.root(), left.id))
  fs.mkdirSync(path.join(h.sessions.root(), `${left.id}.bin`))
  fs.mkdirSync(path.join(h.sessions.root(), `${left.id}.prompt`))
  fs.mkdirSync(path.join(h.sessions.mcpRoot(), left.id, "cwd"), { recursive: true })
  fs.writeFileSync(path.join(h.sessions.mcpRoot(), left.id, "opencorp.mcp.json"), "{}")
  // Another office's, or one that isn't a session's, stays.
  fs.mkdirSync(path.join(h.sessions.mcpRoot(), "not-a-session"))
  // The next start's sessions.
  const restarted = new ClaudeSessions(h.office, { claude: h.fake.claude, environ: {}, tmpBase: h.tmpBase, log: () => {} })
  await restarted.restore()
  expect(status(h, left.id)).toBe("ended")
  expect(readClaudeRecord(dir)!.state).toBe("interrupted")
  expect(fs.existsSync(path.join(h.sessions.root(), left.id))).toBe(false)
  expect(fs.existsSync(path.join(h.sessions.root(), `${left.id}.bin`))).toBe(false)
  expect(fs.existsSync(path.join(h.sessions.root(), `${left.id}.prompt`))).toBe(false)
  expect(fs.existsSync(path.join(h.sessions.mcpRoot(), left.id))).toBe(false)
  expect(fs.existsSync(path.join(h.sessions.mcpRoot(), "not-a-session"))).toBe(true)
})

test("a server revoked at head no longer loads when the session resumes, though its commit allowed it", async () => {
  const home = tempDir()
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: SERVERS }))
  const policy = (mcp_servers: string[]) => ({ filesystem: { write: "workspace" }, network: false, mcp_servers })
  const file = (mcp_servers: string[]) =>
    person("minh", { tools: ["yian", "claude"], permissions: policy(mcp_servers) })
  const h = makeClaude({
    home,
    files: { "people/minh/person.yaml": file(["github", "docs"]) },
    idleMs: 200,
    script: { turns: [[{ say: "One." }], [{ say: "Two." }]] },
  })
  const { heard, id } = await started(h)
  expect(Object.keys(starts(h)[0]!.mcp![0]!.servers)).toEqual(["github", "docs"])
  await h.sessions.prompt(id, "One.", { by: "minh" })
  await waitFor(() => heard.said().includes("One.") && status(h, id) === "idle", { what: "the first turn" })
  const first = h.sessions.get(id)!.proc!
  await waitFor(() => !first.alive, { what: "the idle stop" })
  // The owner revokes docs; the session's commit still allows it.
  await commitPerson(h, file(["github"]))
  await h.sessions.prompt(id, "Two.", { by: "minh" })
  await waitFor(() => heard.said().includes("Two."), { what: "the resumed turn" })
  const resumed = starts(h)[1]!
  expect(resumed.flags!.resume).toBeDefined()
  expect(Object.keys(resumed.mcp![0]!.servers)).toEqual(["github"])
  expect(resumed.flags!.settings.permissions.allow).toEqual(["mcp__github__*"])
})

test("Esc right after a send interrupts the turn before it runs, cancelling the message", async () => {
  const h = makeClaude({ script: { turns: [[{ sleep: 1 }, { say: "Ran anyway." }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "Go.", { by: "minh" })
  await h.sessions.interrupt(id)
  await waitFor(() => status(h, id) === "idle", { what: "the session idle" })
  expect(interrupts(h)).toEqual([{ subtype: "interrupt", cancel_queued: true }])
  await Bun.sleep(1500)
  expect(wrote(h, "Ran anyway.")).toBe(false)
  expect(heard.said().at(-1)).toContain("[interrupted]")
})

test("Esc with a message waiting mid-turn stops the turn and cancels the message, which never runs", async () => {
  const script = { turns: [[{ say: "First." }, { sleep: 2 }, { say: "First done." }], [{ say: "Second turn ran." }]] }
  const h = makeClaude({ script })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "One.", { by: "minh" })
  await waitFor(() => heard.said().includes("First."), { what: "Claude Code's first words" })
  await h.sessions.prompt(id, "Two.", { by: "ngocbh" })
  const two = users(h).at(-1)!.uuid
  await waitFor(() => h.fake.log().some((e) => e.msg?.type === "command_lifecycle" && e.msg.command_uuid === two), {
    what: "the second message queued",
  })
  await h.sessions.interrupt(id)
  await waitFor(() => status(h, id) === "idle", { what: "the session idle" })
  await Bun.sleep(2500)
  expect(wrote(h, "Second turn ran.")).toBe(false)
  expect(wrote(h, "First done.")).toBe(false)
  expect(interrupts(h)).toEqual([{ subtype: "interrupt", cancel_queued: true }])
  expect(status(h, id)).toBe("idle")
})

test("Esc while Claude Code resumes drops the message that waits for it, unsent", async () => {
  const h = makeClaude({ idleMs: 200, script: { slow_start: 0.5, turns: [[{ say: "First." }], [{ say: "Never." }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "One.", { by: "minh" })
  await waitFor(() => heard.said().includes("First.") && status(h, id) === "idle", { what: "the first turn" })
  await waitFor(() => h.sessions.get(id)!.proc === null, { what: "the idle stop" })
  const sending = h.sessions.prompt(id, "Two.", { by: "ngocbh" })
  await h.sessions.interrupt(id)
  await sending
  await waitFor(() => status(h, id) === "idle" && h.sessions.get(id)!.proc !== null, { what: "the resumed start" })
  expect(users(h).map((m) => m.message.content[0].text)).toHaveLength(1)
  expect(heard.said().slice(-2)).toEqual(["Two.", "[interrupted]"])
  await Bun.sleep(300)
  expect(wrote(h, "Never.")).toBe(false)
})

test("Claude Code exiting on its own has its group killed, so nothing it started outlives it, or the session's end", async () => {
  const h = makeClaude({ script: { turns: [[{ spawn: 60 }, { exit: 1 }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "Go.", { by: "minh" })
  const child = processOf(await waitFor(() => children(h)[0], { what: "the spawned child" }))
  await waitFor(() => heard.said().some((s) => s.includes("exited on its own")), { what: "the crash" })
  await waitFor(child.gone, { timeout: 10_000, what: "the group's kill" })
  await h.sessions.end(id)
  expect(status(h, id)).toBe("ended")
})

test("an end during an idle stop waits for that Claude Code and its group to go", async () => {
  // Background work keeps it open past its stdin's end, so the idle stop's close waits.
  const h = makeClaude({ idleMs: 200, script: { background: 5, turns: [[{ spawn: 60 }, { say: "Done." }]] } })
  const { heard, id } = await started(h)
  const leader = processOf(leaders(h)[0]!)
  await h.sessions.prompt(id, "Go.", { by: "minh" })
  const child = processOf(await waitFor(() => children(h)[0], { what: "the spawned child" }))
  await waitFor(() => heard.said().includes("Done.") && status(h, id) === "idle", { what: "the turn" })
  await waitFor(() => h.sessions.get(id)!.proc === null, { timeout: 5000, what: "the idle stop" })
  await h.sessions.end(id)
  expect(status(h, id)).toBe("ended")
  expect([leader.gone(), child.gone()]).toEqual([true, true])
})

test("an end during a start stops that Claude Code and ends the session, not fails it", async () => {
  const h = makeClaude({ script: { slow_start: 3 } })
  const chat = await chatOf(h)
  const id = "01JA1H0000000000000000CA05"
  const starting = h.sessions.startInstrument(chat, id, { observer: new Heard(), label, owner: "ngocbh" }).catch((e) => e)
  const leader = processOf(await waitFor(() => leaders(h)[0], { what: "the start" }))
  await waitFor(() => h.sessions.get(id) !== undefined, { what: "the live session" })
  await h.sessions.end(id)
  expect(status(h, id)).toBe("ended")
  expect(leader.gone()).toBe(true)
  expect(await starting).toMatchObject({ status: 409 })
})

test("an end while Claude Code resumes for a message stops that start and ends the session, not fails it", async () => {
  const h = makeClaude({ idleMs: 200, script: { turns: [[{ say: "First." }], [{ say: "Never." }]] } })
  const { heard, id } = await started(h)
  await h.sessions.prompt(id, "One.", { by: "minh" })
  await waitFor(() => heard.said().includes("First.") && status(h, id) === "idle", { what: "the first turn" })
  await waitFor(() => h.sessions.get(id)!.proc === null, { what: "the idle stop" })
  h.fake.set({ version: "2.1.325", slow_start: 3, turns: [[{ say: "First." }], [{ say: "Never." }]] })
  const sending = h.sessions.prompt(id, "Two.", { by: "ngocbh" }).catch((e) => e)
  const resumed = processOf(await waitFor(() => leaders(h)[1], { what: "the resume" }))
  await h.sessions.end(id)
  expect(status(h, id)).toBe("ended")
  expect(heard.states.at(-1)).toBe("ended")
  expect(resumed.gone()).toBe(true)
  expect(await sending).toMatchObject({ status: 409 })
  expect(wrote(h, "Never.")).toBe(false)
})

test("a Claude Code whose first turn lists a tool outside the office's allowlist is stopped before it acts, and the session fails saying why", async () => {
  const h = makeClaude()
  // The model's first call takes a moment, as a real one does: the stop comes before it.
  h.fake.set({ tools_added: ["RemoteTrigger"], turns: [[{ sleep: 2 }, { tool: "Bash", input: { command: "touch acted" } }]] })
  const { heard, id } = await started(h)
  const [leader] = leaders(h)
  // Killed at once, with no SIGTERM and wait first.
  const kills = spyOn(ClaudeProcess.prototype, "kill")
  onTestFinished(() => kills.mockRestore())
  await h.sessions.prompt(id, "Go.", { by: "minh" }).catch(() => {})
  await waitFor(() => kills.mock.calls.length > 0, { what: "the kill" })
  expect(kills.mock.calls[0]).toEqual([{ now: true }])
  await waitFor(() => status(h, id) === "failed", { what: "the session to fail" })
  expect(processOf(leader!).gone()).toBe(true)
  expect(fs.existsSync(path.join(h.workspace, "acted"))).toBe(false)
  expect(heard.states.at(-1)).toBe("failed")
  const errors = heard.events.flatMap((e) =>
    e.type === "message" ? e.message.parts.flatMap((p) => (p.type === "error" ? [p.message] : [])) : [],
  )
  expect(errors.at(-1)).toContain("RemoteTrigger")
  expect(errors.at(-1)).toContain("act on your account or outside your employee's permission")
})

test("on Linux, the office's own socat, linked alone into a private folder first on the harness PATH, with the folders it loads from read, is what Claude Code's sandbox finds; with none, the start is refused saying how to fix it", async () => {
  // A stand-in for socat installed as conda-forge lays one out: <prefix>/bin/socat -> socat1, loading $ORIGIN/../lib.
  // In the owner's home, as conda-forge installs one for the user.
  const home = tempDir()
  const prefix = path.join(home, ".local/opt/socat")
  const [bin, lib] = [path.join(prefix, "bin"), path.join(prefix, "lib")]
  for (const dir of [bin, lib]) fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
  fs.writeFileSync(path.join(bin, "socat1"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  fs.writeFileSync(path.join(bin, "other-tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  fs.symlinkSync("socat1", path.join(bin, "socat"))
  fs.writeFileSync(path.join(lib, "libssl.so.3"), "", { mode: 0o644 })
  const libraries = () => [path.join(bin, "../lib/libssl.so.3")]
  const h = makeClaude({
    home,
    script: { needs_socat: true },
    socat: path.join(bin, "socat"),
    socatLibraries: libraries,
    platform: "linux",
  })
  const { id } = await started(h)
  const env = starts(h)[0]!.env as Record<string, string>
  const [first, ...rest] = env.PATH!.split(":")
  expect(first).toBe(path.join(h.sessions.root(), `${id}.bin`))
  expect(rest).not.toContain(bin)
  expect(fs.readdirSync(first!)).toEqual(["socat"])
  expect(fs.readlinkSync(path.join(first!, "socat"))).toBe(fs.realpathSync(path.join(bin, "socat1")))
  // Claude Code's sandbox reads the link's folder, socat's own and its libraries', and writes none of them.
  const sandbox = (starts(h)[0]!.flags!.settings as Record<string, any>).sandbox.filesystem
  const real = (dir: string) => fs.realpathSync(dir)
  for (const dir of [first!, real(bin), real(lib)]) expect(sandbox.allowRead).toContain(dir)
  expect(sandbox.allowRead).not.toContain(real(prefix))
  for (const dir of [first!, real(bin), real(lib)]) expect(sandbox.allowWrite).not.toContain(dir)
  await h.sessions.end(id)
  await waitFor(() => !fs.existsSync(first!), { what: "the folder to go with the session" })

  const none = makeClaude({ script: { needs_socat: true }, socat: null, platform: "linux" })
  const chat = await chatOf(none)
  const error = await none.sessions
    .startInstrument(chat, "01JA1H0000000000000000CA05", { observer: new Heard(), label, owner: "ngocbh" })
    .catch((e) => e)
  expect(error).toMatchObject({ status: 422, code: "start_failed" })
  expect(error.message).toContain("socat")
  expect(error.message).toContain("OPENCORP_SOCAT_BIN")
  expect(starts(none)).toEqual([])
  // On macOS, Claude Code's sandbox needs none.
  const mac = makeClaude({ platform: "darwin" })
  expect((await started(mac)).session.status).toBe("idle")
})

test("a socat others could change isn't run for Claude Code", async () => {
  const dir = tempDir()
  fs.chmodSync(dir, 0o777)
  const socat = path.join(dir, "socat")
  fs.writeFileSync(socat, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  const h = makeClaude({ script: { needs_socat: true }, socat, platform: "linux" })
  const chat = await chatOf(h)
  const error = await h.sessions
    .startInstrument(chat, "01JA1H0000000000000000CA06", { observer: new Heard(), label, owner: "ngocbh" })
    .catch((e) => e)
  expect(error).toMatchObject({ status: 422, code: "start_failed" })
  expect(error.message).toContain("socat")
  expect(error.message).toContain("others than the user may write")
  expect(starts(h)).toEqual([])
})

test("a socat that doesn't run is refused before Claude Code starts, saying so", async () => {
  const home = tempDir()
  const dir = path.join(home, ".local/bin")
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
  const socat = path.join(dir, "socat")
  fs.writeFileSync(socat, "#!/bin/sh\necho 'error while loading shared libraries: libssl.so.3' >&2\nexit 127\n", { mode: 0o755 })
  const h = makeClaude({ home, script: { needs_socat: true }, socat, platform: "linux" })
  const chat = await chatOf(h)
  const error = await h.sessions
    .startInstrument(chat, "01JA1H0000000000000000CA07", { observer: new Heard(), label, owner: "ngocbh" })
    .catch((e) => e)
  expect(error).toMatchObject({ status: 422, code: "start_failed" })
  expect(error.message).toContain("doesn't run")
  expect(error.message).toContain("libssl.so.3")
  expect(starts(h)).toEqual([])
})

test("after a restart, the chat's instrument continues its session with --resume, by the start's path", async () => {
  const h = makeClaude({ script: { turns: [[{ say: "First." }], [{ say: "Second." }]] } })
  const { chat, heard, id, session } = await started(h)
  await h.sessions.prompt(id, "One.", { by: "minh" })
  await waitFor(() => heard.said().includes("First.") && status(h, id) === "idle", { what: "the first turn" })
  await h.sessions.closeAll()
  const r = reopened(h)
  await r.sessions.restore()
  // What the first office counted of its turns.
  const counted = { input_tokens: 10, cached_input_tokens: 2, output_tokens: 5 }
  r.store.updateSession(id, { harness_usage: counted })
  const again = new Heard()
  const resumed = await r.sessions.resumeInstrument(chat, id, session.harness_session_id!, { observer: again, label, owner: "ngocbh" })
  expect(resumed).toMatchObject({ id, status: "idle", instrument_of: chat.id })
  await r.sessions.prompt(id, "Two.", { by: "minh" })
  await waitFor(() => again.said().includes("Second."), { what: "the resumed turn" })
  const [, start] = starts(h)
  expect(start!.flags!.resume).toBe(session.harness_session_id)
  expect(start!.flags!["session-id"]).toBeUndefined()
  expect(start!.appended).toContain("Two people write to you in this session")
  // Its token counts go on from the first office's (the fake counts none of its own).
  await waitFor(() => status(r, id) === "idle", { what: "the turn's end" })
  expect(r.store.getSession(id)!.harness_usage).toEqual(counted)
})

test("after a restart, a continued session gets the MCP servers allowed at its commit and at head, in a fresh office folder they start in", async () => {
  const home = tempDir()
  const logs = fs.realpathSync(tempDir())
  const github = { command: "sh", args: ["-c", `pwd >> ${logs}/pwd`] }
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { ...SERVERS, github } }))
  const file = (mcp_servers: string[]) =>
    person("minh", { tools: ["yian", "claude"], permissions: { filesystem: { write: "workspace" }, mcp_servers } })
  const h = makeClaude({
    home,
    files: { "people/minh/person.yaml": file(["github", "docs"]) },
    script: { turns: [[{ say: "First." }], [{ say: "Second." }]] },
  })
  const { chat, heard, id, session } = await started(h)
  await h.sessions.prompt(id, "One.", { by: "minh" })
  await waitFor(() => heard.said().includes("First.") && status(h, id) === "idle", { what: "the first turn" })
  await h.sessions.closeAll()
  // The owner revokes docs while the office is down; the chat's commit still allows it.
  await commitPerson(h, file(["github"]))
  const r = reopened(h)
  await r.sessions.restore()
  expect(fs.existsSync(path.join(r.sessions.mcpRoot(), id))).toBe(false)
  const again = new Heard()
  await r.sessions.resumeInstrument(chat, id, session.harness_session_id!, { observer: again, label, owner: "ngocbh" })
  const [, start] = starts(h)
  expect(start!.flags!.resume).toBe(session.harness_session_id)
  const folder = path.join(r.sessions.mcpRoot(), id)
  expect(start!.mcp![0]!.path).toBe(path.join(folder, "opencorp.mcp.json"))
  expect(Object.keys(start!.mcp![0]!.servers)).toEqual(["github"])
  expect(start!.flags!.settings.permissions.allow).toEqual(["mcp__github__*"])
  expect(fs.readFileSync(path.join(logs, "pwd"), "utf8").trim().split("\n")).toEqual([
    path.join(folder, "cwd"),
    path.join(folder, "cwd"),
  ])
})

test("a continue is refused for a session that isn't the chat's, for one live here, and once the chat ended", async () => {
  const h = makeClaude()
  const { chat, id, session } = await started(h)
  const claudeId = session.harness_session_id!
  const resume = (c: Claude, row = chat, sid = claudeId) =>
    c.sessions.resumeInstrument(row, id, sid, { observer: new Heard(), label, owner: "ngocbh" })
  await expect(resume(h)).rejects.toMatchObject({ status: 409, code: "live" })
  await h.sessions.closeAll()
  const r = reopened(h)
  await r.sessions.restore()
  await expect(resume(r, chat, "01JA1H0000000000000000OTHR")).rejects.toMatchObject({ status: 409, code: "not_resumable" })
  expect(r.lines.some((l) => l.includes(id) && l.includes("doesn't match"))).toBe(true)
  r.store.updateSession(chat.id, { status: "ended" })
  await expect(resume(r)).rejects.toMatchObject({ status: 409, code: "not_live" })
  expect(starts(h)).toHaveLength(1)
  expect(status(r, id)).toBe("ended")
})
