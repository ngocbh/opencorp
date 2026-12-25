/** bubblewrap's mounts for open reads (`SandboxPolicy.open`) and `deny_read` (`SandboxPolicy.denied`).
 *
 * A mount over a hidden file hides it only until the host replaces the file, which most programs do to save one
 * (`~/.netrc`, a shell's history): the mount goes with the old file, and a shell still running reads the new one. So
 * open reads mount no folder that holds a hidden path. Each is an empty folder of the sandbox's own instead, with a mount
 * for each entry but the hidden ones, which are simply absent; one made later stays absent too. An ordinary file at the
 * top of such a folder is mounted by itself, so one the host replaces is gone from a running shell until its next start.
 */
import fs from "node:fs"
import path from "node:path"
import { between } from "./listed.ts"
import { socketRoots } from "./hidden.ts"
import { type SandboxPolicy, within } from "./policy.ts"

/** The most entries of one folder that are mounted one by one: a mount costs about 0.3 ms, and the argv has a limit. */
const MAX_ENTRIES = 2_000
/** The kernel's own, which `--proc` and `--dev` mount. */
const KERNEL = ["/proc", "/dev"]

/** The mounts of open reads: the whole disk read-only but the hidden paths, the devices, and the socket and temp roots,
 *  which are empty; then what is re-opened inside those (`Hidden.reopened`, and a home in a temp root). `made` are the
 *  folders of the sandbox's own, to remount read-only once every mount is made. Sockets and pipes on the way are left
 *  out; one deeper is there to see, and the seccomp filter keeps a call from connecting to it (`seccomp.ts`). */
export function openMounts(policy: SandboxPolicy): { args: string[]; made: string[] } {
  const { open, denied, office } = policy
  if (open === null) return { args: [], made: [] }
  // `--dev` makes a /dev/shm of the call's own.
  const roots = socketRoots().filter((root) => !within(root, "/dev"))
  const hidden = new Set([...KERNEL, ...roots, ...open.builtin, ...denied])
  const args: string[] = []
  const made: string[] = []
  const holds = (dir: string) => [...hidden].some((p) => p !== dir && within(p, dir))
  const folder = (dir: string) => {
    const entries = names(dir)
    // One the user can't list can't show its names; what is hidden in it is covered where it is.
    if (entries === null || entries.length > MAX_ENTRIES) {
      args.push("--ro-bind", dir, dir, ...[...hidden].filter((p) => p !== dir && within(p, dir)).flatMap(cover))
      return
    }
    if (dir !== "/") {
      args.push("--tmpfs", dir)
      made.push(dir)
    }
    for (const name of entries) {
      const p = path.join(dir, name)
      if (hidden.has(p)) continue
      const stat = lstat(p)
      if (stat?.isSymbolicLink()) args.push("--symlink", fs.readlinkSync(p), p)
      else if (stat?.isDirectory() && holds(p)) folder(p)
      else if (stat?.isDirectory() || stat?.isFile()) args.push("--ro-bind-try", p, p)
    }
  }
  folder("/")
  for (const root of roots) {
    args.push("--tmpfs", root)
    made.push(root)
  }
  const shut = (p: string) => denied.some((d) => within(p, d))
  const reopened = [...(roots.some((root) => within(office.home, root)) ? [office.home] : []), ...open.reopened]
  for (const p of reopened) if (!shut(p) && lstat(p)?.isDirectory()) folder(p)
  return { args, made }
}

/** The folders between a folder the call may write and a `deny_read` path inside it, outer ones first: each is mounted
 *  onto itself, so it can't be renamed, or the next call would find the path under a name nothing hides. */
export function deniedPins(root: string, denied: readonly string[]): string[] {
  return between([root], denied).filter((p) => lstat(p)?.isDirectory())
}

/** The mounts that cover each `deny_read` path a folder mounted whole shows: the session's folder, the listed ones, and
 *  `system`. An empty folder over a folder, `/dev/null` over a file. Nothing can cover a path that doesn't exist yet, or
 *  a file the host replaces while the call runs; the next call covers both. */
export function deniedMounts(policy: SandboxPolicy, system: readonly string[]): { args: string[]; made: string[] } {
  const whole = [policy.workspace, ...(policy.folders?.listed ?? []).map((f) => f.path), ...(policy.open ? [] : system)]
  const shown = policy.denied
    .filter((p) => whole.some((root) => within(p, root)))
    // Not one inside another, nor one reached through a link, which a mount would follow.
    .filter((p) => !policy.denied.some((other) => other !== p && within(p, other)) && real(path.dirname(p)))
  return { args: shown.flatMap(cover), made: shown.filter((p) => lstat(p)?.isDirectory()) }
}

/** What covers `p`: nothing for a missing one, or a link, whose target is hidden by its own path. */
function cover(p: string): string[] {
  const stat = lstat(p)
  if (stat === undefined || stat.isSymbolicLink()) return []
  return stat.isDirectory() ? ["--tmpfs", p] : ["--ro-bind", "/dev/null", p]
}

/** The names in `dir`, or null when the user can't list it. */
function names(dir: string): string[] | null {
  try {
    return fs.readdirSync(dir)
  } catch {
    return null
  }
}

/** Whether `dir` is reached through no link. */
function real(dir: string): boolean {
  try {
    return fs.realpathSync(dir) === dir
  } catch {
    return false
  }
}

/** `p`'s own stat, or undefined when it is gone or can't be looked at (another user's FUSE mount). */
function lstat(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p)
  } catch {
    return undefined
  }
}
