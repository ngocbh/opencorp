/** The psutil replacement: process start times and states, group members and kills, `ps` args and polling stops. */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {
  groupPids,
  liveGroupMembers,
  machineBootTime,
  procBsdInfo,
  procGroupId,
  procPath,
  procStartTime,
} from "../platform.ts"

/** Whether `n` can be a process or group id the office may read or signal: an integer from 2 to 2^31 − 1
 *  (0 and 1 would make process.kill hit the office's own group or every process; pid_t is 32 bits). */
function isPid(n: number): boolean {
  return Number.isInteger(n) && n >= 2 && n <= 0x7fffffff
}

/** The start time of `pid` in seconds since the epoch, or null when it can't be read (no such process, an id
 *  that isn't one, a platform other than macOS or Linux). macOS: libproc (µs); Linux: /proc (10 ms). Zombies
 *  are read too. */
export function startTime(pid: number): number | null {
  if (!isPid(pid)) return null
  if (process.platform === "darwin") return procStartTime(pid)
  if (process.platform === "linux") return linuxStartTime(pid)
  return null
}

// btime is read once per root, as psutil does: the kernel recomputes it on every read and it can shift by a
// second, which would break the 0.01 s match against a start time recorded earlier. An office restart re-reads
// it, so if it shifted meanwhile a leftover isn't matched and is left alone (fails safe, as with psutil).
const bootTimes = new Map<string, number>()

const USER_HZ = 100

/** A non-negative safe integer written in decimal digits only, else null (so "" never reads as 0). */
function parseDecimal(text: string | undefined): number | null {
  if (text === undefined || !/^\d+$/.test(text)) return null
  const n = Number(text)
  return Number.isSafeInteger(n) ? n : null
}

/** `btime` from `<procRoot>/stat`, read once per root; null when the file is missing or malformed. Linux only. */
function linuxBootTime(procRoot: string): number | null {
  const known = bootTimes.get(procRoot)
  if (known !== undefined) return known
  try {
    const line = fs.readFileSync(path.join(procRoot, "stat"), "utf8").match(/^btime (.*)$/m)
    const read = parseDecimal(line?.[1])
    if (read !== null) bootTimes.set(procRoot, read)
    return read
  } catch {
    return null
  }
}

/** When this machine booted, in seconds since the epoch, or null when it can't be read (or on a platform other
 *  than macOS or Linux). macOS: `kern.boottime`; Linux: the `btime` startTime adds to, read once. */
export function bootTime(): number | null {
  if (process.platform === "linux") return linuxBootTime("/proc")
  if (process.platform !== "darwin") return null
  try {
    return machineBootTime()
  } catch {
    // libSystem wouldn't load.
    return null
  }
}

/** Linux: `btime` from `<procRoot>/stat` (read once per root) plus field 22 (start ticks after boot) of
 *  `<procRoot>/<pid>/stat` over USER_HZ (100). Null when either file is missing or malformed. */
export function linuxStartTime(pid: number, procRoot = "/proc"): number | null {
  const btime = linuxBootTime(procRoot)
  if (btime === null) return null
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8")
    // The comm (field 2) may hold spaces and parens, so the fields start after the last ")".
    const end = stat.lastIndexOf(")")
    if (end < 0) return null
    const rest = stat.slice(end + 2).split(" ")
    // rest[0] is field 3 (the state), so field 22 is rest[19].
    const ticks = parseDecimal(rest[19])
    return ticks === null ? null : btime + ticks / USER_HZ
  } catch {
    return null
  }
}

/** What the kernel says of a process now: its process group, its program's name (the kernel's `comm`: 15 bytes at most
 *  on Linux, 16 on macOS; an `exec` changes it), when it started (as `startTime`), and whether it is stopped (by a
 *  signal or a tracer) or a zombie. */
export interface ProcessInfo {
  group: number
  name: string
  started: number
  stopped: boolean
  zombie: boolean
}

/** `pid` as the kernel has it now, or null when it can't be read (no such process, an id that isn't one, another
 *  platform). Linux: one read of `<procRoot>/<pid>/stat`; macOS: libproc. */
export function processInfo(pid: number, procRoot = "/proc"): ProcessInfo | null {
  if (!isPid(pid)) return null
  if (process.platform === "darwin") {
    const info = procBsdInfo(pid)
    if (info === null) return null
    const { group, name, started, stopped, zombie } = info
    return { group, name, started, stopped, zombie }
  }
  if (process.platform !== "linux") return null
  const btime = linuxBootTime(procRoot)
  let stat: string
  try {
    stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "latin1")
  } catch {
    return null
  }
  const open = stat.indexOf("(")
  const end = stat.lastIndexOf(")")
  if (open < 0 || end < open || btime === null) return null
  // As in linuxStartTime: rest[0] is field 3 (the state), so field 5 (the group) is rest[2] and field 22 rest[19].
  const rest = stat.slice(end + 2).split(" ")
  const group = parseDecimal(rest[2])
  const ticks = parseDecimal(rest[19])
  if (group === null || ticks === null) return null
  const state = rest[0] ?? ""
  return {
    group,
    name: stat.slice(open + 1, end),
    started: btime + ticks / USER_HZ,
    stopped: state === "T" || state === "t",
    zombie: state === "Z" || state === "X",
  }
}

/** Which program file `pid` runs, as a value that changes when an `exec` runs another, or null when it can't be
 *  read. Linux: the device and inode `<procRoot>/<pid>/exe` leads to, whatever mount namespace the process sees it
 *  in; macOS: the path libproc gives. A script's is its interpreter's. */
export function programOf(pid: number, procRoot = "/proc"): string | null {
  if (!isPid(pid)) return null
  if (process.platform === "darwin") return procPath(pid)
  if (process.platform !== "linux") return null
  try {
    const { dev, ino } = fs.statSync(path.join(procRoot, String(pid), "exe"))
    return `${dev}:${ino}`
  } catch {
    return null
  }
}

/** The folder `pid` is in now, as the kernel has it, whatever mount namespace it sees, its bytes one char each; null when
 *  it can't be read or has been removed, and on macOS. */
export function currentFolder(pid: number, procRoot = "/proc"): string | null {
  if (!isPid(pid) || process.platform !== "linux") return null
  try {
    const folder = fs.readlinkSync(path.join(procRoot, String(pid), "cwd"), "buffer").toString("latin1")
    return folder.endsWith(" (deleted)") ? null : folder
  } catch {
    return null
  }
}

/** Whether `pid` ignores SIGINT now, as the kernel has it; false when it can't be read, and on macOS. */
export function ignoresSigint(pid: number, procRoot = "/proc"): boolean {
  if (!isPid(pid) || process.platform !== "linux") return false
  try {
    const status = fs.readFileSync(path.join(procRoot, String(pid), "status"), "latin1")
    return (Number.parseInt(/^SigIgn:\s*([0-9a-f]+)$/m.exec(status)?.[1]?.slice(-1) ?? "0", 16) & 2) !== 0
  } catch {
    return false
  }
}

/** The processes in group `pgid` now, zombies left out, whoever's they are; null when they can't be listed. Linux
 *  reads every process's `<procRoot>/<pid>/stat` (one gone meanwhile is skipped); macOS lists the group. */
export function groupMembers(pgid: number, procRoot = "/proc"): number[] | null {
  if (!isPid(pgid)) return null
  if (process.platform === "darwin") return groupPids(pgid)
  if (process.platform !== "linux") return null
  let names: string[]
  try {
    names = fs.readdirSync(procRoot)
  } catch {
    return null
  }
  const members: number[] = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    let stat: string
    try {
      stat = fs.readFileSync(path.join(procRoot, name, "stat"), "latin1")
    } catch {
      continue
    }
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    if (parseDecimal(rest[2]) === pgid && rest[0] !== "Z" && rest[0] !== "X") members.push(Number(name))
  }
  return members
}

/** Now, on the clock `processInfo` and `startTime` read starts on, so a start can be told from it: Linux's `btime`
 *  (read once, as `startTime` reads it) plus the time since boot in `<procRoot>/uptime`, both to 10 ms; macOS's
 *  clock. Null when it can't be read, or on another platform. */
export function processClock(procRoot = "/proc"): number | null {
  if (process.platform === "darwin") return Date.now() / 1000
  if (process.platform !== "linux") return null
  const btime = linuxBootTime(procRoot)
  if (btime === null) return null
  try {
    const uptime = /^(\d+)\.(\d\d)\s/.exec(fs.readFileSync(path.join(procRoot, "uptime"), "latin1"))
    // In ticks, as a start is, so a process started in this tick reads as started now, not a rounding before.
    return uptime === null ? null : btime + (Number(uptime[1]) * USER_HZ + Number(uptime[2])) / USER_HZ
  } catch {
    return null
  }
}

/** Whether `pid` is running and started within 0.01 s of `started` (a reused pid has another start time). */
export function sameProcess(pid: number, started: number): boolean {
  const found = startTime(pid)
  return found !== null && Math.abs(found - started) < 0.01
}

/** Whether no process holds `pid` now: `kill(pid, 0)` fails with ESRCH. False for a live process (zombies
 *  included), one the office may not signal (EPERM), or an id that isn't a pid. Sends no signal. */
export function noSuchProcess(pid: number): boolean {
  if (!isPid(pid)) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as { code?: unknown }).code === "ESRCH"
  }
}

/** Whether the office itself is in process group `pgid`: whether the office's own group id, read now, is `pgid`.
 *  macOS: libproc's `procGroupId`; Linux: field 5 of /proc/self/stat. True when it can't be told (another
 *  platform, a failed read), so a caller that skips the office's own group fails safe. */
export function inOfficeGroup(pgid: number): boolean {
  const own = officeGroup()
  return own === null || own === pgid
}

/** The office's own process group id, or null when it can't be read. */
function officeGroup(): number | null {
  try {
    if (process.platform === "darwin") return procGroupId(process.pid)
    if (process.platform !== "linux") return null
    const stat = fs.readFileSync("/proc/self/stat", "utf8")
    // As in linuxStartTime: the fields start after the last ")", and rest[0] is field 3, so field 5 is rest[2].
    const end = stat.lastIndexOf(")")
    return end < 0 ? null : parseDecimal(stat.slice(end + 2).split(" ")[2])
  } catch {
    return null
  }
}

// At most this many repeat kills on macOS, about 1 ms apart, so a group forking faster than that can't hold the
// caller (often an exit listener) for long.
const SWEEP_ROUNDS = 50
const pause = new Int32Array(new SharedArrayBuffer(4))

/** Sends SIGKILL to process group `pgid`, and on macOS sends it again while `liveGroupMembers` lists members that
 *  aren't zombies yet (at most SWEEP_ROUNDS more times, about 1 ms apart). With `stopFirst`, on macOS the group is
 *  sent SIGSTOP before the first SIGKILL. False when the first send fails: the group is gone, may not be signalled
 *  (macOS EPERM for a group of only zombies), or `pgid` isn't a group id the office may signal or is the office's
 *  own pid (a backstop: callers pass only groups the office spawned detached, and the office leads its own group
 *  under its service). Synchronous; never throws. */
export function killGroup(pgid: number, { stopFirst = false }: { stopFirst?: boolean } = {}): boolean {
  if (!isPid(pgid) || pgid === process.pid) return false
  // macOS delivers a group signal to one member at a time, so a shell whose child dies first can wake from
  // its wait and run its next step before its own SIGKILL arrives. No member exits from SIGSTOP, so no waiter
  // wakes, and once all are stopped none can run anything before it is killed. A child forked during the stop
  // isn't stopped; the repeat kills below cover it, as for one forked during a kill.
  const stopped = stopFirst && process.platform === "darwin"
  if (stopped && !send(pgid, "SIGSTOP")) return false
  if (!send(pgid, "SIGKILL")) return stopped
  // macOS signals only the processes in the group at that moment, and a child already being created still joins
  // it, even once its parent has begun to exit, so a child forked during the kill survives it. Re-signalling the
  // group can't hit a recycled id: a group id isn't reused while the group has members, and it is re-signalled only
  // right after members were seen. Linux aborts the creation of a child when a group signal is pending, so one send
  // is enough there.
  if (process.platform !== "darwin") return true
  for (let round = 0; round < SWEEP_ROUNDS; round++) {
    if (liveGroupMembers(pgid).length === 0) break
    Atomics.wait(pause, 0, 0, 1)
    if (!send(pgid, "SIGKILL")) break
  }
  return true
}

/** Sends `sig` to group `pgid`; false when the send fails. */
function send(pgid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, sig)
    return true
  } catch {
    // Delivery races the group's exit, so any error means "not signalled", never a throw.
    return false
  }
}

/** The command line of `pid` as `ps -ww -o args=` prints it (argv joined by spaces, so callers match on word
 *  pairs such as `--home <realpath>`), or null when it can't be read (no such process, `ps` failed or timed out,
 *  `ps` isn't an absolute path, or an id that isn't a pid). `ps` is resolved by the caller; it runs with only
 *  `LC_ALL=C.UTF-8`, so non-ASCII prints as UTF-8. */
export function args(pid: number, ps: string): string | null {
  if (!path.isAbsolute(ps) || !isPid(pid)) return null
  let out: string
  try {
    out = execFileSync(ps, ["-ww", "-o", "args=", "-p", String(pid)], {
      env: { LC_ALL: "C.UTF-8" },
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 5000,
    })
  } catch {
    // No such process (ps exits 1) and any ps failure both read as unknown; callers treat null as not ours, so
    // nothing is signalled.
    return null
  }
  const line = out.endsWith("\n") ? out.slice(0, -1) : out
  return line === "" ? null : line
}

/** Whether `line` (`args`'s output) is the office daemon of `home`: it ends with `daemon --home <home>`, optionally
 *  followed by `--reexeced`. The program is left out of the match, since it may show up as the binary it links to. */
export function isDaemonLine(line: string | null, home: string): boolean {
  if (line === null) return false
  const tail = ` daemon --home ${home}`
  return line.endsWith(tail) || line.endsWith(`${tail} --reexeced`)
}

/** Sends `sig` to `pid`; a failed send (the process went meanwhile) is ignored. */
function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig)
  } catch {}
}

/** Polls every 20 ms until `pid` is no longer the process that started at `started` or `timeout` ms pass;
 *  true when it went. */
async function waitGone(pid: number, started: number, timeout: number): Promise<boolean> {
  const deadline = performance.now() + timeout
  for (;;) {
    if (!sameProcess(pid, started)) return true
    if (performance.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** Stops `pid` if it is still the process that started at `started`: SIGTERM, then SIGKILL after `timeout` ms,
 *  then waits up to `killWait` ms for it to go. The start time is re-read before each signal, so a pid reused
 *  meanwhile is never signalled. `terminated` when SIGTERM stopped it, `killed` when it took SIGKILL, false when it
 *  wasn't running.
 *  Read `started` with startTime(pid) before anything else identifies the process (e.g. args), so a pid reused
 *  in between fails the re-check; never pass a time the office recorded itself. */
export async function stopProcess(
  pid: number,
  started: number,
  { timeout = 15_000, killWait = 5_000 } = {},
): Promise<false | "terminated" | "killed"> {
  if (pid === process.pid || !sameProcess(pid, started)) return false
  signal(pid, "SIGTERM")
  // waitGone's last sameProcess read comes right before this SIGKILL, with nothing awaited in between.
  if (await waitGone(pid, started, timeout)) return "terminated"
  signal(pid, "SIGKILL")
  await waitGone(pid, started, killWait)
  return "killed"
}
