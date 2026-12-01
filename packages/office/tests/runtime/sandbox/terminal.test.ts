/** A sandboxed program on a terminal of its own: `startOnTerminal`, each test through the real sandbox. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { type PtyProcess, spawnPty } from "../../../src/platform.ts"
import type { SandboxPolicy } from "../../../src/runtime/sandbox/policy.ts"
import { SAFE_PATH, startOnTerminal } from "../../../src/runtime/sandbox/run.ts"
import { shortDir, waitFor } from "../../helpers.ts"
import { gone, makePolicy, sandboxAvailable } from "./helpers.ts"

setDefaultTimeout(30_000)

/** Starts `argv` under `policy` on a new 80 × 24 terminal, collecting what it prints; with no `policy`, unsandboxed in
 *  `os.tmpdir()`. The test's end kills the terminal's group (a no-op once its leader exited), closes it and waits for
 *  its exit. */
function onTerminal(policy: SandboxPolicy | null, argv: string[], track?: (pid: number) => () => void) {
  let output = ""
  const decoder = new TextDecoder()
  const onData = (chunk: Uint8Array) => {
    output += decoder.decode(chunk, { stream: true })
  }
  const pty: PtyProcess =
    policy === null
      ? spawnPty(argv, { cwd: os.tmpdir(), env: { PATH: SAFE_PATH, TERM: "xterm-256color" }, cols: 80, rows: 24, onData })
      : startOnTerminal(policy, argv, { cols: 80, rows: 24, onData, track })
  onTestFinished(async () => {
    pty.kill("SIGKILL")
    pty.close()
    await pty.exited
  })
  return {
    pty,
    output: () => output,
    shows: (text: string) => waitFor(() => output.includes(text), { timeout: 10_000, what: JSON.stringify(text) }),
  }
}

test.skipIf(!sandboxAvailable())("a sandboxed shell on a terminal reads a password from /dev/tty", async () => {
  const t = onTerminal(makePolicy().make(), [
    "/bin/sh",
    "-c",
    "printf 'pw: '; stty -echo; read x </dev/tty; stty echo; echo got=$x",
  ])
  await t.shows("pw: ")
  await waitFor(() => !t.pty.modes().echo, { timeout: 2_000, what: "echo off" })
  expect(t.pty.modes()).toEqual({ echo: false, canonical: true })
  t.pty.write("s3cret\n")
  await t.shows("got=s3cret")
  expect(await t.pty.exited).toBe(0)
  expect(t.output().replace("got=s3cret", "")).not.toContain("s3cret")
})

test.skipIf(!sandboxAvailable())("a sandboxed terminal sees no home", async () => {
  const policy = makePolicy().make()
  const home = fs.realpathSync(os.homedir())
  // A decoy key outside every path the policy mounts, as escape.test.ts's fake home holds.
  const key = path.join(shortDir(), "home/.ssh/id_ed25519")
  fs.mkdirSync(path.dirname(key), { recursive: true })
  fs.writeFileSync(key, "decoy-ssh-key")
  const script =
    'ls -1A "$0" 2>/dev/null; echo "[ls $?]"; cat "$1" 2>&1; echo "[key $?]"; cat /etc/shadow 2>&1; echo "[shadow $?]"'
  const t = onTerminal(policy, ["/bin/sh", "-c", script, home, key])
  await t.shows("[shadow ")
  expect(await t.pty.exited).toBe(0)
  const output = t.output()
  const exit = (name: string) => Number(output.match(new RegExp(`\\[${name} (\\d+)\\]`))![1])
  expect(exit("key"), output).not.toBe(0)
  expect(exit("shadow"), output).not.toBe(0)
  expect(output).not.toContain("decoy")
  // bwrap makes the home's folders of mounted paths (here the policy's own, should the temp folder lie in the
  // home) as mount points, so those entries, and only those, may show.
  const mounted = [policy.workspace, policy.tmpdir, ...policy.readOnly].filter((p) => p.startsWith(home + "/"))
  const allowed = new Set(mounted.map((p) => p.slice(home.length + 1).split("/")[0]!))
  const listing = output.slice(0, output.indexOf("[ls ")).split("\r\n").filter(Boolean)
  expect(exit("ls") !== 0 || listing.every((entry) => allowed.has(entry)), output).toBe(true)
})

test.skipIf(!sandboxAvailable())(
  "closing a sandboxed terminal ends everything it started, and its tracking row goes",
  async () => {
    onTestFinished(() => gone("4343"))
    const tracked: number[] = []
    let cleanups = 0
    // The background sleep ignores SIGHUP, so the call's end, not the hangup, is what has to stop it.
    const t = onTerminal(
      makePolicy().make(),
      ["/bin/sh", "-c", "(trap '' HUP; exec sleep 4343) & echo started; wait"],
      (pid) => {
        tracked.push(pid)
        return () => cleanups++
      },
    )
    await t.shows("started")
    expect(tracked).toEqual([t.pty.pid])
    expect(cleanups).toBe(0)
    t.pty.kill("SIGHUP")
    t.pty.close()
    await t.pty.exited
    expect(cleanups).toBe(1)
    expect(await gone("4343")).toBe(true)
  },
)

/** The Python on the sandbox's PATH. */
const PYTHON = Bun.which("python3", { PATH: SAFE_PATH })

/** Whether this kernel lets a program push input into its terminal: before Linux 6.2, or with `legacy_tiocsti` on. */
function kernelAllowsTiocsti(): boolean {
  try {
    return fs.readFileSync("/proc/sys/dev/tty/legacy_tiocsti", "utf8").trim() !== "0"
  } catch {
    return true
  }
}

/** Python that, with its terminal raw, reads the test's key, which shows the terminal works, then tries to push a byte
 *  into it with TIOCSTI (the request's high half empty, then set, which the kernel drops) and to paste a virtual
 *  console's selection with TIOCLINUX; it prints each errno (0: it went through) and what input then waits. After
 *  Codex's `sandbox_tty.rs` probe. */
const PUSH = `
import fcntl, os, select, termios, tty
def attempt(request, arg):
    try:
        fcntl.ioctl(0, request, arg)
        return 0
    except OSError as error:
        return error.errno
saved = termios.tcgetattr(0)
try:
    tty.setraw(0)
    print("ready", flush=True)
    key = os.read(0, 1)
    errors = [
        attempt(termios.TIOCSTI, b"x"),
        attempt(termios.TIOCSTI | (1 << 32), b"x"),
        attempt(termios.TIOCLINUX, b"\\x03"),
    ]
    pushed = os.read(0, 64) if select.select([0], [], [], 0.3)[0] else b""
finally:
    termios.tcsetattr(0, termios.TCSANOW, saved)
print("result", key, errors, pushed, flush=True)
`

/** `PUSH`'s result line on `policy`'s terminal (null: unsandboxed), once the test's key `k` has reached it. */
async function pushResult(policy: SandboxPolicy | null): Promise<string> {
  const t = onTerminal(policy, ["python3", "-I", "-c", PUSH])
  await t.shows("ready")
  t.pty.write("k")
  await t.shows("result")
  expect(await t.pty.exited, t.output()).toBe(0)
  return t.output().slice(t.output().indexOf("result")).trim()
}

test.skipIf(process.platform !== "linux" || PYTHON === null || !sandboxAvailable())(
  "a sandboxed program can't push input into its terminal: TIOCSTI and TIOCLINUX fail with EPERM, high bits or not",
  async () => {
    // Outside the sandbox, on a kernel that allows it, both TIOCSTIs push their byte; TIOCLINUX isn't a PTY's.
    if (kernelAllowsTiocsti()) expect(await pushResult(null)).toMatch(/^result b'k' \[0, 0, \d+\] b'xx'$/)
    expect(await pushResult(makePolicy().make())).toBe("result b'k' [1, 1, 1] b''")
  },
)
