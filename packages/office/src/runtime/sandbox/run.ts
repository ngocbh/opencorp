/** Run one command in the sandbox, in its own process group, or start one on a terminal of its own. */
import { spawn, type StdioOptions } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Readable } from "node:stream"
import * as bwrap from "./bwrap.ts"
import { Canary, killEscaped } from "./escapees.ts"
import { killGroup } from "../../util/proc.ts"
import {
  endPipe,
  type Helper,
  helperCommand,
  pipe,
  pipeReadable,
  processLimits,
  type ProcessLimits,
  type PtyProcess,
  spawnPty,
} from "../../platform.ts"
import { helperFiles, isInside, type SandboxPolicy } from "./policy.ts"
import type { Route } from "./proxy.ts"
import { hostFilter } from "./seccomp.ts"
import { profile, sshProfile } from "./seatbelt.ts"
import { writableOf } from "./listed.ts"
import { SEALED_DIR, sealedCopy } from "./sealed.ts"
import type { SshPolicy } from "./ssh_policy.ts"

export const SAFE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"
const READER_GRACE_MS = 2_000
// Timers hold a signed 32-bit millisecond count; anything longer fires at once.
const MAX_TIMEOUT_S = 2_147_483

/** What a call runs under: a workspace's policy, or the SSH-only one. */
export type CallPolicy = SandboxPolicy | SshPolicy

/** Whether `policy` is the SSH-only one; by its `kind`, so this module needs the SSH-only one's type only, and
 *  `ssh_policy.ts` can run `ssh -G` here. */
function isSsh(policy: CallPolicy): policy is SshPolicy {
  return "kind" in policy && policy.kind === "ssh"
}

/** This platform has no supported sandbox. */
export class SandboxUnavailable extends Error {
  override name = "SandboxUnavailable"
}

/** The helper's argv and files for a call; throws `SandboxUnavailable` if a helper file lies inside
 *  the office home (its profile would expose part of the home). */
export function fsHelper(officeHome: string): { argv: string[]; helper: Helper } {
  const { argv, helper } = helperCommand()
  for (const file of helperFiles(helper)) {
    if (isInside(file, officeHome)) {
      throw new SandboxUnavailable(`the file helper ${file} lies inside the office home ${officeHome}`)
    }
  }
  return { argv, helper }
}

/** The outcome of one sandboxed call. */
export interface Result {
  /** The exit status (negative for a signal), or `null` when the call was killed for its timeout or by
   *  `signal`. */
  exit: number | null
  /** The first `maxOutput` bytes of `stdout` and of `stderr`. */
  stdout: Buffer
  stderr: Buffer
  /** The last `tailOutput` bytes of each stream after its first `maxOutput`; empty without `tailOutput`. */
  stdoutTail: Buffer
  stderrTail: Buffer
  /** Every byte each stream wrote, kept or not. */
  stdoutBytes: number
  stderrBytes: number
  timedOut: boolean
  interrupted: boolean
  /** Whether a stream wrote bytes that were kept in neither its head nor its tail. */
  truncated: boolean
  /** Seconds from the start of `run` to the end of the call. */
  duration: number
  /** Whether the sandbox runner itself refused the call (see `refusal`); the call's own stderr can
   *  spoof it, so it is a hint for the model and the logs, never a basis for policy. */
  refused: boolean
}

/** Returns the whole environment of a sandboxed call; nothing is inherited; the checkout helper also turns
 *  off Bun's transpiler cache. PATH is the system folders, then the listed read-only folders' `bin`s. With open reads,
 *  HOME is the owner's, their PATH entries come first, and tools keep their caches in the temp folder (`cacheEnv`). An
 *  SSH-only call's HOME is the owner's home, as ssh's `~` is, and it gets the agent's
 *  socket and a ticket file where the policy binds them. With `route`, the office proxy's variables: `HTTP_PROXY`,
 *  `HTTPS_PROXY` and their lowercase forms as `http://<session>:<token>@127.0.0.1:<port>`, `ALL_PROXY` and
 *  `all_proxy` as `socks5h://…` (names resolve at the proxy: the call has no DNS), `NODE_USE_ENV_PROXY=1`, and, only
 *  with the policy's `localhost`, `NO_PROXY` and `no_proxy` for loopback. */
export function scrubbedEnv(policy: CallPolicy, route?: Route): Record<string, string> {
  const ssh = isSsh(policy)
  const env: Record<string, string> = {
    PATH: SAFE_PATH,
    HOME: policy.home,
    TMPDIR: policy.tmpdir,
    LANG: "en_US.UTF-8",
    TERM: "dumb",
    // The host's /etc/gitconfig is unreadable in the sandbox, and git treats that as fatal.
    GIT_CONFIG_NOSYSTEM: "1",
  }
  if (ssh) {
    if (policy.agentSocket !== null) env.SSH_AUTH_SOCK = policy.agentSocket
    if (policy.ccache !== null) env.KRB5CCNAME = policy.ccache
    return env
  }
  if (policy.folders !== null) env.PATH = [SAFE_PATH, ...policy.folders.bins].join(":")
  if (policy.open !== null) {
    env.PATH = [...new Set([...policy.open.path, ...env.PATH!.split(":")])].join(":")
    Object.assign(env, cacheEnv(policy.home, policy.tmpdir))
  }
  // Bun would cache the helper's transpiled code under HOME, which sandboxed calls can write.
  if (policy.helper !== undefined && "entry" in policy.helper) env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0"
  if (route !== undefined) Object.assign(env, proxyEnv(route, policy.hosts?.localhost ?? false))
  return env
}

/** Where tools keep their caches when `home` is the owner's, which a call can't write: under `tmpdir`. Corepack alone
 *  keeps the owner's own folder: it would follow XDG_CACHE_HOME and download each package manager again. */
export function cacheEnv(home: string, tmpdir: string): Record<string, string> {
  const cache = path.join(tmpdir, "cache")
  return {
    XDG_CACHE_HOME: cache,
    npm_config_cache: path.join(cache, "npm"),
    YARN_CACHE_FOLDER: path.join(cache, "yarn"),
    PIP_CACHE_DIR: path.join(cache, "pip"),
    UV_CACHE_DIR: path.join(cache, "uv"),
    GOCACHE: path.join(cache, "go-build"),
    // pnpm 11 reads the first name, earlier ones the second. Left out, pnpm can't write its store in the home and puts
    // one in the project.
    pnpm_config_store_dir: path.join(cache, "pnpm-store"),
    npm_config_store_dir: path.join(cache, "pnpm-store"),
    COREPACK_HOME: path.join(home, ".cache/node/corepack"),
  }
}

/** The proxy variables of `route` (see `scrubbedEnv`). */
function proxyEnv(route: Route, localhost: boolean): Record<string, string> {
  const credentials = `${encodeURIComponent(route.session)}:${encodeURIComponent(route.token)}`
  const http = `http://${credentials}@127.0.0.1:${route.port}`
  const socks = `socks5h://${credentials}@127.0.0.1:${route.port}`
  const env: Record<string, string> = {
    HTTP_PROXY: http,
    HTTPS_PROXY: http,
    http_proxy: http,
    https_proxy: http,
    ALL_PROXY: socks,
    all_proxy: socks,
    NODE_USE_ENV_PROXY: "1",
  }
  if (localhost) env.NO_PROXY = env.no_proxy = "localhost,127.0.0.1,::1"
  return env
}

/** The folder a call starts in: the workspace, or an SSH-only call's temp folder. */
function workDir(policy: CallPolicy): string {
  return isSsh(policy) ? policy.tmpdir : policy.workspace
}

/** The folders a call may write, which its macOS canary must stay out of: an SSH-only call writes only its temp
 *  folder's, the rest of what it writes being files. */
function writableDirs(policy: CallPolicy): string[] {
  if (isSsh(policy)) return [policy.tmpdir]
  const listed = policy.folders === null ? [] : writableOf(policy.folders.listed)
  return [policy.tmpdir, ...(policy.writable ? [policy.workspace] : []), ...listed]
}

// Sets RLIMIT_NPROC to $1, then execs the rest of its argv. The cap comes in as $1, never in the script text.
// The soft limit goes down first so the hard one is never below it, and the hard one is what makes the cap stick:
// an unprivileged process can raise its soft limit back up to the hard one. `-S`/`-H` are explicit because a bare
// `ulimit -u` sets only the soft limit in zsh; dash (Linux's usual /bin/sh) spells the flag `-p`. A failed cap
// still runs the call (`;`): Seatbelt or bwrap applies either way, and ulimit's stderr stays out of the call's output.
const NPROC_SCRIPT =
  'n=$1; shift; { ulimit -S -u "$n" && ulimit -H -u "$n"; } 2>/dev/null || ' +
  '{ ulimit -S -p "$n" && ulimit -H -p "$n"; } 2>/dev/null; exec "$@"'

/** The process cap for a call under an office with `limits` on `platform`: the office's effective per-user limit
 *  (macOS: the smaller of the soft RLIMIT_NPROC and `kern.maxprocperuid`; Linux: the soft RLIMIT_NPROC) less an
 *  eighth, or null (no cap) when that limit is unlimited, the cap would be below 1, or on another platform.
 *  RLIMIT_NPROC counts every process of the user (on Linux, threads too), not just the call's, so the cap is
 *  headroom: the calls together can never take the last eighth of the slots from the office. */
export function processCap(limits: ProcessLimits, platform: string = process.platform): number | null {
  let limit: number | null = null
  if (platform === "darwin") {
    const known = [limits.soft, limits.perUser].filter((value) => value !== null)
    if (known.length > 0) limit = Math.min(...known)
  } else if (platform.startsWith("linux")) {
    limit = limits.soft
  }
  if (limit === null) return null
  const cap = limit - Math.ceil(limit / 8)
  return cap >= 1 ? cap : null
}

let officeCap: number | null | undefined

/** `processCap` of the office's own limits, read once (the office never changes them); null (no cap) when they
 *  can't be read. */
function callCap(): number | null {
  if (officeCap === undefined) {
    try {
      officeCap = processCap(processLimits())
    } catch {
      officeCap = null
    }
  }
  return officeCap
}

/** The descriptor a Linux call's bubblewrap reads the sandbox's seccomp filter from (`hostFilter`), where this machine
 *  has one: the call's spawn hands it `filterInput(policy)` there. */
export const FILTER_FD = 3

/** A new pipe's read end holding the sandbox's seccomp filter for `policy` (one that refuses Unix sockets with open
 *  reads), for a Linux call's spawn to hand its bubblewrap at
 *  `FILTER_FD` and then close; undefined where the machine has no filter (and the argv names none). The write end is
 *  closed already, so bubblewrap reads to the end. */
export function filterInput(policy: CallPolicy): number | undefined {
  const { program } = hostFilter({ sockets: isSsh(policy) || policy.open === null })
  if (program === null) return undefined
  const [read, write] = pipe()
  try {
    // A pipe takes a write of up to 4 KiB whole; the filter is a few hundred bytes.
    fs.writeSync(write, program)
  } catch (error) {
    fs.closeSync(read)
    throw error
  } finally {
    fs.closeSync(write)
  }
  return read
}

/** Returns the host argv that runs `argv` under `policy` on `platform`.
 *
 *  `canary` marks the call's processes on macOS (see `escapees.ts`). On Linux, where this machine has the seccomp
 *  filter, bubblewrap reads it from `FILTER_FD`, which the spawn must hand it (`filterInput`). `nproc` caps the call's
 *  soft and hard RLIMIT_NPROC (default: the office's cap, see `processCap`; null: no cap) through a `/bin/sh` that
 *  then execs the runner, so the pid, the process group and bwrap's `--die-with-parent` stay the same. `route` is how
 *  a call under a host list reaches the office proxy: required with one, refused without. Throws
 *  `SandboxUnavailable` when the platform is neither macOS nor Linux or the route doesn't pair with the policy, and a
 *  `RangeError` when `nproc` is not a positive safe integer. */
export function command(
  policy: CallPolicy,
  argv: readonly string[],
  canary?: string,
  platform: string = process.platform,
  nproc?: number | null,
  route?: Route,
): string[] {
  return runner(policy, argv, canary, platform, { tty: false, route }, nproc)
}

// Runs on a terminal call's terminal: reads that terminal's path (the PTY slave on its input) and execs sandbox-exec
// with it as the profile's TTY parameter, so the profile names that one device; with no terminal it stops there.
// The profile comes in as $1, then the call's argv.
const TTY_SCRIPT = 't=$(/usr/bin/tty) || exit 1; p=$1; shift; exec /usr/bin/sandbox-exec -D "TTY=$t" -p "$p" "$@"'

/** `command` for a call that keeps the terminal it is started on (see bwrap's and Seatbelt's `tty`): bubblewrap
 *  starts no new session, and on macOS a shell passes the terminal's path to the profile. Under bubblewrap, each of
 *  `sealed` (an execute-only copy and where it is bound, `bwrap.CallOptions`) is bound read-only; macOS has none, as
 *  it has no `/proc` and Seatbelt's profile lets no process take another's task port. */
export function terminalCommand(
  policy: CallPolicy,
  argv: readonly string[],
  canary?: string,
  platform: string = process.platform,
  nproc?: number | null,
  sealed: readonly (readonly [copy: string, target: string])[] = [],
): string[] {
  return runner(policy, argv, canary, platform, { tty: true, sealed }, nproc)
}

/** `command`'s argv, or `terminalCommand`'s with `tty` (and `sealed`), each from the SSH-only builders for an
 *  `SshPolicy`. */
function runner(
  policy: CallPolicy,
  argv: readonly string[],
  canary: string | undefined,
  platform: string,
  call: { tty: boolean; sealed?: readonly (readonly [copy: string, target: string])[]; route?: Route | undefined },
  nproc?: number | null,
): string[] {
  let sandboxed: string[]
  const ssh = isSsh(policy)
  const { tty, sealed = [], route } = call
  const listed = !ssh && policy.hosts !== null
  if (listed && route === undefined) throw new SandboxUnavailable("a host list needs the office proxy")
  if (!listed && route !== undefined) throw new SandboxUnavailable("a route to the office proxy without a host list")
  if (platform === "darwin") {
    const text = ssh ? sshProfile(policy, { canary, tty }) : profile(policy, { canary, tty, route })
    sandboxed = tty ? ["/bin/sh", "-c", TTY_SCRIPT, "sh", text, ...argv] : ["/usr/bin/sandbox-exec", "-p", text, ...argv]
  } else if (platform.startsWith("linux")) {
    const { problem } = hostFilter()
    if (!ssh && policy.open !== null && problem !== null) {
      throw new SandboxUnavailable(`open reads need the seccomp filter that keeps the owner's sockets shut: ${problem}`)
    }
    const options = { tty, sealed, route, ...(hostFilter().program === null ? {} : { seccomp: FILTER_FD }) }
    sandboxed = ssh ? bwrap.sshCommand(policy, argv, options) : bwrap.command(policy, argv, options)
  } else throw new SandboxUnavailable(`no sandbox for platform ${JSON.stringify(platform)}`)
  const n = nproc === undefined ? callCap() : nproc
  if (n === null) return sandboxed
  if (!(Number.isSafeInteger(n) && n >= 1)) throw new RangeError(`nproc must be a positive integer, got ${n}`)
  return ["/bin/sh", "-c", NPROC_SCRIPT, "sh", String(n), ...sandboxed]
}

/** Whether the sandbox runner refused the call: it exited non-zero and a stderr line holds the
 *  platform's runner signature (`sandbox-exec: ` on macOS, `bwrap: ` on Linux). The call's own stderr
 *  can print the signature too, so this is a hint for the model and the logs: never decide policy on it. */
export function refusal(platform: string, exit: number | null, stderr: Buffer): boolean {
  if (exit === null || exit === 0) return false
  const signature = platform === "darwin" ? "sandbox-exec: " : platform.startsWith("linux") ? "bwrap: " : null
  // The signature holds no newline, so finding it in the whole output finds it in one line.
  return signature !== null && stderr.includes(signature)
}

export interface RunOptions {
  stdin?: string | Buffer
  /** Seconds, more than 0 and at most 2_147_483 (about 24.8 days); default 120. */
  timeout?: number
  signal?: AbortSignal
  /** Bytes kept from the start of each stream; default 1 MiB. */
  maxOutput?: number
  /** Bytes also kept from the end of each stream, past its first `maxOutput`; a non-negative integer, default 0. */
  tailOutput?: number
  /** Called right after spawn with the leader's pid (the group id); the cleanup it returns runs after
   *  the group kill and the sweep, on every path. A `track` that throws still has the call killed and
   *  swept, and `run` then rejects with its error. */
  track?: (pid: number) => () => void
  /** How the call reaches the office proxy: required when the policy has a host list, refused otherwise. */
  route?: Route
  /** Called with each chunk of the call's output as it comes, before the call's `Result` keeps (or drops) its
   *  bytes; every chunk is passed on, so the caller caps what it keeps. One that throws has the call killed and
   *  swept, as a `track` that throws does, and `run` then rejects with its error. */
  onOutput?: (stream: "stdout" | "stderr", chunk: Buffer) => void
}

/**
 * Runs `argv` in the sandbox, in the workspace (an SSH-only call: its temp folder), with a scrubbed environment.
 *
 * The call runs in a new process group. The group is killed when the call's first
 * process exits (so nothing it started in the background survives), when `timeout`
 * seconds pass, or when `signal` aborts; on macOS it is stopped first, so a shell whose
 * step dies first can't run its next step before its own kill. On macOS, processes that left
 * the group with `setsid` are then found and killed too; on Linux the pid namespace
 * dies with the call, and bubblewrap loads the sandbox's seccomp filter (`filterInput`).
 * Each output stream keeps its first `maxOutput` and last `tailOutput` bytes, and counts
 * all of them. Rejects with the spawn error when the call can't start, `SandboxUnavailable`
 * on an unsupported platform, a `RangeError` for a `timeout` or `tailOutput` out of range
 * (before anything starts), and the error of a `track` that throws, after the call is
 * killed and swept.
 */
export async function run(policy: CallPolicy, argv: readonly string[], options: RunOptions = {}): Promise<Result> {
  const { stdin, timeout = 120, signal, maxOutput = 1 << 20, tailOutput = 0, track, onOutput, route } = options
  if (!(timeout > 0 && timeout <= MAX_TIMEOUT_S)) {
    throw new RangeError(`timeout must be more than 0 and at most ${MAX_TIMEOUT_S} seconds, got ${timeout}`)
  }
  if (!(Number.isSafeInteger(tailOutput) && tailOutput >= 0)) {
    throw new RangeError(`tailOutput must be a non-negative integer, got ${tailOutput}`)
  }
  const start = performance.now()
  let canary: Canary | undefined
  let releaseGit: (() => void) | undefined
  try {
    if (process.platform === "darwin") canary = new Canary(writableDirs(policy))
    releaseGit = holdGitFor(policy)
    const [file, ...args] = command(policy, argv, canary?.allowed, process.platform, undefined, route)
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined
    let reason: "exit" | "timeout" | "abort" | undefined
    let wake!: () => void
    const woken = new Promise<void>((resolve) => (wake = resolve))
    const settle = (why: "exit" | "timeout" | "abort") => {
      reason ??= why
      wake()
    }
    const own = process.platform === "linux" ? ownPipes(policy, stdin !== undefined) : undefined
    // The stdin write end, closed here until it is handed to `endPipe`, which closes it.
    let stdinFd = own?.stdin
    const closeStdin = () => {
      if (stdinFd !== undefined) fs.closeSync(stdinFd)
      stdinFd = undefined
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file!, args, {
        cwd: workDir(policy),
        env: scrubbedEnv(policy, route),
        detached: true,
        stdio: own?.stdio ?? [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      })
    } catch (error) {
      own?.stdout.destroy()
      own?.stderr.destroy()
      closeStdin()
      own?.closeChildEnds()
      throw error
    }
    const outPipe = own?.stdout ?? child.stdout!
    const errPipe = own?.stderr ?? child.stderr!
    const input = own ? undefined : child.stdin
    // EPIPE when the call exits without reading its input.
    input?.on("error", () => {})
    const exit = new Promise<void>((resolve) =>
      child.once("exit", (code, sig) => {
        exited = { code, signal: sig }
        settle("exit")
        resolve()
      }),
    )
    const failed = new Promise<Error>((resolve) => child.on("error", resolve))
    const pid = child.pid
    if (pid === undefined) {
      // A spawn that fails emits only `error`, never `exit`.
      outPipe.destroy()
      errPipe.destroy()
      input?.destroy()
      closeStdin()
      own?.closeChildEnds()
      throw await failed
    }
    let outputFailed: { error: unknown } | undefined
    if (onOutput) {
      // Added before capture's own handlers, so it sees each chunk first.
      const tap = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
        if (outputFailed) return
        try {
          onOutput(stream, chunk)
        } catch (error) {
          // Thrown from a stream's data handler, it would crash the office.
          outputFailed = { error }
          settle("abort")
        }
      }
      outPipe.on("data", tap("stdout"))
      errPipe.on("data", tap("stderr"))
    }
    const out = capture(outPipe, maxOutput, tailOutput)
    const err = capture(errPipe, maxOutput, tailOutput)
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => settle("abort")
    let untrack: (() => void) | undefined
    try {
      try {
        // Inside the kill path, so a close that throws still has the call killed and its streams destroyed.
        own?.closeChildEnds()
        if (stdinFd !== undefined) {
          const fd = stdinFd
          stdinFd = undefined
          // EPIPE when the call exits without reading its input.
          endPipe(fd, stdin!).catch(() => {})
        } else {
          input?.end(stdin)
        }
        untrack = track?.(pid)
        if (signal?.aborted) settle("abort")
        timer = setTimeout(() => settle("timeout"), timeout * 1000)
        signal?.addEventListener("abort", onAbort)
        await woken
      } finally {
        try {
          // On a natural exit the runtime has already reaped the leader, so in theory its pid (the
          // group id) could be reused before this kill. On timeout, cancel or error the leader is
          // normally still running, so the kill can't reach an unrelated group; where the runtime
          // reaps on its own thread, a leader that exits by itself just as the timeout fires is
          // already reaped, the same window as a natural exit.
          killGroup(pid, { stopFirst: true })
          if (canary) killEscaped(canary)
        } finally {
          clearTimeout(timer)
          signal?.removeEventListener("abort", onAbort)
          try {
            untrack?.()
          } finally {
            await exit
          }
        }
      }
    } catch (error) {
      outPipe.destroy()
      errPipe.destroy()
      input?.destroy()
      closeStdin()
      throw error
    }
    // Every writer should be dead now, but an escapee that wasn't found could still hold
    // the pipes; don't wait on it for long.
    let grace: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all([out.closed, err.closed]),
      new Promise((resolve) => (grace = setTimeout(resolve, READER_GRACE_MS))),
    ])
    clearTimeout(grace)
    outPipe.destroy()
    errPipe.destroy()
    input?.destroy()
    if (outputFailed) throw outputFailed.error
    const stopped = reason === "timeout" || reason === "abort"
    const status = stopped ? null : (exited!.code ?? -os.constants.signals[exited!.signal!])
    const stdout = out.kept()
    const stderr = err.kept()
    return {
      exit: status,
      stdout: stdout.head,
      stderr: stderr.head,
      stdoutTail: stdout.tail,
      stderrTail: stderr.tail,
      stdoutBytes: stdout.bytes,
      stderrBytes: stderr.bytes,
      timedOut: reason === "timeout",
      interrupted: reason === "abort",
      truncated: stdout.truncated || stderr.truncated,
      duration: (performance.now() - start) / 1000,
      refused: refusal(process.platform, status, stderr.head),
    }
  } finally {
    canary?.close()
    releaseGit?.()
  }
}

/** On Linux, `bwrap.holdGit` for a workspace call: the empty `.git` its argv binds, released once it has ended. */
function holdGitFor(policy: CallPolicy): (() => void) | undefined {
  return process.platform === "linux" && !isSsh(policy) ? bwrap.holdGit(policy) : undefined
}

/** Starts `argv` under `policy` on a new PTY, keeping that terminal (see `terminalCommand`), in the workspace (an
 *  SSH-only call: its temp folder), with `scrubbedEnv` plus `TERM` (`xterm-256color`) and `env`; on Linux under the
 *  sandbox's seccomp filter, which refuses TIOCSTI on that terminal (`filterInput`), and, with `sealed`, sealed: its
 *  first program and each of `sealed.also` (absolute paths to binaries) run from execute-only copies the office makes
 *  in `sealed.dir` (`sealedCopy`), each bound at `SEALED_DIR/<its name>`, where the first program then runs from, so
 *  no other process in the sandbox can read their memory (`sealed.ts`). `track` records it
 *  for the start-up reaper, as `run` does. The caller ends it with `kill`; the terminal closes by itself once the
 *  call ends (see `PtyProcess.exited`), or earlier with `close`. Once the leader exits, its group is killed and, on
 *  macOS, the canary's sweep runs, as `run`'s do; then `track`'s cleanup runs, and only then does `exited` resolve
 *  (or reject, with the error of a cleanup that throws). Throws `SandboxUnavailable` on an unsupported platform, the
 *  spawn's error when the call can't start, and the error of a `track` that throws, once the call is killed. */
export function startOnTerminal(
  policy: CallPolicy,
  argv: readonly string[],
  options: {
    cols: number
    rows: number
    onData(chunk: Uint8Array): void
    env?: Record<string, string>
    track?: (pid: number) => () => void
    sealed?: { dir: string; also?: readonly string[] }
  },
): PtyProcess {
  const { cols, rows, onData, env = {}, track, sealed } = options
  const canary = process.platform === "darwin" ? new Canary(writableDirs(policy)) : undefined
  let releaseGit: (() => void) | undefined
  let filter: number | undefined
  let pty: PtyProcess
  try {
    releaseGit = holdGitFor(policy)
    filter = process.platform === "linux" ? filterInput(policy) : undefined
    const [call, binds] = process.platform === "linux" && sealed !== undefined ? seal(argv, sealed) : [argv, []]
    pty = spawnPty(terminalCommand(policy, call, canary?.allowed, process.platform, undefined, binds), {
      cwd: workDir(policy),
      env: { ...scrubbedEnv(policy), TERM: "xterm-256color", ...env },
      cols,
      rows,
      onData,
      fds: filter === undefined ? [] : [filter],
    })
  } catch (error) {
    canary?.close()
    releaseGit?.()
    throw error
  } finally {
    if (filter !== undefined) fs.closeSync(filter)
  }
  let untrack: (() => void) | undefined
  let trackFailed: { error: unknown } | undefined
  try {
    untrack = track?.(pty.pid)
  } catch (error) {
    trackFailed = { error }
    pty.kill("SIGKILL")
    pty.close()
  }
  const exited = pty.exited.then((code) => {
    try {
      // The leader is reaped by now, so as after `run`'s natural exit its id could in theory be reused. This comes
      // up to a second later only while a descendant holds the terminal, a member that usually keeps the id taken.
      killGroup(pty.pid, { stopFirst: true })
      if (canary) killEscaped(canary)
    } finally {
      canary?.close()
      releaseGit?.()
      untrack?.()
    }
    return code
  })
  if (trackFailed) {
    // The sweep still runs on the exit; nothing waits on it.
    exited.catch(() => {})
    throw trackFailed.error
  }
  return { ...pty, exited }
}

/** `argv` run sealed: an execute-only copy of its program and of each of `also`, made in `dir`, each with where it is
 *  bound (`SEALED_DIR/<its name>`), and the argv that runs the program from there. Throws `sealedCopy`'s errors. */
function seal(
  argv: readonly string[],
  sealed: { dir: string; also?: readonly string[] },
): [readonly string[], [string, string][]] {
  const [program = "", ...args] = argv
  const programs = [program, ...(sealed.also ?? [])]
  const binds = programs.map((p): [string, string] => [
    sealedCopy(sealed.dir, p),
    path.join(SEALED_DIR, path.basename(p)),
  ])
  return [[binds[0]![1], ...args], binds]
}

/** Real pipes for a call's stdio, for Linux, where the runtime's "pipe" is a socketpair and opening /dev/stdout,
 *  /dev/stderr or /dev/fd/N on a socket fails (ENXIO), unlike Python's pipes; and the seccomp filter's
 *  (`filterInput`), at `FILTER_FD`. `stdio` holds the child's ends, which `closeChildEnds()` closes here once the
 *  child holds its copies; each output stream closes its own fd, and `stdin` is the input's write end, for the caller
 *  to close. */
function ownPipes(policy: CallPolicy, withStdin: boolean) {
  let out: [number, number] | undefined
  let err: [number, number] | undefined
  let input: [number, number] | undefined
  let filter: number | undefined
  try {
    out = pipe()
    err = pipe()
    if (withStdin) input = pipe()
    filter = filterInput(policy)
  } catch (error) {
    for (const fd of [...(out ?? []), ...(err ?? []), ...(input ?? [])]) fs.closeSync(fd)
    throw error
  }
  const childEnds = [out[1], err[1], ...(input ? [input[0]] : []), ...(filter === undefined ? [] : [filter])]
  // The runtime's pipe streams poll on the event loop; node:fs streams would hold an fs pool thread (one per
  // core) per pending read or write on a blocking pipe, so a few quiet calls would stall every other call's
  // output and every fs call in the office.
  return {
    stdio: [input ? input[0] : "ignore", out[1], err[1], ...(filter === undefined ? [] : [filter])] as StdioOptions,
    stdin: input?.[1],
    stdout: pipeReadable(out[0]),
    stderr: pipeReadable(err[0]),
    /** Closes every child end, then throws the first error: a runtime that closed one itself shows as EBADF. */
    closeChildEnds: () => {
      let first: unknown
      for (const fd of childEnds) {
        try {
          fs.closeSync(fd)
        } catch (error) {
          first ??= error
        }
      }
      if (first !== undefined) throw first
    },
  }
}

/** Reads `stream` to its end, keeping its first `limit` bytes and, past them, its last `tail` bytes, and counting
 *  every byte; the rest is read and discarded, so a writer never blocks. `kept()` gives what was kept so far. */
export function capture(stream: Readable, limit: number, tail = 0) {
  const head: Buffer[] = []
  let headSize = 0
  // The tail's chunks; the first may start before the last `tail` bytes, and is cut in `kept()`.
  const ends: Buffer[] = []
  let endsSize = 0
  let bytes = 0
  const closed = new Promise<void>((resolve) => stream.once("close", () => resolve()))
  // A read error ends the capture; it must not crash the office.
  stream.on("error", () => {})
  stream.on("data", (chunk: Buffer) => {
    bytes += chunk.length
    const room = limit - headSize
    if (room > 0) {
      const kept = chunk.subarray(0, room)
      head.push(kept)
      headSize += kept.length
      chunk = chunk.subarray(kept.length)
    }
    if (chunk.length === 0 || tail === 0) return
    ends.push(chunk)
    endsSize += chunk.length
    while (endsSize - ends[0]!.length >= tail) endsSize -= ends.shift()!.length
  })
  return {
    closed,
    kept() {
      const end = Buffer.concat(ends)
      const kept = end.subarray(Math.max(0, end.length - tail))
      return { head: Buffer.concat(head), tail: kept, bytes, truncated: bytes > headSize + kept.length }
    },
  }
}
