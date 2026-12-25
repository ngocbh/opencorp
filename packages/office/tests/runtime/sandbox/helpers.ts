/** Sandbox test helpers (Python's sandbox conftest fixtures). */
import { type SpawnSyncReturns, type StdioOptions, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { type Helper, helperCommand } from "../../../src/platform.ts"
import { type OfficePaths, SandboxPolicy } from "../../../src/runtime/sandbox/policy.ts"
import { command, filterInput, fsHelper, run, scrubbedEnv } from "../../../src/runtime/sandbox/run.ts"
import type { ShellFolders } from "../../../src/runtime/sandbox/shell_folders.ts"
import { SshPolicy } from "../../../src/runtime/sandbox/ssh_policy.ts"
import type { HostGrant } from "../../../src/util/hosts.ts"
import { sameProcess, startTime } from "../../../src/util/proc.ts"
import { tempDir } from "../../helpers.ts"

const SRC = fileURLToPath(new URL("../../../src/runtime/sandbox/", import.meta.url))

/** A fresh `ws` and `tmp` under one temp dir (removed after the test), and `make`, which builds policies over them. */
export function makePolicy(): {
  root: string
  ws: string
  tmp: string
  make(opts?: {
    writable?: boolean
    network?: boolean | HostGrant
    readOnly?: readonly string[]
    helper?: Helper
    office?: OfficePaths
  }): SandboxPolicy
} {
  const root = tempDir()
  const ws = path.join(root, "ws")
  const tmp = path.join(root, "tmp")
  fs.mkdirSync(ws)
  fs.mkdirSync(tmp)
  return {
    root,
    ws,
    tmp,
    make: ({ writable = true, network = false, readOnly = [], helper, office } = {}) =>
      new SandboxPolicy({ workspace: ws, writable, network, tmpdir: tmp, readOnly, helper, office }),
  }
}

/** A policy with exactly these (already real) paths and no disk checks, for golden profiles. */
export function goldenPolicy(fields: {
  workspace: string
  writable: boolean
  network: boolean | HostGrant
  tmpdir: string
  readOnly?: readonly string[]
  install?: readonly string[]
  helper?: Helper
  folders?: ShellFolders
}): SandboxPolicy {
  return Object.assign(Object.create(SandboxPolicy.prototype), {
    workspace: fields.workspace,
    writable: fields.writable,
    network: fields.network === true,
    hosts: typeof fields.network === "object" ? fields.network : null,
    tmpdir: fields.tmpdir,
    readOnly: fields.readOnly ?? [],
    helper: fields.helper,
    folders: fields.folders ?? null,
    denied: [],
    open: null,
    office: { home: "/Users/me", install: fields.install ?? [], tools: [], path: [] },
    homes: ["/Users/me"],
  })
}

/** An SSH-only policy over exactly these (already real) paths, in the order its constructor lays them out, with no
 *  disk checks, for golden argv and profiles: `bound` are the paths it binds besides `~/.ssh` and hq/ssh (the files
 *  `ssh -G` names, a ControlPath folder, the ssh program), `controlFolders` the ControlPath folders among them,
 *  `ticket` a ticket file and `kcm` a KCM socket. */
export function goldenSshPolicy(fields: {
  home: string
  hq: string
  tmpdir: string
  statusFile: string
  bound?: readonly string[]
  controlFolders?: readonly string[]
  readOnly?: readonly string[]
  agentSocket?: string
  ticket?: string
  kcm?: string
  systemConfig?: readonly (readonly [string, string])[]
  sshOver?: readonly (readonly [string, string])[]
}): SshPolicy {
  const ssh = path.join(fields.home, ".ssh")
  return Object.assign(Object.create(SshPolicy.prototype), {
    kind: "ssh",
    home: fields.home,
    homes: [fields.home],
    tmpdir: fields.tmpdir,
    controlDir: path.join(fields.tmpdir, "cm"),
    readOnly: [ssh, ...(fields.bound ?? []), path.join(fields.hq, "ssh"), ...(fields.readOnly ?? [])],
    writable: [path.join(ssh, "known_hosts"), fields.statusFile, ...(fields.ticket === undefined ? [] : [fields.ticket])],
    readWrite: [],
    sshOver: fields.sshOver ?? [],
    sockets: [fields.agentSocket, fields.kcm].filter((p) => p !== undefined),
    socketFolders: [ssh, ...(fields.controlFolders ?? [])],
    agentSocket: fields.agentSocket ?? null,
    ccache: fields.ticket === undefined ? null : `FILE:${fields.ticket}`,
    systemConfig: fields.systemConfig ?? [],
    credentials: fields.ticket === undefined ? [] : [fields.ticket],
    notes: [],
  })
}

/** The file helper's `list` of a writable workspace whose own entries are `entries`: bubblewrap first makes the
 *  project config folders and the `.git` it keeps read-only (Seatbelt makes none), so a fresh workspace lists them
 *  too. */
export function listing(...entries: string[]): string {
  const made = process.platform === "linux" ? [".agents/", ".claude/", ".codex/", ".git/"] : []
  return [...made, ...entries].join("\n") || "(empty)"
}

let available: boolean | undefined

/** Whether a sandboxed `/bin/sh -c "exit 0"` runs here, probed once (sync) at first use; throws when it
 *  can't and `CI` or `OPENCORP_TEST_SANDBOX` is set (Python's fixture fails on CI). */
export function sandboxAvailable(): boolean {
  if (available !== undefined) return available
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-probe-")))
  let problem: string | null
  try {
    const ws = path.join(root, "ws")
    const tmp = path.join(root, "tmp")
    fs.mkdirSync(ws)
    fs.mkdirSync(tmp)
    const policy = new SandboxPolicy({ workspace: ws, writable: false, network: false, tmpdir: tmp })
    // No canary: the probe only asks whether a profile applies at all.
    const [file, ...args] = command(policy, ["/bin/sh", "-c", "exit 0"])
    const filter = filterInput(policy)
    let result: SpawnSyncReturns<string>
    try {
      const stdio: StdioOptions = ["ignore", "pipe", "pipe", ...(filter === undefined ? [] : [filter])]
      result = spawnSync(file!, args, { cwd: ws, env: scrubbedEnv(policy), stdio, timeout: 30_000, encoding: "utf8" })
    } finally {
      if (filter !== undefined) fs.closeSync(filter)
    }
    problem = result.error ? String(result.error) : result.status === 0 ? null : result.stderr.trim()
  } catch (error) {
    problem = String(error)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
  if (problem !== null && (process.env.CI || process.env.OPENCORP_TEST_SANDBOX)) {
    throw new Error(`sandbox unavailable on CI: ${problem}`)
  }
  available = problem === null
  return available
}

/** The pattern of a `sleep <marker>` command line, by path or not, the marker matched as it is written. */
function sleepPattern(marker: string): RegExp {
  return new RegExp(`(^|/)sleep ${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)
}

/** A process a test started: its pid, and its start time (`startTime`), which tells it from a later one on its pid. */
export interface Started {
  readonly pid: number
  readonly started: number
}

/** The pids of this test process's descendants whose command line is `sleep <marker>` (by path or not), zombies
 *  left out, from one `ps` listing. */
function ownSleeping(marker: string): number[] {
  const out = spawnSync("ps", ["-A", "-o", "pid=,ppid=,stat=,command="], { encoding: "utf8" }).stdout
  const pattern = sleepPattern(marker)
  const rows = out
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/))
    .filter((m) => m !== null)
    .map((m) => ({ pid: Number(m![1]), ppid: Number(m![2]), zombie: m![3]!.startsWith("Z"), command: m![4]! }))
  const children = new Map<number, number[]>()
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row.pid])
  const mine = new Set<number>()
  const queue = [process.pid]
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (!mine.has(child)) {
        mine.add(child)
        queue.push(child)
      }
    }
  }
  return rows.filter((row) => mine.has(row.pid) && !row.zombie && pattern.test(row.command)).map((row) => row.pid)
}

/** The processes of this test's own process tree whose command line is `sleep <marker>`, once at least `count` run
 *  (waiting up to `waitMs`; those found then, after it), each with its start time. Call it while the command runs:
 *  only this process's descendants count, so an identical command another test or worktree runs never matches, and
 *  `ended` then follows these by pid. */
export async function ownSleepers(
  marker: string,
  { count = 1, waitMs = 10_000 }: { count?: number; waitMs?: number } = {},
): Promise<Started[]> {
  const deadline = performance.now() + waitMs
  for (;;) {
    const found = ownSleeping(marker).flatMap((pid) => {
      const started = startTime(pid)
      return started === null ? [] : [{ pid, started }]
    })
    if (found.length >= count || performance.now() >= deadline) return found
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** Whether `pid` is a zombie, by `ps`. */
function zombie(pid: number): boolean {
  return spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().startsWith("Z")
}

/** Whether each of `procs` has ended (or is a zombie) within `waitMs`, told by its pid and start time; SIGKILLs any
 *  left before answering false, so a failed test leaves no orphan. */
export async function ended(procs: readonly Started[], waitMs = 5_000): Promise<boolean> {
  const deadline = performance.now() + waitMs
  for (;;) {
    const alive = procs.filter(({ pid, started }) => sameProcess(pid, started) && !zombie(pid))
    if (alive.length === 0) return true
    if (performance.now() >= deadline) {
      for (const { pid } of alive) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {}
      }
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** The pids of processes whose command line is `sleep <marker>` (by path or not). */
function sleepers(marker: string): number[] {
  const out = spawnSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" }).stdout
  const pattern = sleepPattern(marker)
  return out
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
    .filter((m) => m !== null && pattern.test(m[2]!))
    .map((m) => Number(m![1]))
}

/** Whether no process's command line matches `(^|/)sleep <marker>$` within 5 s (`ps -A -o pid=,command=`);
 *  SIGKILLs any that remain (by pid) before answering false, so a failed test leaves no orphan. */
export async function gone(marker: string): Promise<boolean> {
  const deadline = performance.now() + 5_000
  for (;;) {
    const alive = sleepers(marker)
    if (alive.length === 0) return true
    if (performance.now() >= deadline) {
      for (const pid of alive) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {}
      }
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** Runs `env` in the sandbox (a writable workspace `ws`, no network, tmpdir `tmp`) from a Bun child whose
 *  environment is this process's `PATH`, a temp `HOME` and `env`, and returns the child: its stdout is the sandboxed
 *  `env` output. A test sets secrets this way because it never changes its own environment. */
export function envInChild(ws: string, tmp: string, env: Record<string, string>): SpawnSyncReturns<string> {
  const script = path.join(tempDir(), "child.ts")
  fs.writeFileSync(
    script,
    [
      `import { SandboxPolicy } from "${pathToFileURL(path.join(SRC, "policy.ts")).href}"`,
      `import { run } from "${pathToFileURL(path.join(SRC, "run.ts")).href}"`,
      `const policy = new SandboxPolicy({ workspace: ${JSON.stringify(ws)}, writable: true, network: false, tmpdir: ${JSON.stringify(tmp)} })`,
      `process.stdout.write((await run(policy, ["env"], { timeout: 20 })).stdout)`,
      "",
    ].join("\n"),
  )
  return spawnSync(process.execPath, ["--no-install", "--no-env-file", "--config=/dev/null", script], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tempDir(), ...env },
    encoding: "utf8",
    timeout: 30_000,
  })
}

/** Runs one `__fs-helper` request (unsandboxed) in `ws`: stdin is the request as JSON, or `request` itself
 *  when it is a string (for stdin that isn't JSON); env is `PATH`, `HOME` (a fresh temp dir) and `env`.
 *  `reply` is the parsed stdout, or undefined when stdout isn't JSON. */
export function helperOp(
  ws: string,
  request: object | string,
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string; reply: unknown } {
  const [file, ...args] = helperCommand().argv
  const result = spawnSync(file, args, {
    cwd: ws,
    // HOME is not `ws`, as in the sandbox (its private tmpdir): Bun's transpiler cache lands under HOME.
    env: { PATH: "/usr/bin:/bin", HOME: tempDir(), ...env },
    input: typeof request === "string" ? request : JSON.stringify(request),
    encoding: "utf8",
    timeout: 20_000,
  })
  if (result.error) throw result.error
  let reply: unknown
  try {
    reply = JSON.parse(result.stdout)
  } catch {
    reply = undefined
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, reply }
}

/** A `__fs-helper` reply. */
export type HelperReply = { ok: true; output: string } | { ok: false; error: string }

/** Runs one `__fs-helper` request in the sandbox: `fsHelper(<a temp office home>)` under `policy` with
 *  that helper, through `run()`, the request as JSON on stdin, a 20 s timeout. Throws, with stderr,
 *  unless stdout is a well-formed reply, so a helper that never ran can't pass as a refusal. */
export async function helperTool(policy: SandboxPolicy, request: object): Promise<HelperReply> {
  const { argv, helper } = fsHelper(tempDir())
  const result = await run(new SandboxPolicy({ ...policy, helper }), argv, {
    stdin: JSON.stringify(request),
    timeout: 20,
  })
  let reply: unknown
  try {
    reply = JSON.parse(result.stdout.toString("utf8"))
  } catch {
    reply = undefined
  }
  const r = reply as Record<string, unknown> | undefined
  const wellFormed =
    typeof r === "object" &&
    r !== null &&
    ((r.ok === true && typeof r.output === "string") || (r.ok === false && typeof r.error === "string"))
  if (!wellFormed) {
    throw new Error(`no helper reply (exit ${result.exit}): ${result.stdout.toString()}\n${result.stderr.toString()}`)
  }
  return reply as HelperReply
}

/** The files of a Codex install its sandbox needs, as its install folder holds them: the binary, the bubblewrap it
 *  bundles, the folder Codex puts first on its commands' PATH, and its package file. */
const CODEX_FILES = ["bin/codex", "codex-resources/bwrap", "codex-path/rg", "codex-package.json"]

/** A copy of the Codex installed in `from` (an install folder, as `nativeCodex` finds it) where Codex's own standalone
 *  installer puts one, `<home>/.codex/packages/standalone/releases/<version>-<target>` (those of its package file),
 *  with `<home>/.local/bin/codex` linking to it, as the installer links it; each folder and file only the user may
 *  change. Only what the sandbox needs is copied (`CODEX_FILES`, those `from` has), and `from` is only read. Returns
 *  the link. */
export function standaloneCodex(home: string, from: string): string {
  const pkg = path.join(from, "codex-package.json")
  const { version = "0.0.0", target = "test" } = fs.existsSync(pkg) ? JSON.parse(fs.readFileSync(pkg, "utf8")) : {}
  const release = path.join(home, ".codex/packages/standalone/releases", `${version}-${target}`)
  for (const rel of CODEX_FILES.filter((rel) => fs.existsSync(path.join(from, rel)))) {
    const to = path.join(release, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(path.join(from, rel), to)
    fs.chmodSync(to, rel.endsWith(".json") ? 0o644 : 0o755)
  }
  for (let dir = release; dir !== home; dir = path.dirname(dir)) fs.chmodSync(dir, 0o755)
  for (const sub of ["bin", "codex-resources", "codex-path"]) {
    if (fs.existsSync(path.join(release, sub))) fs.chmodSync(path.join(release, sub), 0o755)
  }
  const link = path.join(home, ".local/bin/codex")
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(path.join(release, "bin/codex"), link)
  return link
}

/** Python that tries to read the memory of the process `argv[1]` names, as a program a shell starts would read its
 *  shell's (its parent's): its `maps`, then 64 bytes of its stack through `/proc/<pid>/mem` and `process_vm_readv`,
 *  and, given `attach`, `ptrace(PTRACE_ATTACH)`. It prints `memory` and the errno of each (0: it went through) and how
 *  many bytes `/proc/<pid>/mem` gave. Only the sandbox should be given `attach`: an attach that went through would stop
 *  the target until this ends. */
export const MEMORY_PROBE = `
import ctypes, json, os, sys
pid = int(sys.argv[1])
libc = ctypes.CDLL(None, use_errno=True)
def errno_of(call):
    ctypes.set_errno(0)
    return 0 if call() >= 0 else ctypes.get_errno()
result = {}
start = None
try:
    with open("/proc/%d/maps" % pid) as maps:
        start = int(next(line for line in maps if line.rstrip().endswith("[stack]")).split("-")[0], 16)
    result["maps"] = 0
except OSError as error:
    result["maps"] = error.errno
try:
    with open("/proc/%d/mem" % pid, "rb", buffering=0) as mem:
        result["open"] = 0
        if start is not None:
            mem.seek(start)
            result["read"] = len(mem.read(64))
except OSError as error:
    result["open"] = error.errno
class iovec(ctypes.Structure):
    _fields_ = [("base", ctypes.c_void_p), ("len", ctypes.c_size_t)]
buf = ctypes.create_string_buffer(64)
local = iovec(ctypes.cast(buf, ctypes.c_void_p), 64)
remote = iovec(start or 0x10000, 64)
libc.process_vm_readv.restype = ctypes.c_ssize_t
result["vm"] = errno_of(lambda: libc.process_vm_readv(pid, ctypes.byref(local), 1, ctypes.byref(remote), 1, 0))
if sys.argv[2:] == ["attach"]:
    libc.ptrace.restype = ctypes.c_long
    result["ptrace"] = errno_of(lambda: libc.ptrace(16, pid, None, None))
print("memory", json.dumps(result, sort_keys=True), flush=True)
`

/** `MEMORY_PROBE`'s errnos: EACCES, which `/proc/<pid>/` gives a reader that may not trace its process, and EPERM. */
export const EACCES = 13
export const EPERM = 1

/** Whether a process may read the memory of another of its user's, its parent included, outside any sandbox: Yama's
 *  `ptrace_scope` is 0, or the kernel has no Yama. */
export function ptraceOpen(): boolean {
  try {
    return fs.readFileSync("/proc/sys/kernel/yama/ptrace_scope", "utf8").trim() === "0"
  } catch {
    return true
  }
}

/** A folder, in a fresh temp folder, for the execute-only copies a sealed call runs (`sealedCopy` makes it). */
export function sealedDir(): string {
  return path.join(tempDir(), "sealed")
}
