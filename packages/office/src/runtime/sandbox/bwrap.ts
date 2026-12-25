/** bubblewrap (Linux) command lines for sandboxed calls. */
import fs from "node:fs"
import { deniedMounts, deniedPins, openMounts } from "./bwrap_reads.ts"
import { helperFiles, protectedIn, type SandboxPolicy, within } from "./policy.ts"
import type { Route } from "./proxy.ts"
import type { ShellFolders } from "./shell_folders.ts"
import type { SshPolicy } from "./ssh_policy.ts"

// Top-level system directories; on merged-/usr systems some are links into /usr.
export const SYSTEM_DIRS: readonly string[] = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"]
export const SYSTEM_FILES: readonly string[] = [
  "/etc/alternatives",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
  "/etc/passwd",
  "/etc/group",
  "/etc/nsswitch.conf",
  "/etc/hosts",
  "/etc/resolv.conf",
]
// systemd-resolved's stub, which /etc/resolv.conf points to on Ubuntu.
export const NETWORK_PATHS: readonly string[] = ["/run/systemd/resolve"]
// What ssh and Kerberos read of the system, for the SSH-only profile. RHEL's ssh config includes the crypto policy,
// and its krb5.conf.d includes sssd's folder, without which Kerberos won't start; where users come from sssd, ssh
// needs its socket to find its own passwd entry, and exits without it.
export const SSH_SYSTEM_FILES: readonly string[] = [
  "/etc/ssh",
  "/etc/crypto-policies",
  "/etc/krb5.conf",
  "/etc/krb5.conf.d",
  "/var/lib/sss/pubconf/krb5.include.d",
  "/var/lib/sss/pipes/nss",
]

/**
 * Returns the `bwrap` argv that runs `argv` under `policy`.
 *
 * The call gets new pid, ipc, uts, and (unless `policy.network`) network namespaces, a
 * fresh `/proc` that shows only its own processes, and (unless `tty`) a new session. It dies with its
 * parent. Only system paths, the workspace, the tmpdir, the policy's read-only paths,
 * its listed folders (`folderBinds`) and the helper's own files (when `policy.helper` is set) are mounted; the home
 * directory, `/run/user` (the D-Bus user bus), and every other path are absent. With open reads (`policy.open`) the
 * rest of the disk is there too, read-only, but the hidden paths (`openMounts`). `policy.denied` is covered whatever
 * else is mounted (`deniedMounts`), but for the call's own temp folder and programs.
 *
 * With `tty` the call keeps the terminal it was started on: no new session, so a program can read `/dev/tty`
 * (ssh's prompts). That terminal is the instrument's own PTY, never the owner's: `--new-session` stops a call
 * writing into its parent's terminal (TIOCSTI, CVE-2017-5226), and here the parent's terminal is the call's own. In
 * the terminal instrument the owner shares that PTY, so a program the agent's command leaves running could push input
 * into it, to whatever program the owner runs there, their ssh included. The sandbox's seccomp filter stops that
 * (`seccomp.ts`: it refuses TIOCSTI and TIOCLINUX), as Linux 6.2's `dev.tty.legacy_tiocsti` off does: bubblewrap
 * reads it from the descriptor `seccomp`, which the spawn hands it, and closes it before the call runs. A call given
 * `seccomp` but not that descriptor fails to start. A call's `sealed` programs are bound last (see `CallOptions`).
 *
 * With a host list (`policy.hosts`), the call joins the session's network namespace, `options.route`'s holder, with
 * nsenter before bwrap, and bwrap makes none of its own: its only way out is the holder's bridge to the office proxy.
 * It gets no resolver stub, so names resolve only at the proxy. A host list without a Linux route throws.
 */
export function command(policy: SandboxPolicy, argv: readonly string[], options: CallOptions = {}): string[] {
  const join = joinNamespace(policy, options.route)
  const open = openMounts(policy)
  const args = system({
    ...options, network: policy.network, joined: join.length > 0, files: SYSTEM_FILES,
    disk: policy.open === null ? null : open.args,
  })
  for (const p of policy.readOnly) args.push("--ro-bind-try", p, p)
  // Before the temp folder and the workspace, which a listed folder may hold: later mounts cover earlier ones.
  if (policy.folders !== null) args.push(...folderBinds(policy.folders, policy.denied))
  const temp = ["--bind", policy.tmpdir, policy.tmpdir]
  if (policy.denied.length === 0) args.push(...temp)
  const ws = policy.workspace
  if (policy.writable) {
    const pins = deniedPins(ws, policy.denied).flatMap((p) => ["--bind", p, p])
    args.push("--bind", ws, ws, ...pins, ...protectedBinds(policy))
  } else args.push("--ro-bind", ws, ws)
  const denied = deniedMounts(policy, [...SYSTEM_DIRS, ...SYSTEM_FILES])
  args.push(...denied.args)
  // After what deny_read covers, which may hold the office's home and so the temp folder.
  if (policy.denied.length > 0) args.push(...temp)
  if (policy.helper) {
    for (const f of helperFiles(policy.helper)) args.push("--ro-bind", f, f)
  }
  // The tmpfs root holds only mount points; read-only, so writes outside the
  // binds fail instead of landing in a throwaway directory.
  const closed = policy.folders?.closed ?? null
  // Not one a later mount covers: that would change the later mount's access.
  const later = [ws, policy.tmpdir, ...(policy.folders?.listed ?? []).map((folder) => folder.path)]
  const own = open.made.filter((dir) => !later.some((mounted) => within(dir, mounted)))
  const covers = denied.made.filter((dir) => !within(dir, policy.tmpdir))
  const sealed = [...own, ...covers, ...(closed === null ? [] : [closed]), "/"].flatMap((dir) => ["--remount-ro", dir])
  return [...join, ...args, ...sealedBinds(options), ...sealed, "--chdir", ws, "--", ...argv]
}

/** The mounts of the listed folders: each with its access, an inner one after its outer one; each of `pinned` and
 *  `held` onto itself, so it can't be renamed, `held` read-only; and an empty folder over the office's home. In a
 *  writable folder its own `.git` hooks and config and project config are held where they exist; a missing one can be
 *  created, as nothing is made in a folder that isn't the session's. A folder in a `denied` path isn't
 *  mounted, and those on the way to one are held as `pinned` ones are. A missing folder of `held` is made first, as the
 *  workspace's project config is; a missing file can still be created. A link is never bound (`protectedBinds`). */
function folderBinds({ listed: all, held, pinned, closed }: ShellFolders, denied: readonly string[]): string[] {
  const listed = all.filter((folder) => !denied.some((p) => within(folder.path, p)))
  const binds = listed.flatMap(({ path: p, access }) => [access === "write" ? "--bind" : "--ro-bind", p, p])
  const present = (p: string) => {
    const stat = lstat(p)
    return stat !== undefined && !stat.isSymbolicLink()
  }
  // Outer ones first, and before what is mounted inside them.
  const roots = listed.filter((folder) => folder.access === "write").map((folder) => folder.path)
  const pins = new Set([...pinned, ...roots.flatMap((root) => deniedPins(root, denied))])
  for (const p of [...pins].sort((a, b) => a.length - b.length)) if (present(p)) binds.push("--bind", p, p)
  for (const root of roots) {
    const { git, hooks, config, folders, files } = protectedIn(root)
    if (present(git)) binds.push(lstat(git)!.isDirectory() ? "--bind" : "--ro-bind", git, git)
    // Not through a linked `.git`, which could lead anywhere.
    for (const p of [...(present(git) ? [hooks, config] : []), ...folders, ...files]) {
      if (present(p)) binds.push("--ro-bind", p, p)
    }
  }
  for (const { path: p, folder } of held) if (folder && lstat(p) === undefined) fs.mkdirSync(p, { recursive: true })
  for (const { path: p } of held) if (present(p)) binds.push("--ro-bind", p, p)
  if (closed !== null) binds.push("--tmpfs", closed)
  return binds
}

/** The nsenter that joins a host list's call to its session's network namespace, or nothing without a host list. */
function joinNamespace(policy: SandboxPolicy, route: Route | undefined): string[] {
  if (policy.hosts === null) return []
  if (route?.join == null) throw new Error("a host list's call on Linux needs its session's network namespace")
  const { nsenter, pid } = route.join
  return [nsenter, "-U", "-n", "--preserve-credentials", "-t", String(pid), "--"]
}

/**
 * Returns the `bwrap` argv that runs `argv` under the SSH-only `policy`.
 *
 * The call shares the host's network and otherwise gets what `command` gives a call: its own namespaces, `/proc`
 * and `/dev`, a new session unless `tty`, the seccomp filter at `seccomp`, and its `sealed` copies, bound last. It
 * sees the system paths and `SSH_SYSTEM_FILES` read-only, the policy's copies of the system's ssh config over the
 * originals, then the policy's read-only paths, its writable files over them (so `~/.ssh/known_hosts` takes writes
 * inside the read-only `~/.ssh`), a test's own folder read-write, its sockets read-only, and its temp folder, where it
 * starts; then, with a wrapper, the real ssh at `REAL_SSH` and the wrapper over every other ssh (`SshPolicy.sshOver`).
 * Nothing else of the home or of hq is mounted: not the model's sign-in, another destination's folder or a
 * control-socket folder (`hq/cm-*`).
 *
 * Each writable file is a mount point in a read-only folder, so the call can write its data but can't remove,
 * rename or link it. A socket takes connections on a read-only mount, and nothing else.
 */
export function sshCommand(policy: SshPolicy, argv: readonly string[], options: CallOptions = {}): string[] {
  const args = system({ ...options, network: true, files: [...SYSTEM_FILES, ...SSH_SYSTEM_FILES] })
  // Over the system's own: ssh refuses root's configs, which the user namespace shows as nobody's.
  for (const [copy, target] of policy.systemConfig) args.push("--ro-bind", copy, target)
  for (const p of policy.readOnly) args.push("--ro-bind-try", p, p)
  // Made or checked by the policy, so a missing one is an error worth seeing.
  for (const p of policy.writable) args.push("--bind", p, p)
  for (const p of policy.readWrite) args.push("--bind", p, p)
  // An agent that has gone leaves its path behind; ssh then goes on without it, as it would outside.
  for (const p of policy.sockets) args.push("--ro-bind-try", p, p)
  args.push("--bind", policy.tmpdir, policy.tmpdir)
  // Last, so no folder mounted later covers them: the real ssh where the wrapper runs it, and the wrapper over the rest.
  for (const [source, target] of policy.sshOver) args.push("--ro-bind", source, target)
  return [...args, ...sealedBinds(options), "--remount-ro", "/", "--chdir", policy.tmpdir, "--", ...argv]
}

/** How a call runs: on the terminal it was started on (`tty`), with the seccomp filter bubblewrap reads from the
 *  descriptor `seccomp`, and with `sealed`, each an execute-only copy the office made outside the sandbox and the path
 *  it is bound at, read-only (`sealed.ts`): a process that runs one is sealed, its memory closed to every other
 *  process in the sandbox. They are bound last, over the read-only root, so nothing covers them and nothing in the
 *  sandbox can change, remove or rename them. */
export interface CallOptions {
  tty?: boolean
  seccomp?: number
  sealed?: readonly (readonly [copy: string, target: string])[]
  /** How a call under a host list reaches the office proxy: the namespace it joins. */
  route?: Route | undefined
}

/** The mounts of a call's `sealed` copies. */
function sealedBinds(options: CallOptions): string[] {
  return (options.sealed ?? []).flatMap(([copy, target]) => ["--ro-bind", copy, target])
}

/** The start of every call's argv: the namespaces, a new session unless `tty`, the seccomp filter at `seccomp`, the
 *  network only if `network` or `joined` (a namespace the call joined before bwrap), the system directories, `files`
 *  (and `NETWORK_PATHS` with the network) read-only, `/proc` and `/dev`. With `disk`, open reads' mounts, those take the
 *  place of the system's. */
function system(
  options: CallOptions & { network: boolean; joined?: boolean; files: readonly string[]; disk?: readonly string[] | null },
): string[] {
  const { tty = false, seccomp, network, joined = false, files } = options
  const args = ["bwrap", "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try"]
  if (!tty) args.push("--new-session")
  if (seccomp !== undefined) args.push("--seccomp", String(seccomp))
  if (!network && !joined) args.push("--unshare-net")
  if (options.disk != null) {
    // The resolver's folder is in a socket root, which open reads leave empty.
    const resolver = network ? NETWORK_PATHS.flatMap((p) => ["--ro-bind-try", p, p]) : []
    return [...args, ...options.disk, ...resolver, "--proc", "/proc", "--dev", "/dev"]
  }
  for (const p of SYSTEM_DIRS) {
    if (lstat(p)?.isSymbolicLink()) args.push("--symlink", fs.readlinkSync(p), p)
    else args.push("--ro-bind-try", p, p)
  }
  for (const p of [...files, ...(network ? NETWORK_PATHS : [])]) args.push("--ro-bind-try", p, p)
  args.push("--proc", "/proc", "--dev", "/dev")
  return args
}

/**
 * Returns the mounts that keep a writable workspace's protected paths read-only: `.git`'s hooks and config, then
 * the harnesses' project config.
 *
 * They come after the workspace bind so they cover it. `.git` is bound onto itself:
 * Linux refuses to rename a mount point, but not a directory that merely contains one,
 * so binding only `.git/hooks` and `.git/config` would leave `mv .git .git2` open.
 * A missing `.git/hooks` is created first, since a bind needs an existing source. A missing
 * `.git` is created empty (a call's `holdGit` makes it, and removes it after), and it and a
 * `.git` with no config (not a repository yet) are bound read-only whole: otherwise `git init`
 * there would write a config with, say, `core.fsmonitor`, which git run later as the owner (or a
 * harness's own git) runs.
 *
 * Each project config folder (`.codex`, `.agents`, `.claude`) is bound read-only onto itself, so it can't be written,
 * renamed or removed; a missing one is created first, as `.git/hooks` is. A project config file (`.mcp.json`) is
 * bound only when it exists: a missing file can't be held without creating it, so the call can still create one.
 *
 * Symlinks are never bound: bwrap follows them on both sides, so model code could point
 * `.git/config` at `~/.ssh/id_ed25519` and have the next call mount the key.
 */
function protectedBinds(policy: SandboxPolicy): string[] {
  const { folders, files } = policy.protectedPaths
  const binds = gitBinds(policy)
  for (const p of folders) {
    const stat = lstat(p)
    if (stat === undefined) fs.mkdirSync(p)
    else if (stat.isSymbolicLink()) continue
    binds.push("--ro-bind", p, p)
  }
  for (const p of files) {
    const stat = lstat(p)
    if (stat !== undefined && !stat.isSymbolicLink()) binds.push("--ro-bind", p, p)
  }
  return binds
}

/** The mounts of `protectedBinds` that keep `.git` protected. */
function gitBinds(policy: SandboxPolicy): string[] {
  const { git, hooks, config } = policy.protectedPaths
  let stat = lstat(git)
  if (stat === undefined) {
    fs.mkdirSync(git)
    stat = lstat(git)
  }
  if (stat === undefined || stat.isSymbolicLink()) return []
  // A worktree's .git file names the real git dir.
  if (stat.isFile()) return ["--ro-bind", git, git]
  if (!stat.isDirectory()) return []
  if (lstat(config) === undefined) return ["--ro-bind", git, git]
  if (lstat(hooks) === undefined) fs.mkdirSync(hooks)
  const binds = ["--bind", git, git]
  for (const p of [hooks, config]) {
    if (!lstat(p)?.isSymbolicLink()) binds.push("--ro-bind-try", p, p)
  }
  return binds
}

/** How many calls hold each empty `.git` made for them, by path (see `holdGit`). */
const heldGits = new Map<string, number>()

/**
 * Holds a writable workspace's empty `.git` for one call, making it where it is missing, so `command` binds it
 * read-only; returns the release to call once the call has ended, or `undefined` when there is nothing to hold (a
 * read-only workspace, or a `.git` that isn't an empty folder).
 *
 * The last release removes it, if it is still empty: an empty `.git` left in the owner's tree would make ripgrep,
 * which both harnesses search with, take the folder for a repository of its own and drop a parent's `.gitignore`.
 * git itself skips an empty `.git`. An empty one a crashed office left is held, and so removed, by the next call.
 * Holds are counted in this process, so a call never removes a mount point another call still runs under.
 */
export function holdGit(policy: SandboxPolicy): (() => void) | undefined {
  if (!policy.writable) return undefined
  const { git } = policy.protectedPaths
  const stat = lstat(git)
  if (stat === undefined) fs.mkdirSync(git)
  else if (!stat.isDirectory() || fs.readdirSync(git).length > 0) return undefined
  heldGits.set(git, (heldGits.get(git) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (heldGits.get(git) ?? 1) - 1
    if (left > 0) {
      heldGits.set(git, left)
      return
    }
    heldGits.delete(git)
    try {
      // Only an empty folder goes: rmdir refuses one that was filled, a file and a link.
      fs.rmdirSync(git)
    } catch {}
  }
}

/** `p`'s own stat (a link is not followed), or `undefined` if nothing is there. */
function lstat(p: string): fs.Stats | undefined {
  return fs.lstatSync(p, { throwIfNoEntry: false })
}
