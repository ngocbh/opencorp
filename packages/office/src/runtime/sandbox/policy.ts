/** What one sandboxed call may touch. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Helper } from "../../platform.ts"
import type { HostGrant } from "../../util/hosts.ts"
import type { ShellFolders } from "./shell_folders.ts"
import type { OpenReads } from "./shell_reads.ts"

/** Home paths holding credentials or office state; a workspace may not be one of them or
 *  lie inside one, since the workspace is readable (and maybe writable) by model code. */
export const SENSITIVE_HOME_PATHS: readonly string[] = [
  ".opencorp",
  ".ssh",
  ".aws",
  ".gnupg",
  ".config",
  "Library",
  ".claude",
  ".codex",
  ".docker",
  ".kube",
  ".netrc",
]

/** The workspace would expose the home directory, the whole disk, credentials, or the office's own programs.
 *  `message` names the paths; `reason` says why without any, for a reply to a request that named the folder. */
export class UnsafeWorkspace extends Error {
  override name = "UnsafeWorkspace"

  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message)
  }
}

/** Refused: a sandbox profile would expose what it must keep out (hq's credentials, the office's home, the home, a
 *  file through a link), or it can't give a path the access set for it. */
export class UnsafeProfile extends Error {
  override name = "UnsafeProfile"
}

/** The office's own paths a workspace must stay clear of, and the home dir. */
export interface OfficePaths {
  /** The user's home dir; defaults to `os.homedir()`. */
  home?: string
  /** The install folders of the office and of the programs it runs: refused as, around or inside a workspace;
   *  write-denied by Seatbelt. */
  install?: readonly string[]
  /** Programs the office runs (git, codex, tmux, bwrap, ps, who, and its own runtime in a checkout): refused
   *  in a workspace as found, as realpath, and every folder or link the path walks through. */
  tools?: readonly string[]
  /** The daemon's PATH entries: refused in a workspace as found, as realpath, and every folder or link the
   *  path walks through. */
  path?: readonly string[]
}

/** The files the helper runs from: `[binary]`, or `[bun, entry]`. */
export function helperFiles(helper: Helper): string[] {
  return "binary" in helper ? [helper.binary] : [helper.bun, helper.entry]
}

/**
 * `p` made absolute with its components resolved left to right, as the OS does: a symlink is
 * replaced by its target before later components (`..` included) apply, a missing component is
 * kept as given, and a dangling link resolves to its target. A link met again while its own target
 * is being resolved is a loop and is kept as given, as Python's `os.path.realpath` does. The longest
 * existing part with no `\` then gets its on-disk spelling (case, firmlinks). When `visited` is given,
 * each path the walk enters is pushed to it, as its folder's on-disk spelling plus its own name.
 * Throws if a link's target is not valid UTF-8.
 */
export function realPath(p: string, visited?: string[]): string {
  return walk(p, visited, lookups())
}

/** What one check has asked the OS so far: each realpath (null when it failed) and each name's link target (null
 *  when it is no link). Made per `checkWorkspace` call or policy build and dropped when it returns, so every check
 *  looks at the disk again, and sees one answer per path while it runs. */
interface Lookups {
  spelling: Map<string, string | null>
  link: Map<string, Buffer | null>
}

/** An empty `Lookups`, for one top-level check. */
function lookups(): Lookups {
  return { spelling: new Map(), link: new Map() }
}

/** `realPath`, asking the OS through `cache`. */
function walk(p: string, visited: string[] | undefined, cache: Lookups): string {
  // Seatbelt matches resolved paths (/private/var/..., not /var/...), so every
  // path the profile names must be resolved the same way. The walk uses only lstat
  // and readlink on the raw string: path.resolve and realpathSync drop `..` before
  // links are resolved, and realpathSync reads `\` as a separator.
  const abs = path.isAbsolute(p) ? p : process.cwd() + "/" + p
  // A `{ done }` entry marks where a link's target ends, so its result can be kept.
  const pending: (string | { done: string })[] = abs.split("/").reverse()
  // Links met so far, as Python's realpath keeps them: a link maps to its resolved path, or to
  // null while its target is being walked. Each link is followed once, so the walk ends.
  const seen = new Map<string, string | null>()
  let resolved = "/"
  while (pending.length > 0) {
    const name = pending.pop()!
    if (typeof name !== "string") {
      seen.set(name.done, resolved)
      continue
    }
    if (name === "" || name === ".") continue
    if (name === "..") {
      // `resolved` holds no links (bar a looping one), so its dirname is the physical parent.
      resolved = path.dirname(resolved)
      continue
    }
    const next = resolved === "/" ? "/" + name : resolved + "/" + name
    const known = seen.get(next)
    if (known === null) {
      // A loop: no OS can traverse it (ELOOP), so the link stays as given.
      resolved = next
      continue
    }
    if (known !== undefined) {
      resolved = known
      continue
    }
    visited?.push(path.join(onDisk(resolved, cache), name))
    let raw = cache.link.get(next)
    if (raw === undefined) {
      let isLink = false
      try {
        isLink = fs.lstatSync(next).isSymbolicLink()
      } catch {}
      raw = isLink ? fs.readlinkSync(next, { encoding: "buffer" }) : null
      cache.link.set(next, raw)
    }
    if (raw === null) {
      resolved = next
      continue
    }
    seen.set(next, null)
    const target = raw.toString("utf8")
    // A lossy decode would make the walk look up a different name than the OS follows.
    if (!Buffer.from(target, "utf8").equals(raw)) throw new Error(`symlink ${next} has a target that is not UTF-8`)
    if (target.startsWith("/")) resolved = "/"
    pending.push({ done: next }, ...target.split("/").reverse())
  }
  return onDisk(resolved, cache)
}

/** `resolved` (absolute, links resolved) with its longest existing part with no `\` in its on-disk spelling. */
function onDisk(resolved: string, cache: Lookups): string {
  // On a case-insensitive volume home/.SSH is home/.ssh, and a firmlinked
  // /System/Volumes/Data/Users is /Users; realpathSync gives the on-disk spelling.
  let head = resolved
  let tail = ""
  while (head !== "/") {
    if (!head.includes("\\")) {
      let real = cache.spelling.get(head)
      if (real === undefined) {
        real = null
        try {
          real = fs.realpathSync(head)
        } catch {}
        cache.spelling.set(head, real)
      }
      if (real !== null) return path.join(real, tail)
    }
    tail = "/" + path.basename(head) + tail
    head = path.dirname(head)
  }
  return resolved
}

/** Whether `child` is `parent` or lies inside it (both resolved). */
export function within(child: string, parent: string): boolean {
  return parent === "/" || child === parent || child.startsWith(parent + "/")
}

/** Whether `path` is `dir` or lies inside it, both resolved as the OS resolves them (see `realPath`). */
export function isInside(path: string, dir: string): boolean {
  return within(realPath(path), realPath(dir))
}

/** `entries` with each absolute one resolved; relative ones are kept as given (they refuse every workspace). */
function realEntries(entries: readonly string[] | undefined, cache: Lookups): string[] {
  return (entries ?? []).map((e) => (path.isAbsolute(e) ? walk(e, undefined, cache) : e))
}

/** Throws `UnsafeWorkspace` if `workspace` is `/`, contains the home directory, is or lies inside a
 *  sensitive home path (`SENSITIVE_HOME_PATHS`), contains a program the office runs or a folder on its
 *  PATH (or a folder or link the path walks through), contains or lies inside the install folder of the
 *  office or such a program, or if any office path is relative. */
export function checkWorkspace(workspace: string, office: OfficePaths = {}): void {
  check(workspace, office, lookups())
}

/** `checkWorkspace`, asking the OS through `cache`. */
function check(workspace: string, office: OfficePaths, cache: Lookups): void {
  const ws = walk(workspace, undefined, cache)
  const home = walk(office.home ?? os.homedir(), undefined, cache)
  if (ws === "/" || within(home, ws)) {
    throw new UnsafeWorkspace(
      `workspace ${ws} contains the home directory ${home}; use a project folder`,
      "it contains the home directory; use a project folder",
    )
  }
  for (const rel of SENSITIVE_HOME_PATHS) {
    const sensitive = walk(path.join(home, rel), undefined, cache)
    if (within(ws, sensitive)) {
      throw new UnsafeWorkspace(
        `workspace ${ws} is inside the sensitive path ${sensitive}; use a project folder`,
        "it is inside a sensitive folder of the home directory; use a project folder",
      )
    }
  }
  const resolvedEntry = (entry: string, kind: string, visited?: string[]): string => {
    if (path.isAbsolute(entry)) return walk(entry, visited, cache)
    throw new UnsafeWorkspace(
      `workspace ${ws} is refused: the office's ${kind} has a relative entry ${JSON.stringify(entry)}; use absolute paths`,
      `the office's ${kind} has a relative entry; the office needs absolute paths`,
    )
  }
  // The OS walks a tool or PATH path on every spawn, so any folder or link it enters inside the
  // workspace could be swapped by whoever writes the workspace. Entering the workspace itself is
  // harmless: its root can't be replaced from inside.
  const contained = (entry: string, kind: string): string | undefined => {
    const visited: string[] = []
    const real = resolvedEntry(entry, kind, visited)
    return within(real, ws) ? real : visited.find((p) => p !== ws && within(p, ws))
  }
  for (const entry of office.tools ?? []) {
    const matched = contained(entry, "tool list")
    if (matched !== undefined) {
      throw new UnsafeWorkspace(
        `workspace ${ws} contains ${matched}, a program the office runs; use a project folder`,
        "it contains a program the office runs; use a project folder",
      )
    }
  }
  // After the tools, so a workspace holding a program is told which one rather than its install folder.
  for (const entry of office.install ?? []) {
    const install = resolvedEntry(entry, "install")
    const where = `${install}, where the office or a program it runs is installed; use a project folder`
    const folder = "a folder where the office or a program it runs is installed; use a project folder"
    if (within(install, ws)) throw new UnsafeWorkspace(`workspace ${ws} contains ${where}`, `it contains ${folder}`)
    if (within(ws, install)) throw new UnsafeWorkspace(`workspace ${ws} is inside ${where}`, `it is inside ${folder}`)
  }
  for (const entry of office.path ?? []) {
    const matched = contained(entry, "PATH")
    if (matched !== undefined) {
      throw new UnsafeWorkspace(
        `workspace ${ws} contains ${matched}, a folder on the office's PATH; use a project folder`,
        "it contains a folder on the office's PATH; use a project folder",
      )
    }
  }
}

/** Throws `UnsafeWorkspace` if `workspace` is, holds or lies inside any of `kept` (the office's own files), all
 *  compared resolved. */
export function checkClearOf(workspace: string, kept: readonly string[]): void {
  const ws = realPath(workspace)
  for (const entry of kept) {
    const own = realPath(entry)
    if (within(ws, own) || within(own, ws)) {
      throw new UnsafeWorkspace(
        `workspace ${ws} overlaps the office's files at ${own}`,
        "it overlaps the office's files; use a project folder",
      )
    }
  }
}

/** Throws `UnsafeWorkspace` if `workspace` is or lies in one of `denied` (`Hidden.denied`), both resolved. */
export function checkNotDenied(workspace: string, denied: readonly string[]): void {
  const hidden = denied.find((dir) => within(workspace, dir))
  if (hidden === undefined) return
  throw new UnsafeWorkspace(
    `workspace ${workspace} is or lies in ${hidden}, which deny_read hides`,
    "it is or lies in a folder hidden from the employee (deny_read)",
  )
}

/** What a `SandboxPolicy` is built from; a policy's own fields are a superset, so
 *  `new SandboxPolicy({ ...policy, helper })` rebuilds one with every check re-run; `withHelper` keeps the
 *  check and changes only the helper. */
export interface PolicyInit {
  workspace: string
  writable: boolean
  /** `true`: every host. `false`: none. A grant: only its hosts, through the office proxy. */
  network: boolean | HostGrant
  /** The grant when `network` is `false`: what a policy spread into a rebuild carries. */
  hosts?: HostGrant | null
  tmpdir: string
  readOnly?: readonly string[]
  helper?: Helper | undefined
  office?: OfficePaths
  /** The person's listed folders (`shellFolders`), or null for none. */
  folders?: ShellFolders | null
  /** The resolved `deny_read` paths (`Hidden.denied`); none by default. */
  denied?: readonly string[]
  /** What the call may read of the whole machine (`openReads`), or null for the workspace alone. */
  open?: OpenReads | null
}

/** The access one sandboxed call gets. Every path is resolved except tool and PATH entries, which are
 *  checked through every folder and link they walk through each time a policy is built from `PolicyInit`.
 *
 *  Throws `Error` if `workspace` or `tmpdir` is not an existing directory, and `UnsafeWorkspace`
 *  if `checkWorkspace` refuses the workspace or it is or lies in a `denied` path. */
export class SandboxPolicy {
  /** The session's folder; readable, and writable if `writable`. */
  readonly workspace: string
  /** Whether the workspace is writable (`permissions.filesystem.write` is `workspace`). Its `protectedPaths`
   *  stay read-only. */
  readonly writable: boolean
  /** Whether the call may use IP networking directly (`permissions.network: true`). False for a host list, so a
   *  reader that doesn't know host lists treats one as no network. */
  readonly network: boolean
  /** The host list's grant, or null; never set with `network`. A call under a policy with one needs a `Route` to the
   *  office proxy, its only way out. */
  readonly hosts: HostGrant | null
  /** A private, writable temp directory: the call's `TMPDIR`, and its `HOME` but with `open` (see `home`). */
  readonly tmpdir: string
  /** Extra read-only paths, such as the interpreter the file tools run on. */
  readonly readOnly: readonly string[]
  /** The `__fs-helper` program, when this call runs it; only its profile may read its files. */
  readonly helper: Helper | undefined
  /** The office's own paths and the home dir, every list set. */
  readonly office: Required<OfficePaths>
  /** The listed folders the call may also read or write, or null. */
  readonly folders: ShellFolders | null
  /** The paths hidden from the call whatever else it may read or write, but for its own temp folder and programs. No
   *  `without…` drops them. Seatbelt alone holds them. */
  readonly denied: readonly string[]
  /** Set, the call reads the whole machine but what this hides, with the user's own `HOME` and `PATH`; null, only the
   *  system, the workspace and the listed folders. Seatbelt alone opens them. */
  readonly open: OpenReads | null
  /** The user's home, not the call's: as given, and resolved. */
  readonly homes: readonly string[]

  constructor(init: PolicyInit) {
    const cache = lookups()
    this.workspace = existingDir("workspace", init.workspace, cache)
    this.writable = init.writable
    this.network = init.network === true
    this.hosts = typeof init.network === "object" ? init.network : init.network ? null : (init.hosts ?? null)
    this.tmpdir = existingDir("tmpdir", init.tmpdir, cache)
    this.readOnly = (init.readOnly ?? []).map((p) => walk(p, undefined, cache))
    this.helper = resolveHelper(init.helper, cache)
    this.folders = init.folders ?? null
    this.denied = [...(init.denied ?? [])]
    this.open = init.open ?? null
    const office = init.office ?? {}
    const home = office.home ?? os.homedir()
    this.office = {
      home: walk(home, undefined, cache),
      install: realEntries(office.install, cache),
      tools: [...(office.tools ?? [])],
      path: [...(office.path ?? [])],
    }
    this.homes = [...new Set([home, this.office.home])]
    check(this.workspace, this.office, cache)
    checkNotDenied(this.workspace, this.denied)
  }

  /** The call's `HOME`: the user's own with `open`, which it can read but not write; else its temp folder. */
  get home(): string {
    return this.open === null ? this.tmpdir : this.office.home
  }

  /** This policy with `helper` (resolved) in its place. Every other field is kept and the workspace check is not
   *  run again: this policy passed it when built from `PolicyInit`, and the check doesn't read the helper. */
  withHelper(helper: Helper | undefined): SandboxPolicy {
    const copy: SandboxPolicy = Object.create(SandboxPolicy.prototype)
    // Fresh lists, as a rebuild makes, so no two policies share one.
    const { home, install, tools, path: entries } = this.office
    const office = { home, install: [...install], tools: [...tools], path: [...entries] }
    const [readOnly, homes, denied] = [[...this.readOnly], [...this.homes], [...this.denied]]
    return Object.assign(copy, { ...this, readOnly, homes, denied, office, helper: resolveHelper(helper, lookups()) })
  }

  /** This policy with no host list: for a call that never goes through the office proxy, such as the file helper's.
   *  `network` is kept. */
  withoutHosts(): SandboxPolicy {
    if (this.hosts === null) return this
    return Object.assign(Object.create(SandboxPolicy.prototype) as SandboxPolicy, { ...this, hosts: null })
  }

  /** This policy with no listed folder: for the file helper's calls, which stay on the workspace. */
  withoutFolders(): SandboxPolicy {
    if (this.folders === null) return this
    return Object.assign(Object.create(SandboxPolicy.prototype) as SandboxPolicy, { ...this, folders: null })
  }

  /** This policy reading no more than the workspace, the system and the listed folders: for the file helper's calls. */
  withWorkspaceReads(): SandboxPolicy {
    if (this.open === null) return this
    return Object.assign(Object.create(SandboxPolicy.prototype) as SandboxPolicy, { ...this, open: null })
  }

  /** The workspace paths that stay read-only in a writable workspace: `.git` (its hooks and config; `.git` itself
   *  can't be renamed), and the harnesses' project config folders and files (`PROJECT_CONFIG_FOLDERS`,
   *  `PROJECT_CONFIG_FILES`). */
  get protectedPaths(): ProtectedPaths {
    return protectedIn(this.workspace)
  }
}

/** `SandboxPolicy.protectedPaths` for any writable folder `dir`. */
export function protectedIn(dir: string): ProtectedPaths {
  const git = path.join(dir, ".git")
  return {
    git,
    hooks: path.join(git, "hooks"),
    config: path.join(git, "config"),
    folders: PROJECT_CONFIG_FOLDERS.map((name) => path.join(dir, name)),
    files: PROJECT_CONFIG_FILES.map((name) => path.join(dir, name)),
  }
}

/** The project config folders and files Codex and Claude Code read at a folder's top level. A harness run as the
 *  owner (OpenCorp's, or the owner's own later `codex` or `claude`) may load them, and they can name programs it
 *  then runs outside any sandbox, so model code must not plant them. */
export const PROJECT_CONFIG_FOLDERS: readonly string[] = [".codex", ".agents", ".claude"]
export const PROJECT_CONFIG_FILES: readonly string[] = [".mcp.json"]

/** `SandboxPolicy.protectedPaths`: absolute paths in a writable folder. */
export interface ProtectedPaths {
  git: string
  hooks: string
  config: string
  folders: readonly string[]
  files: readonly string[]
}

/** `p` resolved; throws if it is not an existing directory. */
export function existingDir(name: string, p: string, cache: Lookups = lookups()): string {
  const resolved = walk(p, undefined, cache)
  // Any failed stat (missing, a file in the path, a link loop) means no directory.
  let isDir = false
  try {
    isDir = fs.statSync(resolved).isDirectory()
  } catch {}
  if (!isDir) throw new Error(`${name} ${resolved} is not an existing directory`)
  return resolved
}

/** `helper` with its files resolved. */
function resolveHelper(helper: Helper | undefined, cache: Lookups): Helper | undefined {
  if (helper === undefined) return undefined
  return "binary" in helper
    ? { binary: walk(helper.binary, undefined, cache) }
    : { bun: walk(helper.bun, undefined, cache), entry: walk(helper.entry, undefined, cache) }
}
