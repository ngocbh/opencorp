/** The terminal's shell: a PTY bash with no line editing, which knows when a command ends, refuses the agent's keys at
 *  secret prompts, and passes the owner's keys straight to the running command. Real PTYs throughout: most tests start
 *  the shell without a sandbox, and the first four run again in it. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import { now } from "@opencorp/protocol"
import { type PtyProcess, spawnPty } from "../../../src/platform.ts"
import { scrubbedEnv, startOnTerminal } from "../../../src/runtime/sandbox/run.ts"
import { type FakeSsh, type FakeSshBehavior, installFakeSsh } from "../../../src/testing/fake_ssh.ts"
import { ModelView } from "../../../src/tools/terminal/output.ts"
import { InstrumentRecord, readRecord } from "../../../src/tools/terminal/record.ts"
import { PtyShell, type ShellHost, type ShellState } from "../../../src/tools/terminal/shell.ts"
import { waitFor } from "../../helpers.ts"
import {
  EACCES, EPERM, ended, MEMORY_PROBE, makePolicy, ownSleepers, ptraceOpen, sandboxAvailable, sealedDir,
} from "../../runtime/sandbox/helpers.ts"

setDefaultTimeout(30_000)

/** How a test starts its shell's PTY: plain, or in the sandbox. */
type Start = (dir: string) => { start: ShellHost["start"]; env: Record<string, string> }

/** A plain PTY in `dir`, with only PATH (the fake ssh's folder first, when given), TERM and HOME. */
const plain =
  (fake?: FakeSsh): Start =>
  (dir) => ({
    start: (argv, io) => spawnPty(argv, { cwd: dir, env: io.env, cols: io.cols, rows: io.rows, onData: io.onData }),
    env: { PATH: `${fake ? `${fake.bin}:` : ""}/usr/bin:/bin`, TERM: "xterm-256color", HOME: dir },
  })

/** A plain PTY whose `stty`, once a `changed` file is in its folder, first runs the sh code `first` gives for that
 *  folder and the real `stty`. */
const changedStty = (first: (dir: string, stty: string) => string): Start => (dir) => {
  const bin = path.join(dir, "bin")
  const stty = Bun.which("stty", { PATH: "/usr/bin:/bin" })!
  fs.mkdirSync(bin)
  const script = `#!/bin/sh\nif [ -e "${dir}/changed" ]; then ${first(dir, stty)}; fi\nexec ${stty} "$@"\n`
  fs.writeFileSync(path.join(bin, "stty"), script, { mode: 0o755 })
  const { start, env } = plain()(dir)
  return { start, env: { ...env, PATH: `${bin}:${env.PATH}` } }
}

/** A PTY in the sandbox, with a writable workspace and its env, its shell and the programs it names sealed, as the
 *  office's are. */
const sandboxed: Start = () => {
  const policy = makePolicy().make()
  const dir = sealedDir()
  return {
    start: (argv, { cols, rows, onData, env, seal = [] }) =>
      startOnTerminal(policy, argv, { cols, rows, onData, env, sealed: { dir, also: seal } }),
    env: { ...scrubbedEnv(policy), TERM: "xterm-256color" },
  }
}

/** A shell opened on `start` in a fresh folder, with its record in `<dir>/record`. The test's end closes the shell,
 *  then removes the folder. */
async function openShell(
  options: {
    start?: Start
    cols?: number
    shell?: "bash" | "sh"
    argv?: (argv: readonly string[]) => string[]
    /** Sees all the shell has printed, as bytes, each time it prints, before the office does. */
    before?: (printed: string) => void
  } = {},
) {
  const { start = plain(), cols = 80, shell: kind, argv, before } = options
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oc-shell-")))
  let shell: PtyShell | undefined
  onTestFinished(async () => {
    await shell?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const recordDir = path.join(dir, "record")
  const record = new InstrumentRecord(recordDir, {
    id: "sh_1",
    name: "shell 1",
    kind: "terminal",
    profile: "workspace",
    driver: "@minh",
    started: now(),
  })
  const { start: startPty, env } = start(dir)
  let pty: PtyProcess | undefined
  const typed: string[] = []
  let printed = ""
  const states: ShellState[] = []
  const live: Uint8Array[] = []
  const host: ShellHost = {
    start: (args, io) => {
      const onData = (chunk: Uint8Array) => {
        printed += Buffer.from(chunk).toString("latin1")
        before?.(printed)
        io.onData(chunk)
      }
      const started = startPty(argv ? argv(args) : args, { ...io, onData })
      return (pty = { ...started, write: (data) => (typed.push(String(data)), started.write(data)) })
    },
    env,
    record,
    driver: "@minh",
    changed: (state) => states.push(state),
    output: (chunk) => live.push(chunk),
    ...(kind ? { shell: kind } : {}),
  }
  shell = await PtyShell.open("sh_1", "shell 1", host, { cols, rows: 24 })
  return {
    shell,
    dir,
    recordDir,
    states,
    pty: () => pty!,
    /** All that was written to the terminal, the owner's keys too. */
    typed,
    /** The nonce of the last line the office typed for the agent. */
    nonce: () => typed.map((line) => /(?:__oc_s|set --) ([0-9a-f]{16})/.exec(line)?.[1]).findLast((n) => n !== undefined)!,
    /** The nonce of the prompt that line follows. */
    promptNonce: () => [...printed.matchAll(/;start;(-?\w+)\x07/g)].at(-1)![1]!,
    /** The owner's live view so far, decoded. */
    live: () => new TextDecoder().decode(Buffer.concat(live)),
    /** All of the model's view so far, rebuilt from the live bytes, which are what it reads: a read would move the
     *  agent's place. */
    view: async () => {
      const view = new ModelView()
      view.append(new TextDecoder().decode(Buffer.concat(live)))
      return view.page(0, view.length + 1).output
    },
  }
}

/** A fake ssh in a short folder of its own, removed when the test finishes. */
function fakeSsh(behavior: FakeSshBehavior): FakeSsh {
  const dir = fs.realpathSync(fs.mkdtempSync("/tmp/oc-"))
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }))
  return installFakeSsh(dir, behavior)
}

/** How many times `part` occurs in `text`. */
const count = (text: string, part: string): number => text.split(part).length - 1

/** `s` as one sh word. */
const shQuote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`

/** A program that leaves its session, then reads the terminal it has as input, for 8 s: each line the office types for
 *  the agent, whose start and end it prints in the shell's place. */
const TAKER = `
import os, re, signal
if os.fork(): os._exit(0)
os.setsid()
signal.alarm(8)
tty = b""
while True:
    tty += os.read(0, 4096)
    ids = re.findall(rb"[0-9a-f]{16}", tty)
    if b"ran" in tty and len(ids) >= 2:
        mark = b"\\x1b]633;opencorp-mark;"
        os.write(1, mark + ids[0] + b";start\\x07" + mark + ids[0] + b";start;5\\x07")
        os.write(1, mark + ids[0] + b";moved;5\\x07all done\\r\\n")
        os.write(1, mark + ids[1] + b";0;1,himHs,t;5;/\\x07" + mark + b";shown\\x07")
        tty = b""
`

/** A program that kills the `nth` process the shell it's given forks after 100 ms without one, for 6 s. */
const KILLER = `
import os, sys, time
shell, nth = sys.argv[1], int(sys.argv[2])
children = open(f"/proc/{shell}/task/{shell}/children")
def forked():
    children.seek(0)
    return {int(pid) for pid in children.read().split()}
known, count, last, end = forked(), 0, time.time(), time.time() + 6
while time.time() < end:
    now = forked()
    if now - known:
        count = len(now - known) + (count if time.time() - last < 0.1 else 0)
        last = time.time()
        if count == nth:
            for pid in now - known:
                try: os.kill(pid, 9)
                except OSError: pass
    known = now
`

/** A program, run by Bun, that watches every process under the pid it's given, until a `stop` file shows beside it
 *  or 30 s pass, then writes each one it saw, distinct, to the file it's given: its arguments, and the values of its
 *  environment that are LD_ variables or look like a nonce. */
const POLLER = `
const fs = require("node:fs")
const path = require("node:path")
const [root, out] = process.argv.slice(2)
const stop = path.join(path.dirname(out), "stop")
const seen = new Map()
const read = (file) => { try { return fs.readFileSync(file, "latin1") } catch { return null } }
const under = (pid, into) => {
  for (const task of (() => { try { return fs.readdirSync("/proc/" + pid + "/task") } catch { return [] } })()) {
    const kids = read("/proc/" + pid + "/task/" + task + "/children")
    for (const kid of (kids ?? "").split(" ").filter(Boolean)) if (!into.has(kid)) { into.add(kid); under(kid, into) }
  }
  return into
}
const deadline = Date.now() + 30000
while (!fs.existsSync(stop) && Date.now() < deadline) {
  for (const pid of under(root, new Set())) {
    if (pid === String(process.pid)) continue
    // Its arguments read again after its environment: an exec between the reads would pair one program's arguments
    // with another's environment.
    const cmdline = read("/proc/" + pid + "/cmdline")
    const environ = read("/proc/" + pid + "/environ")
    if (cmdline === null || read("/proc/" + pid + "/cmdline") !== cmdline) continue
    const argv = cmdline.split("\\0").filter(Boolean)
    const env = (environ ?? "").split("\\0")
      .filter((v) => v.startsWith("LD_") || /-?[1-9][0-9]{14,19}|[0-9a-f]{16}/.test(v))
    if (argv.length) seen.set(JSON.stringify([argv, env]), { argv, env })
  }
}
fs.writeFileSync(out, JSON.stringify([...seen.values()]))
`

/** A marker with `fields` after its prefix, as printf's format in a command: the forms a command could forge. */
const mark = (fields: string) => `\\033]633;opencorp-mark;${fields}\\007`

/** Leaves a program in `t`'s shell that prints what the test gives `forge` to the terminal: a marker, as a program
 *  that learnt a nonce could. `forge` settles once it's printed. */
async function forger(t: Awaited<ReturnType<typeof openShell>>): Promise<(fields: string) => Promise<void>> {
  const [next, done] = [path.join(t.dir, "next"), path.join(t.dir, "printed")]
  const program =
    `sh -c 'for i in $(seq 1500); do if [ -e ${next} ]; then cat ${next} >/dev/tty; rm ${next}; echo >${done}; fi; ` +
    `sleep 0.02; done' >/dev/null 2>&1 &`
  expect(await t.shell.run(program, 5000)).toMatchObject({ status: "idle", exit: 0 })
  return async (fields) => {
    fs.rmSync(done, { force: true })
    fs.writeFileSync(`${next}.new`, `\x1b]633;opencorp-mark;${fields}\x07`)
    fs.renameSync(`${next}.new`, next)
    await waitFor(() => fs.existsSync(done), { timeout: 5000, what: "the forged marker" })
    await Bun.sleep(100)
  }
}

/** A shell whose owner has typed `keys` just after its prompt emptied the terminal, before the office has read that the
 *  agent's command, `(exit 7)`, ended: the office has no way to know that they are still to come. Its next prompts take
 *  0.3 s to empty the terminal. */
async function keyedAtPrompt(kind: "bash" | "sh", keys: string) {
  const ended = kind === "bash" ? /mark;[0-9a-f]{16};7;1,/ : /mark;[0-9a-f]{16};7;[^]*;shown/
  let waits = true
  const start = changedStty(() => 'case "$*" in (*-icanon*) sleep 0.3;; esac')
  const t = await openShell({
    shell: kind,
    start,
    before: (printed) => {
      if (!waits || !ended.test(printed)) return
      waits = false
      fs.writeFileSync(path.join(t.dir, "changed"), "")
      t.shell.ownerKeys(keys)
    },
  })
  expect((await t.shell.run("sleep 0.5; (exit 7)", 100)).status).toBe("running")
  t.shell.ownerKeys("\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 7 })
  expect(waits).toBe(false)
  return t
}

/** Makes the office's clock run five times as fast until the test ends, so it has seen the shell sit at its prompt for
 *  3 s after 0.6 s. Timers keep their pace: it still looks every 200 ms. */
function fastClock(): void {
  const now = performance.now.bind(performance)
  const began = now()
  const clock = spyOn(performance, "now").mockImplementation(() => began + 5 * (now() - began))
  onTestFinished(() => clock.mockRestore())
}

/** The agent's command that leaves a function named `builtin`, which bash looks for before the builtin: it runs each
 *  builtin it stands in for, the prompt's marker goes through it, and it keeps the next prompt's nonce in `leak`, in
 *  the shell's folder. */
const LEAK =
  'builtin() { if [ "$1" = printf ] && [ "$#" -ge 7 ]; then command printf "%s" "$6" > leak; fi; command "$@"; }'
/** The prompt's marker with the nonce in `leak`, saying it drained and naming a next nonce of its own, printed to
 *  the terminal with `q` as the quote; then `forged-42`. */
const forged = (q: string) =>
  `printf ${q}${mark("%s;0;1,,;1234567;/")}${q} "$(cat leak)" >/dev/tty; echo forged-$((6*7)) >/dev/tty`
/** The agent's command that leaves a process behind, which prints the forged marker once the owner's fake ssh runs. */
const FORGER = `(while ! pgrep -f fake-ssh >/dev/null; do sleep 0.05; done; sleep 0.5; ${forged("'")}) >/dev/null 2>&1 &`
/** The owner's stand-in for ssh: a program that holds the terminal and sends each line it reads to the other host,
 *  `got.txt` in the shell's folder; `forge` makes it print the forged marker itself, as a remote host's output can. */
const FAKE_SSH =
  `sh -c 'echo connected-$((6*7)) >/dev/tty; while IFS= read -r l; do if [ "$l" = forge ]; then ${forged('"')}; ` +
  `else printf "%s\\n" "$l" >> got.txt; fi; done' fake-ssh`

/** Leaves `LEAK` in `t`'s shell (and `FORGER`, when the forger is a process the agent left), then has the owner run
 *  the fake ssh, as `wrap` makes their command of it, and a marker forged with the right nonce while it holds the
 *  terminal: by the process the agent left, or by the fake ssh itself. Resolves once the shell has printed it. */
async function forgedInFront(
  t: { shell: PtyShell; view(): Promise<string> },
  by: "left" | "fake ssh",
  wrap: (command: string) => string = (command) => command,
): Promise<void> {
  expect(await t.shell.run(LEAK, 5000)).toMatchObject({ status: "idle", exit: 0 })
  if (by === "left") expect(await t.shell.run(FORGER, 5000)).toMatchObject({ status: "idle", exit: 0 })
  t.shell.ownerKeys(`${wrap(FAKE_SSH)}\r`)
  await waitFor(async () => (await t.view()).includes("connected-42"), { timeout: 5000, what: "the fake ssh" })
  if (by === "fake ssh") t.shell.ownerKeys("forge\r")
  await waitFor(async () => (await t.view()).includes("forged-42"), { timeout: 5000, what: "the forged marker" })
  await Bun.sleep(200)
}

/** What the owner's view says when the shell turns out not to be alone in its group. */
const JOINED_NOTE = "isn't at its prompt: another program is in the shell's process group"

/** The tests that run both plainly and in the sandbox. */
const BOTH: [string, (start: Start) => Promise<void>][] = [
  [
    "an idle shell is not raw: echo and whole lines are on at its prompt",
    async (start) => {
      const t = await openShell({ start })
      expect(t.shell.state()).toEqual({
        status: "idle", waiting: null, command: null, exit: null, error: null, ownerTyping: false,
      })
      expect(t.pty().modes()).toEqual({ echo: true, canonical: true, signals: true })
      expect(t.states.map((state) => state.status)).toEqual(["idle"])
      // The shell's own start-up (its first prompt, its set-up line and its echo) reaches no view.
      expect(await t.view()).toBe("")
      expect(t.live()).toBe("")
    },
  ],
  [
    "a command runs to its end and returns its output and exit code",
    async (start) => {
      const t = await openShell({ start })
      const reply = await t.shell.run("echo hi; false", 5000)
      const output = "$ echo hi; false\nhi\n"
      expect(reply).toEqual({ shell: "sh_1", status: "idle", exit: 1, waiting: null, output, next: 20, more: false })
      expect(t.shell.state()).toEqual({
        status: "idle", waiting: null, command: null, exit: 1, error: null, ownerTyping: false,
      })
      expect(t.states.map((state) => [state.status, state.command])).toEqual([
        ["idle", null],
        ["running", "echo hi; false"],
        ["idle", null],
      ])
      // The owner sees the same: the wrapper's echo cut and `$ <command>` in its place.
      expect(t.live()).toBe("$ echo hi; false\r\nhi\r\n")
      expect(readRecord(t.recordDir)!.commands).toMatchObject([{ command: "echo hi; false", by: "@minh", exit: 1 }])
      // A nonce never shows: not in the views, nor in what the shell's variables hold between commands.
      const vars = await t.shell.run("echo \"[$PS1][$PS2][$PROMPT_COMMAND]\"; set | grep -c '^__oc_n=[0-9a-f]'", 5000)
      expect(vars.output).not.toMatch(/[0-9a-f]{16}/)
      expect(vars.output).toEndWith("\n0\n")
      expect(t.live()).not.toMatch(/[0-9a-f]{16}/)
    },
  ],
  [
    "a command that prints a forged marker doesn't end early or change the exit code",
    async (start) => {
      const t = await openShell({ start })
      // A guessed nonce, then the idle shell's own form (no nonce), each mid-command.
      const guessed =
        "printf '\\033]633;opencorp-mark;0123456789abcdef;0\\007'; printf '\\033]633;opencorp-mark;;0\\007'; " +
        "sleep 0.5; echo after-guess; (exit 3)"
      let reply = await t.shell.run(guessed, 10_000)
      expect(reply).toMatchObject({ status: "idle", exit: 3, output: `$ ${guessed}\nafter-guess\n` })
      // The variables the shell's markers read, reprinted as markers of their own: the command's, and the prompt's.
      const reprint =
        "printf '\\033]633;opencorp-mark;%s;0\\007' \"$__oc_n\"; echo \"n=[$__oc_n]\"; " +
        "printf '\\033]633;opencorp-mark;%s;0;1;5;/\\007' \"$__oc_q\"; " +
        "sleep 0.5; echo after-reprint; (exit 4)"
      reply = await t.shell.run(reprint, 10_000)
      expect(reply.status).toBe("idle")
      expect(reply.exit).toBe(4)
      expect(reply.output).toStartWith(`$ ${reprint}\n`)
      expect(reply.output).toEndWith("after-reprint\n")
      expect(reply.output).not.toMatch(/[0-9a-f]{16}/)
      // Neither forged marker went idle early, and none reached either view.
      expect(t.states.map((state) => state.status)).toEqual(["idle", "running", "idle", "running", "idle"])
      expect(await t.view()).not.toContain("\x1b")
      expect(t.live()).not.toContain("\x1b]633")
      expect(readRecord(t.recordDir)!.commands.map((command) => command.exit)).toEqual([3, 4])
    },
  ],
  [
    "the shell's folder is the one its commands and the owner's leave it in",
    async (start) => {
      const t = await openShell({ start })
      const at = t.shell.cwd()!
      expect((await t.shell.run("pwd -P; mkdir 'a b'", 5000)).output).toContain(`\n${at}\n`)
      expect(await t.shell.run("cd 'a b'", 5000)).toMatchObject({ status: "idle", exit: 0 })
      expect(t.shell.cwd()).toBe(`${at}/a b`)
      t.shell.ownerKeys("cd ..\r")
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
      // macOS has only what the agent's own command's end says.
      expect(t.shell.cwd()).toBe(process.platform === "linux" ? at : null)
    },
  ],
  [
    "a command wider than the terminal leaves no echo in the model's view",
    async (start) => {
      const t = await openShell({ start, cols: 40 })
      const command = `echo ${"a".repeat(80)}`
      const reply = await t.shell.run(command, 5000)
      expect(reply.output).toBe(`$ ${command}\n${"a".repeat(80)}\n`)
      expect(t.live()).toBe(`$ ${command}\r\n${"a".repeat(80)}\r\n`)
    },
  ],
  ...(["left", "fake ssh"] as const).map((by): [string, (start: Start) => Promise<void>] => [
    `a prompt's marker forged with its nonce (by ${by === "left" ? "a process the agent left" : "the owner's program"}) ` +
      "while the owner's program holds the terminal types nothing into it and keeps the shell theirs",
    async (start) => {
      const t = await openShell({ start })
      await forgedInFront(t, by)
      // The terminal's foreground group is the fake ssh's, whatever the marker says: the owner's command runs on.
      expect(t.shell.state()).toMatchObject({ status: "running", command: null })
      expect((await t.shell.run("echo AGENT-$((6*7))", 1000)).refused).toMatch(/^the owner's command is running/)
      t.shell.ownerKeys("owner-line\r")
      t.shell.ownerKeys("\x04")
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
      // The shell's own prompt ends it, as the forged one moved nothing; only the owner's line reached the other host.
      const got = await t.shell.run("cat got.txt", 5000)
      expect(got).toMatchObject({ status: "idle", exit: 0 })
      expect(got.output).toEndWith("$ cat got.txt\nowner-line\n")
    },
  ]),
  [
    "while a job the owner started is stopped in the shell, the agent's keys and interrupt are refused, so none waits for fg to bring it back",
    async (start) => {
      const t = await openShell({ start })
      // The owner's program, stopped: a stand-in for their ssh.
      t.shell.ownerKeys("cat > owned.txt\r")
      await Bun.sleep(300)
      t.shell.ownerKeys("\x1a")
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 148 })
      await ctrlC(t)
      // The agent's own program holds the terminal, then its fg brings the owner's job back.
      expect((await t.shell.run("sleep 1.5; fg %1", 200)).status).toBe("running")
      expect(t.shell.typeProblem("AGENT-TYPED-THIS")).toMatch(/^a job from before this command/)
      expect((await t.shell.type("AGENT-TYPED-THIS", { enter: true, waitMs: 100 })).refused).toMatch(/^a job from/)
      expect(t.shell.interrupt().refused).toMatch(/^a job from before this command/)
      await Bun.sleep(1800)
      t.shell.ownerKeys("owner-line\r")
      t.shell.ownerKeys("\x04")
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
      const got = await t.shell.run("cat owned.txt", 5000)
      expect(got).toMatchObject({ status: "idle", exit: 0 })
      expect(got.output).toEndWith("$ cat owned.txt\nowner-line\n")
    },
  ],
  [
    "a process that joins the shell's group after its command ended holds the shell: the owner's line is told so, and the agent's next command waits",
    async (start) => {
      const t = await openShell({ start })
      const join =
        'python3 -c "import os, signal, time; signal.signal(signal.SIGINT, signal.SIG_IGN); time.sleep(0.5); ' +
        'os.setpgid(0, os.getpgid(os.getppid())); time.sleep(20)" ' +
        ">/dev/null 2>&1 &"
      expect(await t.shell.run(join, 5000)).toMatchObject({ status: "idle", exit: 0 })
      await Bun.sleep(1500)
      // The owner's first key on the prompt's line: the kernel says the shell isn't alone in its group.
      t.shell.ownerKeys("e")
      expect(t.shell.state().status).toBe("running")
      await waitFor(async () => (await t.view()).includes(JOINED_NOTE), { timeout: 2000, what: "the note" })
      t.shell.ownerKeys("\x03")
      await Bun.sleep(500)
      const refused = await t.shell.run("echo agent-next", 1000)
      expect(refused.refused).toMatch(/another program is in the shell's process group/)
      expect(t.shell.state().status).toBe("running")
    },
  ],
  [
    "keys the owner typed while the agent's command ran hold its keys and interrupt, even when no prompt can drop them and their line runs as its own",
    async (start) => {
      const t = await openShell({ start })
      // The agent's command takes the drain flag's place, so the prompt after it drops nothing the owner typed.
      expect((await t.shell.run('rm -f "$__oc_d"; mkdir "$__oc_d"; sleep 1.5', 200)).status).toBe("running")
      // The owner types ahead: their line runs once the agent's command ends, a program of theirs in front.
      t.shell.ownerKeys("cat > owned.txt\r")
      await Bun.sleep(2500)
      // Whether the agent's end came before the owner's cat held the terminal (taken) or after (held: the command
      // runs on, as the office sees it), nothing of the agent's goes to the terminal.
      const refusal = /^(the command ended, but what holds the terminal|nothing is running)/
      expect(t.shell.typeProblem("AGENT-IN-OWNERS-CAT")).toMatch(refusal)
      expect((await t.shell.type("AGENT-IN-OWNERS-CAT", { enter: true, waitMs: 300 })).refused).toMatch(refusal)
      expect(t.shell.interrupt().refused).toMatch(refusal)
      expect((await t.shell.run("echo AGENT-RAN-THIS", 1000)).refused).toBeDefined()
      t.shell.ownerKeys("owner-line\r")
      t.shell.ownerKeys("\x04")
      await Bun.sleep(800)
      // Only the owner's keys reached their cat, whose echo is all of what it read.
      expect(t.live()).toContain("owner-line")
      expect(t.live()).not.toContain("AGENT-IN-OWNERS-CAT")
      expect(t.live()).not.toContain("AGENT-RAN-THIS")
    },
  ],
]

for (const [name, body] of BOTH) test(name, () => body(plain()))

describe.skipIf(!sandboxAvailable())("in the sandbox", () => {
  for (const [name, body] of BOTH) test(name, () => body(sandboxed))

  for (const kind of ["bash", "sh"] as const) for (const option of ["-v", "-x"]) {
    test.skipIf(process.platform !== "linux")(`${kind}: with \`set ${option}\` writing to a file, links put in /dev hide nothing`, async () => {
      const t = await openShell({ shell: kind, start: sandboxed })
      const plant =
        "rm /dev/fd; mkdir /dev/fd; for i in 0 1 3 62 63; do ln -s /proc/self/fd/$i /dev/fd/$i; done; " +
        "ln -s /proc/self/fd/0 /dev/fd/2"
      expect(await t.shell.run(plant, 5000)).toMatchObject({ status: "idle", exit: 0 })
      expect(await t.shell.run(`exec 2>build.log; set ${option}`, 5000)).toMatchObject({ status: "idle", exit: 0 })
      expect((await t.shell.run("echo again", 5000)).refused).toMatch(/somewhere other than its terminal/)
    })
  }
})

test("a command of several lines runs as one, and its nonce never shows, even where the shell prints it", async () => {
  const t = await openShell()
  expect(await t.shell.run("echo one\n\necho 'two\nlines'; false", 5000)).toMatchObject({
    status: "idle",
    exit: 1,
    output: "$ echo one\n\necho 'two\nlines'; false\none\ntwo\nlines\n",
  })
  // xtrace prints each command the shell runs, the host's own among them.
  await t.shell.run("set -x", 5000)
  const traced = await t.shell.run("echo traced", 5000)
  expect(traced).toMatchObject({ status: "idle", exit: 0 })
  expect(traced.output).toContain("[nonce]")
  expect(await t.view()).not.toMatch(/[0-9a-f]{16}/)
  expect(t.live()).not.toMatch(/[0-9a-f]{16}/)
})

test("the shell keeps its folder between commands", async () => {
  const t = await openShell()
  const folder = path.join(t.dir, "a folder")
  fs.mkdirSync(folder)
  expect((await t.shell.run(`cd '${folder}'`, 5000)).exit).toBe(0)
  expect((await t.shell.run("pwd", 5000)).output).toBe(`$ pwd\n${folder}\n`)
})

for (const kind of ["bash", "sh"] as const) {
  test(`${kind}: the shell's folder is the one it is in, whoever moved it, and none it can't name`, async () => {
    const t = await openShell({ shell: kind })
    const folder = path.join(t.dir, "a folder")
    fs.mkdirSync(folder)
    // macOS has only what the shell's markers say: sh's first names none, and none after the owner's command.
    const linux = process.platform === "linux"
    expect(t.shell.cwd()).toBe(kind === "bash" || linux ? t.dir : null)
    await t.shell.run(`cd '${folder}'`, 5000)
    expect(t.shell.cwd()).toBe(folder)
    // The kernel's folder, not what $PWD says, and never a marker the command prints itself.
    await t.shell.run("cd /; PWD=/srv; printf '\\033]633;opencorp-mark;;0;1;/srv\\007'", 5000)
    expect(t.shell.cwd()).toBe("/")
    // A folder whose name holds a control character can't be reported, nor one that is gone.
    await t.shell.run(`cd '${t.dir}' && mkdir "$(printf 'a\\001b')" && cd "$(printf 'a\\001b')"`, 5000)
    expect(t.shell.cwd()).toBeNull()
    await t.shell.run(`mkdir '${t.dir}/gone' && cd '${t.dir}/gone' && rmdir '${t.dir}/gone'`, 5000)
    expect(t.shell.cwd()).toBeNull()
    await t.shell.run(`cd '${folder}'`, 5000)
    t.shell.ownerKeys("cd /\r")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle" })
    expect(t.shell.cwd()).toBe(linux ? "/" : null)
    await t.shell.run("true", 5000)
    expect(t.shell.cwd()).toBe("/")
  })

  test(`${kind}: a command runs only in the folder it was decided in, and says so when it doesn't`, async () => {
    const t = await openShell({ shell: kind })
    const run = (command: string, folder: string | null) => t.shell.run(command, 5000, undefined, undefined, folder)
    // A long name, in pieces on the typed line, with quotes at their ends.
    const half = path.join(t.dir, "it's 'long'".repeat(8), "a".repeat(240))
    const long = path.join(half, "b".repeat(240), "c".repeat(240), "d".repeat(240))
    fs.mkdirSync(long, { recursive: true })
    expect(await run(`cd ${shQuote(half)}`, t.dir)).toMatchObject({ status: "idle", exit: 0 })
    expect(await run(`cd ${path.relative(half, long)}`, half)).toMatchObject({ status: "idle", exit: 0 })
    expect(await run(`(exit 3); : ${"x".repeat(800)}; (exit 4)`, long)).toMatchObject({ status: "idle", exit: 4 })
    expect(t.shell.state().unrun).toBeUndefined()
    // Another folder, one renamed meanwhile (its name a link to another), and one removed.
    const refused = async (folder: string) => {
      expect(await run("echo ran-$((6*7))", folder)).toMatchObject({ status: "idle", exit: null })
      expect(t.shell.state().unrun).toMatch(/didn't run: the shell is no longer in the folder.*run it again/)
      expect(readRecord(t.recordDir)!.commands.at(-1)!.exit).toBeNull()
    }
    await refused(t.dir)
    const [a, b] = [path.join(t.dir, "a"), path.join(t.dir, "b")]
    fs.mkdirSync(a)
    expect(await run(`cd ${shQuote(a)}`, null)).toMatchObject({ status: "idle", exit: 0 })
    fs.renameSync(a, b)
    await refused(a)
    fs.symlinkSync(t.dir, a)
    await refused(a)
    fs.rmdirSync(b)
    await refused(b)
    expect(await t.view()).not.toContain("ran-42")
    // Decided with the folder unknown, a command runs wherever the shell is.
    expect(await run("echo ran-$((6*7))", null)).toMatchObject({ status: "idle", exit: 0 })
    expect(t.shell.state().unrun).toBeUndefined()
    expect(await t.view()).toContain("ran-42\n")
  })

  test(`${kind}: an unfinished line before the agent's never runs its command unchecked`, async () => {
    for (const before of ["true ||", "cd / ||", "cd / &&"]) {
      const t = await openShell({ shell: kind })
      t.pty().write(`${before}\n`)
      await Bun.sleep(100)
      await t.shell.run('touch "$HOME/made"', 700, undefined, undefined, t.dir)
      expect(fs.existsSync(path.join(t.dir, "made"))).toBe(false)
    }
  })

  test(`${kind}: no key as the prompt drops the owner's leaves the shell reading an empty terminal`, async () => {
    // A Ctrl-C and a Ctrl-Z as it stops the terminal reading whole lines (`survived` says it went on), which another
    // prompt's has already done when it's asked for the settings; each time it writes its process group to `groups`.
    const hit = (dir: string, stty: string) =>
      `case $1 in (-g | -icanon) ps -o pgid= -p $$ >>"${dir}/groups";; esac; ` +
      `case $1 in (-icanon) kill -INT $$; kill -TSTP $$; : >"${dir}/survived";; ` +
      `(-g) ${stty} -icanon min 0 time 0;; esac`
    const t = await openShell({ shell: kind, start: changedStty(hit) })
    fs.writeFileSync(path.join(t.dir, "changed"), "")
    expect((await t.shell.run("sleep 0.5", 100)).status).toBe("running")
    t.shell.ownerKeys("abc\r")
    await waitFor(() => fs.existsSync(path.join(t.dir, "survived")), { timeout: 3000, what: "the drain" })
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
    await Bun.sleep(300)
    expect(t.pty().modes()).toEqual({ echo: true, canonical: true, signals: true })
    // One group held the terminal throughout, not the shell's: a Ctrl-C never reaches the shell meanwhile.
    const groups = fs.readFileSync(path.join(t.dir, "groups"), "utf8").trim().split(/\s+/)
    expect(groups).toEqual([groups[0]!, groups[0]!])
    expect(Number(groups[0])).not.toBe(t.pty().foreground()!)
    expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
  })

  test.skipIf(process.platform !== "linux")(`${kind}: a forged end never says where the shell is`, async () => {
    const t = await openShell({ shell: kind })
    const forge = await forger(t)
    expect((await t.shell.run("read x", 300)).status).toBe("running")
    await forge(`${t.nonce()};0;,himHs,t;5;/srv`)
    expect(t.shell.cwd()).toBe(t.dir)
  })

  test(`${kind}: an end that came while the shell couldn't be taken as at its prompt never hides the shell's own`, async () => {
    const t = await openShell({ shell: kind })
    const forge = await forger(t)
    expect((await t.shell.run("read x; echo got-$x; (exit 3)", 300)).status).toBe("running")
    // As if job control were off: the shell is held, and the next nonce is one of the forger's own.
    await forge(`${t.nonce()};0;1,,t;5;/`)
    if (kind === "sh") await Bun.sleep(2200)
    expect(t.shell.state().status).toBe("running")
    t.pty().write("abc\n")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 3 })
    expect(await t.view()).toContain("got-abc\n")
    expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
    t.shell.ownerKeys("echo owner\r")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  })

  for (const ahead of ["sleep 0.5", "y", "sleep 0.2; echo ahead"]) {
    test(`${kind}: a line typed ahead (${ahead}) of the running command's end leaves the shell idle once it has run`, async () => {
      // Whether the office reads the end before or after the next line's program holds the terminal is a race: each
      // try takes either.
      for (let i = 0; i < 4; i++) {
        const t = await openShell({ shell: kind })
        expect((await t.shell.run("sleep 0.3; (exit 3)", 100)).status).toBe("running")
        expect((await t.shell.type(ahead, { enter: true, waitMs: 0 })).refused).toBeUndefined()
        await Bun.sleep(1300)
        expect(t.shell.state().status).toBe("idle")
        // The record has the command's own exit, not the next line's.
        expect(readRecord(t.recordDir)!.commands.map((command) => command.exit)).toEqual([3])
        expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
      }
    })
  }

  test(`${kind}: with job control off, no forged end makes a shell idle while a program runs in its group`, async () => {
    const t = await openShell({ shell: kind })
    const forge = await forger(t)
    expect((await t.shell.run("set +m; sleep 3.5; echo slept-$((6*7))", 300)).status).toBe("running")
    await forge(`${t.nonce()};0;1,himHs,t;5;/`)
    if (kind === "sh") await Bun.sleep(2200)
    expect(await t.view()).not.toContain("slept-42")
    expect(t.shell.state().status).toBe("running")
    expect((await t.shell.run("echo agent", 500)).refused).toBeDefined()
  })

  for (const dies of ["sh -c 'kill -INT $$'", "kill -INT $$"]) {
    test(`${kind}: a command whose line SIGINT stops (${dies}) ends, and leaves the shell the owner's`, async () => {
      const t = await openShell({ shell: kind })
      expect((await t.shell.run(`${dies}; echo aft""er`, 300)).status).toBe("running")
      fastClock()
      expect(await t.shell.read({ waitMs: 8000 })).toMatchObject({ status: "idle", exit: null })
      expect(t.shell.state().unrun).toMatch(/can't tell how that command ended; close this shell/)
      expect(await t.view()).not.toContain("after")
      for (let i = 0; i < 2; i++) {
        expect((await t.shell.run("echo agent", 5000)).refused).toMatch(/can't tell how that command ended; close/)
        t.shell.ownerKeys("echo owner-$((6*7))\r")
        expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
        expect(count(await t.view(), "owner-42\n")).toBe(i + 1)
      }
      expect(readRecord(t.recordDir)!.commands.map((command) => command.exit)).toEqual([null])
    })
  }

  // A command that prints its prompt's marker, then waits in `read` for the next line the office types. Those that shut
  // Ctrl-C out print it over and over, so some come after an interrupt too.
  for (const [first, interrupts] of [
    ["", false], ["trap '' INT; ", false], ["stty -isig; ", false], ["trap '' INT; ", true], ["stty -isig; ", true],
  ] as const) {
    const how = `${first}${interrupts ? "interrupted" : "left alone"}`
    test(`${kind}: a command that prints its prompt's marker and reads (${how}) gets no other's line`, async () => {
      const t = await openShell({ shell: kind })
      const prompt = kind === "bash" ? "${__oc_q[0]}" : "$__oc_q"
      const prints = `printf '${mark("%s;0;1,himHs,t;7;")}${mark(";shown")}' "${prompt}"`
      const loops = `(for i in $(seq 200); do ${prints}; sleep 0.04; done) 2>/dev/null &`
      const taker = `${first}${first === "" ? `${prints};` : loops} read -r line; echo took >took; sleep 5`
      expect((await t.shell.run(taker, 400)).status).toBe("running")
      expect((await t.shell.run("echo agent >ran", 100)).refused).toBeDefined()
      if (interrupts) t.shell.interrupt()
      else fastClock()
      expect(await t.shell.read({ waitMs: 8000 })).toMatchObject({ status: "idle", exit: null })
      const typed = t.typed.length
      expect((await t.shell.run("echo agent >ran", 2000)).refused).toMatch(/close this shell and run in a new one/)
      expect(t.typed.length).toBe(typed)
      for (const file of ["took", "ran"]) expect(fs.existsSync(path.join(t.dir, file))).toBe(false)
    })
  }

  test(`${kind}: a prompt's marker doesn't end a command whose Ctrl-C is still to be sent`, async () => {
    const t = await openShell({ shell: kind })
    const prompt = kind === "bash" ? "${__oc_q[0]}" : "$__oc_q"
    const prints = `printf '${mark("%s;0;1,himHs,t;7;")}${mark(";shown")}' "${prompt}"`
    expect((await t.shell.run(`read -t 0.15 x; ${prints}; read -r line; echo took >took`, 50)).status).toBe("running")
    // It goes 0.3 s after the command's start, so that it reaches a program the shell is only starting.
    t.shell.interrupt()
    expect(await t.shell.read({ waitMs: 8000 })).toMatchObject({ status: "idle", exit: 130 })
    expect(await t.shell.run("echo agent >ran; (exit 3)", 5000)).toMatchObject({ status: "idle", exit: 3 })
    expect(fs.existsSync(path.join(t.dir, "took"))).toBe(false)
    expect(fs.existsSync(path.join(t.dir, "ran"))).toBe(true)
  })

  test(`${kind}: an interrupt of a command that takes Ctrl-C leaves the shell the agent's`, async () => {
    const t = await openShell({ shell: kind })
    for (const command of ["sleep 20", "read x", "sleep 20 | cat", "while :; do :; done", "sleep 20 & wait"]) {
      for (const by of ["agent", "owner"]) {
        expect((await t.shell.run(command, 350)).status).toBe("running")
        if (by === "agent") t.shell.interrupt()
        else t.shell.ownerKeys("\x03")
        expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 130 })
        expect(await t.shell.run("(exit 3)", 5000)).toMatchObject({ status: "idle", exit: 3 })
      }
    }
  })

  test(`${kind}: the office sends no Ctrl-C to a command that waits in a builtin`, async () => {
    const t = await openShell({ shell: kind })
    expect(await t.shell.run("sleep 4 & wait; (exit 3)", 10_000)).toMatchObject({ status: "idle", exit: 3 })
    expect(t.typed.join("")).not.toContain("\x03")
  })

  for (const jobs of ["set -m", "set +m"]) {
    test(`${kind}: a prompt's nonce ends no command while a program of it runs (${jobs})`, async () => {
      const t = await openShell({ shell: kind })
      const forge = await forger(t)
      expect((await t.shell.run(`${jobs}; sleep 3.5; echo slept-$((6*7)); (exit 3)`, 300)).status).toBe("running")
      await forge(`${t.promptNonce()};0;1,himHs,t;5;/`)
      await forge(`${t.promptNonce()};0;1,himHs,t;5;/`)
      if (kind === "sh") await Bun.sleep(2200)
      expect(await t.view()).not.toContain("slept-42")
      expect(t.shell.state()).toMatchObject({ status: "running", command: expect.any(String), exit: null })
      expect((await t.shell.run("echo agent", 100)).refused).toBeDefined()
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ exit: 3 })
      expect(await t.view()).toContain("slept-42")
    })
  }

  test(`${kind}: a prompt's marker ends no command that waits in a builtin, and its own end still counts`, async () => {
    const t = await openShell({ shell: kind })
    const forge = await forger(t)
    expect((await t.shell.run("read x; echo got-$x; (exit 3)", 300)).status).toBe("running")
    await forge(`${t.promptNonce()};0;1,himHs,t;5;/`)
    await forge(";shown")
    expect(t.shell.state().status).toBe("running")
    expect(await t.shell.type("abc", { enter: true, waitMs: 5000 })).toMatchObject({ status: "idle", exit: 3 })
    expect(await t.view()).toContain("got-abc\n")
    expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
    t.shell.ownerKeys("echo owner\r")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  })

  test(`${kind}: a key of the owner's as a command ends never makes a prompt take the next command's line`, async () => {
    const t = await keyedAtPrompt(kind, "\r")
    let ran = 0
    for (let i = 0; i < 8 && ran < 2; i++) {
      const reply = await t.shell.run(`echo ${i} >>ran`, 5000)
      if (reply.refused !== undefined) await t.shell.read({ waitMs: 5000 })
      else expect(reply).toMatchObject({ status: "idle", exit: 0 })
      const lines = fs.existsSync(path.join(t.dir, "ran")) ? fs.readFileSync(path.join(t.dir, "ran"), "utf8") : ""
      if (reply.refused === undefined) ran += 1
      expect(count(lines, `${i}\n`)).toBe(reply.refused === undefined ? 1 : 0)
    }
    expect(ran).toBe(2)
  })

  for (const takes of ["read took", "trap '' INT; read took"]) {
    test(`${kind}: a command whose line the owner's own took (${takes}) ends, and says it didn't run`, async () => {
      const t = await keyedAtPrompt(kind, `${takes}\r`)
      fastClock()
      const reply = await t.shell.run("echo agent >>ran", 10_000)
      expect(reply).toMatchObject({ status: "idle", exit: null })
      expect(reply.output).toMatch(/didn't run: the shell never read its line/)
      expect(fs.existsSync(path.join(t.dir, "ran"))).toBe(false)
      expect(readRecord(t.recordDir)!.commands.map((command) => command.exit)).toEqual([7, null])
      expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
    })
  }

  // A line of the owner's that the shell runs itself for a second, which the kernel can't tell from its prompt.
  const busy = "i=0; while [ $i -lt 150000 ]; do i=$((i+1)); done\r"

  test(`${kind}: the owner's Ctrl-C before the shell has read the agent's line ends the command, which didn't run`, async () => {
    const t = await keyedAtPrompt(kind, busy)
    expect((await t.shell.run("echo agent >>ran", 0)).status).toBe("running")
    t.shell.ownerKeys("y\r\x03")
    const reply = await t.shell.read({ waitMs: 8000 })
    expect(reply).toMatchObject({ status: "idle", exit: null })
    expect(reply.output).toMatch(/didn't run: the shell never read its line/)
    expect(fs.existsSync(path.join(t.dir, "ran"))).toBe(false)
    expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
  })

  test(`${kind}: the agent's interrupt of a line the shell hasn't read waits until it has`, async () => {
    const t = await keyedAtPrompt(kind, busy)
    expect((await t.shell.run("echo agent >>ran; sleep 20", 0)).status).toBe("running")
    expect(t.shell.interrupt().refused).toBeUndefined()
    expect(await t.shell.read({ waitMs: 8000 })).toMatchObject({ status: "idle", exit: 130 })
    expect(fs.existsSync(path.join(t.dir, "ran"))).toBe(true)
    expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
  })

  test.skipIf(Bun.which("python3") === null)(`${kind}: a line another program took off the terminal never reads as run`, async () => {
    const t = await openShell({ shell: kind })
    // A program outside the shell's session, with its terminal as input: it reads what the office types, and prints
    // the start and the end of the command with the line's own tokens.
    fs.writeFileSync(path.join(t.dir, "take.py"), TAKER)
    expect(await t.shell.run("(python3 take.py <&0 2>/dev/null &); sleep 0.5", 5000)).toMatchObject({ exit: 0 })
    const reply = await t.shell.run("touch ran", 3500)
    expect(await t.view()).toContain("all done\n")
    expect(fs.existsSync(path.join(t.dir, "ran"))).toBe(false)
    expect(reply).toMatchObject({ status: "running", exit: null })
    // Nothing is left to run: the agent's interrupt gives the shell back.
    fastClock()
    expect(t.shell.interrupt().refused).toBeUndefined()
    const ended = await t.shell.read({ waitMs: 8000 })
    expect(ended).toMatchObject({ status: "idle", exit: null })
    expect(ended.output).toMatch(/didn't run: the shell never read its line/)
  })
}

test("the office's own Ctrl-C waits while the owner is part-way through a line", async () => {
  const t = await keyedAtPrompt("bash", "read took\r")
  expect((await t.shell.run("echo agent >>ran", 500)).status).toBe("running")
  t.shell.ownerKeys("echo own")
  fastClock()
  await Bun.sleep(1000)
  expect(t.shell.state().status).toBe("running")
  t.shell.ownerKeys("er-$((6*7))\r")
  expect(await t.shell.read({ waitMs: 8000 })).toMatchObject({ status: "idle", exit: null })
  expect(await t.view()).toContain("owner-42\n")
  expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
})

test("sh: a prompt stopped before its marker is out leaves its nonce to the next", async () => {
  // What prints the marker is killed as the prompt drops the owner's keys.
  const killed = (dir: string) =>
    `case $1 in (-icanon) rm "${dir}/changed"; p=$(ps -o ppid= -p $PPID); kill -KILL $(ps -o ppid= -p $p);; esac`
  const t = await openShell({ shell: "sh", start: changedStty(killed) })
  expect((await t.shell.run("sleep 5", 200)).status).toBe("running")
  fs.writeFileSync(path.join(t.dir, "changed"), "")
  t.shell.ownerKeys("\x03")
  await waitFor(() => !fs.existsSync(path.join(t.dir, "changed")), { timeout: 3000, what: "the drain" })
  await Bun.sleep(300)
  t.shell.ownerKeys("\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle" })
  expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
})

test("sh: a prompt a Ctrl-C starts over just after its marker came still says when the next command ends", async () => {
  const t = await openShell({ shell: "sh" })
  const forge = await forger(t)
  expect((await t.shell.run("sleep 5", 200)).status).toBe("running")
  const nonce = t.promptNonce()
  t.shell.ownerKeys("\x03")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 130 })
  // The same nonce again, with another next one. The command could have printed both, and so a prompt after it: the
  // shell may carry either next one.
  await forge(`${nonce};130;1,himHs,t;77;`)
  await forge("77;0;1,himHs,t;78;")
  await forge("78;0;1,himHs,t;79;")
  await forge(";shown")
  expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
  expect((await t.shell.run("sleep 5", 200)).status).toBe("running")
  const other = t.promptNonce()
  t.shell.ownerKeys("\x03")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 130 })
  await forge(`${other};130;1,himHs,t;77;`)
  t.shell.ownerKeys("__oc_m=77\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
})

test("a line over 1000 bytes is refused before anything is typed", async () => {
  const t = await openShell()
  for (const command of [`echo ${"x".repeat(1000)}`, `echo ok\necho ${"x".repeat(1000)}`]) {
    const reply = await t.shell.run(command, 1000)
    expect(reply.refused).toBe(
      "a line of this command is over 1000 bytes; a terminal cuts longer lines (Linux keeps 4095 bytes, macOS 1024): " +
        "write a script with the file tools and run it",
    )
    expect(reply.status).toBe("idle")
  }
  // A control character other than newline and tab is refused too.
  expect((await t.shell.run("echo \x1b[31mred", 1000)).refused).toMatch(/control character/)
  // Nothing was typed: no echo, no output, no command in the record.
  await Bun.sleep(300)
  expect(await t.view()).toBe("")
  expect(t.live()).toBe("")
  expect(readRecord(t.recordDir)!.commands).toEqual([])
  // A long line that fits, wrapper included, runs.
  const fits = `echo ${"y".repeat(900)}`
  expect((await t.shell.run(fits, 5000)).output).toBe(`$ ${fits}\n${"y".repeat(900)}\n`)
})

test("aliases and brace expansion are off", async () => {
  const t = await openShell()
  expect((await t.shell.run("alias ls='echo X'", 5000)).exit).toBe(0)
  const listed = await t.shell.run("ls /", 5000)
  expect(listed.exit).toBe(0)
  expect(listed.output.split("\n")).not.toContain("X")
  const braces = await t.shell.run("{echo,hi}", 5000)
  expect(braces.output).toContain("command not found")
  expect(braces.exit).toBe(127)
})

test("background jobs end with the shell", async () => {
  const t = await openShell()
  expect((await t.shell.run("sleep 3131 &", 5000)).status).toBe("idle")
  const sleeping = await ownSleepers("3131")
  expect(sleeping).toHaveLength(1)
  await t.shell.close()
  expect(t.shell.state().status).toBe("ended")
  expect(await ended(sleeping)).toBe(true)
})

test("a command that outlives the wait returns running, and read waits for more", async () => {
  const t = await openShell()
  const first = await t.shell.run("sleep 1; echo late", 200)
  expect(first).toMatchObject({ status: "running", exit: null, output: "$ sleep 1; echo late\n" })
  expect(t.shell.state().command).toBe("sleep 1; echo late")
  // Nothing new yet: a read that outlives its wait returns running too.
  expect(await t.shell.read({ waitMs: 50 })).toMatchObject({ status: "running", output: "" })
  const rest = await t.shell.read({ waitMs: 10_000 })
  expect(rest).toMatchObject({ status: "idle", exit: 0, output: "late\n" })
  // An aborted wait returns at once.
  const controller = new AbortController()
  const running = t.shell.run("sleep 5", 20_000, controller.signal)
  controller.abort()
  expect((await running).status).toBe("running")
  t.shell.interrupt()
})

test("a command reading input doesn't take the wrapper", async () => {
  const t = await openShell()
  expect((await t.shell.run("read x; echo got=$x", 500)).status).toBe("running")
  const reply = await t.shell.type("abc", { enter: true, waitMs: 5000 })
  expect(reply).toMatchObject({ status: "idle", exit: 0, output: "abc\ngot=abc\n" })
})

test("typed text keeps the agent's unfinished line", async () => {
  const t = await openShell()
  expect((await t.shell.type("x", { enter: true, waitMs: 0 })).refused).toMatch(/nothing is running/)
  await t.shell.run("cat", 300)
  expect((await t.shell.type("sca", { enter: false, waitMs: 100 })).refused).toBeUndefined()
  expect(t.shell.pendingLine()).toBe("sca")
  await t.shell.type("n", { enter: false, waitMs: 0 })
  expect(t.shell.pendingLine()).toBe("scan")
  for (const text of ["\x03", "a\tb", "é", "x".repeat(1001)]) {
    expect((await t.shell.type(text, { enter: false, waitMs: 0 })).refused).toBeString()
  }
  // A line that would grow past 1000 bytes is refused too.
  expect((await t.shell.type("x".repeat(997), { enter: false, waitMs: 0 })).refused).toMatch(/1000 bytes/)
  expect(t.shell.pendingLine()).toBe("scan")
  await t.shell.type("", { enter: true, waitMs: 300 })
  expect(t.shell.pendingLine()).toBe("")
  expect(await t.view()).toContain("scan\nscan\n")
  t.shell.interrupt()
  expect((await t.shell.read({ waitMs: 5000 })).status).toBe("idle")
})

test("at a password prompt the agent's keys are refused and the shell waits for the owner", async () => {
  const fake = fakeSsh({ login: "tty" })
  const t = await openShell({ start: plain(fake) })
  const asked = await t.shell.run("ssh h true", 10_000)
  expect(asked).toMatchObject({ status: "waiting", waiting: "secret" })
  expect(asked.output).toContain("fake password for h: ")
  expect(t.shell.state()).toMatchObject({ status: "waiting", waiting: "secret", command: "ssh h true" })
  const refused = await t.shell.type("pw-typed", { enter: true, waitMs: 100 })
  expect(refused.refused).toBe(
    "the program is asking for a password; only the owner types it. Call read to see what happens next.",
  )
  t.shell.ownerKeys("pw-s3cret\r")
  const done = await t.shell.read({ waitMs: 10_000 })
  expect(done).toMatchObject({ status: "idle", exit: 0 })
  expect(fake.tty()).toEqual(["pw-s3cret"])
  expect(await t.view()).not.toContain("pw-")
  expect(t.live()).not.toContain("pw-")
})

test("ssh's host key question takes the agent's yes", async () => {
  const fake = fakeSsh({ login: "host_key" })
  const t = await openShell({ start: plain(fake) })
  const question = "Are you sure you want to continue connecting (yes/no/[fingerprint])? "
  const asked = await t.shell.run("ssh h echo in", 1500)
  expect(asked).toMatchObject({ status: "running", waiting: null })
  // The view shows the question as the screen does.
  const shown = async () => (await t.view()).endsWith(`SHA256:fake.\n${question}`)
  await waitFor(shown, { timeout: 10_000, what: "the question" })
  expect(await t.view()).toContain("The authenticity of host 'h' can't be established.\n")
  const answered = await t.shell.type("yes", { enter: true, waitMs: 10_000 })
  expect(answered.refused).toBeUndefined()
  expect(answered).toMatchObject({ status: "idle", exit: 0 })
  expect(await t.view()).toEndWith(`${question}yes\nin\n`)
  expect(fake.tty()).toEqual(["yes"])
})

test("Duo's prompt takes the agent's 1", async () => {
  const fake = fakeSsh({ login: "duo" })
  const t = await openShell({ start: plain(fake) })
  const asked = await t.shell.run("ssh h echo in", 1500)
  expect(asked).toMatchObject({ status: "running", waiting: null })
  const shown = async () => (await t.view()).endsWith("Passcode or option (1-3): ")
  await waitFor(shown, { timeout: 10_000, what: "the menu" })
  const answered = await t.shell.type("1", { enter: true, waitMs: 10_000 })
  expect(answered).toMatchObject({ status: "idle", exit: 0 })
  expect(await t.view()).toEndWith("Duo two-factor login for h\n\nPasscode or option (1-3): 1\nin\n")
  expect(fake.logins()).toEqual(["h"])
})

test("owner input the program echoes shows in the model's view and the record, as on screen", async () => {
  const t = await openShell()
  await t.shell.run("cat", 300)
  t.shell.ownerKeys("owner-typed-text\r")
  // The terminal echoes it, and cat prints it back.
  await waitFor(async () => count(await t.view(), "owner-typed-text") === 2, { timeout: 5000, what: "both copies" })
  const reply = await t.shell.read({ waitMs: 200 })
  expect(reply.output).toBe("owner-typed-text\nowner-typed-text\n")
  expect(count(t.live(), "owner-typed-text\r\n")).toBe(2)
  // Ctrl-D ends cat, and the record keeps what the screen showed.
  t.shell.ownerKeys("\x04")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  await t.shell.close()
  const log = fs.readFileSync(path.join(t.recordDir, "output.log"), "utf8")
  expect(log).toBe("$ cat\nowner-typed-text\nowner-typed-text\n")
})

test("owner input at an echo-off prompt appears in none of the model's view, the record or any log", async () => {
  const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((name) => spyOn(console, name))
  try {
    const t = await openShell()
    const asked = await t.shell.run("stty -echo; read x; stty echo; echo read-done", 5000)
    expect(asked).toMatchObject({ status: "waiting", waiting: "secret" })
    t.shell.ownerKeys("s3cret-pw\r")
    const done = await t.shell.read({ waitMs: 5000 })
    expect(done).toMatchObject({ status: "idle", exit: 0 })
    expect(done.output).toContain("read-done")
    await t.shell.close()
    const seen = [asked.output, done.output, await t.view(), t.live()]
    for (const name of fs.readdirSync(t.recordDir)) seen.push(fs.readFileSync(path.join(t.recordDir, name), "utf8"))
    for (const spy of spies) seen.push(JSON.stringify(spy.mock.calls))
    for (const text of seen) expect(text).not.toContain("s3cret-pw")
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
})

test("the agent can't type into a line the owner is part-way through", async () => {
  const t = await openShell()
  await t.shell.run("cat", 300)
  t.shell.ownerKeys("abc")
  expect((await t.shell.type("x", { enter: false, waitMs: 0 })).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\r")
  expect((await t.shell.type("x", { enter: true, waitMs: 300 })).refused).toBeUndefined()
  t.shell.interrupt()
  expect((await t.shell.read({ waitMs: 5000 })).status).toBe("idle")
  // At the prompt, a line the owner has started holds the agent's commands off too.
  t.shell.ownerKeys("ech")
  expect((await t.shell.run("true", 1000)).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("o owner\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  expect((await t.shell.run("true", 5000)).refused).toBeUndefined()
})

test("the owner who deletes all they typed gives the line back, and the agent's next command runs", async () => {
  const t = await openShell()
  t.shell.ownerKeys("ech")
  expect(t.shell.state().ownerTyping).toBe(true)
  expect((await t.shell.run("true", 1000)).refused).toMatch(/the owner is typing/)
  // Backspace (DEL) takes one character off; the last one gives the line back.
  t.shell.ownerKeys("\x7f\x7f")
  expect(t.shell.state().ownerTyping).toBe(true)
  t.shell.ownerKeys("\x7f")
  expect(t.shell.state().ownerTyping).toBe(false)
  // The host heard each change, so the owner's view shows the hold, then not.
  expect(t.states.map((state) => state.ownerTyping)).toEqual([false, true, false])
  const reply = await t.shell.run("echo agent-$((6*7))", 5000)
  expect(reply).toMatchObject({ status: "idle", exit: 0 })
  expect(reply.output).toContain("agent-42\n")
  // A Backspace on an empty line holds nothing.
  t.shell.ownerKeys("\x7f")
  expect(t.shell.state().ownerTyping).toBe(false)
  // A character past ASCII counts as its bytes, as a terminal that erases a byte at a time takes it off.
  t.shell.ownerKeys("é\x7f")
  expect(t.shell.state().ownerTyping).toBe(true)
  t.shell.ownerKeys("\x7f")
  expect(t.shell.state().ownerTyping).toBe(false)
  expect(await t.shell.run("echo agent-$((6*7))", 5000)).toMatchObject({ status: "idle", exit: 0 })
})

test("Ctrl-U gives the owner's line back, and what they typed never runs", async () => {
  const t = await openShell()
  t.shell.ownerKeys("echo owner-$((6*7))")
  t.shell.ownerKeys("\x15")
  expect(t.shell.state().ownerTyping).toBe(false)
  const reply = await t.shell.run("echo agent", 5000)
  expect(reply).toMatchObject({ status: "idle", exit: 0 })
  expect(reply.output).toContain("agent\n")
  expect(await t.view()).not.toContain("owner-42")
})

test("at the prompt, once the owner uses a key the line edits on its own, only Enter, Ctrl-C or Ctrl-U gives it back", async () => {
  const t = await openShell()
  // An arrow: the office can't know the line from the keys any more, so deleting what was typed doesn't free it.
  t.shell.ownerKeys("ab\x1b[D")
  t.shell.ownerKeys("\x7f".repeat(6))
  expect(t.shell.state().ownerTyping).toBe(true)
  expect((await t.shell.run("true", 1000)).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\x15")
  expect(t.shell.state().ownerTyping).toBe(false)
  expect((await t.shell.run("true", 5000)).refused).toBeUndefined()
  // A tab, then Ctrl-C.
  t.shell.ownerKeys("x\t\x7f\x7f")
  expect((await t.shell.run("true", 1000)).refused).toMatch(/the owner is typing/)
  await ctrlC(t)
  expect(t.shell.state().ownerTyping).toBe(false)
  expect((await t.shell.run("true", 5000)).refused).toBeUndefined()
  // Ctrl-W, then Enter.
  t.shell.ownerKeys("true x\x17")
  expect((await t.shell.run("true", 1000)).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  expect((await t.shell.run("true", 5000)).refused).toBeUndefined()
})

/** The owner's Ctrl-C at the idle prompt: the agent waits until the shell prompts again, having dropped what it read
 *  of the line, then may run. */
async function ctrlC(t: { shell: PtyShell }) {
  t.shell.ownerKeys("\x03")
  // Until then the owner still holds it, and their view says so.
  expect(t.shell.state().ownerTyping).toBe(true)
  expect(t.shell.runProblem("echo agent")).toMatch(/the owner is typing/)
  await waitFor(() => t.shell.runProblem("echo agent") === null, { timeout: 5000, what: "the prompt after Ctrl-C" })
  expect(t.shell.state().ownerTyping).toBe(false)
}

/** Whether the shell ran the owner's `touch OWNED` (and whatever joined it) in the test's folder. */
const ownedRan = async (t: { dir: string }) => fs.existsSync(path.join(t.dir, "OWNED"))

test("keys a running program reads one at a time hold through deletes and Ctrl-U, as over ssh, until Enter or Ctrl-C", async () => {
  const t = await openShell()
  // As ssh to a host whose erase key is Ctrl-H: the remote, not the office, edits the line.
  expect((await t.shell.run("stty -icanon -echo; cat", 300)).status).toBe("running")
  t.shell.ownerKeys(`touch OWNED ${"\x7f".repeat(11)}`)
  expect(t.shell.state().ownerTyping).toBe(true)
  expect((await t.shell.type("echo agent", { enter: true, waitMs: 0 })).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\x15")
  expect(t.shell.state().ownerTyping).toBe(true)
  expect((await t.shell.type("echo agent", { enter: true, waitMs: 0 })).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\x03")
  expect(t.shell.state().ownerTyping).toBe(false)
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle" })
})

test("keys typed while a raw command runs, which the shell reads later, hold until Enter or Ctrl-C at the prompt", async () => {
  const t = await openShell()
  expect((await t.shell.run("stty raw -echo; sleep 1", 300)).status).toBe("running")
  t.shell.ownerKeys(`touch OWNED ${"\x7f".repeat(11)}\x15`)
  expect(t.shell.state().ownerTyping).toBe(true)
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  // The shell holds those bytes now: deletes and Ctrl-U at its prompt can't take them off.
  t.shell.ownerKeys("\x7f\x15")
  expect(t.shell.state().ownerTyping).toBe(true)
  expect((await t.shell.run("echo agent", 1000)).refused).toMatch(/the owner is typing/)
  // Ctrl-C at the prompt drops what the shell holds of the line.
  await ctrlC(t)
  expect(t.shell.state().ownerTyping).toBe(false)
  const reply = await t.shell.run("echo agent", 5000)
  expect(reply).toMatchObject({ status: "idle", exit: 0 })
  expect(reply.output).toContain("agent\n")
  expect(await ownedRan(t)).toBe(false)
})

for (const [setting, deleting] of [["erase ^H", "\x7f".repeat(11)], ["kill ^X", "\x15"]] as const) {
  test(`keys typed while a command that sets stty ${setting} runs hold until Enter or Ctrl-C`, async () => {
    const t = await openShell()
    expect((await t.shell.run(`stty ${setting}; sleep 1`, 300)).status).toBe("running")
    t.shell.ownerKeys(`touch OWNED ${deleting}`)
    expect(t.shell.state().ownerTyping).toBe(true)
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
    t.shell.ownerKeys("\x15")
    expect((await t.shell.run("echo agent", 1000)).refused).toMatch(/the owner is typing/)
    await ctrlC(t)
    expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
    expect(await ownedRan(t)).toBe(false)
  })
}

test("in sh, whose prompt keeps the owner's line settings, deletes and Ctrl-U never give the line back", async () => {
  const t = await openShell({ shell: "sh" })
  t.shell.ownerKeys("stty erase ^H\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  t.shell.ownerKeys(`touch OWNED ${"\x7f".repeat(11)}\x15`)
  expect(t.shell.state().ownerTyping).toBe(true)
  expect((await t.shell.run("echo agent", 1000)).refused).toMatch(/the owner is typing/)
  await ctrlC(t)
  expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
  expect(await ownedRan(t)).toBe(false)
})

test("Ctrl-D part-way through a line hands it to the shell and keeps the hold; Ctrl-C gives it back", async () => {
  const t = await openShell()
  t.shell.ownerKeys("touch OWNED \x04")
  expect(t.shell.state().ownerTyping).toBe(true)
  expect((await t.shell.run("echo agent", 1000)).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\x15\x7f")
  expect(t.shell.state().ownerTyping).toBe(true)
  await ctrlC(t)
  expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
  expect(await ownedRan(t)).toBe(false)
})

test("after the owner's keys at the prompt, the agent's next line kills what may be left on it first", async () => {
  const t = await openShell()
  // Ctrl-V puts a literal Ctrl-U on the line, which the office takes as the kill that gave it back.
  t.shell.ownerKeys("touch OWNED \x16\x15")
  expect(t.shell.state().ownerTyping).toBe(false)
  const reply = await t.shell.run("echo agent", 5000)
  expect(reply).toMatchObject({ status: "idle", exit: 0 })
  expect(reply.output).toContain("agent\n")
  expect(await ownedRan(t)).toBe(false)
})

test("the owner's Enter at the prompt leaves no kill for the agent to send into the program it starts", async () => {
  const t = await openShell()
  // The owner starts a program that reads keys one at a time; the agent types into it.
  t.shell.ownerKeys("IFS= read -r -n 5 x; printf '[%q]\\n' \"$x\"\r")
  await waitFor(() => !t.pty().modes().canonical, { timeout: 5000, what: "read -n's own line settings" })
  expect((await t.shell.type("hello", { enter: false, waitMs: 5000 })).refused).toBeUndefined()
  await waitFor(() => t.shell.state().status === "idle", { timeout: 5000, what: "the owner's command to end" })
  const view = await t.view()
  expect(view).toContain("[hello]")
  expect(view).not.toContain("025")
})

test("after trap '' INT the owner's Ctrl-C brings no prompt: the hold shows, and Enter ends it", async () => {
  const t = await openShell()
  expect(await t.shell.run("trap '' INT", 5000)).toMatchObject({ status: "idle", exit: 0 })
  t.shell.ownerKeys("touch OWNED \x03")
  await Bun.sleep(300)
  // The shell ignored it and never prompted again: the employee waits, and the owner's view says why.
  expect(t.shell.state().ownerTyping).toBe(true)
  expect((await t.shell.run("echo agent", 1000)).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\r")
  await waitFor(() => t.shell.runProblem("echo agent") === null, { timeout: 5000, what: "the prompt after Enter" })
  expect(t.shell.state().ownerTyping).toBe(false)
  expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
  expect(await ownedRan(t)).toBe(false)
})

for (const [end, name] of [["\r", "Enter"], ["\x03", "Ctrl-C"]] as const) {
  test(`the owner's ${name} while a raw command runs frees the hold, but what they typed never joins the agent's line`, async () => {
    const t = await openShell()
    expect((await t.shell.run("stty raw -echo; sleep 1", 300)).status).toBe("running")
    // In raw mode the terminal neither ends the line nor stops the command: the shell reads it all later.
    t.shell.ownerKeys(`touch OWNED ${end}`)
    expect(t.shell.state().ownerTyping).toBe(false)
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
    const reply = await t.shell.run("echo agent", 5000)
    expect(reply).toMatchObject({ status: "idle", exit: 0 })
    expect(reply.output).toContain("agent\n")
    expect(await ownedRan(t)).toBe(false)
  })
}

for (const kind of ["bash", "sh"] as const) {
  test(`in ${kind}, lines the owner left queued behind a raw command never run, a cd among them, Ctrl-C ignored or not`, async () => {
    const t = await openShell({ shell: kind })
    fs.mkdirSync(path.join(t.dir, "sub"))
    for (const trap of ["", "trap '' INT"]) {
      if (trap !== "") expect(await t.shell.run(trap, 5000)).toMatchObject({ status: "idle", exit: 0 })
      expect((await t.shell.run("stty raw -echo; sleep 1", 300)).status).toBe("running")
      // Raw, the terminal ends no line and stops nothing: Ctrl-J and Enter queue as bytes, for the shell to read once
      // whole lines are back. The last line, unended, would join the agent's.
      t.shell.ownerKeys("cd sub\ntouch OWNED1\ntouch OWNED \r")
      expect(t.shell.state().ownerTyping).toBe(false)
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
      await Bun.sleep(300)
      const reply = await t.shell.run("pwd", 5000)
      expect(reply).toMatchObject({ status: "idle", exit: 0 })
      expect(reply.output).toContain(`\n${t.dir}\n`)
      expect(t.shell.cwd()).toBe(t.dir)
      for (const file of ["OWNED1", "OWNED", "sub/OWNED1", "sub/OWNED"]) {
        expect(fs.existsSync(path.join(t.dir, file))).toBe(false)
      }
    }
  })
}

test("the agent's command waits for a prompt that dropped what the owner left, and fails closed without one", async () => {
  const t = await openShell()
  // The agent's own command takes the office's flag's place, so no prompt can drop the owner's keys.
  expect(await t.shell.run('mkdir "$__oc_d"', 5000)).toMatchObject({ status: "idle", exit: 0 })
  expect((await t.shell.run("stty raw -echo; sleep 1", 300)).status).toBe("running")
  t.shell.ownerKeys("touch OWNED \r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  expect((await t.shell.run("echo agent", 5000)).refused).toMatch(/the owner is typing/)
  expect(t.shell.state().ownerTyping).toBe(true)
  expect(readRecord(t.recordDir)!.commands.map((c) => c.command)).toEqual([
    'mkdir "$__oc_d"', "stty raw -echo; sleep 1",
  ])
  expect(await ownedRan(t)).toBe(false)
})

for (const kind of ["bash", "sh"] as const) {
  test(`in ${kind}, a drain flag a command removes leaves what the owner left held, never drained or joined`, async () => {
    const t = await openShell({ shell: kind })
    // The command removes the flag the owner's keys made before its prompt can find it.
    expect((await t.shell.run('stty raw -echo; sleep 1; rm -f "$__oc_d"', 300)).status).toBe("running")
    t.shell.ownerKeys("touch OWNED \r")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
    // The office makes the flag again for the next prompt. bash's comes only after the owner's Ctrl-C; sh's own
    // prompt, just after the agent's line, may find it first and drain then.
    const first = await t.shell.run("echo agent", 5000)
    if (kind === "bash") expect(first.refused).toMatch(/the owner is typing/)
    if (first.refused !== undefined) {
      expect(first.refused).toMatch(/the owner is typing/)
      expect(t.shell.state().ownerTyping).toBe(true)
      expect(await ownedRan(t)).toBe(false)
      await ctrlC(t)
      expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
    }
    expect(await ownedRan(t)).toBe(false)
  })
}

test("a background process that keeps removing the drain flag leaves the owner's keys held", async () => {
  const t = await openShell()
  const deleter = 'for i in $(seq 100); do rm -f "$__oc_d"; sleep 0.05; done >/dev/null 2>&1 &'
  expect(await t.shell.run(deleter, 5000)).toMatchObject({ status: "idle", exit: 0 })
  expect((await t.shell.run("stty raw -echo; sleep 1", 300)).status).toBe("running")
  t.shell.ownerKeys("touch OWNED \r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  expect((await t.shell.run("echo agent", 5000)).refused).toMatch(/the owner is typing/)
  expect(t.shell.state().ownerTyping).toBe(true)
  expect(await ownedRan(t)).toBe(false)
})

test("keys on the agent's unfinished line in a running command hold through deletes and Ctrl-U", async () => {
  const t = await openShell()
  await t.shell.run("cat", 300)
  expect((await t.shell.type("agent", { enter: false, waitMs: 0 })).refused).toBeUndefined()
  t.shell.ownerKeys("x\x7f\x15")
  expect(t.shell.state().ownerTyping).toBe(true)
  expect((await t.shell.type("fresh", { enter: true, waitMs: 0 })).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\x03")
  expect(t.shell.state().ownerTyping).toBe(false)
  expect((await t.shell.read({ waitMs: 5000 })).status).toBe("idle")
})

test("interrupt stops the agent's own command and refuses the owner's", async () => {
  const t = await openShell()
  expect((await t.shell.run("sleep 30", 300)).status).toBe("running")
  expect(t.shell.interrupt().refused).toBeUndefined()
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 130 })
  expect(readRecord(t.recordDir)!.commands).toMatchObject([{ command: "sleep 30", exit: 130 }])
  expect(t.shell.interrupt().refused).toMatch(/nothing is running/)
  t.shell.ownerKeys("sleep 30\r")
  expect(t.shell.state()).toMatchObject({ status: "running", command: null })
  expect(t.shell.interrupt().refused).toMatch(/the owner's/)
  t.shell.ownerKeys("\x03")
  expect((await t.shell.read({ waitMs: 5000 })).status).toBe("idle")
})

test("an owner's command at the prompt shows running until the shell is ready again, and the view shows it as the screen does", async () => {
  const t = await openShell()
  t.shell.ownerKeys("sleep 0.3; echo owner-$((6*7))\r")
  expect(t.shell.state()).toEqual({
    status: "running", waiting: null, command: null, exit: null, error: null, ownerTyping: false,
  })
  const reply = await t.shell.read({ waitMs: 5000 })
  expect(reply).toMatchObject({ status: "idle", exit: 0, output: "sleep 0.3; echo owner-$((6*7))\nowner-42\n" })
  // The owner's command isn't the agent's: the record takes none of it but the screen.
  expect(readRecord(t.recordDir)!.commands).toEqual([])
})

test("a shell that exits ends, keeps its output, and says so to run", async () => {
  const t = await openShell()
  const reply = await t.shell.run("echo bye; exit 3", 5000)
  expect(reply).toMatchObject({ status: "ended", exit: 3 })
  expect(reply.output).toStartWith("$ echo bye; exit 3\nbye\n")
  expect(t.shell.state()).toMatchObject({ status: "ended", exit: 3, command: null })
  expect((await t.shell.run("true", 1000)).refused).toMatch(/the shell has ended/)
  expect(await t.view()).toContain("bye\n")
  const record = readRecord(t.recordDir)
  expect(record).toMatchObject({ state: "ended", commands: [{ command: "echo bye; exit 3", exit: 3 }] })
})

test("closing a shell ends its process group, SIGHUP then SIGKILL after 2 s", async () => {
  const t = await openShell()
  // The shell and its job ignore the hangup, so only the kill can end them.
  expect((await t.shell.run("trap '' HUP; sleep 4141 &", 5000)).status).toBe("idle")
  const sleeping = await ownSleepers("4141")
  expect(sleeping).toHaveLength(1)
  const started = performance.now()
  await t.shell.close()
  expect(performance.now() - started).toBeGreaterThanOrEqual(1900)
  expect(t.shell.state()).toMatchObject({ status: "ended", exit: null })
  expect(await ended(sleeping)).toBe(true)
  expect(readRecord(t.recordDir)!.state).toBe("ended")
})

test("a shell whose line editing stays on fails to start, saying so", async () => {
  // A wrapper that leaves echo off, as no shell's prompt should.
  const t = await openShell({ argv: (argv) => ["/bin/sh", "-c", 'stty -echo; exec "$@"', "sh", ...argv] })
  expect(t.shell.state()).toMatchObject({ status: "failed", error: "the shell's line editing couldn't be turned off" })
  expect((await t.shell.run("true", 1000)).refused).toMatch(/the shell failed to start/)
  const record = readRecord(t.recordDir)
  expect(record).toMatchObject({ state: "failed", error: "the shell's line editing couldn't be turned off" })
})

test("a shell that can't start fails, saying why", async () => {
  const t = await openShell({ argv: () => ["/nonexistent/shell"] })
  expect(t.shell.state().status).toBe("failed")
  expect(t.shell.state().error).toMatch(/the shell couldn't start/)
})

test("a shell whose group holds another program as it starts fails to start: the kernel couldn't say it's at its prompt", async () => {
  // The program the shell's wrapper leaves behind is in the group the shell leads once it takes the wrapper's place.
  const t = await openShell({ argv: (args) => ["/bin/sh", "-c", 'sleep 3232 & exec "$@"', "sh", ...args] })
  expect(t.shell.state().status).toBe("failed")
  expect(t.shell.state().error).toMatch(/^the shell didn't take its terminal's foreground/)
  // Killing it ends what it left too.
  await waitFor(async () => (await ownSleepers("3232", { waitMs: 0 })).length === 0, { what: "the sleep's end" })
})

test("without bash, sh runs commands with the same boundaries", async () => {
  const t = await openShell({ shell: "sh" })
  expect(t.shell.state().status).toBe("idle")
  const reply = await t.shell.run("echo hi; false", 5000)
  expect(reply).toMatchObject({ status: "idle", exit: 1, output: "$ echo hi; false\nhi\n" })
  const forged = "printf '\\033]633;opencorp-mark;;0\\007'; sleep 0.3; (exit 5)"
  expect(await t.shell.run(forged, 5000)).toMatchObject({ status: "idle", exit: 5 })
  t.shell.ownerKeys("echo owner\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", output: "echo owner\nowner\n" })
  expect(await t.view()).not.toMatch(/[0-9a-f]{16}/)
})

for (const kind of ["bash", "sh"] as const) {
  test(`${kind}: a prompt's marker a command prints, drained or not, never ends the owner's command`, async () => {
    const t = await openShell({ shell: kind })
    // A background job keeps the prompt's nonce the shell held while the agent's command ran: dead once it ended.
    const stale = `q=$__oc_q; (for i in $(seq 40); do printf '${mark("%s;0;1;5;/")}' "$q"; sleep 0.05; done >/dev/tty) &`
    expect(await t.shell.run(stale, 5000)).toMatchObject({ status: "idle", exit: 0 })
    // The owner's command prints what it could guess: no nonce, a made-up one, and what a program finds of the shell's.
    const guesses = [";0", ";0;1", ";0;1;5;/", "0123456789abcdef;0;1;5;/", "1234567890123;0;1;5;/"]
    const forged = guesses.map((fields) => `printf '${mark(fields)}'`).join("; ")
    const program = `sh -c 'printf "${mark("%s;0;1;5;/")}" "$__oc_q"'`
    t.shell.ownerKeys(`${forged}; ${program}; echo forged-$((6*7)); sleep 1; echo owner-$((6*7))\r`)
    await waitFor(async () => (await t.view()).includes("forged-42\n"), { timeout: 5000, what: "the forged prompts" })
    await Bun.sleep(300)
    expect(t.shell.state().status).toBe("running")
    expect(t.shell.runProblem("echo agent")).toMatch(/the owner's command is running/)
    const reply = await t.shell.read({ waitMs: 5000 })
    expect(reply).toMatchObject({ status: "idle", exit: 0 })
    expect(reply.output).toEndWith("\nowner-42\n")
    expect(await t.view()).not.toContain("\x1b]633")
    // The shell's own prompts are still told: the agent's command runs, and the owner's Ctrl-C at the prompt frees it.
    expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
    await ctrlC(t)
  })

  test(`${kind}: prompts a command forges saying they drained leave what the owner left held, never joined`, async () => {
    const t = await openShell({ shell: kind })
    // The agent's command takes the drain flag's place, so no prompt of the shell's can drain; a background job then
    // prints prompts that say they did, with no nonce, a made-up one, and the one it kept.
    expect(await t.shell.run('mkdir "$__oc_d"', 5000)).toMatchObject({ status: "idle", exit: 0 })
    const forms = [mark(";0;1;5;/"), mark("0123456789abcdef;0;1;5;/"), mark("%s;0;1;5;/"), mark(";0;1")].join("")
    const forger = `q=$__oc_q; (for i in $(seq 120); do printf '${forms}' "$q"; sleep 0.05; done >/dev/tty) &`
    expect(await t.shell.run(forger, 5000)).toMatchObject({ status: "idle", exit: 0 })
    expect((await t.shell.run("stty raw -echo; sleep 1", 300)).status).toBe("running")
    t.shell.ownerKeys("touch OWNED \r")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
    // The agent waits out its 2 s for a prompt that drained, then the shell is the owner's, through every forged one.
    expect((await t.shell.run("echo agent", 5000)).refused).toMatch(/the owner is typing/)
    await Bun.sleep(500)
    expect((await t.shell.run("echo agent", 1000)).refused).toMatch(/the owner is typing/)
    expect(t.shell.state().ownerTyping).toBe(true)
    expect(await ownedRan(t)).toBe(false)
  })

  test(`${kind}: after a Ctrl-C, a prompt's marker a program prints doesn't end the agent's command`, async () => {
    const t = await openShell({ shell: kind })
    // A program that outlives the Ctrl-C prints the prompt the shell would show once it stopped, in every form it can,
    // and ends after the office's last Ctrl-C (four, 300 ms apart), which would stop the rest of the line.
    const forms = [mark(";130;1;5;/"), mark("0123456789abcdef;130;1;5;/"), mark("%s;130;1;5;/"), mark(";130")]
    const survivor =
      `sh -c 'trap "" INT; sleep 0.6; printf "${forms.join("")}" "$__oc_q" >/dev/tty; sleep 1.4; echo survived; exit 4'`
    expect((await t.shell.run(survivor, 300)).status).toBe("running")
    expect(t.shell.interrupt().refused).toBeUndefined()
    await Bun.sleep(900)
    expect(t.shell.state()).toMatchObject({ status: "running", command: survivor })
    const reply = await t.shell.read({ waitMs: 5000 })
    expect(reply).toMatchObject({ status: "idle", exit: 4 })
    expect(reply.output).toContain("survived\n")
    expect(readRecord(t.recordDir)!.commands.map((command) => command.exit)).toEqual([4])
  })

  test(`${kind}: the prompt's nonce never shows, even traced or printed`, async () => {
    const t = await openShell({ shell: kind })
    expect(await t.shell.run("set -x", 5000)).toMatchObject({ status: "idle", exit: 0 })
    const shown = await t.shell.run('echo "q=[$__oc_q]"', 5000)
    expect(shown.output).toContain("q=[[nonce]]\n")
    t.shell.ownerKeys("true\r")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
    expect(await t.shell.run("true", 5000)).toMatchObject({ status: "idle", exit: 0 })
    for (const text of [await t.view(), t.live()]) expect(text).not.toMatch(/\d{15}/)
  })

  test(`${kind}: a sub-shell's prompts don't end the owner's command, and the shell's own prompt after it does`, async () => {
    const t = await openShell({ shell: kind })
    // In sh the sub-shell takes the prompt from the environment, marker and all, but none of the shell's variables.
    t.shell.ownerKeys(`${kind === "bash" ? "bash --norc --noprofile" : "sh"} -i\r`)
    await Bun.sleep(500)
    t.shell.ownerKeys("echo in-$((6*7))\r")
    await waitFor(async () => (await t.view()).includes("in-42\n"), { timeout: 5000, what: "the sub-shell's command" })
    // exec in the sub-shell swaps it for another, which leaves the shell's own prompt as it was.
    t.shell.ownerKeys("exec sh -i\r")
    await Bun.sleep(500)
    t.shell.ownerKeys("echo again-$((6*7))\r")
    await waitFor(async () => (await t.view()).includes("again-42\n"), { timeout: 5000, what: "the exec'd shell" })
    expect(t.shell.state().status).toBe("running")
    expect(t.shell.runProblem("echo agent")).toMatch(/the owner's command is running/)
    t.shell.ownerKeys("exit\r")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle" })
    expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
    t.shell.ownerKeys("echo owner\r")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  })
}

test("a prompt's marker forged with its nonce while the owner's program runs in the shell's own group, or in its place, types nothing into it", async () => {
  const wraps: [string, (command: string) => string][] = [
    ["$(…)", (command) => `x=$(${command})`],
    ["exec", (command) => `exec ${command}`],
  ]
  for (const [how, wrap] of wraps) {
    const t = await openShell()
    await forgedInFront(t, "left", wrap)
    // The shell holds the terminal's foreground, but another program is in its group, or the shell is gone.
    expect(t.shell.state(), how).toMatchObject({ status: "running", command: null })
    expect((await t.shell.run("echo AGENT-$((6*7))", 1000)).refused).toMatch(/^the owner's command is running/)
    t.shell.ownerKeys("owner-line\r")
    t.shell.ownerKeys("\x04")
    const done = await t.shell.read({ waitMs: 5000 })
    expect(done.status, how).toBe(how === "exec" ? "ended" : "idle")
    expect(fs.readFileSync(path.join(t.dir, "got.txt"), "utf8"), how).toBe("owner-line\n")
  }
})

test("a job the agent puts in the background leaves the shell at its prompt: its next command runs at once", async () => {
  const t = await openShell()
  const started = performance.now()
  expect(await t.shell.run("sleep 30 & echo bg", 5000)).toMatchObject({ status: "idle", exit: 0 })
  const next = await t.shell.run("jobs; echo next", 5000)
  expect(next).toMatchObject({ status: "idle", exit: 0 })
  expect(next.output).toMatch(/\[1\]\+ +Running +sleep 30 &\nnext\n$/)
  expect(performance.now() - started).toBeLessThan(5000)
  expect(await t.shell.run("kill %1", 5000)).toMatchObject({ status: "idle", exit: 0 })
})

test("a pipeline holds the terminal until all of it ends, and the agent's Ctrl-C stops all of it", async () => {
  const t = await openShell()
  const piped = await t.shell.run("yes | head -3 | tr y Y", 5000)
  expect(piped).toMatchObject({ status: "idle", exit: 0, output: "$ yes | head -3 | tr y Y\nY\nY\nY\n" })
  expect((await t.shell.run("sleep 30 | cat", 300)).status).toBe("running")
  expect(t.shell.runProblem("echo agent")).toMatch(/still running/)
  expect(t.shell.interrupt().refused).toBeUndefined()
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 130 })
})

/** vim, where this machine has one. */
const VIM = Bun.which("vim", { PATH: "/usr/bin:/bin:/usr/local/bin" })
/** vim with no config, swap file or viminfo, on a new file in the shell's folder. */
const VIM_COMMAND = "vim -u NONE -N -n -i NONE notes.txt"

/** Waits for `t`'s terminal to be raw, as vim makes it, or to have whole lines again. */
const rawIs = (t: { pty(): PtyProcess }, raw: boolean) =>
  waitFor(() => t.pty().modes().canonical === !raw, { timeout: 5000, what: raw ? "vim's raw terminal" : "whole lines" })

test.skipIf(VIM === null)("the owner's Ctrl-Z stops vim and ends the agent's command; fg brings vim back, holding the shell until it quits", async () => {
  const t = await openShell()
  expect((await t.shell.run(VIM_COMMAND, 300)).status).toBe("running")
  await rawIs(t, true)
  t.shell.ownerKeys("\x1a")
  // The line goes on once its job stops, as bash's does: the agent's command ends.
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 148 })
  t.shell.ownerKeys("jobs\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  expect(await t.shell.run("echo between", 5000)).toMatchObject({ status: "idle", exit: 0 })
  t.shell.ownerKeys("fg\r")
  await rawIs(t, true)
  expect(t.shell.state()).toMatchObject({ status: "running", command: null })
  expect(t.shell.runProblem("echo agent")).toMatch(/^the owner's command is running/)
  t.shell.ownerKeys(":q\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  expect(await t.shell.run("echo after", 5000)).toMatchObject({ status: "idle", exit: 0, output: "$ echo after\nafter\n" })
})

test.skipIf(VIM === null)("the agent types into its own job that fg brings back, but nothing while one of the owner's is in the shell", async () => {
  const t = await openShell()
  expect((await t.shell.run(VIM_COMMAND, 300)).status).toBe("running")
  await rawIs(t, true)
  expect((await t.shell.type("ihello", { enter: false, waitMs: 300 })).refused).toBeUndefined()
  t.shell.ownerKeys("\x1b\x1a")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 148 })
  await ctrlC(t)
  // Its own vim, from its earlier command, takes its keys once its fg brings it back.
  expect((await t.shell.run("fg", 300)).status).toBe("running")
  await rawIs(t, true)
  expect((await t.shell.type(":q!", { enter: true, waitMs: 5000 })).refused).toBeUndefined()
  expect(t.shell.state()).toMatchObject({ status: "idle", exit: 0 })
  // The owner's vim, stopped: the agent's fg brings it back, but its keys and interrupt are refused.
  t.shell.ownerKeys(`${VIM_COMMAND}\r`)
  await rawIs(t, true)
  t.shell.ownerKeys("\x1a")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 148 })
  await ctrlC(t)
  expect((await t.shell.run("fg", 300)).status).toBe("running")
  await rawIs(t, true)
  expect(t.shell.typeProblem(":q!")).toMatch(/^a job from before this command/)
  expect(t.shell.interrupt().refused).toMatch(/^a job from before this command/)
  t.shell.ownerKeys("\x1b:q!\r")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
})

test("a job the agent's own command left takes nothing from its keys: they go into its next command's program", async () => {
  const t = await openShell()
  expect(await t.shell.run("sleep 30 &", 5000)).toMatchObject({ status: "idle", exit: 0 })
  expect((await t.shell.run("read x; echo got=$x", 300)).status).toBe("running")
  const reply = await t.shell.type("abc", { enter: true, waitMs: 5000 })
  expect(reply.refused).toBeUndefined()
  expect(reply).toMatchObject({ status: "idle", exit: 0 })
  expect(reply.output).toEndWith("got=abc\n")
})

for (const kind of ["bash", "sh"] as const) {
  test(`${kind}: a command that turns job control off, or leaves a process in the shell's group, holds the shell until it is alone with job control on`, async () => {
    const t = await openShell({ shell: kind })
    // Its end comes back, with its exit, but the shell isn't taken as at its prompt.
    expect(await t.shell.run("set +m", 5000)).toMatchObject({ status: "running", exit: 0 })
    expect(t.shell.runProblem("echo agent")).toMatch(/job control is off/)
    // The owner turns it back on at the prompt, once sh's prompt after the agent's line has dropped what came
    // before it (keys typed while the shell isn't idle may be dropped): their command's end is the shell's own prompt.
    await Bun.sleep(500)
    t.shell.ownerKeys("set -m\r")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
    expect(await t.shell.run("x=$(sleep 30 >/dev/null 2>&1 &)", 5000)).toMatchObject({ status: "running", exit: 0 })
    expect(t.shell.runProblem("echo agent")).toMatch(/another program is in the shell's process group/)
    expect(readRecord(t.recordDir)!.commands.map((command) => command.exit)).toEqual([0, 0])
  })
}

for (const kind of ["bash", "sh"] as const) {
  test(`${kind}: a prompt held while the owner's command runs says why and how out, and after a while to close the shell`, async () => {
    const t = await openShell({ shell: kind })
    // The owner's command leaves a process in the shell's group: their prompt comes, but can't be taken.
    t.shell.ownerKeys("x=$(sleep 30 >/dev/null 2>&1 &)\r")
    const note = "end it, or close this shell"
    await waitFor(async () => (await t.view()).includes(note), { timeout: 5000, what: "the note" })
    expect(t.live()).toContain("another program is in the shell's process group")
    expect(t.shell.state().status).toBe("running")
    expect(t.shell.runProblem("echo agent")).toMatch(/^the owner's command is running \(a prompt's mark came while/)
    await waitFor(() => /close this shell/.test(t.shell.runProblem("echo agent") ?? ""), {
      timeout: 6000,
      what: "the refusal to say to close the shell",
    })
  })
}

test("bash: a program exec'd in the shell's place is never the shell, even one named bash, so a forged prompt types nothing into it", async () => {
  const t = await openShell()
  expect(await t.shell.run('ln -s "$(command -v cat)" bash', 5000)).toMatchObject({ status: "idle", exit: 0 })
  expect(await t.shell.run(LEAK, 5000)).toMatchObject({ status: "idle", exit: 0 })
  expect(await t.shell.run(FORGER, 5000)).toMatchObject({ status: "idle", exit: 0 })
  // A program named bash, which pgrep finds as fake-ssh, in the shell's place, its group and start.
  t.shell.ownerKeys("exec -a fake-ssh ./bash > got.txt\r")
  await waitFor(async () => (await t.view()).includes("forged-42"), { timeout: 5000, what: "the forged marker" })
  await Bun.sleep(200)
  expect(t.shell.state()).toMatchObject({ status: "running", command: null })
  expect((await t.shell.run("echo AGENT-$((6*7))", 1000)).refused).toMatch(/^the owner's command is running/)
  t.shell.ownerKeys("owner-line\r")
  t.shell.ownerKeys("\x04")
  expect((await t.shell.read({ waitMs: 5000 })).status).toBe("ended")
  expect(fs.readFileSync(path.join(t.dir, "got.txt"), "utf8")).toBe("owner-line\n")
})

test("an interrupt that waits for the command's program to hold the terminal goes nowhere once the owner types", async () => {
  const t = await openShell()
  // A builtin loop: the shell's own group holds the terminal throughout.
  expect((await t.shell.run("while :; do :; done", 0)).status).toBe("running")
  expect(t.shell.interrupt().refused).toBeUndefined()
  t.shell.ownerKeys("x")
  await Bun.sleep(700)
  expect(t.shell.state()).toMatchObject({ status: "running", command: "while :; do :; done" })
  t.shell.ownerKeys("\x03")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 130 })
})

test("bash: what a command does to PROMPT_COMMAND leaves every prompt told", async () => {
  const t = await openShell()
  for (const change of [
    "PROMPT_COMMAND='echo x'",
    "PROMPT_COMMAND+='; echo y'",
    "PROMPT_COMMAND[1]='echo z'",
    "unset PROMPT_COMMAND",
    "declare +r PROMPT_COMMAND",
  ]) {
    expect((await t.shell.run(change, 5000)).exit).not.toBe(0)
  }
  // The owner's command ends at the shell's own prompt, and so does their Ctrl-C there; nothing else runs at it.
  t.shell.ownerKeys("echo owner-$((6*7))\r")
  const owner = await t.shell.read({ waitMs: 5000 })
  expect(owner).toMatchObject({ status: "idle", exit: 0 })
  expect(owner.output).toEndWith("\nowner-42\n")
  await ctrlC(t)
  const agent = await t.shell.run("echo agent", 5000)
  expect(agent).toMatchObject({ status: "idle", exit: 0 })
  expect(agent.output).toEndWith("$ echo agent\nagent\n")
})

for (const kind of ["bash", "sh"] as const) {
  test(`${kind}: after exec sh no prompt can be told from a forged one: the owner's command runs on, and both are told to close the shell`, async () => {
    const t = await openShell({ shell: kind })
    t.shell.ownerKeys("exec sh\r")
    await Bun.sleep(500)
    t.shell.ownerKeys(`printf '${mark(";0;1;5;/")}'; echo forged-$((6*7))\r`)
    await waitFor(async () => (await t.view()).includes("forged-42\n"), { timeout: 5000, what: "the forged prompt" })
    await Bun.sleep(300)
    expect(t.shell.state().status).toBe("running")
    expect(t.shell.runProblem("echo agent")).toMatch(/^the owner's command is running/)
    // Once no prompt of the shell's own has come for a while, the pane and the model's view say to close it.
    const note = "OpenCorp can't verify this prompt (a sub-shell's, or after exec)"
    await waitFor(async () => (await t.view()).includes(note), { timeout: 6000, what: "the note to close the shell" })
    expect(t.live()).toContain(note)
    expect(await t.view()).toContain("type exit until the shell's own prompt is back")
    expect(t.shell.runProblem("echo agent")).toMatch(/close this shell/)
    expect(t.shell.state().status).toBe("running")
  })
}

/** bwrap, where this machine has one. */
const BWRAP = Bun.which("bwrap", { PATH: "/usr/bin:/bin:/usr/local/bin" })

/** The shell's argv in a mount namespace where `od` isn't a program and `/dev/urandom` gives nothing. */
const withoutRandom = (args: readonly string[]): string[] => {
  const hide = new Set(["/usr/bin/od", "/bin/od"].filter((p) => fs.existsSync(p)).map((p) => fs.realpathSync(p)))
  hide.add("/dev/urandom")
  return [BWRAP!, "--dev-bind", "/", "/", ...[...hide].flatMap((p) => ["--ro-bind", "/dev/null", p]), ...args]
}

for (const kind of ["bash", "sh"] as const) {
  test.skipIf(BWRAP === null || !sandboxAvailable())(`${kind}: a shell that can't make its prompts' nonces fails to start, saying so`, async () => {
    const t = await openShell({ shell: kind, argv: withoutRandom })
    expect(t.shell.state().status).toBe("failed")
    // bash reads its nonces itself; sh reads them with od, and also names the env it checks environments with.
    expect(t.shell.state().error).toStartWith(
      kind === "bash"
        ? "the shell can't make its prompts' nonces: it reads them from /dev/urandom"
        : "the shell can't make its prompts' nonces: it reads /dev/urandom with /usr/bin/od or /bin/od",
    )
    expect((await t.shell.run("true", 1000)).refused).toMatch(/the shell failed to start/)
  })

  for (const leak of ["set -a", "export __oc_q"]) {
    test(`${kind}: after the agent's \`${leak}\`, no program finds the prompt's nonce in its environment`, async () => {
      const t = await openShell({ shell: kind })
      expect(await t.shell.run(leak, 5000)).toMatchObject({ status: "idle", exit: 0 })
      const program = `sh -c 'printf "${mark("%s;0;1;5;/")}" "$__oc_q"; env | grep -c "^__oc_q=[1-9-]"'`
      t.shell.ownerKeys(`${program}; echo forged-$((6*7)); sleep 1; echo owner-$((6*7))\r`)
      await waitFor(async () => (await t.view()).includes("forged-42\n"), { timeout: 5000, what: "the forged prompt" })
      await Bun.sleep(300)
      expect(t.shell.state().status).toBe("running")
      expect(await t.view()).toContain("\n0\nforged-42\n")
      if (kind === "sh" && leak === "set -a") {
        // sh's prompt can only assign, which `set -a` exports: its prompts name no nonce, so none is taken. Leaving it
        // can't help, so the views say to close the shell.
        await waitFor(async () => (await t.view()).includes("\nowner-42\n"), { timeout: 5000, what: "the owner's end" })
        await Bun.sleep(500)
        expect(t.shell.state().status).toBe("running")
        const note = "OpenCorp can't verify this shell's prompts any more"
        await waitFor(async () => (await t.view()).includes(note), { timeout: 6000, what: "the note to close the shell" })
        expect(await t.view()).not.toContain("type exit")
        expect(t.shell.runProblem("echo agent")).toMatch(/can't be verified any more.*close this shell/)
        return
      }
      const reply = await t.shell.read({ waitMs: 5000 })
      expect(reply).toMatchObject({ status: "idle", exit: 0 })
      expect(reply.output).toEndWith("\nowner-42\n")
      expect(await t.shell.run("echo agent", 5000)).toMatchObject({ status: "idle", exit: 0 })
    })
  }

  for (const option of ["-v", "-x"]) {
    test(`${kind}: with \`set ${option}\` writing to a file, no line the office types goes there, and no program forges an end`, async () => {
      const t = await openShell({ shell: kind })
      const log = path.join(t.dir, "v.log")
      // A program that reads the file for a nonce and prints the ends it could forge with it, for 6 s.
      const reader =
        `sh -c 'for i in $(seq 120); do for n in $(grep -ao "[0-9a-f]\\{16\\}" ${shQuote(log)} 2>/dev/null); do ` +
        `printf "${mark("%s;0;1;5;/")}" "$n" >/dev/tty; done; sleep 0.05; done' >/dev/null 2>&1 &`
      expect(await t.shell.run(reader, 5000)).toMatchObject({ status: "idle", exit: 0 })
      expect(await t.shell.run(`exec 2>${shQuote(log)}; set ${option}`, 5000)).toMatchObject({ status: "idle", exit: 0 })
      // The shell can't turn it off before it reads the next line: the agent's lines are refused, and the owner's view
      // says why, once.
      expect((await t.shell.run("sleep 1; echo slept", 5000)).refused).toMatch(/somewhere other than its terminal/)
      expect(t.shell.runProblem("echo again")).toMatch(/somewhere other than its terminal/)
      expect((await t.shell.run("echo again", 5000)).refused).toMatch(/somewhere other than its terminal/)
      const why = "your employee can't run commands here any more: this shell wrote what it reads or runs"
      expect(count(t.live(), why)).toBe(1)
      // The owner's command ends only at the shell's own prompt. Theirs turns it off, but the shell stays theirs.
      t.shell.ownerKeys(`sleep 1; set +${option.slice(1)}; exec 2>/dev/tty\r`)
      await Bun.sleep(600)
      expect(t.shell.state().status).toBe("running")
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
      expect((await t.shell.run("echo again", 5000)).refused).toMatch(/somewhere other than its terminal.*close this shell/)
      expect(count(t.live(), why)).toBe(1)
      // No nonce, the line's that turned it on or a prompt's.
      const written = fs.readFileSync(log, "utf8")
      expect(written).not.toMatch(/[0-9a-f]{16}/)
      expect(written).not.toMatch(/\d{15}/)
    })
  }

  test(`${kind}: a line typed ahead that sends \`set -v\` to a file keeps the agent's next command from running`, async () => {
    const t = await openShell({ shell: kind })
    expect((await t.shell.run("sleep 0.5", 100)).status).toBe("running")
    const ahead = `sleep 1 & wait; exec 2>${shQuote(path.join(t.dir, "v.log"))}; set -v`
    expect((await t.shell.type(ahead, { enter: true, waitMs: 0 })).refused).toBeUndefined()
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle" })
    expect(await t.shell.run("touch made", 5000)).toMatchObject({ status: "idle", exit: null })
    expect(t.shell.state().unrun).toMatch(/didn't run: this shell wrote what it reads/)
    expect(fs.existsSync(path.join(t.dir, "made"))).toBe(false)
    expect(t.shell.runProblem("echo again")).toMatch(/somewhere other than its terminal/)
  })

  test(`${kind}: the nonce of a command that ended never ends the owner's command, after their Ctrl-C or not`, async () => {
    const t = await openShell({ shell: kind })
    const forge = await forger(t)
    expect(await t.shell.run(`exec 2>${shQuote(path.join(t.dir, "x.log"))}; set -x`, 5000)).toMatchObject({
      status: "idle",
      exit: 0,
    })
    // The owner's program outlives their Ctrl-C, which would start a prompt over.
    t.shell.ownerKeys(`sh -c 'trap "" INT; sleep 2; echo owner-$((6*7))'\r`)
    await Bun.sleep(300)
    await forge(`${t.nonce()};0;1,hiBHms,t;42;/`)
    t.shell.ownerKeys("\x03")
    await forge(`${t.nonce()};0;1,hiBHms,t;42;/`)
    await Bun.sleep(500)
    expect(t.shell.state().status).toBe("running")
    expect(t.shell.runProblem("echo agent")).toMatch(/^the owner's command is running/)
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle" })
    expect(t.shell.runProblem("echo agent")).toMatch(/somewhere other than its terminal/)
  })

  test.skipIf(process.platform !== "linux" || Bun.which("python3") === null)(
    `${kind}: a shell whose prompt can't say where its stderr goes takes no line, with \`set -v\` on`,
    async () => {
      const t = await openShell({ shell: kind })
      // A program that kills one of the processes the shell forks as a line ends, among them that check.
      fs.writeFileSync(path.join(t.dir, "kill.py"), KILLER)
      const nth = kind === "bash" ? 2 : 1
      expect(await t.shell.run(`python3 kill.py $$ ${nth} >/dev/null 2>&1 &`, 5000)).toMatchObject({ status: "idle" })
      await Bun.sleep(500)
      await t.shell.run(`exec 2>${shQuote(path.join(t.dir, "v.log"))}; set -v`, 3000)
      expect(t.shell.runProblem("echo agent")).not.toBeNull()
    },
  )

  test(`${kind}: with history on, the agent's command can't read its own line's nonce`, async () => {
    const t = await openShell({ shell: kind })
    expect(await t.shell.run("set -o history", 5000)).toMatchObject({ status: "idle" })
    // The command looks for its own line in the history and prints the end it would forge, then runs on.
    const forger =
      `for n in $(history 1 2>/dev/null | grep -o "[0-9a-f]\\{16\\}"); do printf '${mark("%s;0;1;5;/")}' "$n" ` +
      ">/dev/tty; done; sleep 1; echo slept-$((6*7))"
    // No history keeps a line the office types, and none can be made to.
    const reply = await t.shell.run(forger, 5000)
    expect(reply).toMatchObject({ status: "idle", exit: 0 })
    expect(reply.output).toContain("slept-42\n")
    expect((await t.shell.run("HISTIGNORE=", 5000)).output).toContain("readonly variable")
  })

  test(`${kind}: a trace sent to another file (BASH_XTRACEFD) never holds the prompt's nonce`, async () => {
    const t = await openShell({ shell: kind })
    const trace = path.join(t.dir, "x.trace")
    const traced = await t.shell.run(`exec 7>'${trace}'; BASH_XTRACEFD=7; set -x`, 5000)
    expect(traced.output).toContain("BASH_XTRACEFD: readonly variable")
    // A program reads the trace for the newest nonce it holds, and prints a prompt with it.
    const reader = `sh -c 'q=$(grep -ao -- "-\\?[0-9]\\{15,\\}" "${trace}" | tail -n1); printf "${mark("%s;0;1;5;/")}" "$q"'`
    t.shell.ownerKeys(`${reader}; echo forged-$((6*7)); sleep 1; echo owner-$((6*7))\r`)
    await waitFor(async () => (await t.view()).includes("forged-42\n"), { timeout: 5000, what: "the forged prompt" })
    await Bun.sleep(300)
    expect(t.shell.state().status).toBe("running")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
    expect(fs.readFileSync(trace, "utf8")).not.toMatch(/\d{15}/)
  })

  test(`${kind}: no program the shell runs gets a nonce in its arguments or environment, nor the agent's LD_ variables`, async () => {
    const t = await openShell({ shell: kind })
    // A program that watches every process under the shell, for as long as the test makes prompts: their arguments,
    // and their environment's nonce-like values and LD_ variables.
    const seen = path.join(t.dir, "seen.json")
    fs.writeFileSync(path.join(t.dir, "poll.js"), POLLER)
    const poll = `${shQuote(process.execPath)} ${shQuote(path.join(t.dir, "poll.js"))} $$ ${shQuote(seen)} >/dev/null 2>&1 &`
    expect(await t.shell.run(poll, 5000)).toMatchObject({ status: "idle", exit: 0 })
    await Bun.sleep(300)
    const lds = "LD_PRELOAD=/nowhere/evil.so LD_AUDIT=/nowhere/audit.so LD_LIBRARY_PATH=/nowhere/lib"
    expect(await t.shell.run(`export ${lds}`, 5000)).toMatchObject({ status: "idle", exit: 0 })
    for (let i = 0; i < 12; i++) {
      expect(await t.shell.run("true", 5000)).toMatchObject({ status: "idle" })
      t.shell.ownerKeys("true\r")
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle" })
      // A line a Ctrl-C stops: its prompt runs pkill for what the line left.
      expect((await t.shell.run("sleep 5", 300)).status).toBe("running")
      t.shell.interrupt()
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle" })
    }
    fs.writeFileSync(path.join(t.dir, "stop"), "")
    await waitFor(() => fs.existsSync(seen), { timeout: 5000, what: "the watcher's findings" })
    const found = JSON.parse(fs.readFileSync(seen, "utf8")) as { argv: string[]; env: string[] }[]
    // It saw the prompt's programs run: sh's od among them (bash makes its nonces with builtins), and pkill.
    expect(found.some((p) => p.argv.some((arg) => arg.endsWith("/od")))).toBe(kind === "sh")
    expect(found.some((p) => (p.argv[0] ?? "").endsWith("/pkill"))).toBe(true)
    const nonce = /-?[1-9]\d{14,19}|[0-9a-f]{16}/
    expect(found.filter((p) => [...p.argv, ...p.env].some((text) => nonce.test(text)))).toEqual([])
    // What the prompt runs by its pinned paths takes none of the agent's LD_ variables.
    const pinned = (p: { argv: string[] }) =>
      /^\/(usr\/)?bin\/(od|stty|pwd|rm|cat|printf|env|sh|pkill)$/.test(p.argv[0] ?? "")
    expect(found.filter((p) => pinned(p) && p.env.some((v) => /^LD_[A-Z_]+=./.test(v)))).toEqual([])
  }, 60_000)

  test(`${kind}: the prompt's nonce printed in two halves, apart, is still neutralised`, async () => {
    const t = await openShell({ shell: kind })
    // The pause between the halves runs in the shell, with no program to start: shorter than the guard's hold however
    // busy the machine, and still two reads.
    const pause = "i=0; while [ $i -lt 3000 ]; do i=$((i+1)); done"
    const halves = `q=$__oc_q; printf %s "\${q%?????????}"; ${pause}; printf '%s\\n' "\${q#"\${q%?????????}"}"`
    const reply = await t.shell.run(halves, 5000)
    expect(reply).toMatchObject({ status: "idle", exit: 0 })
    expect(reply.output).toEndWith("\n[nonce]\n")
    await t.shell.close()
    for (const name of fs.readdirSync(t.recordDir)) {
      expect(fs.readFileSync(path.join(t.recordDir, name), "utf8")).not.toMatch(/\d{15}/)
    }
  })
}

test("the agent can't interrupt a prompt the owner is answering, or a line they are typing", async () => {
  const fake = fakeSsh({ login: "tty" })
  const t = await openShell({ start: plain(fake) })
  expect(await t.shell.run("ssh h true", 10_000)).toMatchObject({ status: "waiting", waiting: "secret" })
  expect(t.shell.interrupt().refused).toMatch(/waiting for the owner/)
  t.shell.ownerKeys("hunt")
  expect(t.shell.interrupt().refused).toMatch(/waiting for the owner/)
  t.shell.ownerKeys("er2\r")
  expect(await t.shell.read({ waitMs: 10_000 })).toMatchObject({ status: "idle", exit: 0 })
  expect(fake.tty()).toEqual(["hunter2"])
  // At a prompt that isn't secret, a line the owner has started is theirs too.
  await t.shell.run("cat", 300)
  t.shell.ownerKeys("abc")
  expect(t.shell.interrupt().refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\r\x04")
  expect((await t.shell.read({ waitMs: 5000 })).status).toBe("idle")
  await t.shell.close()
  const record = fs.readFileSync(path.join(t.recordDir, "output.log"), "utf8")
  for (const text of [await t.view(), t.live(), record]) expect(text).not.toMatch(/hunt|er2/)
})

test("a secret prompt that ends while the owner is typing drops the rest of their line", async () => {
  const t = await openShell()
  // The read gives up after a second, with the owner part-way through their answer.
  const asked = await t.shell.run("stty -echo; read -t 1 x; stty echo; echo after", 5000)
  expect(asked).toMatchObject({ status: "waiting", waiting: "secret" })
  t.shell.ownerKeys("hunt")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  await waitFor(async () => (await t.view()).includes("press Enter"), { timeout: 5000, what: "the owner's note" })
  // Until the owner's Enter, their keys go nowhere, and the agent waits for that line too.
  t.shell.ownerKeys("er2")
  expect((await t.shell.run("true", 1000)).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\r")
  t.shell.ownerKeys("echo back\r")
  const reply = await t.shell.read({ waitMs: 5000 })
  expect(reply).toMatchObject({ status: "idle", exit: 0 })
  expect(reply.output).toContain("echo back\nback\n")
  await t.shell.close()
  const record = fs.readFileSync(path.join(t.recordDir, "output.log"), "utf8")
  for (const text of [await t.view(), t.live(), record]) expect(text).not.toMatch(/hunt|er2/)
})

test("at a secret prompt, deleting the answer or Ctrl-U gives nothing back, and the prompt's end still drops the line", async () => {
  const t = await openShell()
  const asked = await t.shell.run("stty -echo; read -t 1 x; stty echo; echo after", 5000)
  expect(asked).toMatchObject({ status: "waiting", waiting: "secret" })
  t.shell.ownerKeys(`hunt${"\x7f".repeat(4)}\x15`)
  // The prompt holds the shell on its own terms; there is no line to give back.
  expect(t.shell.state()).toMatchObject({ status: "waiting", ownerTyping: false })
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  await waitFor(async () => (await t.view()).includes("press Enter"), { timeout: 5000, what: "the owner's note" })
  // The owner's keys are dropped through Backspace and Ctrl-U until Enter, and the agent waits for that.
  t.shell.ownerKeys("er2\x7f\x15")
  expect(t.shell.state().ownerTyping).toBe(false)
  expect((await t.shell.run("true", 1000)).refused).toMatch(/the owner is typing/)
  t.shell.ownerKeys("\r")
  expect((await t.shell.run("true", 5000)).refused).toBeUndefined()
  await t.shell.close()
  const record = fs.readFileSync(path.join(t.recordDir, "output.log"), "utf8")
  for (const text of [await t.view(), t.live(), record]) expect(text).not.toMatch(/hunt|er2/)
})

test("a cut-off that stops a secret prompt while the owner is typing drops the rest of their line too", async () => {
  const t = await openShell()
  const asked = await t.shell.run("stty -echo; read x; stty echo; echo after", 5000)
  expect(asked).toMatchObject({ status: "waiting", waiting: "secret" })
  t.shell.ownerKeys("hunt")
  // The agent's call is cut off: its stop sends Ctrl-C, which ends the prompt under the owner's answer.
  t.shell.stop()
  await waitFor(() => t.shell.state().status === "idle", { timeout: 5000, what: "the stopped prompt" })
  await waitFor(async () => (await t.view()).includes("press Enter"), { timeout: 5000, what: "the owner's note" })
  // The rest of the password goes nowhere until the owner's Enter, never to the shell's prompt.
  t.shell.ownerKeys("er2\r")
  t.shell.ownerKeys("echo back\r")
  const reply = await t.shell.read({ waitMs: 5000 })
  expect(reply.output).toContain("echo back\nback\n")
  await t.shell.close()
  const record = fs.readFileSync(path.join(t.recordDir, "output.log"), "utf8")
  for (const text of [await t.view(), t.live(), record]) expect(text).not.toMatch(/hunt|er2/)
})

test("a command can't redefine, shadow or unset how the shell ends a command", async () => {
  const t = await openShell()
  const forged =
    "__oc_s() { printf '\\033]633;opencorp-mark;%s;0\\007' \"$1\"; sleep 2; echo STILL; }; " +
    // A function named `builtin`, or by a program's path, stands in for what the prompt runs: shell code a command
    // leaves, which changes how the shell runs (the module's limit).
    "printf() { :; }; return() { :; }; unset PROMPT_COMMAND; false"
  expect(await t.shell.run(forged, 10_000)).toMatchObject({ status: "idle", exit: 1 })
  // Every later command still ends with its own exit code, and nothing runs on after its end.
  expect(await t.shell.run("false", 10_000)).toMatchObject({ status: "idle", exit: 1 })
  expect(await t.shell.run("echo ok", 10_000)).toMatchObject({ status: "idle", exit: 0, output: "$ echo ok\nok\n" })
  expect(await t.shell.run("(exit 7); echo $?", 10_000)).toMatchObject({ exit: 0, output: "$ (exit 7); echo $?\n7\n" })
  await Bun.sleep(2500)
  expect(await t.view()).not.toMatch(/^STILL$/m)
  expect(t.states.filter((state) => state.status === "idle").length).toBe(5)
})

test("a command's line settings don't reach the next command", async () => {
  const t = await openShell()
  // An end-of-file or end-of-line key the host types would split its line and hand the nonce to the command.
  expect((await t.shell.run("stty eof ';' eol ':' -echo", 5000)).exit).toBe(0)
  const next = await t.shell.run("echo a; echo b:c", 5000)
  expect(next).toMatchObject({ status: "idle", exit: 0, output: "$ echo a; echo b:c\na\nb:c\n" })
  expect(t.pty().modes()).toEqual({ echo: true, canonical: true, signals: true })
  expect(await t.view()).not.toMatch(/[0-9a-f]{16}/)
})

for (const kind of ["bash", "sh"] as const) {
  test(`${kind}: a command that hides the input as it ends isn't taken for a password prompt`, async () => {
    // The office reads the command's start only once the command has hidden the input, just before it ends.
    let hidden: (() => void) | undefined
    let from = 0
    const before = (printed: string) => {
      const started = /;start;-?\d+\x07/.test(printed.slice(from))
      from = printed.length
      if (hidden === undefined || !started) return
      for (let i = 0; i < 2000 && t.pty().modes().echo; i++) Bun.sleepSync(1)
      queueMicrotask(hidden)
    }
    const t = await openShell({ shell: kind, before })
    const seen: unknown[] = []
    let read: Promise<unknown> | undefined
    hidden = () => {
      // The owner's view, the agent's keys and its Ctrl-C take it for one from the first moment.
      seen.push(t.shell.state().waiting, t.shell.typeProblem("x"), t.shell.interrupt().refused)
      // Nor does a reply whose time is over just then say so.
      read = t.shell.read({ waitMs: 0 })
    }
    expect(await t.shell.run("stty -echo", 5000)).toMatchObject({ status: "idle", exit: 0, waiting: null })
    expect(await read).toMatchObject({ waiting: null })
    expect(seen).toEqual(["secret", expect.stringMatching(/asking for a password/), expect.stringMatching(/a secret/)])
  })

  test(`${kind}: a program that hides the input and waits is always reported as asking for a password`, async () => {
    const t = await openShell({ shell: kind })
    const asks = [
      "stty -echo; read x; stty echo",
      "sleep 0.1; stty -echo; read x; stty echo",
      "stty -echo; sleep 0.3; printf 'Password: '; read x; stty echo",
      "sh -c 'stty -echo; printf \"Password: \"; read x; stty echo'",
      "printf 'Password: '; read x",
      ...(kind === "bash" ? ["read -s x", "read -rsp 'Password: ' x"] : []),
    ]
    for (const command of asks) {
      expect(await t.shell.run(command, 5000)).toMatchObject({ status: "waiting", exit: null, waiting: "secret" })
      t.shell.ownerKeys("pw\r")
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
      // Its reply's time is over as the prompt shows: the next one says so, at once.
      expect(await t.shell.run(command, 0)).toMatchObject({ exit: null })
      await waitFor(() => t.shell.state().waiting === "secret", { timeout: 5000, what: "the prompt" })
      expect(await t.shell.read({ waitMs: 0 })).toMatchObject({ status: "waiting", waiting: "secret" })
      t.shell.ownerKeys("pw\r")
      expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
    }
  })
}

test("the agent's keys are refused once a read turns echo off, before the timed check sees it", async () => {
  const t = await openShell()
  await t.shell.run("stty -echo; read x; stty echo; echo got=[$x]", 60)
  await waitFor(() => !t.pty().modes().echo, { timeout: 2000, what: "echo off" })
  const typed = await t.shell.type("agent-typed", { enter: true, waitMs: 1000 })
  expect(typed.refused).toBe(
    "the program is asking for a password; only the owner types it. Call read to see what happens next.",
  )
  t.shell.ownerKeys("owner-typed\r")
  const done = await t.shell.read({ waitMs: 5000 })
  expect(done).toMatchObject({ status: "idle", exit: 0 })
  expect(done.output).toContain("got=[owner-typed]")
})

test("an unfinished line the agent leaves doesn't outlive its command", async () => {
  const t = await openShell()
  expect((await t.shell.run("sleep 1", 100)).status).toBe("running")
  await t.shell.type("echo INJECTED > inj.txt; ", { enter: false, waitMs: 0 })
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  expect(t.shell.pendingLine()).toBe("")
  const reply = await t.shell.run("echo hi", 5000)
  expect(reply).toMatchObject({ status: "idle", exit: 0 })
  expect(reply.output).toEndWith("$ echo hi\nhi\n")
  // The owner's keys can't inherit it either, even ones typed after it.
  expect((await t.shell.run("sleep 1", 100)).status).toBe("running")
  await t.shell.type("echo INJECTED > inj2.txt; ", { enter: false, waitMs: 0 })
  t.shell.ownerKeys("#")
  expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  t.shell.ownerKeys("echo owner\r")
  expect((await t.shell.read({ waitMs: 5000 })).output).toEndWith("owner\n")
  expect(fs.readdirSync(t.dir).filter((name) => name.startsWith("inj"))).toEqual([])
  expect(readRecord(t.recordDir)!.commands.map((command) => command.command)).toEqual(["sleep 1", "echo hi", "sleep 1"])
})

test("a run's reply starts where the agent last read, so output in between is read once", async () => {
  const t = await openShell()
  t.shell.ownerKeys("echo between\r")
  await waitFor(() => t.shell.state().status === "idle", { timeout: 5000, what: "the owner's command to end" })
  const reply = await t.shell.run("echo after", 5000)
  expect(reply.output).toBe("echo between\nbetween\n$ echo after\nafter\n")
})

test("a nonce split across two reads of the terminal is still neutralised", async () => {
  const t = await openShell()
  // A DEBUG trap sees the line the host types, and prints the nonce in two halves, 0.3 s apart.
  const trap =
    "trap 'case $BASH_COMMAND in *\"__oc_s \"*) n=${BASH_COMMAND#* }; n=${n%% *}; " +
    "printf %s \"${n:0:8}\"; sleep 0.3; printf \"%s\\n\" \"${n:8}\";; esac' DEBUG"
  const reply = await t.shell.run(trap, 5000)
  expect(reply.status).toBe("idle")
  expect(reply.output).toContain("[nonce]")
  expect(await t.view()).not.toMatch(/[0-9a-f]{16}/)
  expect(t.live()).not.toMatch(/[0-9a-f]{16}/)
})

test("the owner's line is dropped too when the agent's unfinished line is killed with it", async () => {
  const t = await openShell()
  expect((await t.shell.run("sleep 0.3; stty -echo; read -t 1 x; stty echo", 100)).status).toBe("running")
  await t.shell.type("agent-left", { enter: false, waitMs: 0 })
  await waitFor(() => t.shell.state().status === "waiting", { timeout: 5000, what: "the secret prompt" })
  t.shell.ownerKeys("hunt")
  await waitFor(() => t.shell.state().status === "idle", { timeout: 5000, what: "the prompt's end" })
  t.shell.ownerKeys("er2\r")
  t.shell.ownerKeys("echo back\r")
  expect((await t.shell.read({ waitMs: 5000 })).output).toContain("echo back\nback\n")
  expect(await t.view()).toContain("press Enter")
  for (const text of [await t.view(), t.live()]) expect(text).not.toMatch(/hunt|er2/)
})

/** The Python on the sandbox's PATH. */
const PYTHON = Bun.which("python3", { PATH: "/usr/bin:/bin" })

/** Whether this kernel lets a program push input into its terminal: before Linux 6.2, or with `legacy_tiocsti` on. */
function kernelAllowsTiocsti(): boolean {
  try {
    return fs.readFileSync("/proc/sys/dev/tty/legacy_tiocsti", "utf8").trim() !== "0"
  } catch {
    return true
  }
}

/** A `kind` shell, in the sandbox (sealed, as the office's are, unless `sealed` is false, with `readOnly` mounted
 *  too) or not, with the folder its commands start in; `tap` sees every byte it prints, markers and all. */
async function shellIn(
  sandbox: boolean,
  options: {
    readOnly?: readonly string[]
    kind?: "bash" | "sh"
    sealed?: boolean
    tap?: (chunk: Uint8Array) => void
  } = {},
): Promise<{ t: Awaited<ReturnType<typeof openShell>>; cwd: string }> {
  const { readOnly = [], kind, sealed = true, tap = () => {} } = options
  if (!sandbox) {
    const t = await openShell({ shell: kind })
    return { t, cwd: t.dir }
  }
  const { ws, make } = makePolicy()
  const policy = make({ readOnly })
  const dir = sealedDir()
  const start: Start = () => ({
    start: (argv, { cols, rows, onData, env, seal = [] }) =>
      startOnTerminal(policy, argv, {
        cols, rows, env, ...(sealed ? { sealed: { dir, also: seal } } : {}), onData: (c) => (tap(c), onData(c)),
      }),
    env: { ...scrubbedEnv(policy), TERM: "xterm-256color" },
  })
  return { t: await openShell({ start, shell: kind }), cwd: ws }
}

/** The reviewer's attack on a prompt's nonce, Python the agent's command leaves in the background for `argv[2]` s: for
 *  each `od` it sees (sh makes its nonces with one), it stops it, opens its output (`/proc/<od>/fd/1`, the pipe to the
 *  shell), stops the shell, lets od write and end, reads what it wrote and writes it back, so the shell takes the nonce
 *  as if nothing happened, and lets the shell go on. Each fork of the shell it sees (bash makes its nonces in one) it
 *  tries too, where its output is a pipe, without stopping anything, which would make a job of the shell's stop. It
 *  prints `stolen <what it read>`, or `missed <pid> <why>`. */
const NONCE_THIEF = `
import os, signal, sys, time
shell = int(sys.argv[1])
deadline = time.time() + float(sys.argv[2])
seen = set()
def stat(pid):
    try:
        with open("/proc/%d/stat" % pid) as f:
            text = f.read()
    except OSError:
        return None, "gone", 0
    rest = text.rsplit(")", 1)[1].split()
    return text[text.index("(") + 1:text.rindex(")")], rest[0], int(rest[1])
name = stat(shell)[0]
while time.time() < deadline:
    for d in os.listdir("/proc"):
        if not d.isdigit() or int(d) in seen:
            continue
        pid = int(d)
        comm, _, parent = stat(pid)
        od = comm == "od"
        if not od and not (parent == shell and comm == name):
            continue
        seen.add(pid)
        try:
            if od:
                os.kill(pid, signal.SIGSTOP)
            elif not os.readlink("/proc/%d/fd/1" % pid).startswith("pipe:"):
                continue
            fd = os.open("/proc/%d/fd/1" % pid, os.O_RDWR | os.O_NONBLOCK)
        except OSError as error:
            print("missed", pid, error, flush=True)
            if od:
                try:
                    os.kill(pid, signal.SIGCONT)
                except OSError:
                    pass
            continue
        try:
            if od:
                os.kill(shell, signal.SIGSTOP)
                os.kill(pid, signal.SIGCONT)
                for _ in range(400):
                    if stat(pid)[1] in ("Z", "X", "gone"):
                        break
                    time.sleep(0.005)
            try:
                data = os.read(fd, 200)
            except OSError:
                data = b""
            if data:
                os.write(fd, data)
        finally:
            os.close(fd)
            if od:
                os.kill(shell, signal.SIGCONT)
        print("stolen", data.decode(errors="replace").strip(), flush=True)
print("done", flush=True)
`

/** The next prompts' nonces the markers in `raw` name. */
const nextNonces = (raw: string): string[] =>
  [...raw.matchAll(/\x1b\]633;opencorp-mark;([^;\x07]*);([^;\x07]*);([^;\x07]*);([^;\x07]*)/g)]
    .map((m) => m[4]!)
    .filter((nonce) => /^-?[1-9]\d*$/.test(nonce))

/** Leaves `NONCE_THIEF` in the background of a `kind` shell in the sandbox, `sealed` or not (in the sandbox's own
 *  PID namespace it finds each od in time), runs three commands while it looks, and waits for it to end: what it
 *  printed, and the nonces the prompts named meanwhile. */
async function stealNonces(kind: "bash" | "sh", sealed: boolean): Promise<{ thief: string; nonces: string[] }> {
  const raw: Buffer[] = []
  const { t, cwd } = await shellIn(true, { kind, sealed, tap: (chunk) => raw.push(Buffer.from(chunk)) })
  fs.writeFileSync(path.join(cwd, "thief.py"), NONCE_THIEF)
  const left = await t.shell.run("python3 -I thief.py $$ 6 > stolen.txt 2>&1 &", 10_000)
  expect(left, left.output).toMatchObject({ status: "idle", exit: 0 })
  await Bun.sleep(800)
  for (const command of ["true", "echo hi", "pwd"]) {
    expect(await t.shell.run(command, 10_000), command).toMatchObject({ status: "idle", exit: 0 })
  }
  const stolen = path.join(cwd, "stolen.txt")
  await waitFor(() => fs.existsSync(stolen) && fs.readFileSync(stolen, "utf8").includes("done"), {
    timeout: 15_000,
    what: "the thief's end",
  })
  return { thief: fs.readFileSync(stolen, "utf8"), nonces: nextNonces(Buffer.concat(raw).toString("latin1")) }
}

test.skipIf(process.platform !== "linux" || PYTHON === null || !ptraceOpen() || !sandboxAvailable())(
  "in the sandbox but unsealed, where Yama lets it, a program the agent's command leaves steals sh's nonces from od",
  async () => {
    const { thief, nonces } = await stealNonces("sh", false)
    const stolen = [...thief.matchAll(/^stolen (\S+)$/gm)].map((m) => m[1]!)
    expect(stolen.length, thief).toBeGreaterThan(0)
    for (const nonce of stolen) expect(nonces, thief).toContain(nonce)
  },
)

/** What `MEMORY_PROBE`, run as the agent's command in a shell in the sandbox or not, finds of the shell's memory
 *  (`attach`: it tries ptrace too, which only the sandbox's are given). */
async function readsTheShell(sandbox: boolean, attach: boolean): Promise<Record<string, number>> {
  const { t, cwd } = await shellIn(sandbox)
  fs.writeFileSync(path.join(cwd, "probe.py"), MEMORY_PROBE)
  const reply = await t.shell.run(`python3 -I probe.py $$${attach ? " attach" : ""}`, 10_000)
  expect(reply, reply.output).toMatchObject({ status: "idle", exit: 0 })
  return JSON.parse(reply.output.match(/memory (\{.*\})/)![1]!)
}

test.skipIf(process.platform !== "linux" || PYTHON === null || !ptraceOpen())(
  "unsandboxed, where Yama lets it, a program the agent's command starts reads the shell's memory",
  async () => {
    // What the sealed shell stops: its stack, where a nonce passes, read as the shell's child.
    expect(await readsTheShell(false, false)).toEqual({ maps: 0, open: 0, read: 64, vm: 0 })
  },
)

/** Python the agent's command leaves in the background: once the owner's program holds the terminal (`owner-ready`
 *  shows), it tries to push `INJECTED\r` into it with TIOCSTI, on its input and on /dev/tty, and to paste with
 *  TIOCLINUX, then writes each errno (0: it went through) to `pushed.json`. */
const INJECTOR = `
import fcntl, json, os, termios, time
def attempt(fd, request, arg):
    try:
        fcntl.ioctl(fd, request, arg)
        return 0
    except OSError as error:
        return error.errno
deadline = time.time() + 20
while not os.path.exists("owner-ready") and time.time() < deadline:
    time.sleep(0.05)
tty = os.open("/dev/tty", os.O_RDWR)
errors = {
    "input": [attempt(0, termios.TIOCSTI, bytes([c])) for c in b"INJECTED\\r"],
    "tty": [attempt(tty, termios.TIOCSTI, bytes([c])) for c in b"INJECTED\\r"],
    "paste": attempt(tty, termios.TIOCLINUX, b"\\x03"),
}
json.dump(errors, open("pushed.tmp", "w"))
os.rename("pushed.tmp", "pushed.json")
`

/** The owner's raw stand-in for ssh, as ssh -t is on this side: with the terminal raw, it reads every byte up to Ctrl-D (or for
 *  20 s) and writes them to `owner-read.bin`. */
const RAW_SSH = `
import os, select, termios, time, tty
saved = termios.tcgetattr(0)
tty.setraw(0)
open("owner-ready", "w").close()
got = b""
deadline = time.time() + 20
try:
    while b"\\x04" not in got and time.time() < deadline:
        if select.select([0], [], [], 0.1)[0]:
            got += os.read(0, 1024)
finally:
    termios.tcsetattr(0, termios.TCSANOW, saved)
open("owner-read.bin", "wb").write(got)
print("fake ssh done", flush=True)
`

/** The agent leaves `INJECTOR` in the background, and the owner runs `RAW_SSH` and types a line into it: what each
 *  push came to, and what the owner's program read. */
async function pushIntoOwners(sandbox: boolean): Promise<{ pushed: Record<string, unknown>; read: string }> {
  const { t, cwd } = await shellIn(sandbox)
  fs.writeFileSync(path.join(cwd, "inject.py"), INJECTOR)
  fs.writeFileSync(path.join(cwd, "fake_ssh.py"), RAW_SSH)
  expect(await t.shell.run("python3 -I inject.py >/dev/null 2>&1 &", 5000)).toMatchObject({ status: "idle", exit: 0 })
  t.shell.ownerKeys("python3 -I fake_ssh.py\r")
  const pushed = path.join(cwd, "pushed.json")
  await waitFor(() => fs.existsSync(pushed), { timeout: 15_000, what: "the injector's attempts" })
  t.shell.ownerKeys("owner-line\x04")
  const read = path.join(cwd, "owner-read.bin")
  await waitFor(() => fs.existsSync(read), { timeout: 15_000, what: "the owner's program to end" })
  return { pushed: JSON.parse(fs.readFileSync(pushed, "utf8")), read: fs.readFileSync(read, "latin1") }
}

test.skipIf(process.platform !== "linux" || PYTHON === null || !kernelAllowsTiocsti())(
  "unsandboxed, a program the agent's command leaves can type into the owner's program with TIOCSTI",
  async () => {
    // What the sandbox's filter stops: the injected line reaches the owner's ssh, twice.
    const { pushed, read } = await pushIntoOwners(false)
    expect(pushed).toMatchObject({ input: Array(9).fill(0), tty: Array(9).fill(0) })
    expect(read).toBe("INJECTED\rINJECTED\rowner-line\x04")
  },
)

describe.skipIf(process.platform !== "linux" || !sandboxAvailable())("in the sandbox, under its seccomp filter", () => {
  test.skipIf(PYTHON === null)(
    "a program the agent's command leaves can't type into the owner's program: TIOCSTI and TIOCLINUX fail with EPERM",
    async () => {
      const { pushed, read } = await pushIntoOwners(true)
      expect(pushed).toEqual({ input: Array(9).fill(1), tty: Array(9).fill(1), paste: 1 })
      // The owner's ssh -t, raw, read their keys and nothing else.
      expect(read).toBe("owner-line\x04")
    },
  )

  test.skipIf(VIM === null)("job control holds: Ctrl-Z stops vim, fg brings it back, and a pipeline holds the terminal", async () => {
    const { t } = await shellIn(true)
    expect((await t.shell.run(VIM_COMMAND, 300)).status).toBe("running")
    await rawIs(t, true)
    t.shell.ownerKeys("\x1a")
    expect(await t.shell.read({ waitMs: 5000 })).toMatchObject({ status: "idle", exit: 148 })
    await ctrlC(t)
    expect((await t.shell.run("fg", 300)).status).toBe("running")
    await rawIs(t, true)
    expect((await t.shell.type(":q!", { enter: true, waitMs: 5000 })).refused).toBeUndefined()
    expect(t.shell.state()).toMatchObject({ status: "idle", exit: 0 })
    const piped = await t.shell.run("yes | head -3 | tr y Y", 5000)
    expect(piped).toMatchObject({ status: "idle", exit: 0, output: "$ yes | head -3 | tr y Y\nY\nY\nY\n" })
  })

  test.skipIf(PYTHON === null)(
    "a program the agent's command starts can't read the shell's memory: no maps, /proc/<pid>/mem, ptrace or " +
      "process_vm_readv",
    async () => {
      expect(await readsTheShell(true, true)).toEqual({ maps: EACCES, open: EACCES, vm: EPERM, ptrace: EPERM })
    },
  )

  test("the sealed shell runs ps, reads /proc/self, substitutes processes, runs Python and a JS runtime", async () => {
    // The runtime these tests run on stands in for Node where the system has none.
    const node = Bun.which("node", { PATH: "/usr/bin:/bin" })
    const runtime = node ?? fs.realpathSync(process.execPath)
    const { t } = await shellIn(true, { readOnly: node === null ? [runtime] : [] })
    const flags = node === null ? " --no-install --no-env-file --config=/dev/null" : ""
    const js =
      'console.log(require("node:fs").readFileSync("/proc/self/stat", "latin1").split(" ")[0] === String(process.pid))'
    const command = [
      "ps -o comm= -p $$",
      "head -1 /proc/self/status",
      "cat <(echo substituted)",
      ...(PYTHON === null ? [] : [`python3 -I -c 'print(open("/proc/self/status").readline().split()[1])'`]),
      `${shQuote(runtime)}${flags} -e ${shQuote(js)}`,
      "ls -d /proc/self/fd/0",
    ].join("; ")
    const reply = await t.shell.run(command, 10_000)
    expect(reply, reply.output).toMatchObject({ status: "idle", exit: 0 })
    expect(reply.output.split("\n").slice(1, -1)).toEqual([
      "bash", "Name:\thead", "substituted", ...(PYTHON === null ? [] : ["python3"]), "true", "/proc/self/fd/0",
    ])
  })

  for (const kind of ["bash", "sh"] as const) {
    test.skipIf(PYTHON === null)(
      `${kind}: a program the agent's command leaves can't steal a prompt's nonce, from od's pipe or anywhere`,
      async () => {
        const { thief, nonces } = await stealNonces(kind, true)
        expect(nonces.length, thief).toBeGreaterThanOrEqual(3)
        expect(thief).not.toContain("stolen")
        for (const nonce of nonces) expect(thief).not.toContain(nonce)
        // Whatever it caught, od or a fork of the shell, was sealed: its output couldn't be opened. sh's od it catches.
        for (const line of thief.trim().split("\n").slice(0, -1)) expect(line).toMatch(/^missed \d+ \[Errno 13\] /)
        if (kind === "sh") expect(thief).toMatch(/^missed \d+ \[Errno 13\] Permission denied/m)
      },
    )
  }

  test("stty, tput, tty and less work on the shared terminal", async () => {
    const { t } = await shellIn(true)
    const lines = await t.shell.run("stty size; stty -echo; stty echo; tput cols; tput lines; tty", 5000)
    expect(lines).toMatchObject({ status: "idle", exit: 0 })
    expect(lines.output).toMatch(/^\$ [^\n]+\n24 80\n80\n24\n\/dev\/\S+\n$/)
    expect((await t.shell.run("seq 1 100 | less", 300)).status).toBe("running")
    await rawIs(t, true)
    expect(await t.shell.type("q", { enter: false, waitMs: 5000 })).toMatchObject({ status: "idle", exit: 0 })
  })
})
