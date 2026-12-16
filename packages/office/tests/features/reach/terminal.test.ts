/** Learning's terminal: the agent's shells in an SSH-only sandbox of their own, with the user's ssh config and
 *  ControlMaster no, their records in hq/sessions, and a question before running with no sandbox. The fake ssh lives
 *  in the shells' temp folder, which the sandbox lets it write, and runs on this Bun from the office's source, both
 *  bound read-only, as the SSH-only profile's own tests run it. */
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { isPending } from "@ngocbh/yian/tools"
import { makeDirs, ReachPaths } from "../../../src/features/reach/paths.ts"
import { NO_SANDBOX_QUESTION, noSandbox, RUN_UNSANDBOXED, STOP } from "../../../src/features/reach/risks.ts"
import { agentPolicy } from "../../../src/features/reach/sandbox.ts"
import { writeSshFiles } from "../../../src/features/reach/ssh.ts"
import {
  type Consent, type ConsentAsk, learningTerminal, type LearningTerminalOptions,
} from "../../../src/features/reach/terminal.ts"
import type { Permissions } from "../../../src/runtime/permissions/policy.ts"
import { type run, SandboxUnavailable } from "../../../src/runtime/sandbox/run.ts"
import { SEALED_DIR } from "../../../src/runtime/sandbox/sealed.ts"
import { type FakeSshBehavior, fakeControlName, installFakeSsh } from "../../../src/testing/fake_ssh.ts"
import { readRecord } from "../../../src/tools/terminal/record.ts"
import { waitFor } from "../../helpers.ts"
import { sandboxAvailable } from "../../runtime/sandbox/helpers.ts"
import { json, permissions, rule, type TestGate } from "../../tools/terminal/helpers.ts"

setDefaultTimeout(60_000)

const SRC = fileURLToPath(new URL("../../../src/", import.meta.url))
const SESSION = "01JDLEARNSESSION0000000000"
const PLAN9 = 'no sandbox for platform "plan9"'
const RUNS = async () => ({ verdict: "run" as const, reason: "fine" })

/** The user's own ssh config, as the fake reads it where the agent's config includes `~/.ssh/config`: their
 *  connections shared in `~/.ssh/tmp`. */
const userConfig = (ssh: string) => ["Host *", "  ControlMaster auto", `  ControlPath ${ssh}/tmp/%C`, "  User alice"]

/** Learning's terminal over a short temp root: the user's home (`~/.ssh` with their config and `tmp/`, OpenCorp's
 *  home with hq's key, sign-in and the visit's ssh files, or at `<root>/<office>`), and the shells' temp folder
 *  holding the fake ssh, which the visit's wrapper runs. `noSandbox` stands in a policy that can't be built for want
 *  of a sandbox, and `policy` any other; `consent` answers the owner's question (Stop when it says nothing). The
 *  test's end closes the terminal, ends the fake's masters and removes the root. */
async function learning(o: {
  perms: Permissions
  behavior?: FakeSshBehavior
  noSandbox?: boolean
  policy?: LearningTerminalOptions["policy"]
  office?: string
  consent?: (ask: ConsentAsk) => Promise<string>
}) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/oc-"))
  const home = path.join(root, "home")
  const ssh = path.join(home, ".ssh")
  for (const dir of [home, ssh, path.join(ssh, "tmp")]) fs.mkdirSync(dir, { mode: 0o700 })
  fs.writeFileSync(path.join(ssh, "config"), `${userConfig(ssh).join("\n")}\n`, { mode: 0o600 })
  fs.writeFileSync(path.join(home, "secret.txt"), "decoy-secret\n")
  const paths = new ReachPaths(o.office === undefined ? path.join(home, ".opencorp") : path.join(root, o.office), "misha", "0a1b2c")
  makeDirs(paths)
  fs.mkdirSync(paths.connections, { mode: 0o700 })
  fs.writeFileSync(path.join(paths.connections, "auth.json"), '{"key":"decoy-store"}\n', { mode: 0o600 })
  fs.writeFileSync(paths.provider, '{"key":"decoy-provider"}\n', { mode: 0o600 })
  fs.writeFileSync(paths.auth, '{"token":"decoy-auth"}\n', { mode: 0o600 })
  const tmpdir = path.join(root, "tmp")
  fs.mkdirSync(tmpdir, { mode: 0o700 })
  const behaviour = { ...o.behavior, userConfig: userConfig(ssh) }
  const fake = installFakeSsh(path.join(tmpdir, "fake"), behaviour)
  await writeSshFiles(paths, fake.ssh, [path.join(ssh, "config"), "/etc/ssh/ssh_config"])
  const live = new Map<string, Uint8Array[]>()
  const asked: ConsentAsk[] = []
  const consent: Consent = async (ask) => {
    asked.push(ask)
    return (await o.consent?.(ask)) ?? ask.default
  }
  const terminal = await learningTerminal({
    paths,
    session: SESSION,
    home,
    ssh: fake.ssh,
    env: { HOME: "/elsewhere", PATH: "/elsewhere/bin" },
    permissions: o.perms,
    consent,
    onShell: (id) => {
      live.set(id, [])
      return { changed: () => {}, output: (chunk) => live.get(id)!.push(chunk) }
    },
    readOnly: [SRC, fs.realpathSync(process.execPath)],
    tmpdir,
    ...(o.policy ? { policy: o.policy } : {}),
    ...(o.noSandbox
      ? {
          policy: async () => {
            throw new SandboxUnavailable(PLAN9)
          },
        }
      : {}),
  })
  onTestFinished(async () => {
    await terminal.close()
    for (const pid of fake.masters()) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  const tools = terminal.tools()
  const gate = (o.perms as Partial<{ gate: TestGate }>).gate
  let calls = 0
  return {
    root,
    home,
    ssh,
    paths,
    tmpdir,
    fake,
    terminal,
    asked,
    /** Sets the fake's behavior, keeping the user's config. */
    behave: (b: FakeSshBehavior) => fake.set({ ...b, userConfig: userConfig(ssh) }),
    /** Calls tool `name` with `args` as yian would, through the permissions' gate, when they have one, first. */
    call: async (name: keyof typeof tools, args: Record<string, unknown>) => {
      const callId = `r/n/${++calls}/0`
      const out = gate === undefined ? null : await gate.decide(terminal, name, args, callId)
      return out !== null ? out : tools[name].call(args, { callId })
    },
    /** The owner's Yes to held call `callId`: yian releases it, and the call is made again under its id. */
    approve: (callId: string, o: { signal?: AbortSignal } = {}) => {
      if (gate === undefined) throw new Error("these permissions have no gate")
      const call = gate.approve(callId)
      return tools[call.name as keyof typeof tools].call(call.args, { callId, ...(o.signal ? { signal: o.signal } : {}) })
    },
    /** The id of the `n`th shell made. */
    id: (n = 0) => terminal.shells()[n]!.id,
    /** The owner's live view of shell `id`, decoded. */
    live: (id: string) => new TextDecoder().decode(Buffer.concat(live.get(id) ?? [])),
    /** Shell `id`'s record folder. */
    recordDir: (id: string) => path.join(paths.sessions, SESSION, "terminal", id),
  }
}

/** The office's connections and secrets under OpenCorp's home, as learning's terminal marks them. */
const officeSecrets = (paths: ReachPaths) =>
  ["connections", "secrets"].map((name) => `${path.join(paths.home, "office", name)}/**`)

/** Waits until the first shell's command has ended. */
const idle = (t: Awaited<ReturnType<typeof learning>>) =>
  waitFor(() => t.terminal.shells()[0]?.state.status === "idle", { timeout: 20_000, what: "the command to end" })

/** Every regular file under `dir`, links not followed. */
function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
}

/** `dir`'s entries, recursively, as paths relative to it. */
const listing = (dir: string) => (fs.readdirSync(dir, { recursive: true }) as string[]).sort()

describe.skipIf(!sandboxAvailable())("in the SSH-only sandbox", () => {
  test("learning's shells run in the SSH-only profile, and the gate reads it as ssh", async () => {
    const t = await learning({ perms: permissions({ check: RUNS }).perms })
    expect(t.terminal.profile).toBe("ssh")
    const credentials = [`${t.paths.connections}/**`, t.paths.provider, t.paths.auth, ...officeSecrets(t.paths)]
    expect(t.terminal.where()).toEqual({ profile: "ssh", cwd: t.tmpdir, writable: [], homes: [t.home], credentials })
    const command = 'echo "$HOME $TMPDIR $OPENCORP_SSH_CONFIG"; command -v ssh; pwd'
    const reply = json(await t.call("run", { command, why: "look around" }))
    expect(reply).toMatchObject({ shell: "shell 1", status: "idle", exit: 0 })
    // The owner's home as ssh sees it, the shells' own temp folder, the visit's wrapper first on PATH with the
    // agent's config, and nothing of the visit's env.
    expect(reply.output).toBe(`$ ${command}\n${t.home} ${t.tmpdir} ${t.paths.agentConfig}\n${t.paths.wrapper}\n${t.tmpdir}\n`)
    const record = readRecord(t.recordDir(t.id()))!
    expect([record.profile, record.driver]).toEqual(["ssh", "opencorp"])
  })

  test("the agent's ssh reads the user's own config", async () => {
    const t = await learning({ perms: permissions({ check: RUNS }).perms })
    // What ssh would use for h: the agent's ControlMaster no first, then the user's own settings.
    const printed = json(await t.call("run", { command: "ssh -G h", why: "check the config" }))
    expect(printed.output).toBe(
      `$ ssh -G h\ncontrolmaster no\ncontrolpath ${t.ssh}/tmp/${fakeControlName("h")}\nuser alice\n`,
    )
    // The file itself, read-only.
    const config = json(await t.call("run", { command: "cat ~/.ssh/config; echo x >> ~/.ssh/config", why: "x" }))
    expect(config.output).toStartWith(`$ cat ~/.ssh/config; echo x >> ~/.ssh/config\n${userConfig(t.ssh).join("\n")}\n`)
    expect(config.exit).not.toBe(0)
    expect(fs.readFileSync(path.join(t.ssh, "config"), "utf8")).toBe(`${userConfig(t.ssh).join("\n")}\n`)
  })

  test("ssh behind command, env or exec runs the wrapper; builtin runs none; one that skips the PATH lookup asks", async () => {
    const { perms, held } = permissions({ check: RUNS })
    const t = await learning({ perms })
    // The wrapper passes the agent's config, whose ControlMaster no comes first.
    await t.call("run", { command: "true", why: "start a shell" })
    const config = `controlmaster no\ncontrolpath ${t.ssh}/tmp/${fakeControlName("h")}\nuser alice\n`
    for (const command of ["command ssh -G h", "env ssh -G h", "(exec ssh -G h)"]) {
      const printed = json(await t.call("run", { command, why: "check the config", shell: "shell 1" }))
      expect([command, printed.output]).toEqual([command, `$ ${command}\n${config}`])
    }
    const builtin = json(await t.call("run", { command: "builtin ssh -G h", why: "x", shell: "shell 1" }))
    expect(builtin.exit).not.toBe(0)
    expect(builtin.output).not.toContain("controlmaster")
    // The forms that would run an ssh other than the wrapper are held for the owner, before anything runs.
    for (const command of ["command -p ssh -G h", "env -i ssh -G h", "PATH=/usr/bin ssh -G h", "/usr/bin/ssh -G h"]) {
      expect([command, isPending(await t.call("run", { command, why: "x", shell: "shell 1" }))]).toEqual([command, true])
    }
    const skips = "it runs ssh without the shell's PATH lookup, so around any ssh wrapper on it"
    expect(held.map((h) => h.card.reason)).toEqual(Array(4).fill(skips))
  })

  test("a line that changes PATH is held for the owner, so the shell's next line still runs ssh through the wrapper", async () => {
    const { perms, held } = permissions({ check: RUNS })
    const t = await learning({ perms })
    await t.call("run", { command: "true", why: "start a shell" })
    for (const command of ["PATH=/usr/bin", "export PATH=/usr/bin", "unset PATH", "hash -p /usr/bin/ssh ssh"]) {
      expect([command, isPending(await t.call("run", { command, why: "x", shell: "shell 1" }))]).toEqual([command, true])
    }
    const changes = "it changes the shell's PATH, which OpenCorp's ssh wrapper comes first on"
    expect(held.map((h) => h.card.reason)).toEqual(Array(4).fill(changes))
    const printed = json(await t.call("run", { command: "ssh -G h", why: "check the config", shell: "shell 1" }))
    expect(printed.output).toStartWith("$ ssh -G h\ncontrolmaster no\n")
  })

  test.skipIf(process.platform !== "linux" || !fs.existsSync("/usr/bin/python3"))(
    "on Linux the wrapper is in place of the system's ssh: a program that execs it, or an approved PATH change, reaches it",
    async () => {
      const { perms, held } = permissions({ check: RUNS })
      const t = await learning({ perms })
      const config = `controlmaster no\ncontrolpath ${t.ssh}/tmp/${fakeControlName("h")}\nuser alice\n`
      await t.call("run", { command: "true", why: "start a shell" })
      for (const ssh of ["/usr/bin/ssh", "/bin/ssh"]) {
        const command = `python3 -c 'import os; os.execv("${ssh}", ["ssh", "-G", "h"])'`
        const printed = json(await t.call("run", { command, why: "check the config", shell: "shell 1" }))
        expect([ssh, printed.output]).toEqual([ssh, `$ ${command}\n${config}`])
      }
      // The owner lets a PATH change run: the system's ssh it then finds is the wrapper still.
      expect(isPending(await t.call("run", { command: "PATH=/usr/bin:/bin", why: "x", shell: "shell 1" }))).toBe(true)
      await t.approve(held[0]!.callId)
      const printed = json(await t.call("run", { command: "command -v ssh; ssh -G h", why: "x", shell: "shell 1" }))
      expect(printed.output).toBe(`$ command -v ssh; ssh -G h\n/usr/bin/ssh\n${config}`)
    },
  )

  test.skipIf(process.platform !== "linux")(
    "on Linux the wrapper's ControlMaster no wins over the caller's, for ssh and for scp, which runs the system's ssh",
    async () => {
      const { perms, held } = permissions({ check: RUNS })
      const t = await learning({ perms })
      await t.call("run", { command: "true", why: "start a shell" })
      const command = "ssh -o ControlMaster=auto -G h"
      expect(isPending(await t.call("run", { command, why: "x", shell: "shell 1" }))).toBe(true)
      const signal = new AbortController().signal
      const approved = json(await t.approve(held[0]!.callId, { signal }))
      expect(approved.output).toStartWith(`$ ${command}\ncontrolmaster no\n`)
      await t.call("run", { command: "scp h:/etc/hostname copied; true", why: "copy a file", shell: "shell 1" })
      const call = t.fake.calls().find((argv) => argv.includes("h"))!
      expect(call.slice(0, 4)).toEqual(["-F", t.paths.agentConfig, "-o", "ControlMaster=no"])
    },
  )

  test("with a connection of the user's open, the agent's ssh rides it with no password", async () => {
    const t = await learning({ perms: permissions({ check: RUNS }).perms })
    // The user's own master, as their terminal leaves one, at their ControlPath.
    const socket = path.join(t.ssh, "tmp", fakeControlName("h"))
    const master = spawn(t.fake.ssh, ["-M", "-S", socket, "h"], { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "ignore", "ignore"] })
    onTestFinished(() => void master.kill("SIGKILL"))
    await waitFor(() => fs.existsSync(socket), { timeout: 15_000, what: "the user's master" })
    // From here a login would ask for a password.
    t.behave({ login: "tty" })
    const rode = json(await t.call("run", { command: "ssh h echo rode", why: "use it", wait: 20 }))
    expect(rode).toMatchObject({ status: "idle", exit: 0, waiting: null })
    expect(rode.output).toBe("$ ssh h echo rode\nrode\n")
    expect(t.fake.logins()).toEqual(["h"])
    expect(t.fake.tty()).toEqual([])
    // It left the user's connection up, and kept none of its own.
    expect(fs.readdirSync(path.join(t.ssh, "tmp"))).toEqual([fakeControlName("h")])
    expect(t.fake.masters()).toEqual([master.pid!])
  })

  test("with none open, it connects directly, asks for the password, and leaves nothing in ~/.ssh", async () => {
    const t = await learning({ perms: permissions({ check: RUNS }).perms, behavior: { login: "tty" } })
    const before = listing(t.ssh)
    const asked = json(await t.call("run", { command: "ssh h echo direct", why: "log in", wait: 20 }))
    expect(asked).toMatchObject({ status: "waiting", waiting: "secret" })
    expect(asked.output).toEndWith("fake password for h: ")
    t.terminal.shell(t.id())!.ownerKeys("pw-typed\r")
    await idle(t)
    const done = json(await t.call("read", { shell: "shell 1", wait: 0 }))
    expect(done).toMatchObject({ status: "idle", exit: 0 })
    expect(done.output).toEndWith("direct\n")
    expect(t.fake.tty()).toEqual(["pw-typed"])
    expect(t.fake.logins()).toEqual(["h"])
    // ControlMaster no: no master kept, and ~/.ssh as it was.
    expect(t.fake.masters()).toEqual([])
    expect(listing(t.ssh)).toEqual(before)
  })

  test("at ssh's password prompt the agent's type is refused, and the owner's keys reach ssh and appear in no record, view or log", async () => {
    const { perms } = permissions({ rules: [rule("allow", "input", "*")], check: RUNS })
    const t = await learning({ perms, behavior: { login: "tty" } })
    expect(json(await t.call("run", { command: "ssh h echo in", why: "log in", wait: 20 }))).toMatchObject({ waiting: "secret" })
    const typed = json(await t.call("type", { shell: "shell 1", text: "agent-pw", why: "log in" }))
    expect(typed.refused).toBe(
      "the program is asking for a password; only the owner types it. Call read to see what happens next.",
    )
    const id = t.id()
    t.terminal.shell(id)!.ownerKeys("s3cret-pw\r")
    await idle(t)
    const view = json(await t.call("read", { shell: "shell 1", from: 0, wait: 0 }))
    expect(view.output).toContain("fake password for h: ")
    expect(view.output).toEndWith("in\n")
    expect(t.fake.tty()).toEqual(["s3cret-pw"])
    await t.terminal.close()
    // The fake ssh's own note of what it read is the one place the password may be.
    const tty = path.join(t.fake.state, "tty.txt")
    // The sealed programs' copies are execute-only: no one reads them, and they hold no secret.
    const sealed = path.join(t.paths.ssh, "sealed")
    const read = files(t.root).filter((f) => f !== tty && path.dirname(f) !== sealed)
    const kept = [view.output as string, t.live(id), ...read.map((f) => fs.readFileSync(f, "latin1"))]
    expect(files(t.recordDir(id)).map((f) => path.basename(f)).sort()).toEqual(["meta.json", "output.log"])
    for (const text of kept) {
      expect(text).not.toContain("s3cret")
      expect(text).not.toContain("agent-pw")
    }
  })

  test("a host-key question takes the agent's yes in auto, and holds on a card in ask", async () => {
    for (const mode of ["auto", "ask"] as const) {
      const { perms, held } = permissions({
        mode, rules: [rule("allow", "command", "ssh h echo in")], check: async () => ({ verdict: "ask", reason: "no" }),
      })
      const t = await learning({ perms, behavior: { login: "host_key" } })
      expect(json(await t.call("run", { command: "ssh h echo in", why: "log in", wait: 0 }))).toMatchObject({ status: "running" })
      await waitFor(() => t.live(t.id()).endsWith("(yes/no/[fingerprint])? "), { timeout: 20_000, what: "the question" })
      const typed = await t.call("type", { shell: "shell 1", text: "yes", why: "accept the key", wait: 20 })
      if (mode === "ask") {
        expect(isPending(typed)).toBe(true)
        expect(held.map((h) => [h.card.action, h.card.into])).toEqual([["yes", "ssh h echo in"]])
        expect(t.fake.tty()).toEqual([])
      } else {
        expect(json(typed)).toMatchObject({ status: "idle", exit: 0 })
        expect(held).toEqual([])
        expect(t.fake.tty()).toEqual(["yes"])
      }
    }
  })

  test("Duo's menu takes the agent's 1 in auto", async () => {
    const { perms, held } = permissions({ check: RUNS })
    const t = await learning({ perms, behavior: { login: "duo" } })
    expect(json(await t.call("run", { command: "ssh h echo in", why: "log in", wait: 0 }))).toMatchObject({ status: "running" })
    await waitFor(() => t.live(t.id()).endsWith("Passcode or option (1-3): "), { timeout: 20_000, what: "Duo's menu" })
    expect(json(await t.call("type", { shell: "shell 1", text: "1", why: "push", wait: 20 }))).toMatchObject({
      status: "idle",
      exit: 0,
    })
    expect(held).toEqual([])
    expect(t.fake.tty()).toEqual(["1"])
  })

  test("hq's connections, its older files, hq/cm-<id> and the rest of the home can't be read from learning's shell", async () => {
    const { perms, held } = permissions({ check: RUNS })
    const t = await learning({ perms })
    const { provider, auth, dir: hq, cm } = t.paths
    const store = path.join(t.paths.connections, "auth.json")
    const command = [
      `cat ${store} ${provider} ${auth} ~/secret.txt; echo "[cat $?]"`,
      'echo "-- home"; ls -1A ~',
      `echo "-- hq"; ls -1A ${hq}`,
      `ls -1A ${cm}; echo "[cm $?]"`,
    ].join("\n")
    // The reader asks before a command that names them: here the owner says Yes, and the sandbox still holds.
    expect(isPending(await t.call("run", { command, why: "look" }))).toBe(true)
    expect(held[0]!.card.reason).toBe(`it names a credential path: ${store}`)
    const reply = json(await t.approve(held[0]!.callId))
    const output = reply.output as string
    expect(output).not.toContain("decoy")
    expect(output).toContain("[cat 1]")
    expect(output).toMatch(/\[cm [12]\]/)
    if (process.platform === "linux") {
      // bubblewrap makes the mount points of what the profile binds, ~/.ssh and hq/<name>/ssh, and nothing else of the home.
      const after = (marker: string) => output.slice(output.indexOf(`${marker}\n`) + marker.length + 1).split("\n")
      expect(after("-- home").slice(0, 2)).toEqual([".opencorp", ".ssh"])
      expect(after("-- hq")[0]).toBe("ssh")
      expect(after("-- hq")[1]).toStartWith("ls: cannot access")
    }
  })

  test.skipIf(process.platform !== "linux")(
    "on Linux learning's shells are sealed: they run from their own copy, and what they start can't open their /proc",
    async () => {
      const t = await learning({ perms: permissions({ check: RUNS }).perms })
      const command =
        'echo "$BASH"; ls /proc/$$/fd >/dev/null 2>&1; echo "[fd $?]"; ls /proc/self/fd >/dev/null; echo "[own $?]"'
      const reply = json(await t.call("run", { command, why: "look" }))
      expect(reply.output).toBe(`$ ${command}\n${SEALED_DIR}/bash\n[fd 2]\n[own 0]\n`)
    },
  )

  test("the shells' records go to hq/sessions/<id>/terminal/, and the model's view is the screen as it is", async () => {
    const t = await learning({ perms: permissions({ check: RUNS }).perms })
    // A sign-in code, which learning's own output scrubbing hides: the terminal shows it as the screen does.
    const code = `pair#${"A".repeat(22)}`
    const reply = json(await t.call("run", { command: `printf '%s\\n' ${code}`, why: "x" }))
    expect(reply.output).toBe(`$ printf '%s\\n' ${code}\n${code}\n`)
    const id = t.id()
    const dir = t.recordDir(id)
    expect(fs.readdirSync(t.paths.sessions)).toEqual([SESSION])
    expect(fs.readdirSync(path.join(t.paths.sessions, SESSION, "terminal"))).toEqual([id])
    for (const folder of [t.paths.sessions, path.join(t.paths.sessions, SESSION), path.dirname(dir), dir])
      expect(fs.statSync(folder).mode & 0o777).toBe(0o700)
    expect(readRecord(dir)).toMatchObject({
      id, name: "shell 1", kind: "terminal", profile: "ssh", driver: "opencorp", state: "running",
      commands: [{ command: `printf '%s\\n' ${code}`, by: "opencorp", exit: 0 }],
    })
    await t.terminal.close()
    expect(readRecord(dir)!.state).toBe("ended")
    expect(fs.readFileSync(path.join(dir, "output.log"), "utf8")).toContain(`${code}\n`)
  })
})

test("with no sandbox the owner is asked first, Stop by default, and Stop starts no shell", async () => {
  // In ask mode, where any command the gate saw would wait on a card.
  const asking = permissions({ mode: "ask", check: RUNS })
  const t = await learning({ perms: asking.perms, noSandbox: true })
  expect(t.asked).toEqual([
    { lines: noSandbox(t.paths, PLAN9), question: NO_SANDBOX_QUESTION, choices: [RUN_UNSANDBOXED, STOP], default: STOP },
  ])
  expect(json(await t.call("run", { command: "echo hi", why: "x" }))).toEqual({
    refused: `the owner stopped learning's shells: OpenCorp can't sandbox them here (${PLAN9})`,
  })
  expect(json(await t.call("read", { shell: "shell 1" }))).toEqual(json(await t.call("run", { command: "ls", why: "x" })))
  expect([asking.held, asking.checked]).toEqual([[], []])
  expect(t.terminal.shells()).toEqual([])
  expect(fs.existsSync(t.paths.sessions)).toBe(false)
  // On Yes they run with no sandbox, and the gate still reads them as the SSH-only profile.
  const yes = await learning({ perms: permissions({ check: RUNS }).perms, noSandbox: true, consent: async () => RUN_UNSANDBOXED })
  expect(yes.terminal.profile).toBe("none")
  const credentials = [`${yes.paths.connections}/**`, yes.paths.provider, yes.paths.auth, ...officeSecrets(yes.paths)]
  expect(yes.terminal.where()).toEqual({ profile: "ssh", cwd: yes.tmpdir, writable: [], homes: [yes.home], credentials })
  const command = 'echo "$HOME $TMPDIR $OPENCORP_SSH_CONFIG"; command -v ssh; pwd'
  const reply = json(await yes.call("run", { command, why: "x" }))
  expect(reply.output).toBe(`$ ${command}\n${yes.home} ${yes.tmpdir} ${yes.paths.agentConfig}\n${yes.paths.wrapper}\n${yes.tmpdir}\n`)
  expect(readRecord(yes.recordDir(yes.id()))!.profile).toBe("none")
})

test("a shell whose temp folder has gone isn't started elsewhere", async () => {
  const t = await learning({ perms: permissions({ check: RUNS }).perms, noSandbox: true, consent: async () => RUN_UNSANDBOXED })
  fs.rmSync(t.tmpdir, { recursive: true, force: true })
  const reply = json(await t.call("run", { command: "pwd", why: "x" }))
  expect(reply).toMatchObject({ shell: "shell 1", status: "failed" })
  expect(reply.error).toBe(`the shell couldn't start: the shells' folder is not a directory: ${t.tmpdir}`)
})

/** `run`, whose sandbox is a stand-in command that refuses as bubblewrap does where it can't make a namespace. */
const brokenSandbox: typeof run = async () => {
  const ran = spawnSync("/bin/sh", ["-c", 'printf "bwrap: setting up uid map: Permission denied\\n" >&2; exit 1'])
  const empty = Buffer.alloc(0)
  return {
    exit: ran.status, stdout: ran.stdout, stderr: ran.stderr, stdoutTail: empty, stderrTail: empty,
    stdoutBytes: 0, stderrBytes: ran.stderr.length, timedOut: false, interrupted: false, truncated: false,
    duration: 0, refused: true,
  }
}

test("where the sandbox can't run a call, the owner is asked as where there is none", async () => {
  const asking = permissions({ mode: "ask", check: RUNS })
  const t = await learning({
    perms: asking.perms,
    policy: (paths, init) => agentPolicy(paths, { ...init, run: brokenSandbox }),
  })
  const why = "bwrap: setting up uid map: Permission denied"
  expect(t.asked).toEqual([
    { lines: noSandbox(t.paths, why), question: NO_SANDBOX_QUESTION, choices: [RUN_UNSANDBOXED, STOP], default: STOP },
  ])
  expect(json(await t.call("run", { command: "echo hi", why: "x" }))).toEqual({
    refused: `the owner stopped learning's shells: OpenCorp can't sandbox them here (${why})`,
  })
  expect([asking.held, t.terminal.shells()]).toEqual([[], []])
})

test("hq's connections, the office's connections and secrets, and what the session marks, are credentials to the gate, wherever OpenCorp's home is", async () => {
  const marked = "/srv/keys/deploy"
  const where = { profile: "workspace" as const, cwd: "/w", writable: ["/"], credentials: [marked] }
  const { perms, held } = permissions({ check: RUNS, where })
  // OpenCorp's home where no built-in pattern knows it, and no sandbox to keep its files out of reach.
  const t = await learning({ perms, office: "oc", noSandbox: true, consent: async () => RUN_UNSANDBOXED })
  const { provider, auth } = t.paths
  const hq = t.paths.connections
  const connections = path.join(t.paths.home, "office", "connections")
  const secrets = path.join(t.paths.home, "office", "secrets")
  expect(t.terminal.where()).toEqual({
    profile: "ssh",
    cwd: t.tmpdir,
    writable: [],
    homes: [t.home],
    credentials: [marked, `${hq}/**`, provider, auth, `${connections}/**`, `${secrets}/**`],
  })
  const files = [
    path.join(hq, "auth.json"),
    provider,
    auth,
    path.join(connections, "auth.json"),
    path.join(secrets, "github"),
    marked,
  ]
  for (const file of files) expect(isPending(await t.call("run", { command: `cat ${file}`, why: "x" }))).toBe(true)
  expect(held.map((h) => h.card.reason)).toEqual(files.map((f) => `it names a credential path: ${f}`))
  expect(t.terminal.shells()).toEqual([])
})

test("a session id that isn't one plain name is refused before anything is built or asked", async () => {
  let built = 0
  const asked: ConsentAsk[] = []
  const made = learningTerminal({
    paths: new ReachPaths("/nonexistent/oc", "misha", "0a1b2c"),
    session: "../elsewhere",
    home: "/nonexistent/home",
    ssh: "/usr/bin/ssh",
    env: {},
    permissions: permissions().perms,
    consent: async (ask) => (asked.push(ask), STOP),
    policy: async () => {
      built++
      throw new SandboxUnavailable(PLAN9)
    },
    tmpdir: "/nonexistent/tmp",
  })
  await expect(made).rejects.toThrow("a session's id")
  expect([built, asked]).toEqual([0, []])
})
