/** The folders an employee's `permissions` lists, as the terminal's sandbox opens them: checked as a harness's are
 *  (`listed.ts`), with what stays closed or read-only in them. */
import fs from "node:fs"
import path from "node:path"
import { hiddenPaths } from "./hidden.ts"
import {
  binsOf, checkReached, cleanEntries, gitRootOf, HARNESS_CONFIG, heldPaths, type Kept, keptPaths, type Listed,
  listedFolders, writableOf,
} from "./listed.ts"
import { existingDir, type OfficePaths, realPath, UnsafeProfile, within } from "./policy.ts"

/** What the terminal's folders are built from: the harness permission's fields of the same names, with the shell's own
 *  temp folder. */
export interface ShellListing {
  workspace: string
  writable: boolean
  tmpdir: string
  folders: readonly Listed[]
  home: string
  officeHome: string
  office?: OfficePaths
  harnessHomes?: readonly string[]
  othersWritable?: readonly string[]
  tempRoot?: string
}

/** The listed folders of one terminal's sandbox, every path resolved. */
export interface ShellFolders {
  /** Outer folders before the ones inside them, whose access wins. */
  listed: readonly Listed[]
  /** Read-only wherever a writable folder holds them: the harnesses' config, the programs the office runs and the
   *  folders on its PATH, all of which run or load outside any sandbox; and `.git` and project config above the
   *  session's folder. */
  held: readonly Kept[]
  /** The folders between a writable folder and what it holds of `held`, the session's folder or the office's home. None
   *  can be renamed, or a command could move one away and put its own in its place, or read what `closed` hides under
   *  another name. */
  pinned: readonly string[]
  /** `<OPENCORP_HOME>` where a listed folder covers it or lies in it: closed whatever is listed, since it holds the
   *  model's key and every session's record. Null otherwise. */
  closed: string | null
  /** The read-only folders' `bin`s, for the call's PATH. */
  bins: readonly string[]
  /** The hidden paths (`hiddenPaths`) the folders open, for the command reader to ask about. */
  opened: readonly string[]
}

/** The folders of `p` for the terminal, or null when it lists none but the session's own, whose access is `writable`'s
 *  to say. An inner folder may be writable in a read-only outer one, which the harnesses refuse. Throws
 *  `UnsafeProfile` for a listing the harnesses refuse otherwise (`listedFolders`), and `UnsafeWorkspace` when the
 *  session's folder is reached through a link in a writable one (`checkReached`). */
export function shellFolders(p: ShellListing): ShellFolders | null {
  for (const { path: given } of p.folders) {
    const shown = `the listed folder ${JSON.stringify(given)}`
    if (given.includes("\0")) throw new UnsafeProfile(`${shown} holds a null byte`)
    if (!path.isAbsolute(given)) throw new UnsafeProfile(`${shown} isn't absolute`)
  }
  const workspace = existingDir("workspace", p.workspace)
  const tmpdir = existingDir("tmpdir", p.tmpdir)
  const folders = p.folders.filter((folder) => realPath(folder.path) !== workspace)
  if (folders.length === 0) return null
  const listed = listedFolders({ folders, writable: p.writable }, workspace, tmpdir).sort(
    (a, b) => a.path.length - b.path.length,
  )
  if (p.tempRoot !== undefined) {
    const top = realPath(p.tempRoot)
    const near = listed.find((folder) => within(folder.path, top) || within(top, folder.path))
    if (near !== undefined) {
      throw new UnsafeProfile(`the listed folder ${near.path} holds or lies in ${top}, the harnesses' private folder`)
    }
  }
  const roots = writableOf(listed)
  checkReached(p.workspace, roots)
  const home = realPath(p.home)
  const officeHome = realPath(p.officeHome)
  const others = (p.othersWritable ?? []).map((dir) => realPath(dir))
  const held = heldIn(p, { home, workspace, listed, roots })
  const covers = (target: string) => listed.some((f) => within(target, f.path) || within(f.path, target))
  const { builtin, reopened } = hiddenPaths({ home, officeHome, harnessHomes: p.harnessHomes })
  const opens = (hidden: string) =>
    listed.some((f) => within(hidden, f.path) || (within(f.path, hidden) && !reopened.some((r) => within(f.path, r))))
  const writable = [...(p.writable ? [workspace] : []), tmpdir, ...roots, ...others]
  return {
    listed,
    held,
    pinned: between(roots, [workspace, officeHome, ...held.map((h) => h.path)]),
    closed: covers(officeHome) ? officeHome : null,
    // A `:` would split an entry in two.
    bins: cleanEntries(binsOf(listed).filter((bin) => fs.existsSync(bin) && !bin.includes(":")), writable),
    opened: builtin.filter(opens),
  }
}

/** `ShellFolders.held` for `listed`, whose writable ones are `roots`. */
function heldIn(
  p: ShellListing,
  { home, workspace, listed, roots }: { home: string; workspace: string; listed: Listed[]; roots: string[] },
): Kept[] {
  if (roots.length === 0) return []
  const folders = (dirs: readonly string[]): Kept[] => dirs.map((dir) => ({ path: realPath(dir), folder: true }))
  const config: Kept[] = [
    ...HARNESS_CONFIG.map(([rel, folder]) => ({ path: realPath(path.join(home, rel)), folder })),
    ...folders([...(p.harnessHomes ?? []), ...(p.office?.install ?? [])]),
  ]
  // Only what a writable folder holds: one inside a PATH folder is no program of it.
  const run = [
    ...folders((p.office?.path ?? []).filter((entry) => path.isAbsolute(entry))),
    ...(p.office?.tools ?? []).filter((tool) => path.isAbsolute(tool)).map((t) => ({ path: realPath(t), folder: false })),
  ].filter((kept) => roots.some((root) => within(kept.path, root)))
  // The session's folder has its own protection (`SandboxPolicy.protectedPaths`).
  const above = keptPaths(workspace, gitRootOf(workspace), roots).filter((kept) => !within(kept.path, workspace))
  const held = [...heldPaths(listed, roots, config), ...run, ...above]
  return [...new Map(held.map((kept) => [kept.path, kept])).values()]
}

/** The folders strictly between each of `roots` and each of `targets` it holds, outer ones first, each once. */
function between(roots: readonly string[], targets: readonly string[]): string[] {
  const found = new Set<string>()
  for (const root of roots) {
    for (const target of targets) {
      if (target === root || !within(target, root)) continue
      for (let dir = path.dirname(target); dir !== root; dir = path.dirname(dir)) found.add(dir)
    }
  }
  return [...found].sort((a, b) => a.length - b.length)
}
