/** How the office daemon is started: its command, environment and log, and the host it runs on. */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { expect, onTestFinished, spyOn, test } from "bun:test"
import {
  KILL_GRACE_MS,
  Launch,
  type PinOptions,
  daemonArgs,
  daemonEnv,
  launch,
  officeAnswers,
  pinDaemon,
  requireCompany,
  resolveHome,
  runCommand,
  wantedHome,
} from "../../../src/runtime/service/launch.ts"
import { sameProcess, startTime } from "../../../src/util/proc.ts"
import { selfCommand, spawnPty, unsafeEnvName } from "../../../src/platform.ts"
import { isGone, ps, shortDir, tempDir, waitFor } from "../../helpers.ts"
import { Runner, makeHost, SRC } from "../../features/setup/helpers.ts"

// Resolved as `launch` resolves it: on a machine without /Users the path comes back as given.
const HOME = resolveHome("/Users/owner/.opencorp")

test("the launch command is the daemons with absolute paths", () => {
  const got = launch("/Users/owner/.opencorp", {
    command: ["/opt/opencorp/bin/opencorp"],
    environ: { PATH: "/usr/bin" },
    userHome: "/Users/owner",
  })
  expect(got).toEqual(
    new Launch(
      ["/opt/opencorp/bin/opencorp", "daemon", "--home", HOME],
      { PATH: "/usr/bin" },
      path.join(HOME, "office"),
      HOME,
      "office",
    ),
  )
  expect([got.office, got.log, got.socket]).toEqual([
    path.join(HOME, "office"),
    path.join(HOME, "office", "office.log"),
    path.join(HOME, "office", "office.sock"),
  ])
  const checkout: [string, ...string[]] = [
    "/b/bun",
    "--no-install",
    "--no-env-file",
    "--config=/dev/null",
    "/c/packages/cli/src/main.ts",
  ]
  expect(launch(HOME, { command: checkout, environ: {}, userHome: "/Users/owner" }).argv).toEqual([
    ...checkout,
    "daemon",
    "--home",
    HOME,
  ])
  expect(launch(HOME, { environ: {}, userHome: "/Users/owner" }).argv).toEqual([
    ...selfCommand(),
    "daemon",
    "--home",
    HOME,
  ])
})

test("the home is stored as its realpath", () => {
  const dir = tempDir()
  const real = path.join(dir, "real")
  fs.mkdirSync(real)
  fs.symlinkSync(real, path.join(dir, "link"))
  const got = launch(path.join(dir, "link"), { command: ["/opt/opencorp/bin/opencorp"], environ: {}, userHome: dir })
  expect(got.home).toBe(fs.realpathSync(real))
  expect(got.argv.at(-1)).toBe(got.home)
})

test("another home gets its own service name", () => {
  const other = launch("/tmp/h", { command: ["/opt/opencorp/bin/opencorp"], environ: {}, userHome: "/Users/owner" })
  expect(other.name).toMatch(/^office-[0-9a-f]{8}$/)
  expect(launch("/tmp/h", { command: ["/x"], environ: {}, userHome: "/Users/owner" }).name).toBe(other.name)
})

test("the daemon gets only the worker allowlist never keys", () => {
  const environ = {
    PATH: "/usr/bin",
    HOME: "/Users/owner",
    LC_ALL: "C",
    LANG: "en_US.UTF-8",
    ANTHROPIC_API_KEY: "sk-secret",
    GITHUB_TOKEN: "ghp",
    OPENCORP_HOME: "/x",
    // iTerm's, which change with its version: they'd rewrite the service file for nothing.
    LC_TERMINAL: "iTerm2",
    LC_TERMINAL_VERSION: "3.5.0",
  }
  expect(daemonEnv(environ)).toEqual({ PATH: "/usr/bin", HOME: "/Users/owner", LC_ALL: "C", LANG: "en_US.UTF-8" })
})

test("the daemon keeps which codex to run and its home", () => {
  const environ = {
    PATH: "/usr/bin",
    CODEX_HOME: "/Users/owner/.codex-alt",
    OPENCORP_CODEX_BIN: "/opt/codex",
    OPENAI_API_KEY: "sk-secret",
  }
  expect(daemonEnv(environ)).toEqual({
    PATH: "/usr/bin",
    CODEX_HOME: "/Users/owner/.codex-alt",
    OPENCORP_CODEX_BIN: "/opt/codex",
  })
})

test("the daemon keeps which claude code to run and its config folder, never a claude key", () => {
  const environ = {
    PATH: "/usr/bin",
    CLAUDE_CONFIG_DIR: "/Users/owner/.claude-work",
    OPENCORP_CLAUDE_BIN: "/opt/claude",
    OPENCORP_SOCAT_BIN: "/opt/socat/bin/socat",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    CLAUDE_CODE_OAUTH_TOKEN: "oat-secret",
    CLAUDE_CODE_PLUGIN_DIRS: "/Users/owner/plugins",
  }
  expect(daemonEnv(environ)).toEqual({
    PATH: "/usr/bin",
    CLAUDE_CONFIG_DIR: "/Users/owner/.claude-work",
    OPENCORP_CLAUDE_BIN: "/opt/claude",
    OPENCORP_SOCAT_BIN: "/opt/socat/bin/socat",
  })
})

test("the daemon keeps the switch that stops it fetching model prices", () => {
  expect(daemonEnv({ PATH: "/usr/bin", OPENCORP_PRICE_FETCH: "0" })).toEqual({ PATH: "/usr/bin", OPENCORP_PRICE_FETCH: "0" })
})

test("the daemon keeps where tls finds ca certificates when set", () => {
  const environ = {
    PATH: "/usr/bin",
    SSL_CERT_FILE: "/etc/pki/tls/certs/ca-bundle.crt",
    SSL_CERT_DIR: "/etc/pki/tls/certs",
    REQUESTS_CA_BUNDLE: "/ca.pem",
  }
  expect(daemonEnv(environ)).toEqual({
    PATH: "/usr/bin",
    SSL_CERT_FILE: "/etc/pki/tls/certs/ca-bundle.crt",
    SSL_CERT_DIR: "/etc/pki/tls/certs",
  })
  expect(daemonEnv({ PATH: "/usr/bin" })).toEqual({ PATH: "/usr/bin" })
})

test("the daemon path keeps only absolute entries", () => {
  const mixed = { PATH: "/usr/bin::bin:./x:/opt/b/../c:", HOME: "/Users/owner" }
  expect(daemonEnv(mixed)).toEqual({ PATH: "/usr/bin:/opt/b/../c", HOME: "/Users/owner" })
  const relative = { PATH: "bin:.", HOME: "/Users/owner" }
  expect(daemonEnv(relative)).toEqual({ HOME: "/Users/owner" })
  for (const environ of [mixed, relative]) expect(daemonEnv(daemonEnv(environ))).toEqual(daemonEnv(environ))
})

test("the daemon env leaves out every name a self spawn may not carry", () => {
  const environ = {
    PATH: "/usr/bin",
    BUN_OPTIONS: "--preload=/tmp/x.ts",
    NODE_OPTIONS: "--require=/tmp/x.js",
    LD_PRELOAD: "/tmp/x.so",
    DYLD_INSERT_LIBRARIES: "/tmp/x.dylib",
    NODE_PATH: "/tmp/mods",
  }
  const env = daemonEnv(environ)
  expect(env).toEqual({ PATH: "/usr/bin" })
  for (const key of Object.keys(env)) expect(unsafeEnvName(key)).toBe(false)
})

test("the daemon parser takes home and reexeced and nothing else", () => {
  expect(daemonArgs(["--home", "/h", "--reexeced"])).toEqual({ home: "/h", reexeced: true })
  expect(daemonArgs([])).toEqual({ home: undefined, reexeced: false })
  for (const argv of [["--reexeced=x"], ["--bogus"], ["pos"]]) expect(() => daemonArgs(argv)).toThrow()
  // An empty home would resolve to the cwd.
  expect(() => daemonArgs(["--home="])).toThrow("the home can't be empty")
})

test("the wanted home is the flag, else OPENCORP_HOME, else the default", () => {
  expect(wantedHome("/f", { OPENCORP_HOME: "/x" }, "/u")).toBe("/f")
  expect(wantedHome(undefined, { OPENCORP_HOME: "/x" }, "/u")).toBe("/x")
  // An empty value counts as unset.
  expect(wantedHome(undefined, { OPENCORP_HOME: "" }, "/u")).toBe("/u/.opencorp")
  expect(wantedHome(undefined, {}, "/u")).toBe("/u/.opencorp")
})

const COMMAND: [string] = ["/opt/opencorp/bin/opencorp"]

/** A `pinDaemon` run on `argv` with a stub re-exec that records its calls and returns, and a `write` that keeps
 *  the text. */
function pin(argv: string[], options: Omit<PinOptions, "exec" | "write" | "command"> = {}, exec?: PinOptions["exec"]) {
  const calls: { argv: string[]; env: Record<string, string>; cwd: string }[] = []
  let text = ""
  const code = pinDaemon(argv, {
    command: COMMAND,
    exec:
      exec ??
      ((argv, env, cwd) => {
        calls.push({ argv, env, cwd })
        return undefined as never
      }),
    write: (t) => void (text += t),
    ...options,
  })
  return { code, calls, text }
}

/** `home` with a company clone's `.git`, which the daemon checks for before it makes anything. */
function withCompany(home: string): string {
  fs.mkdirSync(path.join(home, "company", ".git"), { recursive: true })
  return home
}

/** A clean caller env for `home`. */
function clean(home: string): Record<string, string> {
  return { PATH: "/usr/bin:/bin", HOME: home, LANG: "en_US.UTF-8" }
}

test("a daemon already in the office env and folder runs on", () => {
  const home = withCompany(tempDir())
  const office = path.join(home, "office")
  const got = pin(["--home", home], { environ: daemonEnv(clean(home)), cwd: () => office })
  expect(got.code).toBeUndefined()
  expect(got.calls).toEqual([])
  expect(got.text).toBe("")
  expect(fs.statSync(office).mode & 0o777).toBe(0o700)
})

test("a daemon with another env re-execs into the office env and folder", () => {
  const home = withCompany(tempDir())
  const office = path.join(home, "office")
  const argv = [...COMMAND, "daemon", "--home", home, "--reexeced"]
  const reexec = (env: Record<string, string>) => ({ argv, env, cwd: office })
  const poisoned = { ...clean(home), OPENAI_API_KEY: "sk-live-0000", BUN_OPTIONS: "--preload x" }
  const shell = pin(["--home", home], { environ: poisoned, cwd: () => office })
  expect(shell.code).toBe(1)
  expect(shell.calls).toEqual([reexec(daemonEnv(poisoned))])
  expect(shell.calls[0]!.env).toEqual(clean(home))
  expect(shell.text).toBe("opencorp office: can't re-exec into the office's env: returned\n")
  const elsewhere = pin(["--home", home], { environ: clean(home), cwd: () => tempDir() })
  expect(elsewhere.code).toBe(1)
  expect(elsewhere.calls).toEqual([reexec(clean(home))])
  const link = path.join(tempDir(), "link")
  fs.symlinkSync(home, link)
  const linked = pin(["--home", link], { environ: { ...poisoned, HOME: link }, cwd: () => office })
  expect(linked.code).toBe(1)
  expect(linked.calls.map((c) => [c.argv, c.cwd])).toEqual([[argv, office]])
  const deleted = pin(["--home", home], {
    environ: clean(home),
    cwd: () => {
      throw Object.assign(new Error("deleted"), { code: "ENOENT" })
    },
  })
  expect(deleted.code).toBe(1)
  expect(deleted.calls).toEqual([reexec(clean(home))])
})

test("with OPENCORP_HOME set and no flag the daemon re-execs on that home", () => {
  // A stand-in user home, so a daemon that ignored OPENCORP_HOME could never reach the owner's ~/.opencorp.
  const userHome = tempDir()
  const homedir = spyOn(os, "homedir").mockReturnValue(userHome)
  onTestFinished(() => homedir.mockRestore())
  const home = withCompany(tempDir())
  const office = path.join(home, "office")
  const got = pin([], { environ: { ...clean(home), OPENCORP_HOME: home }, cwd: () => office })
  expect(got.code).toBe(1)
  expect(got.calls).toEqual([
    { argv: [...COMMAND, "daemon", "--home", fs.realpathSync(home), "--reexeced"], env: clean(home), cwd: office },
  ])
  expect(got.calls[0]!.env.OPENCORP_HOME).toBeUndefined()
  // A relative value resolves against the caller's cwd, before the re-exec moves to the office.
  const parent = path.dirname(home)
  const cwd = process.cwd()
  process.chdir(parent)
  try {
    const relative = pin([], { environ: { ...clean(home), OPENCORP_HOME: path.basename(home) }, cwd: () => office })
    expect(relative.calls.map((c) => c.argv)).toEqual([
      [...COMMAND, "daemon", "--home", fs.realpathSync(home), "--reexeced"],
    ])
  } finally {
    process.chdir(cwd)
  }
  expect(fs.readdirSync(userHome)).toEqual([])
})

test("a daemon that still differs after its re-exec exits 1 naming variables not values", () => {
  const home = withCompany(tempDir())
  const environ = { ...clean(home), OPENAI_API_KEY: "sk-live-0000" }
  const got = pin(["--home", home, "--reexeced"], { environ, cwd: () => tempDir() })
  expect(got.code).toBe(1)
  expect(got.text).toBe("opencorp office: still not in the office's env after a re-exec: OPENAI_API_KEY, cwd\n")
  expect(got.text).not.toContain("sk-live-0000")
  expect(got.calls).toEqual([])
})

test("bad arguments exit 2 before any re-exec", () => {
  const home = path.join(tempDir(), "h")
  for (const argv of [["--bogus"], ["--home", home, "--bogus"]]) {
    const got = pin(argv, { environ: { OPENAI_API_KEY: "sk-live-0000" } })
    expect(got.code).toBe(2)
    expect(got.text).toStartWith("opencorp office: ")
    expect(got.calls).toEqual([])
  }
  expect(fs.existsSync(home)).toBe(false)
})

test("a refused office dir exits 1 before any re-exec", () => {
  const home = withCompany(tempDir())
  const office = path.join(home, "office")
  fs.symlinkSync(tempDir(), office)
  const got = pin(["--home", home], { environ: clean(home), cwd: () => tempDir() })
  expect(got.code).toBe(1)
  expect(got.text).toBe(`opencorp office: the office directory ${office} is a symlink\n`)
  expect(got.calls).toEqual([])
})

test("a failed re-exec exits 1 with the errors code and never its message", () => {
  const home = withCompany(tempDir())
  const options = { environ: { ...clean(home), OPENAI_API_KEY: "sk-live-0000" }, cwd: () => tempDir() }
  const coded = pin(["--home", home], options, () => {
    throw Object.assign(new Error("boom sk-live-0000"), { code: "ENOENT" })
  })
  expect(coded.code).toBe(1)
  expect(coded.text).toBe("opencorp office: can't re-exec into the office's env: ENOENT\n")
  const typed = pin(["--home", home], options, () => {
    throw new RangeError("boom sk-live-0000")
  })
  expect(typed.code).toBe(1)
  expect(typed.text).toBe("opencorp office: can't re-exec into the office's env: RangeError\n")
})

test("a home with no company exits 1 and creates nothing before any re-exec", () => {
  const home = tempDir()
  const bare = pin(["--home", home], { environ: clean(home), cwd: () => tempDir() })
  expect(bare.code).toBe(1)
  expect(bare.text).toBe(`opencorp office: no company repo at ${path.join(fs.realpathSync(home), "company")}\n`)
  expect(fs.readdirSync(home)).toEqual([])
  expect(bare.calls).toEqual([])
  const parent = tempDir()
  const nested = pin(["--home", path.join(parent, "a", "b")], { environ: clean(parent), cwd: () => tempDir() })
  expect(nested.code).toBe(1)
  expect(nested.text).toStartWith("opencorp office: no company repo at ")
  expect(fs.existsSync(path.join(parent, "a"))).toBe(false)
  expect(nested.calls).toEqual([])
})

test("require company throws for a home without a company clone", () => {
  const home = tempDir()
  expect(() => requireCompany(home)).toThrow(`no company repo at ${path.join(home, "company")}`)
  requireCompany(withCompany(home))
})

test("a missing program is exit 127 not an exception", async () => {
  const out = await runCommand(["/nonexistent/launchctl", "print"])
  expect(out.code).toBe(127)
  expect(out.stderr).toContain("nonexistent")
})

test("run command runs with exactly the env it is given", async () => {
  const out = await runCommand(["/usr/bin/env"], { env: { PATH: "/usr/bin:/bin", OPENCORP_X: "1" } })
  expect(out.code).toBe(0)
  expect(out.stdout.split("\n").filter(Boolean).sort()).toEqual(["OPENCORP_X=1", "PATH=/usr/bin:/bin"])
})

/** Whether a child of this process is still running `args`. Reads only. */
function childRuns(args: string): boolean {
  const lines = execFileSync(ps(), ["-A", "-o", "ppid=,args="], { env: {}, timeout: 5000 }).toString().split("\n")
  return lines.some((line) => {
    const [ppid, ...rest] = line.trim().split(/\s+/)
    return Number(ppid) === process.pid && rest.join(" ") === args
  })
}

test("a program that outlives the timeout is exit 124", async () => {
  const started = performance.now()
  const out = await runCommand(["/bin/sleep", "5"], { timeoutMs: 200 })
  expect(performance.now() - started).toBeLessThan(3000)
  expect(out).toEqual({ code: 124, stdout: "", stderr: "/bin/sleep timed out" })
  expect(childRuns("/bin/sleep 5")).toBe(false)

  // Output written before the kill is kept.
  expect(await runCommand(["/bin/sh", "-c", "echo hi; exec /bin/sleep 5"], { timeoutMs: 1000 })).toEqual({
    code: 124,
    stdout: "hi\n",
    stderr: "/bin/sh timed out",
  })

  // A grandchild holding the pipes doesn't hold the call past its timeout. The grandchild writes its own pid
  // before it becomes the sleep, so the file appears however soon its parent is killed once it has started it;
  // the 1 s timeout leaves time to start it.
  const pidFile = path.join(tempDir(), "pid")
  const again = performance.now()
  const held = await runCommand(
    ["/bin/sh", "-c", `/bin/sh -c 'echo $$ > ${pidFile}; exec /bin/sleep 5' & wait`],
    { timeoutMs: 1000 },
  )
  const took = performance.now() - again
  const grandchild = await waitFor(() => {
    const text = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8") : ""
    return /^\d+\n$/.test(text) ? Number(text) : null
  }, {
    timeout: 5000,
    what: "the grandchild's pid",
  })
  const grandchildStarted = startTime(grandchild)
  onTestFinished(() => {
    if (grandchildStarted !== null && sameProcess(grandchild, grandchildStarted)) process.kill(grandchild, "SIGKILL")
  })
  expect(took).toBeLessThan(3000)
  expect(held.code).toBe(124)
})

test("a command at its timeout gets SIGTERM, which lets it put the terminal back, and SIGKILL only after the grace", async () => {
  const mark = path.join(tempDir(), "mark")
  const started = performance.now()
  // It notes the SIGTERM and carries on, as a program that ignores it would.
  const script = `trap 'echo term >> ${mark}' TERM; while :; do /bin/sleep 0.1; done`
  const out = await runCommand(["/bin/sh", "-c", script], { timeoutMs: 300 })
  expect(out).toEqual({ code: 124, stdout: "", stderr: "/bin/sh timed out" })
  expect(fs.readFileSync(mark, "utf8")).toBe("term\n")
  expect(performance.now() - started).toBeGreaterThanOrEqual(300 + KILL_GRACE_MS - 50)
}, 20_000)

test("a command cut off at its timeout leaves the terminal in the mode it found, echo on", async () => {
  const dir = tempDir()
  const file = path.join(dir, "driver.ts")
  // On the terminal the driver's stdin is, the command turns echo off as a password prompt does, then hangs.
  fs.writeFileSync(
    file,
    `import { runCommand, STDIN_TERMINAL } from ${JSON.stringify(path.join(SRC, "runtime/service/launch.ts"))}
const argv = ["/bin/sh", "-c", "stty -echo < /dev/tty; exec /bin/sleep 30"]
const done = await runCommand(argv, { timeoutMs: 1500, terminal: STDIN_TERMINAL })
process.stdout.write(\`ended \${done.code}\\n\`)
await new Promise((resolve) => setTimeout(resolve, 30_000))
`,
  )
  let out = ""
  const decoder = new TextDecoder()
  // The same flags as CHECKOUT_FLAGS in src/platform.ts.
  const argv = [process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", file]
  const pty = spawnPty(argv, {
    cwd: dir,
    env: { PATH: "/usr/bin:/bin", TERM: "xterm" },
    cols: 80,
    rows: 24,
    onData: (chunk) => (out += decoder.decode(chunk)),
  })
  onTestFinished(async () => {
    pty.kill("SIGKILL")
    await pty.exited
  })
  await waitFor(() => !pty.modes().echo, { timeout: 10_000, what: "the command turning echo off" })
  await waitFor(() => out.includes("ended 124"), { timeout: 10_000, what: "the command's timeout" })
  expect(pty.modes().echo).toBe(true)
}, 30_000)

/** A script whose grandchild writes its own pid to `pidFile` and becomes a sleep of `secs` seconds. */
function grandchildScript(pidFile: string, secs: number): [string, ...string[]] {
  return ["/bin/sh", "-c", `/bin/sh -c 'echo $$ > ${pidFile}; exec /bin/sleep ${secs}' & wait`]
}

/** The pid `pidFile` holds once it is complete. */
function pidIn(pidFile: string): Promise<number> {
  return waitFor(() => {
    const text = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8") : ""
    return /^\d+\n$/.test(text) ? Number(text) : null
  }, { timeout: 5000, what: "the grandchild's pid" })
}

/** Kills `pid` when the test finishes if it still has `started`. */
function killAtEnd(pid: number, started: number | null) {
  onTestFinished(() => {
    if (started !== null && sameProcess(pid, started)) process.kill(pid, "SIGKILL")
  })
}

test("a grouped command's timeout kills its whole group", async () => {
  const pidFile = path.join(tempDir(), "pid")
  const done = runCommand(grandchildScript(pidFile, 30), { timeoutMs: 3000, group: true })
  const grandchild = await pidIn(pidFile)
  const started = startTime(grandchild)
  expect(started).not.toBeNull()
  killAtEnd(grandchild, started)
  expect(await done).toEqual({ code: 124, stdout: "", stderr: "/bin/sh timed out" })
  await waitFor(() => isGone(grandchild, started), { timeout: 5000, what: "the grandchild gone" })
}, 30_000)

test("a grouped command ends when this process exits", async () => {
  const dir = tempDir()
  const pidFile = path.join(dir, "pid")
  const out = path.join(dir, "out")
  const file = path.join(dir, "driver.ts")
  const at = (name: string) => JSON.stringify(path.join(SRC, name))
  // It writes the grandchild's pid and start time, then exits with the command still running.
  fs.writeFileSync(
    file,
    `import fs from "node:fs"
import { runCommand } from ${at("runtime/service/launch.ts")}
import { startTime } from ${at("util/proc.ts")}
void runCommand(${JSON.stringify(grandchildScript(pidFile, 30))}, { timeoutMs: 60_000, group: true })
for (let i = 0; i < 250; i++) {
  const text = fs.existsSync(${JSON.stringify(pidFile)}) ? fs.readFileSync(${JSON.stringify(pidFile)}, "utf8") : ""
  if (/^\\d+\\n$/.test(text)) {
    fs.writeFileSync(${JSON.stringify(out)}, \`\${Number(text)} \${startTime(Number(text))}\`)
    process.exit(0)
  }
  await new Promise((resolve) => setTimeout(resolve, 20))
}
process.exit(1)
`,
  )
  // The same flags as CHECKOUT_FLAGS in src/platform.ts.
  execFileSync(process.execPath, ["--no-install", "--no-env-file", "--config=/dev/null", file], {
    cwd: dir,
    stdio: "ignore",
    timeout: 20_000,
  })
  const [pid, started] = fs.readFileSync(out, "utf8").split(" ").map(Number) as [number, number]
  expect(Number.isNaN(started)).toBe(false)
  killAtEnd(pid, started)
  await waitFor(() => isGone(pid, started), { timeout: 5000, what: "the grandchild gone" })
}, 30_000)

test("office answers is false without a server, for a non 200 and for one that never replies", async () => {
  const dir = shortDir()
  expect(await officeAnswers(path.join(dir, "missing.sock"))).toBe(false)

  const failing = http.createServer((_, res) => res.writeHead(503).end())
  const silent = new Set<net.Socket>()
  const mute = net.createServer((conn) => silent.add(conn))
  try {
    await new Promise<void>((resolve) => failing.listen(path.join(dir, "503.sock"), resolve))
    expect(await officeAnswers(path.join(dir, "503.sock"))).toBe(false)

    await new Promise<void>((resolve) => mute.listen(path.join(dir, "mute.sock"), resolve))
    const started = performance.now()
    expect(await officeAnswers(path.join(dir, "mute.sock"), 300)).toBe(false)
    expect(performance.now() - started).toBeLessThan(2000)
  } finally {
    for (const conn of silent) conn.destroy()
    failing.closeAllConnections()
    await Promise.all([failing, mute].map((s) => new Promise((resolve) => s.close(resolve))))
  }
})

test("the install test host runs nothing real and its clock moves only when it sleeps", async () => {
  const runner = new Runner([[["launchctl", "print"], 113, "no such service"]])
  const host = makeHost("/Users/owner", runner)
  expect(await host.run(["launchctl", "print", "gui/501/office"])).toEqual({
    code: 113,
    stdout: "",
    stderr: "no such service",
  })
  expect(await host.run(["launchctl", "bootout"])).toEqual({ code: 0, stdout: "", stderr: "" })
  expect(runner.calls).toEqual([["launchctl", "print", "gui/501/office"], ["launchctl", "bootout"]])
  expect([host.userHome, host.uid, host.which("tmux"), await host.answers("/x.sock")]).toEqual([
    "/Users/owner",
    501,
    null,
    false,
  ])
  expect(() => host.spawn(["/bin/true"], {})).toThrow("tests never spawn without a stand-in")
  const before = host.clock()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(host.clock()).toBe(before)
  await host.sleep(250)
  expect(host.clock()).toBe(before + 250)
})
