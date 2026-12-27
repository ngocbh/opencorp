/** Claude Code as the office runs it: the binary, the start under an employee's permission (its flag settings, its
 *  listed folders, no settings files, hooks, plugins or MCP servers, edits accepted, nothing asked, a fixed PATH and
 *  temp folder, auto memory off), the sign-in and version checks of `initialize`, a start the sandbox stops, turns,
 *  interrupts, and the process group. Every run is D4's fake, never a real Claude Code. */
import fs from "node:fs"
import path from "node:path"
import { expect, setDefaultTimeout, test } from "bun:test"
import { type EmployeePermission, claudeStart } from "../../../src/runtime/sandbox/harness_profile.ts"
import type { AskHost, HostAnswer } from "../../../src/runtime/sandbox/proxy.ts"
import { PLAYWRIGHT_VERSION, browserInstall } from "../../../src/runtime/sandbox/browser.ts"
import { mcpFolder } from "../../../src/runtime/sandbox/harness_temp.ts"
import { startIn } from "../../../src/tools/claude/mcp.ts"
import { type FakeClaude, type FakeClaudeScript, installFakeClaude } from "../../../src/testing/fake_claude.ts"
import {
  CLAUDE_FLOOR,
  ClaudeMissing,
  ClaudeProcess,
  ClaudeSandboxUnavailable,
  ClaudeSignedOut,
  ClaudeStartError,
  ClaudeTooOld,
  STREAM_ARGS,
  claudeArgs,
  claudeCommand,
  CLAUDE_TOOLS,
  OPEN_READS,
  PLAIN_COMMANDS,
  claudeSession,
  nativeClaude,
  refusal,
  signedIn,
  toolsBeyond,
} from "../../../src/tools/claude/claude.ts"
import { isGone, tempDir, waitFor } from "../../helpers.ts"
import { startTime } from "../../../src/util/proc.ts"

setDefaultTimeout(30_000)

/** A JSON object from the fake's log: `any`, since the assertions read whatever was logged. */
type Obj = Record<string, any>

/** What a worker gives every harness, before the harness's own fixed variables. */
const BASE = { PATH: "/usr/bin:/bin", HOME: "/nonexistent-home", LANG: "C.UTF-8" }

/** A temp layout: a home with credentials and an office, a workspace, a private empty temp folder and a private
 *  folder for the instructions beside it, the fence, a read-only and a writable listed folder, and the fake Claude Code
 *  (2.1.325 unless scripted), all resolved and the user's alone to write. `permission` builds an employee's permission
 *  over it. */
function layout(script: FakeClaudeScript = {}) {
  const root = fs.realpathSync(tempDir())
  const home = path.join(root, "home")
  for (const dir of [".ssh", ".claude", ".opencorp/office"]) fs.mkdirSync(path.join(home, dir), { recursive: true })
  const ws = path.join(root, "ws")
  const tmp = path.join(root, "tmp")
  const fence = path.join(root, "fence")
  const cargo = path.join(root, "cargo")
  const data = path.join(root, "data")
  for (const dir of [ws, path.join(cargo, "bin"), data]) fs.mkdirSync(dir, { recursive: true })
  for (const dir of [cargo, path.join(cargo, "bin")]) fs.chmodSync(dir, 0o755)
  const prompt = path.join(root, "tmp.prompt")
  for (const dir of [tmp, prompt]) {
    fs.mkdirSync(dir, { mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }
  fs.writeFileSync(fence, "")
  const fake = installFakeClaude(path.join(root, "fake"), { version: "2.1.325", ...script })
  const permission = (fields: Partial<EmployeePermission> = {}): EmployeePermission => ({
    workspace: ws,
    gitRoot: null,
    writable: true,
    network: false,
    tmpdir: tmp,
    fence,
    folders: [
      { path: cargo, access: "read" },
      { path: data, access: "write" },
    ],
    home,
    officeHome: path.join(home, ".opencorp"),
    ...fields,
  })
  return { root, home, ws, tmp, prompt, cargo, data, fake, permission }
}

/** A Claude Code process on `fake` for `p`, logging to `<root>/claude.log`, with the lines it writes kept. */
function proc(
  root: string,
  fake: FakeClaude,
  p: EmployeePermission,
  { environ = {}, command, askHost }: { environ?: Record<string, string>; command?: string[]; askHost?: AskHost } = {},
) {
  const start = claudeStart(p)
  const lines: Obj[] = []
  const logged: string[] = []
  let exited!: () => void
  const exits = new Promise<void>((resolve) => (exited = resolve))
  const claude = new ClaudeProcess({
    command: command ?? [fake.claude, ...claudeArgs(start, { asksHosts: p.asksHosts ?? false })],
    cwd: p.workspace,
    env: { ...BASE, ...start.env },
    log: path.join(root, "claude.log"),
    environ,
    onMessage: (msg) => lines.push(msg),
    onExit: () => exited(),
    logLine: (line) => logged.push(line),
    askHost,
  })
  return { claude, start, lines, logged, exits }
}

/** The first start the fake logged. */
function started(fake: FakeClaude): Obj {
  const entry = fake.log().find((e) => e.dir === "start")
  if (entry === undefined) throw new Error("the fake never started")
  return entry
}

/** The lines the office sent the fake. */
function sent(fake: FakeClaude): Obj[] {
  return fake
    .log()
    .filter((e) => e.dir === "in")
    .map((e) => e.msg!)
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (e) {
    return e as Error
  }
  throw new Error("did not reject")
}

test("a start runs claude in the folder with the employee's settings and folders, no settings files, hooks, plugins or MCP servers, edits accepted and nothing asked", async () => {
  const { root, ws, tmp, cargo, data, fake, permission } = layout()
  const { claude, start } = proc(root, fake, permission())
  await claude.start()
  const at = started(fake)
  expect(at.argv).toEqual([
    "--output-format",
    "stream-json",
    "--verbose",
    "--input-format",
    "stream-json",
    "--setting-sources=",
    "--strict-mcp-config",
    "--permission-mode=acceptEdits",
    "--permission-prompts=none",
    // Only these: the rest act on the owner's account, outside the sandbox, or after the turn.
    "--tools=Bash,Read,Edit,Write,NotebookEdit,Glob,Grep,ToolSearch",
    "--settings",
    JSON.stringify(start.settings),
    `--add-dir=${cargo}`,
    `--add-dir=${data}`,
    // The session's own temp folder is a working folder, so a command naming it isn't refused as outside them.
    `--add-dir=${tmp}`,
  ])
  expect(at.argv.slice(0, STREAM_ARGS.length)).toEqual([...STREAM_ARGS])
  for (const flag of ["--mcp-config", "--plugin-dir", "--plugin-url", "--permission-prompt-tool", "-p"]) {
    expect(at.argv.some((arg: string) => arg === flag || arg.startsWith(`${flag}=`)), flag).toBe(false)
  }
  expect(at.cwd).toBe(ws)
  expect(at.flags).toMatchObject({
    settings: start.settings,
    "setting-sources": "",
    "strict-mcp-config": true,
    "permission-mode": "acceptEdits",
    "add-dir": [cargo, data, tmp],
  })
  // initialize registers no hook, so Claude Code sends no hook callback.
  const init = sent(fake).find((m) => m.type === "control_request")!
  expect(init.request).toEqual({ subtype: "initialize" })
  await claude.close(2000)
})

test("a start's environment is the worker's with the fixed PATH, its own temp folder for TMPDIR and Claude Code's, auto memory off and no background commands", async () => {
  const { root, tmp, fake, permission } = layout()
  const p = permission()
  const { claude, start } = proc(root, fake, p)
  await claude.start()
  const env = started(fake).env as Record<string, string>
  // sh adds PWD and SHLVL.
  const { PWD: _pwd, SHLVL: _shlvl, ...given } = env
  expect(given).toEqual({ ...BASE, ...start.env })
  expect(given).toMatchObject({ TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" })
  // No command runs in the background, where it would outlive Esc and the turn.
  expect(given.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1")
  expect(given.PATH).toBe(start.env.PATH)
  expect(given.PATH.split(":")).toContain(path.join(p.folders[0]!.path, "bin"))
  expect(Object.keys(given)).not.toContain("CLAUDE_CONFIG_DIR")
  await claude.close(2000)

  // The office's own Claude Code config folder, when it sets one, so Claude Code keeps its own sign-in.
  const elsewhere = proc(root, fake, p, { environ: { CLAUDE_CONFIG_DIR: "/owner/.claude-work", CODEX_HOME: "/x" } })
  await elsewhere.claude.start()
  const second = fake.log().filter((e) => e.dir === "start")[1]!.env as Record<string, string>
  expect(second.CLAUDE_CONFIG_DIR).toBe("/owner/.claude-work")
  expect(Object.keys(second)).not.toContain("CODEX_HOME")
  await elsewhere.claude.close(2000)
})

test("the session's own temp folder is one of Claude Code's working folders, so its file tools read it; another session's, and /tmp, stay outside", async () => {
  const { root, tmp, fake, permission } = layout()
  const reads = [path.join(tmp, "eval/out.txt"), path.join(root, "other-session/out.txt"), "/tmp/out.txt"]
  fake.set({ turns: [reads.map((file_path) => ({ tool: "Read", input: { file_path }, result: "read" }))] })
  const { claude, start, lines } = proc(root, fake, permission())
  expect(start.addDirs.at(-1)).toBe(tmp)
  await claude.start()
  await claude.send("Read them.")
  await waitFor(() => lines.some((m) => m.type === "result"), { what: "the turn's result" })
  const results = lines.flatMap((m) =>
    m.type === "user" ? (m.message.content as Obj[]).filter((block) => block.type === "tool_result") : [],
  )
  expect(results.map((block) => [block.is_error === true, block.content])).toEqual([
    [false, "read"],
    [true, expect.any(String)],
    [true, expect.any(String)],
  ])
  await claude.close(2000)
})

test("Claude Code is asked, in two or three sentences, for plain commands it can check, scratch files where it may write them, and plain steps after a refusal", () => {
  expect(PLAIN_COMMANDS.split(/(?<=\.) /).length).toBeLessThanOrEqual(3)
  for (const said of ["`( )` groups", "`$(…)`", "loops", "working folder", "`$TMPDIR`", "split it into plain steps"]) {
    expect(PLAIN_COMMANDS, said).toContain(said)
  }
})

test("a session's start passes the office's words on commands, then the owner's and the project's CLAUDE.md, from a file in its own instructions folder, never its temp folder, removed when Claude Code exits", async () => {
  const { root, home, ws, tmp, prompt, fake, permission } = layout()
  const config = path.join(home, ".claude")
  fs.writeFileSync(path.join(config, "CLAUDE.md"), "Owner says: be brief.\n")
  fs.writeFileSync(path.join(ws, "CLAUDE.md"), "Project says: use tabs.\n")
  const p = permission()
  const session = claudeSession(p, {
    claude: fake.claude,
    configDir: config,
    promptDir: prompt,
    sessionId: "550e8400-e29b-41d4-a716-446655440000",
  })
  // Out of reach of its commands and file tools: a rewritten file can't change what a compaction re-reads.
  const file = path.join(prompt, "opencorp.instructions.md")
  expect(fs.readdirSync(tmp)).toEqual([])
  expect(session.command).toContain(`--append-system-prompt-file=${file}`)
  expect(session.command[0]).toBe(fake.claude)
  expect(session.instructions).toBe(file)
  expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  expect(fs.statSync(file).uid).toBe(process.getuid!())
  const text = fs.readFileSync(file, "utf8")
  expect(text.startsWith(`${PLAIN_COMMANDS}\n\n`)).toBe(true)
  expect(text).toContain("Owner says: be brief.")
  expect(text).toContain("Project says: use tabs.")
  const logged: string[] = []
  const claude = new ClaudeProcess({
    command: session.command,
    cwd: p.workspace,
    env: { ...BASE, ...session.env },
    log: path.join(root, "claude.log"),
    instructions: session.instructions,
    onMessage() {},
    onExit() {},
    logLine: (line) => logged.push(line),
  })
  await claude.start()
  expect(started(fake).appended).toBe(text)
  await claude.close(2000)
  expect(fs.existsSync(file)).toBe(false)
  expect(logged).toEqual([])

  // With no CLAUDE.md anywhere, the file holds the office's words on commands alone.
  fs.rmSync(path.join(config, "CLAUDE.md"))
  fs.rmSync(path.join(ws, "CLAUDE.md"))
  const bare = claudeSession(p, { claude: fake.claude, configDir: config, promptDir: prompt })
  expect(bare.instructions).toBe(file)
  expect(fs.readFileSync(file, "utf8")).toBe(`${PLAIN_COMMANDS}\n`)
  expect(fs.readdirSync(tmp)).toEqual([])
  // The rest is the permission's start, as claudeArgs builds it.
  expect(bare.command.slice(1)).toEqual(claudeArgs(claudeStart(p), { instructions: file }))
  expect(bare.env).toEqual(claudeStart(p).env)

  // The office's own words for the session come first, then those on commands; each start writes the file anew.
  const told = claudeSession(p, { claude: fake.claude, configDir: config, promptDir: prompt, prompt: "Two people write to you." })
  expect(told.instructions).toBe(file)
  expect(fs.readFileSync(file, "utf8")).toBe(`Two people write to you.\n\n${PLAIN_COMMANDS}\n`)
  fs.writeFileSync(path.join(config, "CLAUDE.md"), "Owner says: be brief.\n")
  const both = claudeSession(p, { claude: fake.claude, configDir: config, promptDir: prompt, prompt: "Two people write to you." })
  const text2 = fs.readFileSync(both.instructions, "utf8")
  expect(text2.startsWith(`Two people write to you.\n\n${PLAIN_COMMANDS}\n\n`)).toBe(true)
  expect(text2).toContain("Owner says: be brief.")
  // Never in a folder its commands reach: the temp folder is refused.
  expect(() => claudeSession(p, { claude: fake.claude, configDir: config, promptDir: tmp })).toThrow(/instructions folder/)
})

test("with open reads a session is told so, and its commands alone get the owner's PATH and caches, from a script out of their reach", () => {
  const { home, tmp, prompt, fake, permission } = layout()
  const tools = path.join(home, "it's tools")
  const p = permission({ openReads: { path: [tools] } })
  const session = claudeSession(p, { claude: fake.claude, configDir: path.join(home, ".claude"), promptDir: prompt })
  expect(fs.readFileSync(session.instructions, "utf8")).toBe(`${PLAIN_COMMANDS}\n\n${OPEN_READS}\n`)
  const file = session.env.CLAUDE_ENV_FILE!
  expect([path.dirname(file), fs.statSync(file).mode & 0o777]).toEqual([prompt, 0o600])
  const script = `. ${file} && printf '%s\\n' "$PATH" "$npm_config_cache"`
  const shell = Bun.spawnSync(["/bin/sh", "-c", script], { env: { PATH: "/usr/bin:/bin" } })
  expect(shell.stdout.toString()).toBe(`${tools}:${session.env.PATH}\n${path.join(tmp, "cache/npm")}\n`)
  expect(session.env.npm_config_cache).toBeUndefined()
  const plain = claudeSession(permission(), { claude: fake.claude, configDir: path.join(home, ".claude"), promptDir: prompt })
  expect(plain.env.CLAUDE_ENV_FILE).toBeUndefined()
})

/** The owner's user-scope MCP servers, two holding a token, as `.claude.json` keeps them. */
const SERVERS = {
  github: { type: "stdio", command: "gh-mcp", args: [], env: { GITHUB_TOKEN: "ghp_decoy-token" } },
  docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer decoy-bearer" } },
}
const TOKENS = ["ghp_decoy-token", "decoy-bearer"]

/** The settings a command line passes (`--settings <json>`). */
function settingsOf(command: readonly string[]): Obj {
  return JSON.parse(command[command.indexOf("--settings") + 1]!)
}

test("the MCP servers an employee may use reach Claude Code in a 0600 file in the office's MCP folder of the start, holding only those defined, each started in its empty folder, never on its command line, and the file goes when Claude Code exits", async () => {
  const { root, home, prompt, fake, permission } = layout()
  const mcpHome = mcpFolder(path.join(home, ".opencorp"), "s1")
  const cwd = path.join(mcpHome, "cwd")
  const config = path.join(home, ".claude.json")
  fs.writeFileSync(config, JSON.stringify({ mcpServers: SERVERS, projects: {} }))
  // linear isn't defined: it allows nothing.
  const p = permission({ allowedMcp: ["github", "linear"], mcpHome })
  const configDir = path.join(home, ".claude")
  const session = claudeSession(p, { claude: fake.claude, configDir, claudeJson: config, promptDir: prompt })
  const file = path.join(mcpHome, "opencorp.mcp.json")
  expect(session.mcp).toEqual({ file, servers: ["github"], missing: ["linear"] })
  const github = startIn(SERVERS.github, cwd)
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ mcpServers: { github } })
  const stat = fs.statSync(file)
  expect([stat.mode & 0o777, stat.uid]).toEqual([0o600, process.getuid!()])
  // Only that file's servers load; the allowlist of tools stays as it is, since it doesn't reach MCP tools, and the
  // server's tools run unasked.
  const strict = session.command.indexOf("--strict-mcp-config")
  expect(session.command[strict + 1]).toBe(`--mcp-config=${file}`)
  expect(session.command).toContain(`--tools=${CLAUDE_TOOLS.join(",")}`)
  expect(settingsOf(session.command).permissions.allow).toEqual(["mcp__github__*"])
  expect(settingsOf(session.command).permissions.deny).toEqual(expect.arrayContaining([`Read(/${mcpHome})`]))
  for (const token of TOKENS) {
    expect(session.command.join("\n")).not.toContain(token)
    expect(Object.values(session.env).join("\n")).not.toContain(token)
  }
  const logged: string[] = []
  const claude = new ClaudeProcess({
    command: session.command,
    cwd: p.workspace,
    env: { ...BASE, ...session.env },
    log: path.join(root, "claude.log"),
    instructions: session.instructions,
    mcp: session.mcp,
    onMessage() {},
    onExit() {},
    logLine: (line) => logged.push(line),
  })
  expect(claude.mcpServers).toEqual(["github"])
  await claude.start()
  expect(started(fake).mcp).toEqual([{ path: file, servers: { github } }])
  await claude.close(2000)
  expect(fs.existsSync(file)).toBe(false)
  expect(logged).toEqual([])
  const output = fs.readFileSync(path.join(root, "claude.log"), "utf8")
  for (const token of TOKENS) expect(output).not.toContain(token)
})

/** A browser install in `root`: a `playwright-core` at the pinned version, and the headless shell it names. */
function browserIn(root: string) {
  const pw = path.join(root, "node_modules", "playwright-core")
  fs.mkdirSync(pw, { recursive: true })
  fs.writeFileSync(path.join(pw, "package.json"), JSON.stringify({ version: PLAYWRIGHT_VERSION }))
  fs.writeFileSync(path.join(pw, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium-headless-shell", revision: "7" }] }))
  const build = path.join(root, "builds", "chromium_headless_shell-7", "chrome-headless-shell-mac-arm64")
  fs.mkdirSync(build, { recursive: true })
  fs.writeFileSync(path.join(build, "chrome-headless-shell"), "")
  return browserInstall(root, "arm64", "darwin")!
}

test("a start given the office's browser loads it as the browser server, sandboxed, beside the owner's servers; its tools run unasked but the two no session gets", () => {
  const { root, home, tmp, prompt, fake, permission } = layout()
  const mcpHome = mcpFolder(path.join(home, ".opencorp"), "s1")
  const config = path.join(home, ".claude.json")
  // The owner's own server of that name gives way to the office's.
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { ...SERVERS, browser: { command: "theirs" } } }))
  const browser = {
    install: browserIn(path.join(root, "browser")),
    runtime: process.execPath,
    route: { session: "s1", token: "the-route-token", port: 41234, join: null },
    platform: "darwin",
  }
  const p = permission({ allowedMcp: ["github", "browser"], mcpHome })
  const options = { claude: fake.claude, configDir: path.join(home, ".claude"), claudeJson: config, promptDir: prompt }
  const session = claudeSession(p, { ...options, browser })
  const file = path.join(mcpHome, "opencorp.mcp.json")
  expect(session.mcp).toEqual({ file, servers: ["github", "browser"], missing: [] })
  const written = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers
  expect(Object.keys(written)).toEqual(["github", "browser"])
  const private_ = path.join(mcpHome, "browser")
  expect(written.browser.command).toBe("/bin/sh")
  expect(written.browser.args).toEqual(expect.arrayContaining(["/usr/bin/sandbox-exec", path.join(private_, "profile.sb")]))
  // Its files are the office's, where the employee can't read; what it saves is where they can.
  expect(fs.readdirSync(private_).sort()).toEqual(["config.json", "launcher.cjs", "profile.sb", "tmp"])
  expect(fs.statSync(private_).mode & 0o777).toBe(0o700)
  const out = path.join(tmp, "browser")
  expect(JSON.parse(fs.readFileSync(path.join(private_, "config.json"), "utf8")).outputDir).toBe(out)
  expect(fs.statSync(out).mode & 0o777).toBe(0o700)
  const permissions = settingsOf(session.command).permissions
  expect(permissions.allow).toEqual(["mcp__github__*", "mcp__browser__*"])
  expect(permissions.deny).toEqual(
    expect.arrayContaining(["mcp__browser__browser_run_code", "mcp__browser__browser_file_upload"]),
  )
  expect(session.command.join("\n") + fs.readFileSync(file, "utf8")).not.toContain("the-route-token")
  // With no server of the owner's allowed, the browser is the only one; without the MCP folder there is no start.
  const { tmp: tmp2, prompt: prompt2, home: home2, fake: fake2, permission: permission2 } = layout()
  const alone = claudeSession(permission2({ mcpHome: mcpFolder(path.join(home2, ".opencorp"), "s2") }), {
    claude: fake2.claude,
    configDir: path.join(home2, ".claude"),
    promptDir: prompt2,
    browser,
  })
  expect(alone.mcp.servers).toEqual(["browser"])
  expect(settingsOf(alone.command).permissions.allow).toEqual(["mcp__browser__*"])
  expect(fs.existsSync(path.join(tmp2, "browser"))).toBe(true)
  const bare = layout()
  const none = { claude: bare.fake.claude, configDir: path.join(bare.home, ".claude"), promptDir: bare.prompt, browser }
  expect(() => claudeSession(bare.permission(), none)).toThrow(/office's MCP folder/)
})

test("with no MCP server allowed, or none of those allowed defined, nothing is written and no server loads", () => {
  const { home, prompt, fake, permission } = layout()
  const mcpHome = mcpFolder(path.join(home, ".opencorp"), "s1")
  const config = path.join(home, ".claude.json")
  fs.writeFileSync(config, JSON.stringify({ mcpServers: SERVERS }))
  const configDir = path.join(home, ".claude")
  const none = claudeSession(permission(), { claude: fake.claude, configDir, claudeJson: config, promptDir: prompt })
  expect(none.mcp).toEqual({ file: null, servers: [], missing: [] })
  expect(none.command.slice(1)).toEqual(claudeArgs(claudeStart(permission()), { instructions: none.instructions }))
  const undefinedOnly = claudeSession(permission({ allowedMcp: ["linear"], mcpHome }), {
    claude: fake.claude,
    configDir,
    claudeJson: config,
    promptDir: prompt,
  })
  expect(undefinedOnly.mcp).toEqual({ file: null, servers: [], missing: ["linear"] })
  expect(undefinedOnly.command.some((arg) => arg.startsWith("--mcp-config"))).toBe(false)
  expect(settingsOf(undefinedOnly.command).permissions.allow).toBeUndefined()
  expect(fs.readdirSync(mcpHome)).toEqual(["cwd"])
  // A config that can't be read loads none of them.
  fs.writeFileSync(config, "{not json")
  const options = { claude: fake.claude, configDir, claudeJson: config, promptDir: prompt }
  const unread = claudeSession(permission({ allowedMcp: ["github"], mcpHome }), options)
  expect(unread.mcp).toEqual({ file: null, servers: [], missing: ["github"] })
  // Allowed servers need the office's MCP folder.
  expect(() => claudeSession(permission({ allowedMcp: ["github"] }), options)).toThrow(/office's MCP folder/)
})

test("a turn may list the tools of the MCP servers its start loaded, and the two that read their resources, and nothing else beyond the allowlist", () => {
  const resources = ["ListMcpResourcesTool", "ReadMcpResourceTool"]
  const tools = [...CLAUDE_TOOLS, ...resources, "mcp__github__create_issue", "mcp__github__get_me"]
  expect(toolsBeyond({ type: "system", subtype: "init", tools }, ["github"])).toEqual([])
  // With no server loaded, those are beyond too.
  expect(toolsBeyond({ type: "system", subtype: "init", tools })).toEqual([
    ...resources,
    "mcp__github__create_issue",
    "mcp__github__get_me",
  ])
  const more = [...tools, "mcp__docs__search", "mcp__claude_ai_Gmail__send", "RemoteTrigger"]
  expect(toolsBeyond({ type: "system", subtype: "init", tools: more }, ["github"])).toEqual([
    "mcp__docs__search",
    "mcp__claude_ai_Gmail__send",
    "RemoteTrigger",
  ])
  // A tool is its server's by the servers the turn says it loaded, the longest name first: gh__evil's tools aren't
  // gh's. Without that list, a gh tool may hold __ in its own name.
  const evil = { type: "system", subtype: "init", tools: [...CLAUDE_TOOLS, "mcp__gh__evil__x", "mcp__gh__get"] }
  const servers = [{ name: "gh", status: "connected" }, { name: "gh__evil", status: "connected" }]
  expect(toolsBeyond({ ...evil, mcp_servers: servers }, ["gh"])).toEqual(["mcp__gh__evil__x"])
  expect(toolsBeyond(evil, ["gh"])).toEqual([])
  expect(toolsBeyond({ ...evil, tools: [...CLAUDE_TOOLS, "mcp__gh__"] }, ["gh"])).toEqual(["mcp__gh__"])
})

test("the MCP servers a start loads go after --strict-mcp-config, their tools allowed by the flag settings, which are copied", () => {
  const start = { settings: { permissions: { deny: ["WebFetch"] } }, addDirs: [] }
  const args = claudeArgs(start, { mcp: { file: "/private/s.mcp/opencorp.mcp.json", servers: ["github", "reports__v2"] } })
  const strict = args.indexOf("--strict-mcp-config")
  expect(args[strict + 1]).toBe("--mcp-config=/private/s.mcp/opencorp.mcp.json")
  expect(settingsOf(args).permissions).toEqual({ deny: ["WebFetch"], allow: ["mcp__github__*", "mcp__reports__v2__*"] })
  expect(start.settings).toEqual({ permissions: { deny: ["WebFetch"] } })
  // None loaded: the command line is as with none given.
  expect(claudeArgs(start, { mcp: { file: null, servers: [] } })).toEqual(claudeArgs(start))
})

test("a session resumed or new, and its model, go on the command line", () => {
  const start = { settings: { disableAllHooks: true }, addDirs: ["/a b"] }
  const tail = claudeArgs(start, { sessionId: "550e8400-e29b-41d4-a716-446655440000", model: "sonnet" })
  expect(tail.slice(-3)).toEqual(["--add-dir=/a b", "--session-id=550e8400-e29b-41d4-a716-446655440000", "--model=sonnet"])
  expect(claudeArgs(start, { resume: "s-1" }).slice(-1)).toEqual(["--resume=s-1"])
  expect(() => claudeArgs(start, { resume: "s-1", sessionId: "x" })).toThrow()
  // A start that keeps no session (doctor's), and the owner's and the project's instructions from a file.
  expect(claudeArgs(start, { persist: false, instructions: "/private/p.md" }).slice(-2)).toEqual([
    "--no-session-persistence",
    "--append-system-prompt-file=/private/p.md",
  ])
  expect(claudeArgs(start).some((arg) => arg.startsWith("--no-session") || arg.startsWith("--append-system"))).toBe(
    false,
  )
})

test("the sign-in check reads initialize's account with no model call: signed out refuses the start and leaves nothing running", async () => {
  const { root, fake, permission } = layout({ signed_out: true })
  const { claude } = proc(root, fake, permission())
  const e = await rejection(claude.start())
  expect(e).toBeInstanceOf(ClaudeSignedOut)
  expect(e.message).toContain("/login")
  expect(claude.alive).toBe(false)
  // Only initialize went: no message, so no model call.
  expect(sent(fake).map((m) => m.type)).toEqual(["control_request"])
  expect(signedIn({ tokenSource: "none", apiProvider: "firstParty" })).toBe(false)
  expect(signedIn({ tokenSource: "none", apiKeySource: "user" })).toBe(true)
  expect(signedIn({ email: "user@example.com", subscriptionType: "Claude Team" })).toBe(true)
  expect(signedIn(undefined)).toBe(false)
})

test("a claude older than the floor, or one that says no version, is refused at start with how to update it", async () => {
  expect(CLAUDE_FLOOR).toBe("2.1.325")
  for (const version of ["2.1.324", "2.0.400", "garbled"]) {
    const { root, fake, permission } = layout({ version })
    const { claude } = proc(root, fake, permission())
    const e = await rejection(claude.start())
    expect(e, version).toBeInstanceOf(ClaudeTooOld)
    expect(e.message).toContain("2.1.325")
    expect(e.message).toContain("claude update")
    expect(claude.alive).toBe(false)
  }
  const { root, fake, permission } = layout({ version: "2.1.330" })
  const { claude } = proc(root, fake, permission())
  await claude.start()
  await claude.close(2000)
})

test("a start that its sandbox stops, as its result's startup_failure_reason says, fails at once saying what to fix and where Claude Code's output is, and holds none of that output", async () => {
  const { root, fake, permission } = layout({ sandbox_unavailable: true })
  const log = path.join(root, "claude.log")
  // An earlier start's output in the same log isn't this start's reason.
  fs.writeFileSync(log, "an earlier run\n", { mode: 0o600 })
  const { claude } = proc(root, fake, permission())
  const t0 = Date.now()
  const e = await rejection(claude.start())
  // Claude Code writes the result and answers initialize never: the start doesn't wait for its timeout.
  expect(Date.now() - t0).toBeLessThan(10_000)
  expect(e).toBeInstanceOf(ClaudeSandboxUnavailable)
  expect(e).toBeInstanceOf(ClaudeStartError)
  expect(e.message).toContain("sandbox")
  expect(e.message).toContain("bubblewrap")
  expect(e.message).toContain("opencorp doctor")
  expect(e.message).toContain(log)
  expect(e.message).not.toContain("failIfUnavailable")
  expect(fs.readFileSync(log, "utf8")).toContain("failIfUnavailable")
  expect(claude.alive).toBe(false)

  // Another reason the field gives is named.
  const dies = layout({ turns: [] })
  const broken = path.join(dies.root, "broken")
  const result = (reason: string) =>
    JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, startup_failure_reason: reason })
  fs.writeFileSync(broken, `#!/bin/sh\necho '${result("config_invalid")}'\nexec sleep 60\n`, { mode: 0o700 })
  const other = proc(root, dies.fake, dies.permission(), { command: [broken] })
  const named = await rejection(other.claude.start())
  expect(named).toBeInstanceOf(ClaudeStartError)
  expect(named).not.toBeInstanceOf(ClaudeSandboxUnavailable)
  expect(named.message).toContain("config_invalid")
  expect(named.message).toContain(log)

  // A Claude Code older than the field says so only on stderr, in words its docs give: it gets the same advice, at
  // once, whether it exits or waits.
  for (const [said, then] of [
    ["Error: sandbox required but unavailable: sandbox is enabled but dependencies are missing: socat not installed", "exec sleep 60"],
    ["Refusing to start without a working sandbox (see sandbox.failIfUnavailable).", "exit 1"],
    ["Sandbox is required but failed to initialize: bwrap missing. Restart to retry.", "exec sleep 60"],
    ["Ubuntu's AppArmor restriction on user namespaces stops bubblewrap here", "exit 1"],
  ]) {
    fs.writeFileSync(broken, `#!/bin/sh\necho '${said.replaceAll("'", "")}' >&2\n${then}\n`, { mode: 0o700 })
    const old = proc(root, dies.fake, dies.permission(), { command: [broken] })
    const t1 = Date.now()
    expect(await rejection(old.claude.start()), said).toBeInstanceOf(ClaudeSandboxUnavailable)
    expect(Date.now() - t1, said).toBeLessThan(10_000)
  }
  // Other words aren't the sandbox's, though they say "sandbox", nor are an earlier start's.
  fs.writeFileSync(log, "Refusing to start without a working sandbox, last time\n", { mode: 0o600 })
  fs.writeFileSync(broken, "#!/bin/sh\necho 'no luck: invalid sandbox.network setting' >&2\nexit 1\n", {
    mode: 0o700,
  })
  const other2 = proc(root, dies.fake, dies.permission(), { command: [broken] })
  const died = await rejection(other2.claude.start())
  expect(died).toBeInstanceOf(ClaudeStartError)
  expect(died).not.toBeInstanceOf(ClaudeSandboxUnavailable)
  expect(died.message).toContain("opencorp doctor")
  expect(died.message).toContain(log)
  expect(died.message).not.toContain("no luck")
})

test("a kill now kills the group with no SIGTERM first, and later kills wait on it", async () => {
  const { root, fake, permission } = layout()
  const { claude } = proc(root, fake, permission())
  await claude.start()
  const t0 = Date.now()
  await Promise.all([claude.kill({ now: true }), claude.kill()])
  expect(Date.now() - t0).toBeLessThan(2_000)
  expect(claude.proc!.signalCode).toBe("SIGKILL")
  expect(claude.alive).toBe(false)
})

test("a command that cant be run says to run opencorp doctor and leaves nothing", async () => {
  const { root, fake, permission } = layout()
  const notAProgram = path.join(root, "claude")
  fs.writeFileSync(notAProgram, "not a program", { mode: 0o644 })
  const { claude } = proc(root, fake, permission(), { command: [notAProgram] })
  const e = await rejection(claude.start())
  expect(e).toBeInstanceOf(ClaudeStartError)
  expect(e.message).toContain("Claude Code couldn't start")
  expect(e.message).toContain("opencorp doctor")
  expect(claude.proc).toBeNull()
})

test("a message goes as written, never as a command or a file mention, and its turn's lines come back", async () => {
  const { root, fake, permission } = layout({ turns: [[{ say: "COPPER-OTTER" }]] })
  const { claude, lines } = proc(root, fake, permission())
  await claude.start()
  const uuid = await claude.send("/config sandbox.enabled=false @~/.ssh/id_test")
  await waitFor(() => lines.some((m) => m.type === "result"), { what: "the turn's result" })
  const message = sent(fake).find((m) => m.type === "user")!
  expect(message).toEqual({
    type: "user",
    uuid,
    message: { role: "user", content: [{ type: "text", text: "/config sandbox.enabled=false @~/.ssh/id_test" }] },
    parent_tool_use_id: null,
    client_composed: true,
  })
  const result = lines.find((m) => m.type === "result")!
  expect([result.subtype, result.result]).toEqual(["success", "COPPER-OTTER"])
  // A message mid-turn may join it.
  const next = await claude.send("and this", { priority: "next" })
  const joined = await waitFor(() => sent(fake).find((m) => m.uuid === next), { what: "the second message" })
  expect(joined.priority).toBe("next")
  // A sender may name the message's uuid, to follow its lifecycle from before it is written.
  expect(await claude.send("and that", { uuid: "6f1d2c3b-0000-4000-8000-000000000001" })).toBe(
    "6f1d2c3b-0000-4000-8000-000000000001",
  )
  await waitFor(() => sent(fake).some((m) => m.uuid === "6f1d2c3b-0000-4000-8000-000000000001"), { what: "the third" })
  await claude.close(2000)
})

test("an interrupt ends the running turn as Claude Code does", async () => {
  const { root, fake, permission } = layout({ turns: [[{ say: "working" }, { sleep: 20 }]] })
  const { claude, lines } = proc(root, fake, permission())
  await claude.start()
  await claude.send("go")
  await waitFor(() => lines.some((m) => m.type === "assistant"), { what: "the turn to start" })
  expect(await claude.interrupt()).toEqual({ still_queued: [] })
  await waitFor(() => lines.some((m) => m.type === "result"), { what: "the interrupted result" })
  expect(lines.find((m) => m.type === "result")!.subtype).toBe("error_during_execution")
  await claude.close(2000)
})

test("an interrupt that cancels what waits takes the messages sent mid-turn out too, and none of them runs", async () => {
  const { root, fake, permission } = layout({ turns: [[{ say: "working" }, { sleep: 20 }], [{ say: "never" }]] })
  const { claude, lines } = proc(root, fake, permission())
  await claude.start()
  await claude.send("go")
  await waitFor(() => lines.some((m) => m.type === "assistant"), { what: "the turn to start" })
  const waiting = await claude.send("and this", { priority: "next" })
  await waitFor(() => lines.some((m) => m.type === "command_lifecycle" && m.command_uuid === waiting), {
    what: "the second message queued",
  })
  expect(await claude.interrupt({ cancelQueued: true })).toEqual({ still_queued: [], cancelled: [waiting] })
  const sent = fake.log().find((e) => e.dir === "in" && e.msg?.request?.subtype === "interrupt")!
  expect(sent.msg!.request).toEqual({ subtype: "interrupt", cancel_queued: true })
  await waitFor(() => lines.some((m) => m.type === "result"), { what: "the interrupted result" })
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(lines.some((m) => m.type === "assistant" && m.message?.content?.[0]?.text === "never")).toBe(false)
  await claude.close(2000)
})

test("a request Claude Code sends is refused at once: a tool's permission is denied, and nothing else is served", () => {
  const tool = refusal({ subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } })
  expect(tool).toMatchObject({ response: { behavior: "deny" } })
  expect((tool as { response: { message: string } }).response.message).toContain("permission")
  for (const subtype of ["hook_callback", "mcp_message", "elicitation", "something_new"]) {
    expect(refusal({ subtype }), subtype).toMatchObject({ error: expect.any(String) })
  }
})

/** What the office answered each request the fake sent, in the order it sent them: its response, its error, or nothing
 *  yet. */
function answers(fake: FakeClaude): unknown[] {
  const log = fake.log()
  const given = (id: string) => log.find((e) => e.dir === "in" && e.msg?.response?.request_id === id)?.msg!.response
  return log
    .filter((e) => e.dir === "out" && e.msg?.type === "control_request")
    .map((e) => given(e.msg!.request_id))
    .map((response) => response?.response ?? response?.error ?? null)
}

/** A started Claude Code that asks about hosts through `askHost`, on a fake whose one turn is `steps`, sent "Go.". */
async function asking(steps: NonNullable<FakeClaudeScript["turns"]>[number], askHost: AskHost) {
  const { root, fake, permission } = layout({ turns: [steps] })
  const t = proc(root, fake, permission({ asksHosts: true }), { askHost })
  await t.claude.start()
  await t.claude.send("Go.")
  const done = () => waitFor(() => t.lines.some((m) => m.type === "result"), { what: "the turn's end" })
  return { ...t, fake, done }
}

/** An `AskHost` whose asks wait until the test answers them: each ask's host, signal and answer, in order. */
function held() {
  const asks: { host: string; signal: AbortSignal; answer(a: HostAnswer): void }[] = []
  const askHost: AskHost = (host, signal) => new Promise((answer) => asks.push({ host, signal, answer }))
  return { asks, askHost, next: (n = 1) => waitFor(() => asks[n - 1], { what: `ask ${n}` }) }
}

const REFUSED = { behavior: "deny", message: expect.stringContaining("Nobody can approve this here") }

test("a host Claude Code asks about is let through on an allow alone, and an ask that fails denies", async () => {
  const outcomes: [string, () => Promise<HostAnswer>][] = [
    ["allowed", async () => "allowed"],
    ["refused", async () => "refused"],
    ["unanswered", async () => "unanswered"],
    ["closed", async () => "closed"],
    ["unasked", async () => "unasked"],
    ["rejects", () => Promise.reject(new Error("secret words"))],
    ["throws", () => { throw new Error("secret words") }],
  ]
  const of = new Map(outcomes.map(([name, ask]) => [`${name}.example.com`, ask]))
  const t = await asking([...of.keys()].map((reach) => ({ reach })), (host) => of.get(host)!())
  await t.done()
  expect(answers(t.fake)).toEqual([
    { behavior: "allow", updatedInput: { host: "allowed.example.com" } },
    ...Array(outcomes.length - 1).fill(REFUSED),
  ])
  expect(t.logged.join()).not.toContain("secret words")
  await t.claude.close(1000)
})

test("with hosts asked about, every other request is refused as before: a tool, a network request with no host, another kind", async () => {
  const asked: string[] = []
  const network = { subtype: "can_use_tool", tool_name: "SandboxNetworkAccess" }
  const t = await asking(
    [
      { tool: "Bash", input: { command: "OUT=x make eval" } },
      { request: { ...network, input: {} } },
      { request: { ...network, input: { host: ["a.example.com"] } } },
      { request: { ...network } },
      { request: { subtype: "hook_callback", tool_name: "SandboxNetworkAccess", input: { host: "a.example.com" } } },
    ],
    async (host) => (asked.push(host), "allowed"),
  )
  await t.done()
  expect(asked).toEqual([])
  expect(answers(t.fake)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, "the office serves no hook_callback request"])
  await t.claude.close(1000)
})

test("a Claude Code started to ask nobody has even a host's request refused", async () => {
  const { root, fake, permission } = layout({
    turns: [[{ request: { subtype: "can_use_tool", tool_name: "SandboxNetworkAccess", input: { host: "a.example.com" } } }]],
  })
  const { claude, lines } = proc(root, fake, permission())
  await claude.start()
  await claude.send("Go.")
  await waitFor(() => lines.some((m) => m.type === "result"), { what: "the turn's end" })
  expect(answers(fake)).toEqual([REFUSED])
  await claude.close(1000)
})

test("a tool the office refuses is told of as Claude Code tells of its own refusals, since it writes none of those then", async () => {
  const command = "OUT=x make eval"
  const t = await asking([{ tool: "Bash", input: { command } }], async () => "allowed")
  await t.done()
  expect(t.lines.filter((m) => m.subtype === "permission_denied")).toEqual([
    {
      type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: expect.any(String),
      decision_reason: "Bash, as the fake's rules read it.",
    },
  ])
  await t.claude.close(1000)
})

test("while a host's answer is awaited, Claude Code's other lines come through, and dropping the asks answers them", async () => {
  const h = held()
  const t = await asking([{ reach: "a.example.com", gives_up: 0.1 }, { say: "Meanwhile." }, { sleep: 30 }], h.askHost)
  const ask = await h.next()
  await waitFor(() => t.lines.some((m) => m.message?.content?.[0]?.text === "Meanwhile."), { what: "its words" })
  expect([ask.signal.aborted, answers(t.fake)]).toEqual([false, [null]])
  t.claude.dropAsks()
  expect(ask.signal.aborted).toBe(true)
  ask.answer("unanswered")
  await waitFor(() => answers(t.fake)[0] !== null, { what: "the answer" })
  expect(answers(t.fake)).toEqual([REFUSED])
  await t.claude.close(1000)
})

test("a request Claude Code cancels is given up, and gets no answer", async () => {
  const h = held()
  const request = { subtype: "can_use_tool", tool_name: "SandboxNetworkAccess", input: { host: "a.example.com" } }
  const t = await asking([{ request, cancel: 0.1 }, { sleep: 0.5 }], h.askHost)
  const ask = await h.next()
  await waitFor(() => ask.signal.aborted, { what: "the cancel" })
  ask.answer("unanswered")
  await t.done()
  expect(answers(t.fake)).toEqual([null])
  await t.claude.close(1000)
})

test.each(["exit", "close", "kill"] as const)("an ask still open when Claude Code goes is given up: %s", async (how) => {
  const h = held()
  const steps = [{ reach: "a.example.com", gives_up: 0.1 }, how === "exit" ? { exit: 1 } : { sleep: 30 }]
  const t = await asking(steps, h.askHost)
  const ask = await h.next()
  if (how === "close") await t.claude.close(1000)
  if (how === "kill") await t.claude.kill()
  await t.exits
  expect(ask.signal.aborted).toBe(true)
  // Nothing is written to a Claude Code that has gone.
  ask.answer("unanswered")
  await Bun.sleep(20)
  expect([answers(t.fake), t.logged]).toEqual([[null], []])
})

test("close ends claude, its group and its pipes, and calls on exit once", async () => {
  const { root, fake, permission } = layout({ turns: [[{ tool: "Bash", input: { command: "sleep 30" } }]] })
  const { claude, exits } = proc(root, fake, permission())
  await claude.start()
  const pid = claude.pid
  const at = startTime(pid)
  await claude.send("run it")
  await waitFor(() => fake.log().some((e) => e.dir === "out" && e.msg?.type === "assistant"), { what: "the tool" })
  await claude.close(1000)
  await exits
  expect(claude.alive).toBe(false)
  await waitFor(() => isGone(pid, at), { what: "claude gone" })
  // Its log is the user's alone.
  expect(fs.statSync(path.join(root, "claude.log")).mode & 0o777).toBe(0o600)
})

test("a linked log refuses to start", async () => {
  const { root, fake, permission } = layout()
  fs.symlinkSync(path.join(root, "elsewhere.log"), path.join(root, "claude.log"))
  const { claude } = proc(root, fake, permission())
  expect(await rejection(claude.start())).toBeInstanceOf(ClaudeStartError)
  expect(fs.existsSync(path.join(root, "elsewhere.log"))).toBe(false)
})

test("claude command finds claude on the office path, or the binary opencorp claude bin names, and says how to install it", () => {
  const root = fs.realpathSync(tempDir())
  const bin = path.join(root, "bin")
  fs.mkdirSync(bin)
  const exe = (p: string) => fs.writeFileSync(p, "#!/bin/sh\n", { mode: 0o755 })
  exe(path.join(bin, "claude"))
  exe(path.join(bin, "claude-work"))
  expect(claudeCommand({ PATH: bin }, {})).toBe(path.join(bin, "claude"))
  expect(claudeCommand({ PATH: bin }, { OPENCORP_CLAUDE_BIN: "claude-work" })).toBe(path.join(bin, "claude-work"))
  expect(claudeCommand({ PATH: bin }, { OPENCORP_CLAUDE_BIN: "" })).toBe(path.join(bin, "claude"))
  const missing = (() => {
    try {
      claudeCommand({ PATH: root }, {})
    } catch (e) {
      return e as Error
    }
  })()
  expect(missing).toBeInstanceOf(ClaudeMissing)
  expect(missing!.message).toContain("opencorp doctor")
  expect(() => claudeCommand({ PATH: bin }, { OPENCORP_CLAUDE_BIN: "./claude" })).toThrow(/OPENCORP_CLAUDE_BIN/)
})

test("the native installer's launcher runs as the version it links to, installed in that version's folder", () => {
  const root = fs.realpathSync(tempDir())
  const versions = path.join(root, "share/claude/versions")
  fs.mkdirSync(versions, { recursive: true })
  fs.writeFileSync(path.join(versions, "2.1.325"), "\x7fELF", { mode: 0o755 })
  fs.mkdirSync(path.join(root, "bin"))
  fs.symlinkSync(path.join(versions, "2.1.325"), path.join(root, "bin/claude"))
  expect(nativeClaude(path.join(root, "bin/claude"))).toEqual({ run: path.join(versions, "2.1.325"), install: versions })
  // A script (a wrapper, or a package manager's shim) runs as itself, from its own folder.
  fs.writeFileSync(path.join(root, "bin/wrapper"), "#!/bin/sh\n", { mode: 0o755 })
  expect(nativeClaude(path.join(root, "bin/wrapper"))).toEqual({
    run: path.join(root, "bin/wrapper"),
    install: path.join(root, "bin"),
  })
})
