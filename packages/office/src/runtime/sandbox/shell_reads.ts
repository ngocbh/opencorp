/** What the terminal's commands may read of the whole machine, for an employee whose `filesystem.read` is `system`. */
import path from "node:path"
import type { Hidden } from "./hidden.ts"
import { cleanEntries, writableOf } from "./listed.ts"
import { realPath } from "./policy.ts"
import type { ShellFolders } from "./shell_folders.ts"

/** Open reads: everything but `builtin`, the devices and the socket roots, every path resolved. */
export interface OpenReads {
  /** The built-in hidden list, the office's home and the harnesses' config (`Hidden.builtin`). */
  readonly builtin: readonly string[]
  /** The folders inside `builtin` that stay readable (`Hidden.reopened`). */
  readonly reopened: readonly string[]
  /** The owner's `PATH` entries the call's own keeps. */
  readonly path: readonly string[]
}

/** The open reads of a call that may write `workspace` (if `writable`), `tmpdir` and the writable ones of `folders`.
 *  `path` is the owner's `PATH`: an entry that is in, or walks through, what the call or others (`othersWritable`) may
 *  write is left out, and so is a relative one. File modes don't count: Homebrew's `bin` is group-writable by design. */
export function openReads(
  { builtin, reopened }: Hidden,
  call: {
    workspace: string
    writable: boolean
    tmpdir: string
    folders: ShellFolders | null
    othersWritable: readonly string[]
    path: readonly string[]
  },
): OpenReads {
  const own = [...(call.writable ? [call.workspace] : []), call.tmpdir, ...call.othersWritable].map((dir) => realPath(dir))
  const writable = [...own, ...writableOf(call.folders?.listed ?? [])]
  const entries = call.path.filter((entry) => path.isAbsolute(entry))
  return { builtin, reopened, path: cleanEntries(entries, writable) }
}
