import { afterAll, expect, onTestFinished, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { selfCommand } from "@opencorp/office/platform"
import { browser } from "../src/commands/browser"
import { doctor } from "../src/commands/doctor"
import { offboard } from "../src/commands/offboard"
import { restart } from "../src/commands/restart"
import { start } from "../src/commands/start"
import { stop } from "../src/commands/stop"
import { tui } from "../src/commands/tui"
import { main } from "../src/main"
import { OfficeDropped, OfficeError, OfficeTimeout, OfficeUnavailable } from "@opencorp/client"
import net from "node:net"
import {
  type Deps,
  INTERRUPT_GRACE_MS,
  install,
  installSpawn,
  officeDown,
  officeNotRunning,
  realDeps,
} from "../src/office"
import { staleSocket } from "./sockets"
import { createFakeOffice } from "@opencorp/tui/fake-office"

/** What a client says when no office answers at `home`. */
const notRunningAt = (home: string) =>
  `The office at ${home} isn't running. Run \`opencorp start\` (or \`opencorp doctor\` if it won't start);` +
  " set $OPENCORP_HOME if your office is elsewhere."

const WRAPPER = path.resolve(import.meta.dir, "../bin/opencorp")

// The home folder the commands get, in place of the real one: the install runs in it.
const HOME_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oc-office-")))
afterAll(() => fs.rmSync(HOME_DIR, { recursive: true, force: true }))

/**
 * Runs the wrapper with `args` in `cwd` with exactly `env` and stdin closed, leading its own process group; resolves
 * to its exit code and output, or fails after 20 s showing what it wrote. The group is killed after, so the install
 * never outlives the test.
 */
async function runWrapper(args: string[], cwd: string, env: Record<string, string>) {
  const proc = spawn(WRAPPER, args, { cwd, env, stdio: "pipe", detached: true })
  let stdout = ""
  let stderr = ""
  proc.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d))
  proc.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d))
  proc.stdin.end()
  try {
    const exited = new Promise<number | null>((resolve) => proc.on("close", (code) => resolve(code)))
    const code = await Promise.race([exited, Bun.sleep(20_000).then(() => "timed out" as const)])
    if (code === "timed out") throw new Error(`no exit within 20 s; stdout:\n${stdout}\nstderr:\n${stderr}`)
    return { code, stdout, stderr }
  } finally {
    try {
      process.kill(-proc.pid!, "SIGKILL")
    } catch {}
  }
}

/** Deps whose spawn records each call and resolves to `code`. */
function fake(code = 0) {
  const calls: { argv: string[]; cwd: string; env: Record<string, string> }[] = []
  const deps: Deps = {
    spawn: async (argv, { cwd, env }) => {
      calls.push({ argv, cwd, env })
      return code
    },
  }
  return { deps, calls }
}

/** The arguments `installSpawn` passes the install for `command` and `args`, run from `/somewhere`. */
function passed(command: string, args: string[]) {
  return installSpawn(command, args, {}, () => "/somewhere", HOME_DIR).argv.slice(selfCommand().length + 2)
}

test("installSpawn runs the office install entry in this binary with the setup env, in the folder it is given", () => {
  const spec = installSpawn(
    "doctor",
    ["--home", "/h"],
    { PATH: "/bin", BUN_OPTIONS: "x", NODE_OPTIONS: "y", LD_PRELOAD: "z", SSH_AUTH_SOCK: "s" },
    () => "/somewhere",
    HOME_DIR,
  )
  expect(spec.argv).toEqual([...selfCommand(), "install", "doctor", "--home", "/h"])
  expect(spec.env).toEqual({ PATH: "/bin", SSH_AUTH_SOCK: "s" })
  expect(spec.cwd).toBe(HOME_DIR)
})

test("a relative home is made absolute against the callers folder; ~ and empty values pass unchanged", () => {
  expect(passed("start", ["--home", "rel"])).toEqual(["--home", "/somewhere/rel"])
  expect(passed("start", ["--home=rel"])).toEqual(["--home=/somewhere/rel"])
  expect(passed("start", ["--home", "~x"])).toEqual(["--home", "/somewhere/~x"])
  // The install's parser rejects only a separate value that looks like a flag; `-` and `--home=-x` are values.
  expect(passed("start", ["--home=-x"])).toEqual(["--home=/somewhere/-x"])
  expect(passed("start", ["--home", "-"])).toEqual(["--home", "/somewhere/-"])
  for (const args of [["--home", "~/x"], ["--home=~"], ["--home="], ["--home", "-x"], ["--home", "/abs"], ["--home"]])
    expect(passed("start", args)).toEqual(args)
  expect(passed("doctor", ["--home", "a", "--home=b"])).toEqual(["--home", "/somewhere/a", "--home=/somewhere/b"])
  const env = (value: string) => installSpawn("start", [], { OPENCORP_HOME: value }, () => "/somewhere", HOME_DIR).env
  expect(env("rel")).toEqual({ OPENCORP_HOME: "/somewhere/rel" })
  expect(env("-x")).toEqual({ OPENCORP_HOME: "/somewhere/-x" })
  for (const value of ["~/o", "", "/abs"]) expect(env(value)).toEqual({ OPENCORP_HOME: value })
})

test("a relative local from path is made absolute; urls and scp paths pass unchanged", () => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-from-")))
  try {
    fs.mkdirSync(path.join(work, "acme"))
    const from = (command: string, args: string[]) =>
      installSpawn(command, args, {}, () => work, HOME_DIR).argv.slice(selfCommand().length + 2)
    expect(from("onboard", ["--from", "acme"])).toEqual(["--from", path.join(work, "acme")])
    expect(from("onboard", ["--from=acme"])).toEqual([`--from=${path.join(work, "acme")}`])
    for (const value of ["missing", "https://x/y.git", "git@host:acme.git", "~/acme", "/abs"])
      expect(from("onboard", ["--from", value])).toEqual(["--from", value])
    expect(from("init", ["--from", "acme", "--from=acme"])).toEqual(["--from", "acme", "--from=acme"])
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test("the callers folder is read only when a relative value needs it", () => {
  const gone = () => {
    throw Object.assign(new Error("no cwd"), { code: "ENOENT" })
  }
  expect(installSpawn("start", ["--home", "/abs"], {}, gone, HOME_DIR).argv.slice(-2)).toEqual(["--home", "/abs"])
  expect(installSpawn("start", [], { OPENCORP_HOME: "~/o" }, gone, HOME_DIR).argv.at(-1)).toBe("start")
  expect(installSpawn("start", ["--home", "rel"], {}, gone, HOME_DIR).argv.slice(-2)).toEqual(["--home", "rel"])
  expect(installSpawn("start", [], { OPENCORP_HOME: "rel" }, gone, HOME_DIR).env).toEqual({ OPENCORP_HOME: "rel" })
})

test("a missing home folder is one line and exit 1", async () => {
  const { deps, calls } = fake(0)
  const missing = path.join(HOME_DIR, "missing")
  const err: string[] = []
  const error = console.error
  console.error = (...a: unknown[]) => void err.push(a.join(" "))
  try {
    expect(await install("start", [], { HOME: missing }, deps)).toBe(1)
  } finally {
    console.error = error
  }
  expect(err).toEqual([`opencorp start: your home folder ${missing} doesn't exist`])
  expect(calls).toEqual([])
})

test("start, stop, restart, doctor and offboard run the install with their flags and return its code", async () => {
  const runs = [
    { cmd: "start", run: start, code: 3, flags: ["--home", "/h"] },
    { cmd: "stop", run: stop, code: 0, flags: ["--home", "/h"] },
    { cmd: "restart", run: restart, code: 1, flags: ["--home", "/h"] },
    { cmd: "doctor", run: doctor, code: 1, flags: ["--home", "/h"] },
    { cmd: "offboard", run: offboard, code: 1, flags: ["--yes", "--delete-company", "--home", "/h"] },
  ]
  // A home folder by a path that isn't its real one: the install runs in the real one.
  const link = path.join(fs.mkdtempSync(path.join(HOME_DIR, "link-")), "home")
  fs.symlinkSync(HOME_DIR, link)
  for (const { cmd, run, code, flags } of runs) {
    const { deps, calls } = fake(code)
    expect(await run(flags, { HOME: link, BUN_OPTIONS: "x" }, deps)).toBe(code)
    expect(calls).toHaveLength(1)
    expect(calls[0].argv).toEqual([...selfCommand(), "install", cmd, ...flags])
    expect(calls[0].cwd).toBe(HOME_DIR)
    expect(calls[0].env).toEqual({ HOME: link })
  }
  const { commands } = await import("../src/main")
  expect(commands.restart.summary).toBe("Stop the office and start it again")
  expect(commands.stop.summary).toBe("Stop the office (its service stays installed)")
})

test("browser install runs the install by its two words; anything else is a usage error", async () => {
  const { deps, calls } = fake(0)
  expect(await browser(["install", "--home", "/h"], { HOME: HOME_DIR }, deps)).toBe(0)
  expect(calls.map((call) => call.argv)).toEqual([[...selfCommand(), "install", "browser install", "--home", "/h"]])
  const err: string[] = []
  const error = console.error
  console.error = (...a: unknown[]) => void err.push(a.join(" "))
  try {
    expect(await browser([], { HOME: HOME_DIR }, deps)).toBe(2)
    expect(await browser(["remove"], { HOME: HOME_DIR }, deps)).toBe(2)
  } finally {
    console.error = error
  }
  expect(err).toEqual([
    "usage: opencorp browser install [--home H]\nopencorp browser: say what to do: install",
    "usage: opencorp browser install [--home H]\nopencorp browser: unknown action: remove",
  ])
  expect(calls).toHaveLength(1)
})

test("init and offboard are commands with their own summaries", async () => {
  const { commands } = await import("../src/main")
  expect(commands.init.summary).toContain("Create the company")
  expect(commands.offboard.summary).toContain("Remove this office")
  expect((await commands.init.load()).run).toBeFunction()
  expect((await commands.offboard.load()).run).toBeFunction()
})

test("what the CLI passes reaches the programs it runs", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-spawn-")))
  try {
    const argv = ["/bin/sh", "-c", 'test "$X" = set && test "$(pwd -P)" = "$D"']
    expect(await realDeps.spawn(argv, { cwd: dir, env: { X: "set", D: dir, PATH: "/usr/bin:/bin" } })).toBe(0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// Bun run from a checkout, as selfCommand runs it: no install, no .env and no bunfig.toml.
const CHECKOUT = [process.execPath, "--no-install", "--no-env-file", "--config=/dev/null"]

/** A fresh folder (real path) removed when the test finishes. */
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-signal-")))
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The pid `file` holds once it is written, within 10 s. */
async function pidIn(file: string): Promise<number> {
  for (let i = 0; i < 500; i++) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : ""
    if (/^\d+$/.test(text)) return Number(text)
    await Bun.sleep(20)
  }
  throw new Error(`no pid in ${file}`)
}

/** Whether no process holds `pid`. */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as { code?: unknown }).code === "ESRCH"
  }
}

/** Waits up to 10 s for `pid` to be gone; true when it went. */
async function waitGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 500 && !gone(pid); i++) await Bun.sleep(20)
  return gone(pid)
}

/**
 * Runs `realDeps.spawn(childArgv)` in a process of its own leading its own group, as the CLI runs an install;
 * `exited` resolves to its exit code, or fails after 20 s. The group, the install child included, is killed when the
 * test finishes.
 */
function runSpawn(dir: string, childArgv: string[]) {
  const file = path.join(dir, "cli.ts")
  const office = JSON.stringify(path.resolve(import.meta.dir, "../src/office.ts"))
  fs.writeFileSync(
    file,
    `import { realDeps } from ${office}\n` +
      "const options = { cwd: process.cwd(), env: { PATH: '/usr/bin:/bin' } }\n" +
      "process.exit(await realDeps.spawn(JSON.parse(process.argv[2]), options))\n",
  )
  const argv = [...CHECKOUT, file, JSON.stringify(childArgv)]
  const proc = spawn(argv[0]!, argv.slice(1), { cwd: dir, stdio: "ignore", detached: true })
  onTestFinished(() => {
    try {
      process.kill(-proc.pid!, "SIGKILL")
    } catch {}
  })
  const exited = Promise.race([
    new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve(code))),
    Bun.sleep(20_000).then(() => {
      throw new Error("the CLI didn't exit within 20 s")
    }),
  ])
  return { pid: proc.pid!, exited }
}

/** A child that writes its pid to `file` and sleeps 30 s. */
function sleeper(file: string): string[] {
  return ["/bin/sh", "-c", `echo $$ > '${file}'; exec /bin/sleep 30`]
}

test("sigterm and sighup reach the install and the cli exits with its code", async () => {
  for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    const dir = tempDir()
    const pidFile = path.join(dir, "pid")
    const cli = runSpawn(dir, sleeper(pidFile))
    const child = await pidIn(pidFile)
    const sent = performance.now()
    process.kill(cli.pid, signal)
    expect(await cli.exited).toBe(code)
    expect(performance.now() - sent).toBeLessThan(5000)
    expect(await waitGone(child)).toBe(true)
  }
}, 60_000)

test("a targeted sigint reaches the install after a grace", async () => {
  const dir = tempDir()
  const pidFile = path.join(dir, "pid")
  const cli = runSpawn(dir, sleeper(pidFile))
  const child = await pidIn(pidFile)
  const sent = performance.now()
  process.kill(cli.pid, "SIGINT")
  expect(await cli.exited).toBe(130)
  // Less a little for the timer's slack.
  expect(performance.now() - sent).toBeGreaterThanOrEqual(INTERRUPT_GRACE_MS - 200)
  expect(await waitGone(child)).toBe(true)
}, 30_000)

test("a terminal ctrl c reaches the install once", async () => {
  const dir = tempDir()
  const pidFile = path.join(dir, "pid")
  const countFile = path.join(dir, "count")
  const script = path.join(dir, "install.ts")
  // Like the install, it exits 130 a little after its first SIGINT; it counts each one it gets meanwhile.
  fs.writeFileSync(
    script,
    `import fs from "node:fs"
let count = 0
process.on("SIGINT", () => {
  if (count++ > 0) return
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(countFile)}, String(count))
    process.exit(130)
  }, 500)
})
setTimeout(() => process.exit(1), 30_000)
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
`,
  )
  const cli = runSpawn(dir, [...CHECKOUT, script])
  await pidIn(pidFile)
  const sent = performance.now()
  // A terminal sends Ctrl-C's SIGINT to its whole foreground group: the CLI and the install both.
  process.kill(-cli.pid, "SIGINT")
  expect(await cli.exited).toBe(130)
  expect(performance.now() - sent).toBeLessThan(INTERRUPT_GRACE_MS - 200)
  expect(fs.readFileSync(countFile, "utf8")).toBe("1")
}, 30_000)

test("the cli's signal handlers are gone once the install exits", async () => {
  const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const
  const before = signals.map((signal) => process.listenerCount(signal))
  expect(await realDeps.spawn(["/usr/bin/true"], { cwd: os.tmpdir(), env: { PATH: "/usr/bin:/bin" } })).toBe(0)
  expect(signals.map((signal) => process.listenerCount(signal))).toEqual(before)
})

test(
  "`opencorp start` on a home with no office exits 3 with the setup hint from the TS install",
  async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-start-")))
    try {
      const home = path.join(tmp, "oh")
      fs.mkdirSync(home)
      fs.mkdirSync(path.join(tmp, "h"))
      const result = await runWrapper(["start"], tmp, {
        HOME: path.join(tmp, "h"),
        PATH: "/usr/bin:/bin",
        OPENCORP_BUN: process.execPath,
        OPENCORP_HOME: home,
      })
      expect(result.stderr).toContain(
        `opencorp: no office at ${home} yet; run \`opencorp init\` to create one, or \`opencorp onboard --from URL\` to join one`,
      )
      expect(result.code).toBe(3)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  },
  60_000,
)

test(
  "a relative --home names the folder it was typed in, and setup never reads that folders or HOMEs .env or bunfig.toml",
  async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-rel-")))
    try {
      const work = path.join(tmp, "w")
      const home = path.join(tmp, "h")
      for (const dir of [work, home]) {
        fs.mkdirSync(dir)
        fs.writeFileSync(path.join(dir, "bunfig.toml"), 'preload = ["./p.ts"]\n')
        fs.writeFileSync(
          path.join(dir, "p.ts"),
          `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(path.join(dir, "MARKER"))}, "")\n`,
        )
        fs.writeFileSync(path.join(dir, ".env"), "OPENCORP_HOME=/nonexistent\n")
      }
      const env = { HOME: home, PATH: "/usr/bin:/bin", OPENCORP_BUN: process.execPath }
      const relative = await runWrapper(["start", "--home", "rel"], work, env)
      expect(relative.stderr).toContain(`no office at ${path.join(work, "rel")} yet`)
      expect(relative.code).toBe(3)
      // Without --home or OPENCORP_HOME, a planted .env that loaded would name /nonexistent.
      const plain = await runWrapper(["start"], work, env)
      expect(plain.stderr).toContain(`no office at ${path.join(home, ".opencorp")} yet`)
      expect(plain.stderr).not.toContain("/nonexistent")
      expect(plain.code).toBe(3)
      expect(fs.existsSync(path.join(work, "MARKER"))).toBe(false)
      expect(fs.existsSync(path.join(home, "MARKER"))).toBe(false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  },
  60_000,
)

test("a running office answers the probe with one request; no socket is no office", async () => {
  // A short path: unix socket paths are limited to about 100 bytes.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aco-"))
  const socket = path.join(home, "office.sock")
  try {
    expect(await officeDown(socket)).toBeInstanceOf(OfficeUnavailable)
    const office = createFakeOffice({ socket })
    try {
      expect(await officeDown(socket)).toBeUndefined()
      expect(office.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /health"])
    } finally {
      office.stop()
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("the probe tells an office that's too slow or answers with an error from one that isn't there", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aco-"))
  const failing = path.join(home, "500.sock")
  const mute = path.join(home, "mute.sock")
  const server = Bun.serve({ unix: failing, fetch: () => new Response("", { status: 500 }) })
  // Takes the connection and never answers.
  const taken: net.Socket[] = []
  const silent = net.createServer((c) => void taken.push(c))
  await new Promise<void>((resolve) => silent.listen(mute, resolve))
  try {
    const status = await officeDown(failing)
    expect(status).toBeInstanceOf(OfficeError)
    expect(status).not.toBeInstanceOf(OfficeUnavailable)
    expect(status!.status).toBe(500)
    expect(await officeDown(mute, 200)).toBeInstanceOf(OfficeTimeout)
  } finally {
    server.stop(true)
    // Bun's fetch on Linux leaves an aborted request's unix socket open, and close waits for every connection to end.
    for (const c of taken) c.destroy()
    await new Promise<void>((resolve) => silent.close(() => resolve()))
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("`opencorp` and login on an office whose health check fails say so, not that it crashed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aco-"))
  fs.mkdirSync(path.join(home, "office"))
  const env = { HOME: HOME_DIR, OPENCORP_HOME: home }
  const unix = path.join(home, "office", "office.sock")
  const server = Bun.serve({ unix, fetch: () => new Response("", { status: 503 }) })
  const err: string[] = []
  const error = console.error
  console.error = (...a: unknown[]) => void err.push(a.join(" "))
  try {
    // On a terminal: without one, the TUI refuses before it asks the office.
    expect(await tui(["--continue"], env, { terminal: () => true, assetRoot: () => null })).toBe(3)
    expect(await main(["login", "--device", "mac"], env)).toBe(3)
    const line = "The office answered its health check with HTTP 503. Run `opencorp doctor`."
    expect(err).toEqual([line, line])
    expect(fs.existsSync(path.join(home, "identity.json"))).toBe(false)
  } finally {
    console.error = error
    server.stop(true)
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 10_000)

test("`opencorp` with no office says so and exits 3 before loading the TUI", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aco-"))
  const env = { HOME: HOME_DIR, OPENCORP_HOME: home }
  const err: string[] = []
  const error = console.error
  console.error = (...a: unknown[]) => void err.push(a.join(" "))
  try {
    // On a terminal: without one, the TUI refuses before it asks the office.
    expect(await tui(["--continue"], env, { terminal: () => true, assetRoot: () => null })).toBe(3)
    expect(err).toEqual([notRunningAt(home)])
  } finally {
    console.error = error
    fs.rmSync(home, { recursive: true, force: true })
  }
}, 10_000)

test("officeNotRunning says why a socket that's there can't be reached, and returns 3 either way", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aco-"))
  const env = { HOME: HOME_DIR, OPENCORP_HOME: home }
  const socket = path.join(home, "office.sock")
  const lines: string[] = []
  const print = (line: string) => void lines.push(line)
  try {
    expect(officeNotRunning(socket, env, print)).toBe(3)
    expect(officeNotRunning(new OfficeUnavailable(socket), env, print)).toBe(3)
    await staleSocket(socket)
    expect(officeNotRunning(new OfficeUnavailable(socket), env, print)).toBe(3)
    expect(officeNotRunning(new OfficeDropped(socket, "POST", "/sessions/S1/end"), env, print)).toBe(3)
    expect(officeNotRunning(new OfficeTimeout("GET", "/health", 2000), env, print)).toBe(3)
    expect(officeNotRunning(new OfficeError(500, "bad_response", "GET /health: HTTP 500"), env, print)).toBe(3)
    expect(lines).toEqual([
      notRunningAt(home),
      notRunningAt(home),
      `The office can't be reached: nothing answers on ${socket}; the office may have stopped or crashed. Run \`opencorp doctor\`.`,
      "POST /sessions/S1/end: the office dropped the connection before answering; the change may have been applied, so check before trying again. Run `opencorp doctor`.",
      "The office didn't answer within 2 s; it may be busy or stuck. Run `opencorp doctor`.",
      "The office answered its health check with HTTP 500. Run `opencorp doctor`.",
    ])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
