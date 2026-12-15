/** bubblewrap (Linux) command lines for sandboxed calls. */
import fs from "node:fs"
import path from "node:path"
import { expect, test } from "bun:test"
import { command, holdGit, sshCommand, SYSTEM_DIRS } from "../../../src/runtime/sandbox/bwrap.ts"
import type { Route } from "../../../src/runtime/sandbox/proxy.ts"
import { SEALED_DIR } from "../../../src/runtime/sandbox/sealed.ts"
import { REAL_SSH } from "../../../src/runtime/sandbox/ssh_policy.ts"
import type { Helper } from "../../../src/platform.ts"
import { parseGrant } from "../../../src/util/hosts.ts"
import { goldenPolicy, goldenSshPolicy, makePolicy } from "./helpers.ts"

/** `makePolicy()` with its root as a read-only path (Python's `make` fixture). */
function setup() {
  const { root, make } = makePolicy()
  return {
    root,
    make: (opts: { writable?: boolean; network?: boolean } = {}) => make({ ...opts, readOnly: [root] }),
  }
}

/** The three-item runs of `argv` that start with `flag`. */
function triples(argv: readonly string[], flag: string): string[][] {
  return argv.flatMap((a, i) => (a === flag ? [argv.slice(i, i + 3)] : []))
}

/** The `SYSTEM_DIRS` mounts this host gets: they depend on which of them are links. */
function systemMounts(): string[] {
  return SYSTEM_DIRS.flatMap((p) =>
    fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()
      ? ["--symlink", fs.readlinkSync(p), p]
      : ["--ro-bind-try", p, p],
  )
}

/** `argv` with `items` inserted right before `--remount-ro`. */
function beforeRemount(argv: readonly string[], items: readonly string[]): string[] {
  const i = argv.indexOf("--remount-ro")
  return [...argv.slice(0, i), ...items, ...argv.slice(i)]
}

test("isolation flags", () => {
  const argv = command(setup().make(), ["/bin/true"])
  expect(argv[0]).toBe("bwrap")
  for (const flag of ["--die-with-parent", "--unshare-pid", "--unshare-net", "--new-session"]) {
    expect(argv).toContain(flag)
  }
  expect(argv[argv.indexOf("--proc") + 1]).toBe("/proc")
  expect(argv[argv.indexOf("--remount-ro") + 1]).toBe("/")
  expect(argv.slice(-2)).toEqual(["--", "/bin/true"])
})

test("network keeps the host network", () => {
  expect(command(setup().make({ network: true }), ["/bin/true"])).not.toContain("--unshare-net")
})

test("workspace bind mode", () => {
  const { make } = setup()
  const rw = make()
  const ws = rw.workspace
  expect(triples(command(rw, ["x"]), "--bind")).toContainEqual(["--bind", ws, ws])
  const ro = make({ writable: false })
  const argv = command(ro, ["x"])
  expect(triples(argv, "--ro-bind")).toContainEqual(["--ro-bind", ws, ws])
  expect(triples(argv, "--bind")).not.toContainEqual(["--bind", ws, ws])
})

test("git paths are read only over a writable workspace", () => {
  const policy = setup().make()
  fs.mkdirSync(path.join(policy.workspace, ".git"))
  fs.writeFileSync(path.join(policy.workspace, ".git/config"), "")
  const argv = command(policy, ["x"])
  const ws = policy.workspace
  const git = path.join(ws, ".git")
  // .git is bound onto itself so it is a mount point, which can't be renamed; binding
  // only .git/hooks and .git/config would still let `mv .git .git2` succeed.
  expect(triples(argv, "--bind")).toContainEqual(["--bind", git, git])
  // Later mounts cover earlier ones: workspace, then .git, then the read-only paths.
  expect(argv.indexOf(ws)).toBeLessThan(argv.indexOf(git))
  const { hooks, config } = policy.protectedPaths
  for (const p of [hooks, config]) {
    expect(triples(argv, "--ro-bind-try")).toContainEqual(["--ro-bind-try", p, p])
    expect(argv.indexOf(p)).toBeGreaterThan(argv.indexOf(git))
  }
})

test("the workspace shell keeps .codex, .agents, .claude and .mcp.json read-only, as it keeps .git", () => {
  const policy = setup().make()
  const ws = policy.workspace
  const { folders, files } = policy.protectedPaths
  for (const folder of folders) fs.mkdirSync(folder)
  fs.writeFileSync(path.join(ws, ".mcp.json"), "{}")
  const argv = command(policy, ["x"])
  // Each is bound read-only onto itself after the workspace, so it covers the workspace's bind and, as a mount
  // point, can't be renamed or removed.
  for (const p of [...folders, ...files]) {
    expect(triples(argv, "--ro-bind")).toContainEqual(["--ro-bind", p, p])
    expect(argv.indexOf(p)).toBeGreaterThan(argv.indexOf(ws))
  }
  // A read-only workspace is read-only whole, so it needs none of them.
  const ro = command(setup().make({ writable: false }), ["x"])
  expect(ro.filter((a) => /\/\.(codex|agents|claude|mcp\.json)$/.test(a))).toEqual([])
})

test("missing .codex, .agents and .claude folders are made first, and a link is never bound", () => {
  const { root, make } = setup()
  const policy = make()
  const ws = policy.workspace
  const { folders, files } = policy.protectedPaths
  const argv = command(policy, ["x"])
  for (const folder of folders) {
    expect(fs.lstatSync(folder).isDirectory()).toBe(true)
    expect(triples(argv, "--ro-bind")).toContainEqual(["--ro-bind", folder, folder])
  }
  // A bind needs an existing source, and a missing .mcp.json can't be held without creating it, so it isn't.
  expect(argv).not.toContain(files[0])
  expect(fs.existsSync(path.join(ws, ".mcp.json"))).toBe(false)
  // bwrap follows links on both sides, so a planted link would mount its target.
  const secret = path.join(root, "secret")
  fs.mkdirSync(secret)
  for (const folder of folders) fs.rmdirSync(folder)
  for (const p of [...folders, ...files]) fs.symlinkSync(secret, p)
  const linked = command(policy, ["x"])
  for (const p of [...folders, ...files]) expect(linked).not.toContain(p)
  expect(linked).not.toContain(secret)
  for (const p of folders) expect(fs.lstatSync(p).isSymbolicLink()).toBe(true)
})

test("missing git hooks is created so it can be bound", () => {
  const policy = setup().make()
  fs.mkdirSync(path.join(policy.workspace, ".git"))
  fs.writeFileSync(path.join(policy.workspace, ".git/config"), "")
  command(policy, ["x"])
  expect(fs.statSync(path.join(policy.workspace, ".git/hooks")).isDirectory()).toBe(true)
})

test("git file is read only", () => {
  // A worktree's .git is a file naming the real git dir; it must not be rewritten.
  const policy = setup().make()
  const git = path.join(policy.workspace, ".git")
  fs.writeFileSync(git, "gitdir: /elsewhere\n")
  const argv = command(policy, ["x"])
  expect(triples(argv, "--ro-bind")).toContainEqual(["--ro-bind", git, git])
  expect(triples(argv, "--bind")).not.toContainEqual(["--bind", git, git])
})

test("git symlinks are never bound", () => {
  // bwrap follows symlinks, so binding one would mount its target in the sandbox.
  const { root, make } = setup()
  const secret = path.join(root, "secret")
  fs.mkdirSync(secret)
  const policy = make()
  const git = path.join(policy.workspace, ".git")
  fs.mkdirSync(git)
  fs.symlinkSync(secret, path.join(git, "hooks"))
  fs.symlinkSync(path.join(secret, "key"), path.join(git, "config"))
  const argv = command(policy, ["x"])
  expect(argv).not.toContain(path.join(git, "hooks"))
  expect(argv).not.toContain(path.join(git, "config"))
  fs.unlinkSync(path.join(git, "hooks"))
  fs.unlinkSync(path.join(git, "config"))
  fs.rmdirSync(git)
  fs.symlinkSync(secret, git)
  expect(command(policy, ["x"])).not.toContain(git)
  expect(fs.existsSync(path.join(secret, "hooks"))).toBe(false)
})

test("a missing .git is made empty and bound read-only whole, so a call can't start a repository and plant its config", () => {
  const policy = setup().make()
  const git = path.join(policy.workspace, ".git")
  const argv = command(policy, ["x"])
  expect(fs.readdirSync(git)).toEqual([])
  expect(triples(argv, "--ro-bind")).toContainEqual(["--ro-bind", git, git])
  expect(triples(argv, "--bind")).not.toContainEqual(["--bind", git, git])
  expect(argv).not.toContain(path.join(git, "hooks"))
})

test("a call's hold makes a missing .git and the last release removes it while empty, so none stays in the tree", () => {
  // An empty .git left behind would make ripgrep take the folder for a repository and drop its parent's .gitignore.
  const policy = setup().make()
  const git = path.join(policy.workspace, ".git")
  const first = holdGit(policy)!
  const second = holdGit(policy)!
  expect(fs.readdirSync(git)).toEqual([])
  expect(triples(command(policy, ["x"]), "--ro-bind")).toContainEqual(["--ro-bind", git, git])
  first()
  first()
  expect(fs.existsSync(git)).toBe(true)
  second()
  expect(fs.existsSync(git)).toBe(false)
  // An empty one a crashed office left is taken by the next call and removed after it.
  fs.mkdirSync(git)
  holdGit(policy)!()
  expect(fs.existsSync(git)).toBe(false)
  // What isn't an empty folder is left alone: a repository, a .git someone filled while held, a read-only workspace.
  fs.mkdirSync(git)
  fs.writeFileSync(path.join(git, "config"), "")
  expect(holdGit(policy)).toBeUndefined()
  fs.rmSync(git, { recursive: true })
  const filled = holdGit(policy)!
  fs.writeFileSync(path.join(git, "HEAD"), "")
  filled()
  expect(fs.existsSync(path.join(git, "HEAD"))).toBe(true)
  fs.rmSync(git, { recursive: true })
  expect(holdGit(setup().make({ writable: false }))).toBeUndefined()
})

test("a .git with no config isn't a repository yet, so it is bound read-only whole", () => {
  // git init there would write a config, which a later git run by the owner reads.
  const policy = setup().make()
  const git = path.join(policy.workspace, ".git")
  fs.mkdirSync(path.join(git, "objects"), { recursive: true })
  const argv = command(policy, ["x"])
  expect(triples(argv, "--ro-bind")).toContainEqual(["--ro-bind", git, git])
  expect(triples(argv, "--bind")).not.toContainEqual(["--bind", git, git])
  expect(fs.existsSync(path.join(git, "hooks"))).toBe(false)
})

test("tmpdir and read only", () => {
  const policy = setup().make()
  const argv = command(policy, ["x"])
  const tmp = policy.tmpdir
  const extra = policy.readOnly[0]!
  expect(triples(argv, "--bind")).toContainEqual(["--bind", tmp, tmp])
  expect(triples(argv, "--ro-bind-try")).toContainEqual(["--ro-bind-try", extra, extra])
  expect(argv[argv.indexOf("--chdir") + 1]).toBe(policy.workspace)
})

test("home is not mounted", () => {
  const argv = command(setup().make(), ["x"])
  expect(argv).not.toContain("/home")
  expect(argv).not.toContain("/root")
  expect(argv.join(" ")).not.toContain("/run/user")
})

/** Line 1 of the Python office's bwrap goldens, with the harnesses' project config folders bound read-only: a
 *  writable, offline workspace with `.git` and `.git/config`. */
function b1(root: string): string[] {
  return [
    "bwrap", "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    "--new-session", "--unshare-net",
    ...systemMounts(),
    "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl",
    "--ro-bind-try", "/etc/ca-certificates", "/etc/ca-certificates",
    "--ro-bind-try", "/etc/pki", "/etc/pki",
    "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
    "--ro-bind-try", "/etc/ld.so.conf", "/etc/ld.so.conf",
    "--ro-bind-try", "/etc/ld.so.conf.d", "/etc/ld.so.conf.d",
    "--ro-bind-try", "/etc/localtime", "/etc/localtime",
    "--ro-bind-try", "/etc/passwd", "/etc/passwd",
    "--ro-bind-try", "/etc/group", "/etc/group",
    "--ro-bind-try", "/etc/nsswitch.conf", "/etc/nsswitch.conf",
    "--ro-bind-try", "/etc/hosts", "/etc/hosts",
    "--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf",
    "--proc", "/proc",
    "--dev", "/dev",
    "--bind", `${root}/tmp`, `${root}/tmp`,
    "--bind", `${root}/ws`, `${root}/ws`,
    "--bind", `${root}/ws/.git`, `${root}/ws/.git`,
    "--ro-bind-try", `${root}/ws/.git/hooks`, `${root}/ws/.git/hooks`,
    "--ro-bind-try", `${root}/ws/.git/config`, `${root}/ws/.git/config`,
    "--ro-bind", `${root}/ws/.codex`, `${root}/ws/.codex`,
    "--ro-bind", `${root}/ws/.agents`, `${root}/ws/.agents`,
    "--ro-bind", `${root}/ws/.claude`, `${root}/ws/.claude`,
    "--remount-ro", "/",
    "--chdir", `${root}/ws`,
    "--", "/bin/sh", "-c", "ls",
  ]
}

/** Line 2 of the Python office's bwrap goldens: read-only, networked, with a read-only path. */
function b2(): string[] {
  return [
    "bwrap", "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    "--new-session",
    ...systemMounts(),
    "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl",
    "--ro-bind-try", "/etc/ca-certificates", "/etc/ca-certificates",
    "--ro-bind-try", "/etc/pki", "/etc/pki",
    "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
    "--ro-bind-try", "/etc/ld.so.conf", "/etc/ld.so.conf",
    "--ro-bind-try", "/etc/ld.so.conf.d", "/etc/ld.so.conf.d",
    "--ro-bind-try", "/etc/localtime", "/etc/localtime",
    "--ro-bind-try", "/etc/passwd", "/etc/passwd",
    "--ro-bind-try", "/etc/group", "/etc/group",
    "--ro-bind-try", "/etc/nsswitch.conf", "/etc/nsswitch.conf",
    "--ro-bind-try", "/etc/hosts", "/etc/hosts",
    "--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf",
    "--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve",
    "--proc", "/proc",
    "--dev", "/dev",
    "--ro-bind-try", "/opt/tools/python", "/opt/tools/python",
    "--bind", "/home/me/.opencorp/office/sessions/s1/tmp", "/home/me/.opencorp/office/sessions/s1/tmp",
    "--ro-bind", "/home/me/project", "/home/me/project",
    "--remount-ro", "/",
    "--chdir", "/home/me/project",
    "--", "/bin/sh", "-c", "ls",
  ]
}

const SHELL = ["/bin/sh", "-c", "ls"]

/** B1's layout: a fresh `makePolicy()` with `.git/` and `.git/config`; `file` creates a file under the root. */
function b1Layout() {
  const { root, ws, make } = makePolicy()
  fs.mkdirSync(path.join(ws, ".git"))
  fs.writeFileSync(path.join(ws, ".git/config"), "")
  const file = (rel: string): string => {
    const p = path.join(root, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, "")
    return p
  }
  return { root, ws, make, file }
}

test("a shell argv equals the Python argv", () => {
  const { root, ws, make } = b1Layout()
  expect(command(make(), SHELL)).toEqual(b1(root))
  expect(fs.statSync(path.join(ws, ".git/hooks")).isDirectory()).toBe(true)
  const policy = goldenPolicy({
    workspace: "/home/me/project",
    writable: false,
    network: true,
    tmpdir: "/home/me/.opencorp/office/sessions/s1/tmp",
    readOnly: ["/opt/tools/python"],
  })
  expect(command(policy, SHELL)).toEqual(b2())
})

test("the compiled helper is bound read only before the root is remounted", () => {
  const { root, ws, make, file } = b1Layout()
  const bin = file("install/bin/opencorp")
  const helper: Helper = { binary: bin }
  expect(command(make({ helper }), SHELL)).toEqual(beforeRemount(b1(root), ["--ro-bind", bin, bin]))
  const argv = command(make({ writable: false, helper }), SHELL)
  const i = argv.indexOf("--remount-ro")
  expect(argv.slice(i - 6, i)).toEqual(["--ro-bind", ws, ws, "--ro-bind", bin, bin])
})

test("the checkout helper binds bun and its entry read only", () => {
  const { root, make, file } = b1Layout()
  const bun = file("bun/bun")
  const entry = file("checkout/packages/office/src/sandbox/fs_helper.ts")
  const argv = command(make({ helper: { bun, entry } }), SHELL)
  expect(argv).toEqual(beforeRemount(b1(root), ["--ro-bind", bun, bun, "--ro-bind", entry, entry]))
})

test("a shell argv binds no helper", () => {
  const { ws, make, file } = b1Layout()
  const helperPaths = [file("install/bin/opencorp"), file("bun/bun")]
  const argv = command(make(), SHELL)
  for (const p of helperPaths) expect(argv).not.toContain(p)
  // Its only read-only binds are the workspace's project config folders.
  const config = [".codex", ".agents", ".claude"].map((name) => path.join(ws, name))
  expect(triples(argv, "--ro-bind")).toEqual(config.map((p) => ["--ro-bind", p, p]))
})

test("a terminal call keeps its terminal: no new session, every other flag the same", () => {
  const { make } = b1Layout()
  for (const policy of [make(), make({ writable: false, network: true })]) {
    const plain = command(policy, SHELL)
    expect(plain.filter((a) => a === "--new-session")).toHaveLength(1)
    expect(command(policy, SHELL, { tty: true })).toEqual(plain.filter((a) => a !== "--new-session"))
    expect(command(policy, SHELL, { tty: false })).toEqual(plain)
  }
})

/** `argv` without its `--seccomp <fd>`. */
const unfiltered = (argv: readonly string[]): string[] =>
  argv.filter((a, i) => a !== "--seccomp" && argv[i - 1] !== "--seccomp")

test("a call given the seccomp filter's descriptor has bubblewrap read it there, every other flag the same", () => {
  const { make } = b1Layout()
  for (const tty of [false, true]) {
    const policy = make()
    const filtered = command(policy, SHELL, { tty, seccomp: 3 })
    const at = filtered.indexOf("--seccomp")
    expect(filtered.filter((a) => a === "--seccomp")).toHaveLength(1)
    expect(filtered[at + 1]).toBe("3")
    // An option, so before the call's own argv.
    expect(at).toBeLessThan(filtered.indexOf("--"))
    expect(unfiltered(filtered)).toEqual(command(policy, SHELL, { tty }))
    const ssh = goldenSshPolicy(SSH)
    expect(unfiltered(sshCommand(ssh, SHELL, { tty, seccomp: 3 }))).toEqual(sshCommand(ssh, SHELL, { tty }))
    expect(sshCommand(ssh, SHELL, { tty, seccomp: 3 })).toContain("--seccomp")
  }
  expect(command(make(), SHELL)).not.toContain("--seccomp")
})

test("a call's sealed copies are bound read-only last, after all the policy mounts, the SSH-only one's too", () => {
  const { make } = b1Layout()
  const policy = make()
  const binds = [
    ["/home/me/.opencorp/hq/x/ssh/sealed/bash", `${SEALED_DIR}/bash`],
    ["/home/me/.opencorp/hq/x/ssh/sealed/od", `${SEALED_DIR}/od`],
  ] as const
  const mounts = binds.flatMap(([copy, target]) => ["--ro-bind", copy, target])
  const sshOver = [["/usr/bin/ssh", REAL_SSH], ["/home/me/.opencorp/hq/ssh/agent-ssh", "/usr/bin/ssh"]] as const
  const ssh = goldenSshPolicy({ ...SSH, sshOver })
  for (const tty of [false, true]) {
    expect(command(policy, SHELL, { tty, seccomp: 3, sealed: binds })).toEqual(
      beforeRemount(command(policy, SHELL, { tty, seccomp: 3 }), mounts),
    )
    expect(sshCommand(ssh, SHELL, { tty, sealed: binds })).toEqual(
      beforeRemount(sshCommand(ssh, SHELL, { tty }), mounts),
    )
  }
  expect(command(policy, SHELL, { sealed: [] })).toEqual(command(policy, SHELL))
  // Not where the SSH-only sandbox keeps the real ssh, a folder the command reader flags.
  expect(SEALED_DIR).not.toStartWith(path.dirname(REAL_SSH) + "/")
  expect(SEALED_DIR).not.toBe(path.dirname(REAL_SSH))
})

/** The SSH-only goldens' layout: a home at /home/me, a key ssh -G named outside ~/.ssh, an agent and a ticket. */
const SSH = {
  home: "/home/me",
  hq: "/home/me/.opencorp/hq",
  tmpdir: "/tmp/oc-ssh-1",
  statusFile: "/home/me/.opencorp/hq/ssh/status.4242",
  bound: ["/home/me/keys/id"],
  agentSocket: "/tmp/ssh-abc/agent.7",
  ticket: "/tmp/krb5cc_1000",
  systemConfig: [["/home/me/.opencorp/hq/ssh/system/%2Fetc%2Fssh%2Fssh_config", "/etc/ssh/ssh_config"] as const],
}

/** The SSH-only argv for `SSH` on a terminal. */
function s1(): string[] {
  return [
    "bwrap", "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    ...systemMounts(),
    "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl",
    "--ro-bind-try", "/etc/ca-certificates", "/etc/ca-certificates",
    "--ro-bind-try", "/etc/pki", "/etc/pki",
    "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
    "--ro-bind-try", "/etc/ld.so.conf", "/etc/ld.so.conf",
    "--ro-bind-try", "/etc/ld.so.conf.d", "/etc/ld.so.conf.d",
    "--ro-bind-try", "/etc/localtime", "/etc/localtime",
    "--ro-bind-try", "/etc/passwd", "/etc/passwd",
    "--ro-bind-try", "/etc/group", "/etc/group",
    "--ro-bind-try", "/etc/nsswitch.conf", "/etc/nsswitch.conf",
    "--ro-bind-try", "/etc/hosts", "/etc/hosts",
    "--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf",
    "--ro-bind-try", "/etc/ssh", "/etc/ssh",
    "--ro-bind-try", "/etc/crypto-policies", "/etc/crypto-policies",
    "--ro-bind-try", "/etc/krb5.conf", "/etc/krb5.conf",
    "--ro-bind-try", "/etc/krb5.conf.d", "/etc/krb5.conf.d",
    "--ro-bind-try", "/var/lib/sss/pubconf/krb5.include.d", "/var/lib/sss/pubconf/krb5.include.d",
    "--ro-bind-try", "/var/lib/sss/pipes/nss", "/var/lib/sss/pipes/nss",
    "--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve",
    "--proc", "/proc",
    "--dev", "/dev",
    "--ro-bind", "/home/me/.opencorp/hq/ssh/system/%2Fetc%2Fssh%2Fssh_config", "/etc/ssh/ssh_config",
    "--ro-bind-try", "/home/me/.ssh", "/home/me/.ssh",
    "--ro-bind-try", "/home/me/keys/id", "/home/me/keys/id",
    "--ro-bind-try", "/home/me/.opencorp/hq/ssh", "/home/me/.opencorp/hq/ssh",
    "--bind", "/home/me/.ssh/known_hosts", "/home/me/.ssh/known_hosts",
    "--bind", "/home/me/.opencorp/hq/ssh/status.4242", "/home/me/.opencorp/hq/ssh/status.4242",
    "--bind", "/tmp/krb5cc_1000", "/tmp/krb5cc_1000",
    "--ro-bind-try", "/tmp/ssh-abc/agent.7", "/tmp/ssh-abc/agent.7",
    "--bind", "/tmp/oc-ssh-1", "/tmp/oc-ssh-1",
    "--remount-ro", "/",
    "--chdir", "/tmp/oc-ssh-1",
    "--", "/bin/sh", "-c", "ls",
  ]
}

test("the SSH-only argv shares the network, keeps the terminal, and binds only those paths", () => {
  const policy = goldenSshPolicy(SSH)
  const argv = sshCommand(policy, SHELL, { tty: true })
  expect(argv).toEqual(s1())
  expect(argv).not.toContain("--unshare-net")
  // Off a terminal the call gets a new session, as every other call does.
  const plain = sshCommand(policy, SHELL)
  expect(plain).toEqual([...s1().slice(0, 6), "--new-session", ...s1().slice(6)])
  expect(sshCommand(policy, SHELL, { tty: false })).toEqual(plain)
  // Of hq only ssh/ is mounted, never cm/, and of the home only that and what ssh reads.
  const mounted = argv.flatMap((a, i) => (a.startsWith("--") && a.includes("bind") ? [argv[i + 2]!] : []))
  expect(mounted.filter((p) => p.startsWith("/home/me/"))).toEqual([
    "/home/me/.ssh",
    "/home/me/keys/id",
    "/home/me/.opencorp/hq/ssh",
    "/home/me/.ssh/known_hosts",
    "/home/me/.opencorp/hq/ssh/status.4242",
  ])
  // With a wrapper, the real ssh and the wrapper over the system's come last, after the temp folder, which would
  // cover a fake ssh in it.
  const wrapper = "/home/me/.opencorp/hq/ssh/agent-ssh"
  const sshOver = [
    ["/usr/bin/ssh", "/run/opencorp/ssh"], [wrapper, "/usr/bin/ssh"], [wrapper, "/home/me/.opencorp/hq/ssh/bin/ssh"],
  ] as const
  const over = sshCommand(goldenSshPolicy({ ...SSH, sshOver }), SHELL, { tty: true })
  const end = s1().indexOf("--remount-ro")
  const binds = sshOver.flatMap(([source, target]) => ["--ro-bind", source, target])
  expect(over).toEqual([...s1().slice(0, end), ...binds, ...s1().slice(end)])
})

test("a host list's call joins its session's namespace before bwrap, with no network of its own and no resolver", () => {
  const fields = {
    workspace: "/home/me/project",
    writable: false,
    tmpdir: "/home/me/.opencorp/office/sessions/s1/tmp",
    readOnly: ["/opt/tools/python"],
  }
  const network = parseGrant({ hosts: ["registry.npmjs.org"], localhost: false }).grant
  const route: Route = { session: "s1", token: "t", port: 3128, join: { pid: 4242, nsenter: "/usr/bin/nsenter" } }
  const argv = command(goldenPolicy({ ...fields, network }), SHELL, { route })
  const shared = b2()
  const resolver = shared.indexOf("/run/systemd/resolve") - 1
  expect(argv).toEqual([
    "/usr/bin/nsenter", "-U", "-n", "--preserve-credentials", "-t", "4242", "--",
    ...shared.slice(0, resolver),
    ...shared.slice(resolver + 3),
  ])
  expect(() => command(goldenPolicy({ ...fields, network }), SHELL)).toThrow()
  expect(() => command(goldenPolicy({ ...fields, network }), SHELL, { route: { ...route, join: null } })).toThrow()
  expect(command(goldenPolicy({ ...fields, network: false }), SHELL, { route })).toContain("--unshare-net")
})
