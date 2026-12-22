/** The paths an employee's commands may not read when they may read the rest of the machine, resolved on this one. */
import path from "node:path"
import { HIDDEN_HOME_PATHS } from "../../util/hidden.ts"
import { realPath, UnsafeProfile, within } from "./policy.ts"

/** Whose paths to hide. */
export interface HiddenFrom {
  /** The owner's home, where `~/` points. */
  home: string
  /** `<OPENCORP_HOME>`. */
  officeHome: string
  /** The harnesses' config folders set apart from the home (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`). */
  harnessHomes?: readonly string[]
  /** The company's and the person's `deny_read`, as written. */
  denyRead?: readonly string[]
}

/** The hidden paths, absolute and each once. One reached through a link is given twice, where the link is and where
 *  it points: a sandbox matches the path a read ends at, and dotfile managers make `~/.aws` a link. */
export interface Hidden {
  /** The built-in list, the office's home and the harnesses' config. A folder the owner lists for the employee opens
   *  the ones it covers. */
  builtin: string[]
  /** The folders inside `builtin` that stay readable. */
  reopened: string[]
  /** `denyRead`, which nothing opens. */
  denied: string[]
}

/** Characters a harness reads as a pattern in a path. */
const PATTERN = /[*?[\]{}]/

/** Resolves what `from` hides. A path that doesn't exist is hidden too, for when it does. Throws `UnsafeProfile` for a
 *  `denyRead` path that isn't absolute or `~/…`, holds a null byte or a pattern character, or is or holds the home. */
export function hiddenPaths({ home, officeHome, harnessHomes = [], denyRead = [] }: HiddenFrom): Hidden {
  const top = realPath(home)
  const builtin: string[] = []
  const reopened: string[] = []
  for (const entry of HIDDEN_HOME_PATHS) {
    const hidden = bothOf(path.join(top, entry.path))
    builtin.push(...hidden)
    for (const open of entry.reopen ?? []) {
      // A link out of the hidden folder would open its target, which may be hidden itself.
      const real = realPath(path.join(top, open))
      if (hidden.some((root) => within(real, root))) reopened.push(real)
    }
  }
  builtin.push(...[officeHome, ...harnessHomes].flatMap(bothOf))
  const denied = denyRead.flatMap((entry) => {
    const shown = `the deny_read path ${JSON.stringify(entry)}`
    if (entry.includes("\0")) throw new UnsafeProfile(`${shown} holds a null byte`)
    const p = entry.startsWith("~/") ? path.join(top, entry.slice(2)) : entry
    if (!path.isAbsolute(p)) throw new UnsafeProfile(`${shown} isn't absolute`)
    const both = bothOf(p)
    if (both.some((at) => PATTERN.test(at))) throw new UnsafeProfile(`${shown} would be read as a pattern`)
    if (both.some((at) => within(top, at))) throw new UnsafeProfile(`${shown} is or holds the home`)
    return both
  })
  return { builtin: [...new Set(builtin)], reopened: [...new Set(reopened)], denied: [...new Set(denied)] }
}

/** `p` in its resolved folder, and what it resolves to where that differs. */
function bothOf(p: string): string[] {
  const plain = path.resolve(p)
  const at = path.join(realPath(path.dirname(plain)), path.basename(plain))
  return [...new Set([at, realPath(plain)])]
}
