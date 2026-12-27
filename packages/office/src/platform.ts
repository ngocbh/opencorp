/**
 * Every Bun-specific call of the office, in one file: moving to Node rewrites this file, plus the few
 * Bun-only behaviours elsewhere that no lint can see (unix-socket fetch, file imports). The office
 * spawns its own code only through `selfCommand()`, with `selfSpawnEnv()` and an office-controlled cwd,
 * and through `helperCommand()`, which runs the `__fs-helper` in the sandbox. A program on a terminal of its
 * own starts through `spawnPty()`.
 */
import { dlopen, FFIType, read, type Pointer } from "bun:ffi"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import type { ReadableStream } from "node:stream/web"
import { fileURLToPath } from "node:url"

/** The Bun flags that stop a checkout's Bun from reading the cwd's `.env` and `bunfig.toml`
 *  (and its preloads) or installing a missing package; `packages/cli/bin/opencorp` passes the
 *  same ones. */
export const CHECKOUT_FLAGS = ["--no-install", "--no-env-file", "--config=/dev/null"]

/** The argv prefix that runs the office's own code: the binary itself when compiled (built with
 *  `--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig`), else this Bun with
 *  `CHECKOUT_FLAGS` on the CLI's entry. */
export function selfCommand(): [string, ...string[]] {
  if (Bun.isStandaloneExecutable) return [process.execPath]
  return [process.execPath, ...CHECKOUT_FLAGS, fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url))]
}

/** The realpath of the compiled binary this code runs as (its path as started once it is gone); null in a checkout,
 *  where Bun runs the source. */
export function selfBinary(): string | null {
  if (!Bun.isStandaloneExecutable) return null
  try {
    return fs.realpathSync(process.execPath)
  } catch {
    return process.execPath
  }
}

/** The Bun this office runs on, resolved: the compiled binary, which runs a script as Bun does with `BUN_BE_BUN=1`, or
 *  the Bun a checkout runs the source with. */
export function bunRuntime(): string {
  return fs.realpathSync(process.execPath)
}

/** The folder the compiled binary's TUI loads OpenTUI's native library and assets from, `<bin>/../assets` (the same
 *  path `packages/cli/src/main.ts` gives OpenTUI); null in a checkout, where they load from node_modules. */
export function tuiAssetRoot(): string | null {
  return Bun.isStandaloneExecutable ? path.join(path.dirname(process.execPath), "..", "assets") : null
}

/** The `__fs-helper` program: the compiled binary, or Bun running the helper's source file. */
export type Helper = { binary: string } | { bun: string; entry: string }

/** How to run the `__fs-helper`, and the files its profile exposes: the compiled binary in its helper
 *  mode, or (checkout) this Bun with the no-autoload flags running `runtime/sandbox/fs_helper.ts` as its entry. */
export function helperCommand(): { argv: [string, ...string[]]; helper: Helper } {
  // Resolved paths, as the sandbox profile names them.
  const bin = fs.realpathSync(process.execPath)
  if (Bun.isStandaloneExecutable) return { argv: [bin, "__fs-helper"], helper: { binary: bin } }
  const entry = fs.realpathSync(fileURLToPath(new URL("./runtime/sandbox/fs_helper.ts", import.meta.url)))
  return { argv: [bin, ...CHECKOUT_FLAGS, entry], helper: { bun: bin, entry } }
}

const UNSAFE_ENV = /^(BUN_|LD_|DYLD_)|^NODE_(OPTIONS|PATH|PRESERVE_SYMLINKS(_MAIN)?)$/

/** Whether `name` changes how Bun, Node or the loader start, or is one a spawn can't pass as given (empty, or
 *  holding `=` or NUL); a self-spawn's env never carries one. */
export function unsafeEnvName(name: string): boolean {
  return name === "" || name.includes("=") || name.includes("\0") || UNSAFE_ENV.test(name)
}

/** `env` without the names `unsafeEnvName` flags, and without unset values: the last filter on
 *  every self-spawn's env. */
export function selfSpawnEnv(env: Record<string, string | undefined>): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !unsafeEnvName(name)) kept[name] = value
  }
  return kept
}

/** The cwd of a self-spawn with no folder of its own: the real path of the user's home dir,
 *  never the caller's cwd (a project folder). */
export function selfSpawnCwd(): string {
  return fs.realpathSync(os.homedir())
}

/** Replaces this process (same pid) with `argv`, run in `cwd` with exactly `env`. Doesn't return; if the exec
 *  fails it throws, already in `cwd`. */
export function reexec(argv: [string, ...string[]], env: Record<string, string>, cwd: string): never {
  if (!process.execve) throw Object.assign(new Error("this runtime has no process.execve"), { code: "ENOSYS" })
  process.chdir(cwd)
  return process.execve(argv[0], argv, env)
}

/** The file a `node:worker_threads` worker named `name` starts from, in both layouts. */
export function threadEntry(name: "runs_indexer" | "runs_viewer"): URL {
  // A compiled binary's bundle has `import.meta.url` `file:///$bunfs/root/<outfile>`, with no `.js`,
  // so "not `.ts`" is the compiled check.
  return import.meta.url.endsWith(".ts")
    ? new URL(`../../cli/src/${name}.ts`, import.meta.url) // checkout: the shim on disk
    : new URL(`./${name}.js`, import.meta.url) // compiled: beside the main bundle
}

/** An encoding `ImageCodec.encode` writes. */
export type ImageFormat = { kind: "png" } | { kind: "jpeg"; quality: number }

/** Decodes and encodes images off the daemon's thread. Each answers null for bytes it can't decode. */
export interface ImageCodec {
  /** The image's width and height. */
  size(bytes: Uint8Array): Promise<{ width: number; height: number } | null>
  /** The image scaled to fit within `width`×`height`, encoded as `format`. */
  encode(bytes: Uint8Array, width: number, height: number, format: ImageFormat): Promise<Uint8Array | null>
}

const UNDECODABLE = new Set(["ERR_IMAGE_UNKNOWN_FORMAT", "ERR_IMAGE_DECODE_FAILED"])

/** What `run` gives, or null when Bun can't decode its image. */
async function decoded<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run()
  } catch (error) {
    if (UNDECODABLE.has((error as { code?: string }).code ?? "")) return null
    throw error
  }
}

/** `Bun.Image` as an `ImageCodec`; null when this runtime has none. */
export function imageCodec(): ImageCodec | null {
  if (!("Image" in Bun)) return null
  return {
    size: (bytes) =>
      decoded(async () => {
        const { width, height } = await new Bun.Image(bytes).metadata()
        return { width, height }
      }),
    encode: (bytes, width, height, format) =>
      decoded(() => {
        const image = new Bun.Image(bytes).resize(width, height, { fit: "inside" })
        return (format.kind === "png" ? image.png() : image.jpeg({ quality: format.quality })).bytes()
      }),
  }
}

/** The bytes of a file embedded with `import file from "…" with { type: "file" }`: `file` is the
 *  path that import gave (on disk in a checkout, under `/$bunfs/` in the binary). */
export function embedded(file: string): Buffer {
  return fs.readFileSync(file)
}

/** The paths `code`, the text of the JavaScript or TypeScript file `file`, imports and requires as literal text: static
 *  imports and re-exports, and dynamic imports and requires of a literal path. A type-only import isn't one: it never
 *  loads. Throws a `SyntaxError` naming no text of `code` when it can't be parsed. */
export function scannedImports(code: string, file: string): string[] {
  const ext = /\.([cm]?)([jt]s)x?$/.exec(file)
  const loader = ext === null ? "js" : (`${ext[2]}${file.endsWith("x") ? "x" : ""}` as "js" | "jsx" | "ts" | "tsx")
  try {
    return new Bun.Transpiler({ loader }).scanImports(code).map((found) => found.path)
  } catch {
    throw new SyntaxError("it can't be parsed")
  }
}

// O_CLOEXEC on Linux: the same value on x64 and arm64 (asm-generic).
const O_CLOEXEC = 0o2000000
let linuxLibc: { pipe2: (fds: Int32Array, flags: number) => number } | undefined

/** A new pipe as `[readFd, writeFd]`, both close-on-exec (libc's `pipe2`; musl's loader maps `libc.so.6` to
 *  itself). Linux only: there the runtime's `"pipe"` stdio is a socketpair, and opening `/dev/stdout` or
 *  `/dev/fd/N` on a socket fails with ENXIO. */
export function pipe(): [number, number] {
  // pipe2 isn't variadic: one call form on every arch.
  linuxLibc ??= dlopen("libc.so.6", { pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 } }).symbols
  const fds = new Int32Array(2)
  if (linuxLibc.pipe2(fds, O_CLOEXEC) !== 0) throw new Error("pipe2 failed (out of file descriptors?)")
  return [fds[0]!, fds[1]!]
}

/** A stream of what arrives on pipe `fd`, read through the runtime's event loop, not the fs thread pool (where
 *  each pending read on a blocking pipe holds one of its threads, one per core). Owns `fd`: closes it once the
 *  stream closes (end, destroy or error). */
export function pipeReadable(fd: number): Readable {
  // Through unknown: the packages that also typecheck this file (the app, the CLI) give the runtime's stream the
  // DOM's type, which doesn't overlap Node's web-stream type.
  const stream = Readable.fromWeb(Bun.file(fd).stream() as unknown as ReadableStream<Uint8Array>)
  // The runtime's stream never closes the fd itself.
  stream.once("close", () => fs.closeSync(fd))
  return stream
}

/** Writes `data` to pipe `fd` through the runtime's event loop, not the fs thread pool, ends it and closes `fd`.
 *  May reject with the write's error (EPIPE when the reader is gone). */
export async function endPipe(fd: number, data: string | Buffer): Promise<void> {
  try {
    const sink = Bun.file(fd).writer()
    sink.write(data)
    await sink.end()
  } finally {
    // The runtime's sink never closes the fd itself.
    fs.closeSync(fd)
  }
}

/** A process on a new pseudo-terminal it controls (its session leader, the terminal its controlling one). */
export interface PtyProcess {
  readonly pid: number
  /** Writes to the terminal, as keys typed; Bun buffers what the PTY can't take yet, so nothing is re-sent. Throws
   *  once the terminal is closed. */
  write(data: string | Uint8Array): void
  /** Throws once the terminal is closed. */
  resize(cols: number, rows: number): void
  /** The terminal's echo and whole-line flags now: a password read turns echo off and keeps whole lines; a
   *  full-screen program turns both off. Read from the terminal's side; never set from it (that doesn't reach the
   *  program's line discipline). Both read false once the terminal is closed. */
  modes(): { echo: boolean; canonical: boolean; signals: boolean }
  /** The terminal's foreground process group (what `tcgetpgrp` on it says), by the id the office's own processes
   *  see, whatever PID namespace the group runs in; null when it can't be read, the terminal has none, the session
   *  leader's controlling terminal is no longer the one it had at the first read, or the leader has exited. Bun gives
   *  no descriptor of the terminal, so it is read through the session leader (`pid`), whose controlling terminal it
   *  is: Linux's `/proc/<pid>/stat`, macOS's `proc_pidinfo`. Nothing a program prints changes it. */
  foreground(): number | null
  /** The pids of the terminal's session, by the ids the office's processes see; null when they can't be listed or the
   *  leader has exited. Linux: field 6 of every `/proc/<pid>/stat`; macOS, which keeps no session id there: the
   *  processes whose controlling terminal is the session's (`proc_listpids`). */
  session(): number[] | null
  /** Signals the process group the terminal's session leader leads, then every other group of its session: a shell
   *  with job control puts each job in a group of its own. A process that left the session (`setsid`) is missed:
   *  under bubblewrap the PID namespace ends it, and on macOS the sandbox's sweep. A no-op once the leader has
   *  exited: its pid, the group's id, may be another process's by then. */
  kill(signal: NodeJS.Signals): void
  /** The exit code, or null when a signal ended it, once the process has exited and its output has reached
   *  `onData`. The terminal is closed by then, its descriptors released: a descendant that still holds it open
   *  gets a second (`DRAIN_MS`) after the exit, then loses it. */
  readonly exited: Promise<number | null>
  /** Closes the terminal before its process ends; its process gets SIGHUP. */
  close(): void
}

// termios c_lflag bits: Linux's from <asm-generic/termbits.h>; macOS's from <sys/termios.h> (unverified here).
const ECHO = process.platform === "darwin" ? 0x8 : 0o10
const ICANON = process.platform === "darwin" ? 0x100 : 0o2
const ISIG = process.platform === "darwin" ? 0x80 : 0o1
/** How long a terminal stays open after its process exits while a descendant still holds it, so its output drains;
 *  then it closes. */
const DRAIN_MS = 1_000

/** Runs `argv` on a new PTY of `cols` × `rows`; `onData` gets what it prints, as it comes, each chunk a buffer of
 *  its own and every chunk passed on, so a caller caps what it keeps. `env` is the whole environment and must hold
 *  `TERM` (the terminal's name doesn't set it). The program also gets each of `fds`, at 3, 4 and on; the caller still
 *  holds and closes its own. Throws when the program can't start, a missing `cwd` included (it never starts
 *  elsewhere). */
export function spawnPty(
  argv: readonly string[],
  options: {
    cwd: string
    env: Record<string, string>
    cols: number
    rows: number
    onData(chunk: Uint8Array): void
    fds?: readonly number[]
  },
): PtyProcess {
  let ended!: () => void
  // The terminal's end of output: every side holding it has closed it, or it was closed here.
  const drained = new Promise<void>((resolve) => (ended = resolve))
  const fds = options.fds ?? []
  const proc = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: options.env,
    // The terminal takes 0, 1 and 2, whatever these say.
    ...(fds.length > 0 ? { stdio: [null, null, null, ...fds] as [null, null, null, ...number[]] } : {}),
    terminal: {
      cols: options.cols,
      rows: options.rows,
      data: (_terminal, chunk) => options.onData(chunk),
      exit: () => ended(),
    },
  })
  const terminal = proc.terminal!
  // The leader's controlling terminal as the first read found it: a later read of another is no answer.
  let device: number | null = null
  const exited = proc.exited.then(async (code) => {
    const status = proc.signalCode ? null : code
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([drained, new Promise((resolve) => (timer = setTimeout(resolve, DRAIN_MS)))])
    clearTimeout(timer)
    // The terminal holds its descriptors until it is closed.
    terminal.close()
    return status
  })
  return {
    pid: proc.pid,
    write: (data) => void terminal.write(data),
    resize: (cols, rows) => terminal.resize(cols, rows),
    modes: () => {
      const flags = terminal.localFlags
      return { echo: (flags & ECHO) !== 0, canonical: (flags & ICANON) !== 0, signals: (flags & ISIG) !== 0 }
    },
    foreground: () => {
      // Set when the leader is reaped: its pid may be another process's after that.
      if (proc.exitCode !== null || proc.signalCode !== null) return null
      const found = controllingTerminal(proc.pid)
      if (found === null) return null
      device ??= found.device
      return found.device === device ? found.group : null
    },
    session: () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return null
      return sessionMembers(proc.pid, device ?? controllingTerminal(proc.pid)?.device ?? null)?.map((m) => m.pid) ?? null
    },
    kill: (signal) => {
      // Set when the leader is reaped, before `exited` resolves.
      if (proc.exitCode !== null || proc.signalCode !== null) return
      // Listed while the leader still holds the session: a job's group outlives the signal that ends the leader.
      const jobs = sessionGroups(proc.pid, device ?? controllingTerminal(proc.pid)?.device ?? null)
      for (const group of [proc.pid, ...jobs]) {
        try {
          process.kill(-group, signal)
        } catch {
          // The group is gone.
        }
      }
    },
    exited,
    close: () => terminal.close(),
  }
}

/** `pid`'s controlling terminal, as its device number, and that terminal's foreground process group, by the ids the
 *  office's processes see; null when it can't be read, or `pid` has no controlling terminal or the terminal no
 *  foreground group. Linux: fields 7 and 8 of `/proc/<pid>/stat`, which the kernel numbers in the namespace of the
 *  `/proc` it reads; macOS: `e_tdev` and `e_tpgid` of `proc_pidinfo(PROC_PIDTBSDINFO)`. */
function controllingTerminal(pid: number): { device: number; group: number } | null {
  if (process.platform === "darwin") {
    const info = procBsdInfo(pid)
    return info === null || info.terminal === null || info.terminalGroup < 2
      ? null
      : { device: info.terminal, group: info.terminalGroup }
  }
  if (process.platform !== "linux") return null
  let stat: string
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, "latin1")
  } catch {
    return null
  }
  // The comm (field 2) may hold spaces and parens, so the fields start after the last ")": rest[0] is field 3.
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  const device = Number(rest[4])
  const group = Number(rest[5])
  // tpgid is -1 with no foreground group, tty_nr 0 with no terminal.
  if (!Number.isSafeInteger(device) || device === 0 || !Number.isSafeInteger(group) || group < 2) return null
  return { device, group }
}

/** The processes of the session `leader` leads, with their groups, by the ids the office's processes see; null when
 *  they can't be listed. Linux: fields 5 and 6 of every `/proc/<pid>/stat`; macOS, which keeps no session id there:
 *  the processes whose controlling terminal is the session's, `device` (`proc_listpids`). */
function sessionMembers(leader: number, device: number | null): { pid: number; group: number }[] | null {
  const members: { pid: number; group: number }[] = []
  if (process.platform === "darwin") {
    const pids = device === null ? null : terminalPids(device)
    if (pids === null) return null
    for (const pid of pids) {
      const group = procBsdInfo(pid)?.group
      if (group !== undefined && group >= 2) members.push({ pid, group })
    }
    return members
  }
  if (process.platform !== "linux") return null
  let names: string[]
  try {
    names = fs.readdirSync("/proc")
  } catch {
    return null
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    let stat: string
    try {
      stat = fs.readFileSync(`/proc/${name}/stat`, "latin1")
    } catch {
      continue
    }
    // As in controllingTerminal: rest[2] is field 5 (the group), rest[3] field 6 (the session).
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    const group = Number(rest[2])
    if (Number(rest[3]) === leader && Number.isSafeInteger(group) && group >= 2) members.push({ pid: Number(name), group })
  }
  return members
}

/** The process groups of the session `leader` leads, but its own (`sessionMembers`); none when they can't be listed. */
function sessionGroups(leader: number, device: number | null): number[] {
  const groups = new Set((sessionMembers(leader, device) ?? []).map((member) => member.group))
  groups.delete(leader)
  return [...groups]
}

const SANDBOX_FILTER_NONE = 0
const SANDBOX_FILTER_PATH = 1

/** `sandbox_check` in this arch's call form, and the path filter type to pass it. */
type Sandbox = {
  check: (pid: number, operation: Buffer | null, filter: number, path: Buffer | null) => number
  pathFilter: number
}
let sandbox: Sandbox | undefined

/** Opens libsystem_sandbox once and declares `sandbox_check` in this arch's call form. */
function loadSandbox(): Sandbox {
  if (sandbox) return sandbox
  const lib = "/usr/lib/system/libsystem_sandbox.dylib"
  const { ptr: P, i32: I, i64: L } = FFIType
  // int sandbox_check(pid_t, const char *operation, int filter_type, ...): the path is variadic.
  // darwin-arm64 puts variadic arguments on the stack, so five dummies fill the registers x3..x7
  // first; x64 passes the path as a plain 4th argument. The wrong form gives wrong answers.
  let check: Sandbox["check"]
  if (process.arch === "arm64") {
    const { symbols } = dlopen(lib, { sandbox_check: { args: [I, P, I, L, L, L, L, L, P], returns: I } })
    check = (pid, operation, filter, path) =>
      symbols.sandbox_check(pid, operation, filter, 0n, 0n, 0n, 0n, 0n, path)
  } else if (process.arch === "x64") {
    const { symbols } = dlopen(lib, { sandbox_check: { args: [I, P, I, P], returns: I } })
    check = (pid, operation, filter, path) => symbols.sandbox_check(pid, operation, filter, path)
  } else {
    throw new Error(`sandbox_check has no call form for ${process.arch}`)
  }
  const libc = dlopen("/usr/lib/libSystem.B.dylib", { dlsym: { args: [P, P], returns: P } })
  // RTLD_DEFAULT: search every loaded image.
  const found = libc.symbols.dlsym(-2 as unknown as Pointer, cString("SANDBOX_CHECK_NO_REPORT"))
  // Keeps the denied checks out of the system log.
  const noReport = found ? read.i32(found, 0) : 0
  sandbox = { check, pathFilter: SANDBOX_FILTER_PATH | noReport }
  return sandbox
}

/** `text` as a NUL-terminated C string. */
function cString(text: string): Buffer {
  return Buffer.from(`${text}\0`)
}

/** libsystem_sandbox's `sandbox_check`: 0 allowed, 1 denied, -1 error. With `operation` and `path`:
 *  whether `pid` may do `operation` on `path` (path filter, SANDBOX_CHECK_NO_REPORT OR-ed in so the
 *  query isn't logged). With `operation` null: whether `pid` is sandboxed (filter none, as Python). */
export function sandboxCheck(pid: number, operation: null): number
export function sandboxCheck(pid: number, operation: string, path: string): number
export function sandboxCheck(pid: number, operation: string | null, path?: string): number {
  const { check, pathFilter } = loadSandbox()
  if (operation === null) return check(pid, null, SANDBOX_FILTER_NONE, null)
  return check(pid, cString(operation), pathFilter, cString(path!))
}

/** libproc's `proc_listpids`, `proc_pidpath`, `proc_listallpids`, `proc_listpgrppids` and `proc_pidinfo`, as declared
 *  through bun:ffi. */
type LibProc = {
  proc_listpids: (type: number, info: number, buffer: Int32Array | null, bytes: number) => number
  proc_pidpath: (pid: number, buffer: Uint8Array, bytes: number) => number
  proc_listallpids: (buffer: Int32Array | null, bytes: number) => number
  proc_listpgrppids: (pgid: number, buffer: Int32Array | null, bytes: number) => number
  proc_pidinfo: (pid: number, flavor: number, arg: bigint, buffer: Uint8Array, bytes: number) => number
}
let libProc: LibProc | undefined

/** Opens libproc on first use, so importing this file works where there is no libproc. */
function loadLibProc(): LibProc {
  const { ptr: P, i32: I, u32: U32, u64: U } = FFIType
  libProc ??= dlopen("/usr/lib/libproc.dylib", {
    proc_listpids: { args: [I, I, P, I], returns: I },
    proc_pidpath: { args: [I, P, U32], returns: I },
    proc_listallpids: { args: [P, I], returns: I },
    proc_listpgrppids: { args: [I, P, I], returns: I },
    proc_pidinfo: { args: [I, I, U, P, I], returns: I },
  }).symbols
  return libProc
}

/** Every pid on the machine (libproc `proc_listallpids`). */
export function listAllPids(): number[] {
  const lib = loadLibProc()
  // The size argument is in bytes, the result a count; the slack covers pids born in between.
  const count = lib.proc_listallpids(null, 0)
  if (count < 0) throw new Error("proc_listallpids failed")
  const pids = new Int32Array(count + 64)
  const got = lib.proc_listallpids(pids, pids.byteLength)
  if (got < 0) throw new Error("proc_listallpids failed")
  return Array.from(pids.subarray(0, got))
}

// proc_listpids's type for the processes whose controlling terminal is the device it is given.
const PROC_TTY_ONLY = 3

/** The pids whose controlling terminal is `device` (libproc `proc_listpids(PROC_TTY_ONLY)`); null when the listing
 *  fails. macOS only. */
function terminalPids(device: number): number[] | null {
  const lib = loadLibProc()
  // In bytes, as proc_listallpids; the result is in bytes too.
  const bytes = lib.proc_listpids(PROC_TTY_ONLY, device, null, 0)
  if (bytes <= 0) return null
  const pids = new Int32Array(bytes / 4 + 64)
  const got = lib.proc_listpids(PROC_TTY_ONLY, device, pids, pids.byteLength)
  return got <= 0 ? null : Array.from(pids.subarray(0, got / 4)).filter((pid) => pid >= 2)
}

// The longest path proc_pidpath writes (PROC_PIDPATHINFO_MAXSIZE).
const PIDPATH_MAX = 4096

/** The path of the program `pid` runs (libproc `proc_pidpath`), or null when it can't be read. macOS only. */
export function procPath(pid: number): string | null {
  if (!Number.isInteger(pid) || pid < 2 || pid > 0x7fffffff) return null
  const buffer = new Uint8Array(PIDPATH_MAX)
  const length = loadLibProc().proc_pidpath(pid, buffer, PIDPATH_MAX)
  return length <= 0 ? null : Buffer.from(buffer.subarray(0, length)).toString("utf8")
}

const PROC_PIDTBSDINFO = 3
// struct proc_bsdinfo: pbi_pid (u32) at 12, pbi_start_tvsec (u64) at 120, pbi_start_tvusec (u64) at 128,
// 136 bytes in all; the same layout and call form on arm64 and x86_64.
const BSDINFO_SIZE = 136

/** The start time of `pid` in seconds since the epoch (µs resolution), from libproc's
 *  `proc_pidinfo(PROC_PIDTBSDINFO)`, zombies included; null when it can't be read: no such process, another
 *  user's process, or an id outside 2..2^31 − 1. macOS only. */
export function procStartTime(pid: number): number | null {
  // The office-wide pid guard: never 0 or 1 (process.kill would hit our own group or every process),
  // never a value i32 would wrap.
  if (!Number.isInteger(pid) || pid < 2 || pid > 0x7fffffff) return null
  const info = new Uint8Array(BSDINFO_SIZE)
  // A non-zero `arg` makes xnu look among zombies too, so an exited but unreaped child still reads.
  const size = loadLibProc().proc_pidinfo(pid, PROC_PIDTBSDINFO, 1n, info, BSDINFO_SIZE)
  if (size !== BSDINFO_SIZE) return null
  const view = new DataView(info.buffer)
  if (view.getUint32(12, true) !== pid) return null
  return Number(view.getBigUint64(120, true)) + Number(view.getBigUint64(128, true)) / 1e6
}

// More of struct proc_bsdinfo: pbi_status (u32) at 4, pbi_comm (char[16]) at 48, pbi_pgid (u32) at 100, e_tdev (u32)
// at 108, e_tpgid (u32) at 112. pbi_status of a stopped process; e_tdev of none (NODEV).
const SSTOP = 4
const NODEV = 0xffffffff

/** What libproc's `proc_pidinfo(PROC_PIDTBSDINFO)` says of `pid` now, zombies included: its state (stopped or a
 *  zombie), its program's name (`comm`, at most 16 bytes), its process group, its controlling terminal's device and
 *  that terminal's foreground group (null and 0 without one), and its start (as `procStartTime`); null when it
 *  can't be read: no such process, another user's process, or an id outside 2..2^31 − 1. macOS only. */
export function procBsdInfo(pid: number): {
  stopped: boolean
  zombie: boolean
  name: string
  group: number
  terminal: number | null
  terminalGroup: number
  started: number
} | null {
  if (!Number.isInteger(pid) || pid < 2 || pid > 0x7fffffff) return null
  const info = new Uint8Array(BSDINFO_SIZE)
  const size = loadLibProc().proc_pidinfo(pid, PROC_PIDTBSDINFO, 1n, info, BSDINFO_SIZE)
  if (size !== BSDINFO_SIZE) return null
  const view = new DataView(info.buffer)
  if (view.getUint32(12, true) !== pid) return null
  const status = view.getUint32(4, true)
  const comm = info.subarray(48, 64)
  const end = comm.indexOf(0)
  const device = view.getUint32(108, true)
  return {
    stopped: status === SSTOP,
    zombie: status === SZOMB,
    name: Buffer.from(end < 0 ? comm : comm.subarray(0, end)).toString("latin1"),
    group: view.getUint32(100, true),
    terminal: device === NODEV || device === 0 ? null : device,
    terminalGroup: view.getUint32(112, true),
    started: Number(view.getBigUint64(120, true)) + Number(view.getBigUint64(128, true)) / 1e6,
  }
}

/** The members of process group `pgid` (libproc `proc_listpgrppids`) but zombies, whoever's they are; a member that
 *  can't be read counts. Null when the listing fails or `pgid` is outside 2..2^31 − 1. macOS only. */
export function groupPids(pgid: number): number[] | null {
  if (!Number.isInteger(pgid) || pgid < 2 || pgid > 0x7fffffff) return null
  const lib = loadLibProc()
  // As in listAllPids: bytes in, a count out; with no buffer the count is an upper bound.
  const count = lib.proc_listpgrppids(pgid, null, 0)
  if (count < 0) return null
  const pids = new Int32Array(count + 64)
  const got = lib.proc_listpgrppids(pgid, pids, pids.byteLength)
  if (got < 0) return null
  const info = new Uint8Array(SHORTINFO_SIZE)
  const view = new DataView(info.buffer)
  return Array.from(pids.subarray(0, got)).filter((pid) => {
    const size = lib.proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 1n, info, SHORTINFO_SIZE)
    if (size !== SHORTINFO_SIZE || view.getUint32(0, true) !== pid) return true
    return view.getUint32(8, true) === pgid && view.getUint32(12, true) !== SZOMB
  })
}

const PROC_PIDT_SHORTBSDINFO = 13
// struct proc_bsdshortinfo: pbsi_pid at 0, pbsi_pgid at 8, pbsi_status at 12, pbsi_ruid at 44, pbsi_svuid at 52
// (all u32), 64 bytes in all; the same layout on arm64 and x86_64.
const SHORTINFO_SIZE = 64
// pbsi_status of a zombie.
const SZOMB = 5

/** The process group of `pid` (libproc `proc_pidinfo(PROC_PIDT_SHORTBSDINFO)`, zombies included), or null when it
 *  can't be read: no such process or an id outside 2..2^31 − 1. macOS only. */
export function procGroupId(pid: number): number | null {
  if (!Number.isInteger(pid) || pid < 2 || pid > 0x7fffffff) return null
  const info = new Uint8Array(SHORTINFO_SIZE)
  const size = loadLibProc().proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 1n, info, SHORTINFO_SIZE)
  const view = new DataView(info.buffer)
  if (size !== SHORTINFO_SIZE || view.getUint32(0, true) !== pid) return null
  return view.getUint32(8, true)
}

// struct timeval: tv_sec (i64) at 0, tv_usec (i32) at 8, 16 bytes with padding; the same on arm64 and x86_64.
const TIMEVAL_SIZE = 16
/** libSystem's `sysctlbyname`, as declared through bun:ffi. */
type SysctlByName = (name: Buffer, value: Uint8Array, size: BigUint64Array, update: null, updateSize: bigint) => number
let sysctl: SysctlByName | undefined

/** When this machine booted, in seconds since the epoch (µs resolution), from `sysctlbyname("kern.boottime")`; null
 *  when the read fails. macOS only. */
export function machineBootTime(): number | null {
  const { ptr: P, i32: I, u64: U } = FFIType
  // int sysctlbyname(const char *name, void *oldp, size_t *oldlenp, void *newp, size_t newlen): not variadic.
  sysctl ??= dlopen("/usr/lib/libSystem.B.dylib", { sysctlbyname: { args: [P, P, P, P, U], returns: I } }).symbols
    .sysctlbyname
  const value = new Uint8Array(TIMEVAL_SIZE)
  const size = new BigUint64Array([BigInt(TIMEVAL_SIZE)])
  if (sysctl(cString("kern.boottime"), value, size, null, 0n) !== 0 || size[0] !== BigInt(TIMEVAL_SIZE)) return null
  const view = new DataView(value.buffer)
  return Number(view.getBigInt64(0, true)) + view.getInt32(8, true) / 1e6
}

/** The members of process group `pgid` (libproc `proc_listpgrppids`) that aren't zombies yet and that the office
 *  may signal; empty when the listing fails or `pgid` is outside 2..2^31 − 1. Each member's
 *  `proc_pidinfo(PROC_PIDT_SHORTBSDINFO)` leaves out zombies and another user's processes (by the kernel's rule:
 *  neither its real nor its saved uid is the office's real or effective uid, unless the office is root). A member
 *  still exiting counts, since one that was forking when it was killed finishes that fork first. A member that
 *  can't be read counts too: that read needs no privilege, so it fails only for a process in flux (being created
 *  or exec'ing) or one gone since the listing. macOS only. */
export function liveGroupMembers(pgid: number): number[] {
  if (!Number.isInteger(pgid) || pgid < 2 || pgid > 0x7fffffff) return []
  const lib = loadLibProc()
  // As in listAllPids: bytes in, a count out; with no buffer the count is an upper bound.
  const count = lib.proc_listpgrppids(pgid, null, 0)
  if (count <= 0) return []
  const pids = new Int32Array(count + 64)
  const got = lib.proc_listpgrppids(pgid, pids, pids.byteLength)
  if (got <= 0) return []
  const uids = [process.getuid!(), process.geteuid!()]
  const root = uids[1] === 0
  const info = new Uint8Array(SHORTINFO_SIZE)
  const view = new DataView(info.buffer)
  return Array.from(pids.subarray(0, got)).filter((pid) => {
    // A non-zero `arg` makes xnu look among zombies too, so an unreaped one reads as a zombie.
    const size = lib.proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 1n, info, SHORTINFO_SIZE)
    if (size !== SHORTINFO_SIZE || view.getUint32(0, true) !== pid) return true
    return (
      view.getUint32(8, true) === pgid &&
      view.getUint32(12, true) !== SZOMB &&
      (root || uids.includes(view.getUint32(44, true)) || uids.includes(view.getUint32(52, true)))
    )
  })
}

/** The office's per-user process limits. */
export interface ProcessLimits {
  /** RLIMIT_NPROC's soft limit; null when unlimited. */
  soft: number | null
  /** macOS's `kern.maxprocperuid`, which the kernel also checks a fork against; null elsewhere. */
  perUser: number | null
}

/** RLIMIT_NPROC's soft limit (null when unlimited) and, on macOS, `kern.maxprocperuid` (null elsewhere), read
 *  through libc on every call. Throws when a read fails or on another platform. */
export function processLimits(): ProcessLimits {
  const { ptr: P, i32: I, u64: U } = FFIType
  // struct rlimit is two u64s (rlim_cur, rlim_max) on both platforms.
  const rlimit = new BigUint64Array(2)
  let perUser: number | null = null
  if (process.platform === "darwin") {
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
      getrlimit: { args: [I, P], returns: I },
      sysctlbyname: { args: [P, P, P, P, U], returns: I },
    })
    // RLIMIT_NPROC is 7 on darwin.
    if (symbols.getrlimit(7, rlimit) !== 0) throw new Error("getrlimit failed")
    const value = new Int32Array(1)
    if (symbols.sysctlbyname(cString("kern.maxprocperuid"), value, new BigUint64Array([4n]), null, 0n) !== 0) {
      throw new Error("sysctlbyname failed")
    }
    perUser = value[0]!
  } else if (process.platform === "linux") {
    const { symbols } = dlopen("libc.so.6", { getrlimit: { args: [I, P], returns: I } })
    // RLIMIT_NPROC is 6 in asm-generic and on x86_64.
    if (symbols.getrlimit(6, rlimit) !== 0) throw new Error("getrlimit failed")
  } else {
    throw new Error(`no process limits for platform ${process.platform}`)
  }
  // RLIM_INFINITY is 2^63 - 1 on darwin and 2^64 - 1 on Linux; no real limit comes near 2^53.
  const soft = rlimit[0]! > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(rlimit[0])
  return { soft, perUser }
}
