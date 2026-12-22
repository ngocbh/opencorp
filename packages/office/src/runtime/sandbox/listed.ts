/** The folders an employee's `permissions` lists beside the session's, checked and resolved, and what stays read-only in
 *  the writable ones: shared by the terminal's sandbox and the harnesses' own. */
import fs from "node:fs"
import path from "node:path"
import {
  PROJECT_CONFIG_FILES, PROJECT_CONFIG_FOLDERS, realPath, UnsafeProfile, UnsafeWorkspace, within,
} from "./policy.ts"

/** The harnesses' own config under the home, and whether each is a folder: Codex's `~/.codex`, and Claude Code's
 *  `~/.claude` and `~/.claude.json`. */
export const HARNESS_CONFIG: readonly [string, boolean][] = [
  [".codex", true],
  [".claude", true],
  [".claude.json", false],
]

/** A listed folder, resolved. */
export interface Listed {
  path: string
  access: "read" | "write"
}

/** A path kept read-only, and whether it is a folder (Claude Code's edit deny then covers what is in it). */
export interface Kept {
  path: string
  folder: boolean
}

/** The paths of the writable ones of `folders`. */
export function writableOf(folders: readonly Listed[]): string[] {
  return folders.filter((folder) => folder.access === "write").map((folder) => folder.path)
}

/** The paths of the read-only ones of `folders`. */
export function readOnlyOf(folders: readonly Listed[]): string[] {
  return folders.filter((folder) => folder.access === "read").map((folder) => folder.path)
}

/** `p.folders` resolved, each exactly as listed: refused if it is the session's folder or listed twice, or if its
 *  path walks through a folder the harness can write (the session's folder if writable, the temp folder, another
 *  writable listed folder), where the harness could swap a folder on the way for a link before the next build. */
export function listedFolders(
  p: { folders: readonly Listed[]; writable: boolean },
  workspace: string,
  tmpdir: string,
): Listed[] {
  const walks = p.folders.map((folder) => {
    if (folder.access !== "read" && folder.access !== "write") {
      throw new UnsafeProfile(`the listed folder ${folder.path} has no access "read" or "write"`)
    }
    const visited: string[] = []
    return { path: realPath(folder.path, visited), access: folder.access, visited }
  })
  const writable = [...(p.writable ? [workspace] : []), tmpdir, ...writableOf(walks)]
  walks.forEach((walk, i) => {
    if (walk.path === workspace) throw new UnsafeProfile(`the listed folder ${walk.path} is the session's folder`)
    if (walks.findIndex((other) => other.path === walk.path) !== i) {
      throw new UnsafeProfile(`the folder ${walk.path} is listed twice`)
    }
    for (const root of writable) {
      if (root === walk.path) continue
      const through = within(walk.path, root) ? walk.path : walk.visited.find((v) => v !== root && within(v, root))
      if (through !== undefined) {
        throw new UnsafeProfile(
          `the listed folder ${walk.path} is reached through ${through}, in ${root}, which the harness can write`,
        )
      }
    }
  })
  return walks.map((walk) => ({ path: walk.path, access: walk.access }))
}

/** The project paths both harnesses keep read-only, whatever listed folder covers them, in the session's folder and
 *  at its git root, and `.git` alone in each other folder above the session's folder that `writable` (the folders the
 *  harness can write) holds: git finds a repository in any folder above, and runs its config as the owner. Above the
 *  writable folders nothing is kept, since the harness can't write there and a `read` entry would open it.
 *
 *  `.git` is kept whole (a folder, a worktree's `.git` file, or missing, which both harnesses' sandboxes hold too, so
 *  no `git init` starts a repository), then the project config folders and files. Only its parts would leave
 *  `mv .git` open, and Codex can't mount a missing part inside a read-only `.git`. A link is left out, unprotected:
 *  both harnesses' Linux sandboxes bind a read-only path onto itself, which follows a link and would mount its
 *  target. */
export function keptPaths(workspace: string, gitRoot: string | null, writable: readonly string[]): Kept[] {
  const others = writable.filter((root) => root !== workspace)
  const dirs: [dir: string, whole: boolean][] = [[workspace, true]]
  // Folders above one outside every writable folder are outside them too.
  for (let dir = path.dirname(workspace); others.some((root) => within(dir, root)); dir = path.dirname(dir)) {
    dirs.push([dir, dir === gitRoot])
    if (dir === "/") break
  }
  const kept = dirs.flatMap(([dir, whole]): Kept[] => {
    const git = path.join(dir, ".git")
    return [
      { path: git, folder: !fs.lstatSync(git, { throwIfNoEntry: false })?.isFile() },
      ...(whole ? PROJECT_CONFIG_FOLDERS.map((name) => ({ path: path.join(dir, name), folder: true })) : []),
      ...(whole ? PROJECT_CONFIG_FILES.map((name) => ({ path: path.join(dir, name), folder: false })) : []),
    ]
  })
  return kept.filter((k) => !fs.lstatSync(k.path, { throwIfNoEntry: false })?.isSymbolicLink())
}

/** What of `config` (the office's home and the harnesses' own config, resolved) is held read-only whatever is listed:
 *  each one a folder in `writable` holds, and each writable listed folder inside one. A command that wrote Codex's
 *  `config.toml` would widen the next thread's own profile, which is deep-merged with it; one that wrote the office's
 *  files, its grants. One no writable folder covers stays as it is, denied by name or read-only, so no `read` entry
 *  opens it. While a command runs, Claude Code's Linux sandbox holds a missing one with an empty file on the host. */
export function heldPaths(folders: readonly Listed[], writable: readonly string[], config: readonly Kept[]): Kept[] {
  const covered = config.filter((c) => writable.some((root) => within(c.path, root)))
  const inside = writableOf(folders)
    .filter((w) => config.some((c) => c.path !== w && within(w, c.path)))
    .map((w) => ({ path: w, folder: true }))
  const held = new Map([...covered, ...inside].map((k) => [k.path, k]))
  return [...held.values()]
}

/** Throws `UnsafeWorkspace` if the walk to `workspace` passes a link inside one of `writable` (the temp folder and the
 *  writable listed folders): the harness could repoint it before the next start. The session's folder may lie in a
 *  writable listed folder; only a link on the way is refused, as for a listed folder. */
export function checkReached(workspace: string, writable: readonly string[]): void {
  const walked: string[] = []
  realPath(workspace, walked)
  for (const step of walked) {
    const root = writable.find((r) => step !== r && within(step, r))
    if (root === undefined || !fs.lstatSync(step, { throwIfNoEntry: false })?.isSymbolicLink()) continue
    throw new UnsafeWorkspace(
      `workspace ${workspace} is reached through ${step}, a link in ${root}, which the harness can write`,
      "it is reached through a link the employee can change",
    )
  }
}

/** Whether `p` (followed) exists and its group or others may write it. */
export function openToOthers(p: string): boolean {
  const stat = fs.statSync(p, { throwIfNoEntry: false })
  return stat !== undefined && (stat.mode & 0o022) !== 0
}

/** The git root of `dir`, a resolved folder: the nearest folder at or above it holding `.git` (a folder, a worktree's
 *  file, or a link), as `git rev-parse --show-toplevel` finds it, or null. Nothing is run. */
export function gitRootOf(dir: string): string | null {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.lstatSync(path.join(at, ".git"), { throwIfNoEntry: false }) !== undefined) return at
    if (at === path.dirname(at)) return null
  }
}

/** `entries` (absolute folders) that may go on an employee's PATH: none that is in, or walks through, one of
 *  `writable`, each once. */
export function cleanEntries(entries: readonly string[], writable: readonly string[]): string[] {
  const clean = entries.filter((entry) => {
    const visited: string[] = []
    const real = realPath(entry, visited)
    return ![real, ...visited].some((p) => writable.some((root) => within(p, root)))
  })
  return [...new Set(clean)]
}

/** The `bin` of each read-only one of `folders`, less any that others than the user may write (it or its folder is
 *  group- or other-writable). */
export function binsOf(folders: readonly Listed[]): string[] {
  return readOnlyOf(folders)
    .filter((folder) => !openToOthers(folder) && !openToOthers(path.join(folder, "bin")))
    .map((folder) => path.join(folder, "bin"))
}

/** The folders strictly between each of `roots` and each of `targets` it holds, outer ones first, each once. */
export function between(roots: readonly string[], targets: readonly string[]): string[] {
  const found = new Set<string>()
  for (const root of roots) {
    for (const target of targets) {
      if (target === root || !within(target, root)) continue
      for (let dir = path.dirname(target); dir !== root; dir = path.dirname(dir)) found.add(dir)
    }
  }
  return [...found].sort((a, b) => a.length - b.length)
}
