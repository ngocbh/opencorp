/** Process start times and states, the reaper's match, group members and kills, `ps` args and polling stops. */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import {
  args,
  bootTime,
  currentFolder,
  groupMembers,
  ignoresSigint,
  inOfficeGroup,
  isDaemonLine,
  killGroup,
  linuxStartTime,
  noSuchProcess,
  processClock,
  processInfo,
  programOf,
  sameProcess,
  startTime,
  stopProcess,
} from "../../src/util/proc.ts"
import { isGone, NO_GROUP, ps, psStat, startGroup, tempDir, waitFor } from "../helpers.ts"

setDefaultTimeout(30_000)

/** The error process.kill throws for a group that is gone. */
function esrch(): Error {
  return Object.assign(new Error("ESRCH"), { code: "ESRCH" })
}

/** Mocks process.kill to throw `error`, recording its calls; restored when the test finishes. */
function mockKill(error: Error) {
  const kill = spyOn(process, "kill").mockImplementation(() => {
    throw error
  })
  onTestFinished(() => kill.mockRestore())
  return kill
}

test("startTime of a running process is near now and the same on every read", () => {
  const g = startGroup("exec /bin/sleep 61")
  expect(g.started).not.toBeNull()
  expect(Math.abs(g.started! - Date.now() / 1000)).toBeLessThan(5)
  expect(startTime(g.pid)).toBe(g.started)
})

test("startTime of an exited process is null", async () => {
  const g = startGroup("exit 0")
  await g.exited
  expect(startTime(g.pid)).toBeNull()
})

test("startTime reads a zombie", async () => {
  // The background loop ends only once the gate exists, which is after sh has exec'd the sleep 61; sh can't reap
  // it then, and the sleep 61 never does, so it stays a zombie.
  const gate = path.join(tempDir(), "gate")
  const g = startGroup(`(while [ ! -e '${gate}' ]; do /bin/sleep 0.05; done) & echo $!; exec /bin/sleep 61`)
  const z = Number(await g.line())
  g.track(z, startTime(z))
  await waitFor(() => args(g.pid, ps()) === "/bin/sleep 61", { timeout: 10_000, what: "the exec" })
  fs.writeFileSync(gate, "")
  await waitFor(() => psStat(z).startsWith("Z"), { timeout: 10_000, what: "a zombie" })
  const found = startTime(z)
  expect(g.started).not.toBeNull()
  expect(found).not.toBeNull()
  expect(found!).toBeGreaterThanOrEqual(g.started! - 0.01)
  expect(found!).toBeLessThan(g.started! + 10)
})

test("startTime is null for ids that are not a process id", () => {
  for (const id of [0, 1, -1, 1.5, NaN, 2 ** 31, 2 ** 53]) expect(startTime(id)).toBeNull()
})

/** Writes a proc dir with `stat` holding `system` and `<pid>/stat` holding `line` (skipped when undefined). */
function procDir(system: string, pid: number, line?: string): string {
  const dir = tempDir()
  fs.writeFileSync(path.join(dir, "stat"), system)
  if (line !== undefined) {
    fs.mkdirSync(path.join(dir, String(pid)))
    fs.writeFileSync(path.join(dir, String(pid), "stat"), line)
  }
  return dir
}

const SYSTEM = "cpu  1 2 3\nbtime 1700000000\nprocesses 9\n"
const FIELDS_4_TO_21 = Array.from({ length: 18 }, (_, i) => i + 1).join(" ")

test("linuxStartTime reads the start tick and btime from a proc dir", () => {
  // Field 22, the 20th field after the comm, is 250; the comm holds a space and a paren.
  const dir = procDir(SYSTEM, 4242, `4242 (a b) c) S ${FIELDS_4_TO_21} 250 0 0`)
  expect(linuxStartTime(4242, dir)).toBe(1700000002.5)
})

test("linuxStartTime is null for a missing or malformed stat file", () => {
  expect(linuxStartTime(4242, procDir(SYSTEM, 4242))).toBeNull()
  expect(linuxStartTime(4242, procDir(SYSTEM, 4242, `4242 (a b c S ${FIELDS_4_TO_21} 250 0 0`))).toBeNull()
  expect(linuxStartTime(4242, procDir(SYSTEM, 4242, `4242 (a) S ${FIELDS_4_TO_21} x250 0 0`))).toBeNull()
  // Two spaces leave field 22 empty, which Number would read as 0.
  expect(linuxStartTime(4242, procDir(SYSTEM, 4242, `4242 (a) S ${FIELDS_4_TO_21}  0 0`))).toBeNull()
  expect(linuxStartTime(4242, procDir("cpu  1 2 3\n", 4242, `4242 (a) S ${FIELDS_4_TO_21} 250 0 0`))).toBeNull()
})

test("sameProcess matches the start time within 0.01 s only", async () => {
  const g = startGroup("exec /bin/sleep 61")
  const started = g.started!
  expect(sameProcess(g.pid, started)).toBe(true)
  expect(sameProcess(g.pid, started + 0.005)).toBe(true)
  expect(sameProcess(g.pid, started + 0.02)).toBe(false)
  expect(sameProcess(g.pid, started - 100)).toBe(false)
  const gone = startGroup("exit 0")
  await gone.exited
  // If it exited before its start time was read, any start time is a valid probe: the pid runs nothing now.
  expect(sameProcess(gone.pid, gone.started ?? started)).toBe(false)
})

test("noSuchProcess is true only once no process holds the pid", async () => {
  expect(noSuchProcess(process.pid)).toBe(false)
  const live = startGroup("exec /bin/sleep 61")
  expect(noSuchProcess(live.pid)).toBe(false)
  const gone = startGroup("exit 0")
  await gone.exited
  expect(noSuchProcess(gone.pid)).toBe(true)
  for (const id of [0, 1, -1, 1.5, NaN, 2 ** 31]) expect(noSuchProcess(id)).toBe(false)
})

test("noSuchProcess is false for a process it may not signal", () => {
  mockKill(Object.assign(new Error("EPERM"), { code: "EPERM" }))
  expect(noSuchProcess(NO_GROUP)).toBe(false)
})

test("bootTime is when this machine booted", () => {
  const booted = bootTime()
  if (process.platform !== "darwin" && process.platform !== "linux") return expect(booted).toBeNull()
  expect(booted).not.toBeNull()
  // Every process started after the boot; the machine booted after 2020 and before now.
  expect(booted!).toBeLessThanOrEqual(startTime(process.pid)!)
  expect(booted!).toBeGreaterThan(Date.UTC(2020, 0) / 1000)
})

test("processInfo reads a process's group, program, start and state, and a stop and an exec change them", async () => {
  const gate = path.join(tempDir(), "gate")
  const g = startGroup(`echo started; while [ ! -e '${gate}' ]; do /bin/sleep 0.05; done; exec /bin/sleep 61`)
  await g.line()
  expect(processInfo(g.pid)).toEqual({ group: g.pid, name: "sh", started: g.started!, stopped: false, zombie: false })
  process.kill(g.pid, "SIGSTOP")
  await waitFor(() => processInfo(g.pid)?.stopped === true, { timeout: 5000, what: "the stop" })
  process.kill(g.pid, "SIGCONT")
  // The exec changes the name, but not the group or the start.
  fs.writeFileSync(gate, "")
  await waitFor(() => processInfo(g.pid)?.name === "sleep", { timeout: 5000, what: "the exec" })
  expect(processInfo(g.pid)).toEqual({ group: g.pid, name: "sleep", started: g.started!, stopped: false, zombie: false })
  g.child.kill("SIGKILL")
  await g.exited
  expect(processInfo(g.pid)).toBeNull()
  for (const id of [0, 1, -1, 1.5, NaN, 2 ** 31]) expect(processInfo(id)).toBeNull()
})

test.skipIf(process.platform !== "linux")("ignoresSigint tells ignoring it from handling it", async () => {
  for (const [trap, ignores] of [["''", true], [":", false], ["-", false]] as const) {
    const child = Bun.spawn(["/bin/sh", "-c", `trap ${trap} INT; echo set; read x`], { stdin: "pipe", stdout: "pipe" })
    await child.stdout.getReader().read()
    expect(ignoresSigint(child.pid)).toBe(ignores)
    child.kill()
    await child.exited
  }
  for (const id of [0, -1, NaN, 2 ** 31]) expect(ignoresSigint(id)).toBe(false)
})

test.skipIf(process.platform !== "linux")("currentFolder follows a process's cd, and is null for a folder or process that is gone", async () => {
  const dir = path.join(tempDir(), "a é")
  fs.mkdirSync(dir)
  const g = startGroup(`cd '${dir}'; echo there; exec /bin/sleep 61`)
  await g.line()
  expect(Buffer.from(currentFolder(g.pid)!, "latin1").toString("utf8")).toBe(fs.realpathSync(dir))
  fs.rmdirSync(dir)
  expect(currentFolder(g.pid)).toBeNull()
  for (const id of [0, -1, NaN, 2 ** 31]) expect(currentFolder(id)).toBeNull()
})

test.skipIf(process.platform !== "linux")("processInfo reads a proc dir's stat, its comm holding a space and a paren", () => {
  const fields = `1 77 ${FIELDS_4_TO_21.split(" ").slice(2).join(" ")} 250 0 0`
  const stopped = { group: 77, name: "a b) c", started: 1700000002.5, stopped: true, zombie: false }
  expect(processInfo(4242, procDir(SYSTEM, 4242, `4242 (a b) c) T ${fields}`))).toEqual(stopped)
  expect(processInfo(4242, procDir(SYSTEM, 4242, `4242 (z) Z ${fields}`))).toMatchObject({ zombie: true, stopped: false })
  expect(processInfo(4242, procDir(SYSTEM, 4242, `4242 (a) S 1 x ${FIELDS_4_TO_21} 250`))).toBeNull()
  expect(processInfo(4242, procDir(SYSTEM, 4242))).toBeNull()
  // The clock reads a process started in this tick as started now: the same number, not a rounding before it.
  const dir = procDir(SYSTEM, 4242, `4242 (a) S ${fields}`)
  fs.writeFileSync(path.join(dir, "uptime"), "2.50 9.00\n")
  expect(processClock(dir)).toBe(processInfo(4242, dir)!.started)
  fs.writeFileSync(path.join(dir, "uptime"), "2.5 9.00\n")
  expect(processClock(dir)).toBeNull()
})

test("programOf tells the program a process runs, and changes when an exec runs another", async () => {
  const gate = path.join(tempDir(), "gate")
  const g = startGroup(`echo started; while [ ! -e '${gate}' ]; do /bin/sleep 0.05; done; exec /bin/sleep 61`)
  await g.line()
  const before = programOf(g.pid)
  expect(before).not.toBeNull()
  expect(programOf(g.pid)).toBe(before)
  fs.writeFileSync(gate, "")
  await waitFor(() => processInfo(g.pid)?.name === "sleep", { timeout: 5000, what: "the exec" })
  expect(programOf(g.pid)).not.toBeNull()
  expect(programOf(g.pid)).not.toBe(before)
  expect(programOf(NO_GROUP)).toBeNull()
})

test("groupMembers lists a group's live processes, and none of another group's", async () => {
  const g = startGroup("/bin/sleep 61 & echo $!; wait; exec /bin/sleep 61")
  const sleeper = Number(await g.line())
  g.track(sleeper, startTime(sleeper))
  expect(groupMembers(g.pid)?.sort()).toEqual([g.pid, sleeper].sort())
  const other = startGroup("exec /bin/sleep 61")
  expect(groupMembers(other.pid)).toEqual([other.pid])
  process.kill(sleeper, "SIGKILL")
  await waitFor(() => groupMembers(g.pid)?.length === 1, { timeout: 5000, what: "the sleeper to go" })
  expect(groupMembers(g.pid)).toEqual([g.pid])
  expect(groupMembers(NO_GROUP)).toEqual([])
  expect(groupMembers(1.5)).toBeNull()
})

test("processClock tells a process started before it from one started after", async () => {
  const before = startGroup("exec /bin/sleep 61")
  // Linux counts starts in 10 ms ticks.
  await Bun.sleep(30)
  const now = processClock()
  expect(now).not.toBeNull()
  expect(Math.abs(now! - Date.now() / 1000)).toBeLessThan(5)
  await Bun.sleep(30)
  const after = startGroup("exec /bin/sleep 61")
  expect(processInfo(before.pid)!.started).toBeLessThan(now!)
  expect(processInfo(after.pid)!.started).toBeGreaterThanOrEqual(now!)
})

test("inOfficeGroup tells the office's own group from another", () => {
  const own = Number(
    execFileSync(ps(), ["-o", "pgid=", "-p", String(process.pid)], { env: {}, timeout: 5000 }).toString().trim(),
  )
  expect(inOfficeGroup(own)).toBe(true)
  expect(inOfficeGroup(startGroup("exec /bin/sleep 61").pid)).toBe(false)
})

test("killGroup kills the leader and its grandchild", async () => {
  // The leader execs a sleep rather than waiting, so it can't wake when the grandchild is killed and exit 137 first.
  const g = startGroup("/bin/sleep 61 & echo $!; exec /bin/sleep 61")
  const grand = Number(await g.line())
  const grandStarted = startTime(grand)
  expect(grandStarted).not.toBeNull()
  g.track(grand, grandStarted)
  expect(killGroup(g.pid)).toBe(true)
  expect((await g.exited).signal).toBe("SIGKILL")
  await waitFor(() => isGone(grand, grandStarted), { timeout: 10_000, what: "the grandchild gone" })
})

/** The pids `ps -A` lists in group `pgid`, zombies left out. Reads only. */
function psGroup(pgid: number): number[] {
  const out = execFileSync(ps(), ["-A", "-o", "pid=,pgid=,stat="], {
    env: {},
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    timeout: 15_000,
  })
  const pids: number[] = []
  for (const line of out.split("\n")) {
    const [pid, group, stat] = line.trim().split(/\s+/)
    if (Number(group) === pgid && stat !== undefined && !stat.startsWith("Z")) pids.push(Number(pid))
  }
  return pids
}

/** SIGKILLs each member of group `pgid` that `ps` lists both before and after its start time is read and that
 *  still has that start time, until `ps` lists none (at most 20 rounds). Never signals the group itself. */
async function killMembers(pgid: number): Promise<void> {
  for (let round = 0; round < 20; round++) {
    const seen = psGroup(pgid).map((pid) => ({ pid, started: startTime(pid) }))
    if (seen.length === 0) return
    const still = new Set(psGroup(pgid))
    for (const { pid, started } of seen) {
      if (started === null || !still.has(pid) || !sameProcess(pid, started)) continue
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** The members `ps` lists for each of 20 groups forking in a loop when `killGroup(pgid, options)` lands, 2 s after
 *  it; empty when every kill left no survivor. */
async function forkingSurvivors(options: { stopFirst?: boolean }): Promise<number[][]> {
  // The kill lands while the leader is forking: on macOS a child forked during the kill joins the group after
  // the kernel picked whom to signal. The loop stops at 300 children, so a failed kill can't fill the process
  // table; ps is the oracle, not the code under test.
  const left: number[][] = []
  for (let i = 0; i < 20; i++) {
    const g = startGroup("i=0; while [ $i -lt 300 ]; do /bin/sleep 61 & echo $!; i=$((i+1)); done")
    // startGroup's own cleanup skips a group whose leader is gone, which is what a survivor looks like.
    onTestFinished(() => killMembers(g.pid))
    try {
      for (let n = 0; n < 3; n++) await g.line()
      killGroup(g.pid, options)
      const deadline = performance.now() + 2000
      let members = psGroup(g.pid)
      while (members.length > 0 && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        members = psGroup(g.pid)
      }
      if (members.length > 0) left.push(members)
    } finally {
      await killMembers(g.pid)
    }
  }
  return left
}

test("killGroup leaves no survivor of a group forking in a loop", async () => {
  expect(await forkingSurvivors({})).toEqual([])
}, 240_000)

test("killGroup with stopFirst leaves no survivor of a group forking in a loop", async () => {
  expect(await forkingSurvivors({ stopFirst: true })).toEqual([])
}, 240_000)

/** Makes process.platform read `platform` until the test finishes. */
function fakePlatform(platform: string): void {
  const real = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...real, value: platform })
  onTestFinished(() => Object.defineProperty(process, "platform", real))
}

test.skipIf(process.platform !== "darwin")("killGroup with stopFirst stops the group before killing it on macOS", () => {
  const kill = spyOn(process, "kill").mockImplementation(() => true)
  onTestFinished(() => kill.mockRestore())
  expect(killGroup(NO_GROUP, { stopFirst: true })).toBe(true)
  expect(kill.mock.calls).toEqual([
    [-NO_GROUP, "SIGSTOP"],
    [-NO_GROUP, "SIGKILL"],
  ])
})

test.skipIf(process.platform !== "darwin")("killGroup sends nothing after a stop that fails", () => {
  const kill = mockKill(esrch())
  expect(killGroup(NO_GROUP, { stopFirst: true })).toBe(false)
  expect(kill.mock.calls).toEqual([[-NO_GROUP, "SIGSTOP"]])
})

test("killGroup with stopFirst only kills on Linux", () => {
  fakePlatform("linux")
  const kill = spyOn(process, "kill").mockImplementation(() => true)
  onTestFinished(() => kill.mockRestore())
  expect(killGroup(NO_GROUP, { stopFirst: true })).toBe(true)
  expect(kill.mock.calls).toEqual([[-NO_GROUP, "SIGKILL"]])
})

test("a stopped leader is not reported as exited until it is killed", async () => {
  // run() stops a call's group and only then awaits the leader's exit, so a stop must not read as one.
  const g = startGroup("exec /bin/sleep 30")
  await waitFor(() => args(g.pid, ps()) === "/bin/sleep 30", { timeout: 10_000, what: "the exec" })
  let exited = false
  void g.exited.then(() => (exited = true))
  process.kill(-g.pid, "SIGSTOP")
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(exited).toBe(false)
  expect(killGroup(g.pid, { stopFirst: true })).toBe(true)
  expect((await g.exited).signal).toBe("SIGKILL")
})

test("killGroup sends one signal to a group whose only member is the leaders zombie", async () => {
  // The office reaps its children on its event loop, which can't run while this test spins synchronously, so the
  // leader stays an unreaped zombie in its group. macOS refuses to signal a group of only zombies (EPERM), which
  // ends the sweep at once; Linux sends once anyway. The zombie filter in killGroup is pinned by the darwin test
  // "liveGroupMembers leaves out a zombie member" in platform.test.ts.
  const g = startGroup("exec /bin/sleep 61")
  await waitFor(() => args(g.pid, ps()) === "/bin/sleep 61", { timeout: 10_000, what: "the exec" })
  process.kill(g.pid, "SIGKILL")
  const deadline = Date.now() + 10_000
  for (let stat = psStat(g.pid); !stat.startsWith("Z") && stat !== ""; stat = psStat(g.pid)) {
    if (Date.now() > deadline) throw new Error(`the leader is not a zombie: ${stat}`)
  }
  const kill = spyOn(process, "kill")
  onTestFinished(() => kill.mockRestore())
  killGroup(g.pid)
  expect(kill).toHaveBeenCalledTimes(1)
  expect(kill).toHaveBeenCalledWith(-g.pid, "SIGKILL")
  expect((await g.exited).signal).toBe("SIGKILL")
})

test("killGroup signals once a group with no live member", () => {
  const kill = spyOn(process, "kill").mockImplementation(() => true)
  onTestFinished(() => kill.mockRestore())
  expect(killGroup(NO_GROUP)).toBe(true)
  expect(kill).toHaveBeenCalledTimes(1)
  expect(kill).toHaveBeenCalledWith(-NO_GROUP, "SIGKILL")
})

test("killGroup returns false when the group is gone", () => {
  const kill = mockKill(esrch())
  expect(killGroup(NO_GROUP)).toBe(false)
  expect(kill).toHaveBeenCalledTimes(1)
  expect(kill).toHaveBeenCalledWith(-NO_GROUP, "SIGKILL")
})

test("killGroup returns false instead of throwing on any other error", () => {
  mockKill(new TypeError("x"))
  expect(killGroup(NO_GROUP)).toBe(false)
})

test("killGroup refuses ids that are not another process group without signalling", () => {
  const kill = mockKill(esrch())
  // The precheck: a failed expect throws, so the ids below are reached only once killGroup's calls are known
  // to go through the spy.
  expect(killGroup(NO_GROUP)).toBe(false)
  expect(kill).toHaveBeenCalledTimes(1)
  expect(kill).toHaveBeenCalledWith(-NO_GROUP, "SIGKILL")
  kill.mockClear()
  for (const id of [0, 1, -1, -NO_GROUP, 1.5, NaN, 2 ** 31, process.pid]) expect(killGroup(id)).toBe(false)
  expect(kill).not.toHaveBeenCalled()
})

test("args shows the command line of a process", async () => {
  // sh may not have exec'd yet, so each check waits for the expected line; on a timeout the expect shows what
  // ps printed instead.
  async function expectArgs(pid: number, expected: string) {
    try {
      await waitFor(() => args(pid, ps()) === expected, { timeout: 5000, what: "ps args" })
    } catch {}
    expect(args(pid, ps())).toBe(expected)
  }
  const g = startGroup("exec /bin/sleep 61")
  await expectArgs(g.pid, "/bin/sleep 61")
  // sh stays the leader, so ps joins its argv ["/bin/sh", "-c", script] with spaces. The sleep's pid is read
  // first, so the cleanup's group kill can't race sh's fork and leave a sleep behind.
  const script = '/bin/sleep 61 & echo $!; wait; : --home "/tmp/a b/ü"'
  const h = startGroup(script)
  const sleep = Number(await h.line())
  h.track(sleep, startTime(sleep))
  await expectArgs(h.pid, `/bin/sh -c ${script}`)
})

test("args of an exited process is null", async () => {
  const g = startGroup("exit 0")
  await g.exited
  expect(args(g.pid, ps())).toBeNull()
})

test("args refuses a ps that is not an absolute path", () => {
  // Only "ps" exercises the guard (a PATH lookup would find a real ps); "./ps" is a second spelling.
  expect(args(process.pid, "ps")).toBeNull()
  expect(args(process.pid, "./ps")).toBeNull()
})

test("stopProcess ends a process with SIGTERM", async () => {
  const g = startGroup("exec /bin/sleep 61")
  expect(g.started).not.toBeNull()
  expect(await stopProcess(g.pid, g.started!)).toBe("terminated")
  expect((await g.exited).signal).toBe("SIGTERM")
})

test("stopProcess kills a process that ignores SIGTERM after the timeout", async () => {
  // An ignored signal stays ignored across exec, so one process ignores SIGTERM and no child is left behind.
  const g = startGroup("trap '' TERM; echo ready; exec /bin/sleep 61")
  await g.line()
  expect(g.started).not.toBeNull()
  expect(await stopProcess(g.pid, g.started!, { timeout: 300, killWait: 5000 })).toBe("killed")
  expect((await g.exited).signal).toBe("SIGKILL")
})

test("stopProcess leaves a process with another start time alone", async () => {
  const g = startGroup("exec /bin/sleep 61")
  expect(g.started).not.toBeNull()
  expect(await stopProcess(g.pid, g.started! - 100)).toBe(false)
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(g.child.exitCode).toBeNull()
  expect(g.child.signalCode).toBeNull()
})

test("stopProcess refuses ids that are not another process without signalling", async () => {
  const kill = mockKill(esrch())
  // The precheck: process.kill goes through the spy, so the ids below can't slip past it unseen.
  expect(killGroup(NO_GROUP)).toBe(false)
  expect(kill).toHaveBeenCalledTimes(1)
  expect(kill).toHaveBeenCalledWith(-NO_GROUP, "SIGKILL")
  kill.mockClear()
  for (const id of [0, 1, -1, 1.5]) expect(await stopProcess(id, 0, { timeout: 50, killWait: 50 })).toBe(false)
  // The office's own start time matches, so only the self-pid guard refuses it.
  const self = startTime(process.pid)
  expect(self).not.toBeNull()
  expect(await stopProcess(process.pid, self!, { timeout: 50, killWait: 50 })).toBe(false)
  expect(kill).not.toHaveBeenCalled()
})

test("a daemon line ends with daemon --home <home>, optionally --reexeced", () => {
  expect(isDaemonLine("/b/bun /x/main.ts daemon --home /h", "/h")).toBe(true)
  expect(isDaemonLine("/b/bun /x/main.ts daemon --home /h --reexeced", "/h")).toBe(true)
  expect(isDaemonLine("/b/bun /x/main.ts daemon --home /z/h", "/h")).toBe(false)
  expect(isDaemonLine("/b/bun /x/main.ts daemon --home /h/x", "/h")).toBe(false)
  expect(isDaemonLine("/b/bun /x/main.ts daemon --home /h --other", "/h")).toBe(false)
  expect(isDaemonLine(null, "/h")).toBe(false)
})
