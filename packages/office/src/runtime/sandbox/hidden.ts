/** The paths an employee's commands may not read when they may read the rest of the machine, resolved on this one. */
import fs from "node:fs"
import path from "node:path"
import { HIDDEN_HOME_PATHS } from "../../util/hidden.ts"
import { realPath, UnsafeProfile, within } from "./policy.ts"

/** Where the owner's own Unix sockets and temp files live: tmux's, ssh-agent's, D-Bus's (`/run/user/<uid>`), other
 *  Claude Code sessions' inboxes. Claude Code's Bash sandbox reads everything but `denyRead`, and on Linux the seccomp
 *  filter that blocks a Unix socket is optional (2.1.358 has it in place on arm64, measured, but no setting requires it
 *  and doctor can't see it without a model call), so a command that can read a socket there can
 *  connect to it and act as the owner. So they
 *  are all denied, but what a listed folder covers; the session's folder and temp folder (`allowRead`) are re-opened
 *  inside them. macOS's per-user temp folders are under `/var/folders`.
 *
 *  - `/run/systemd/resolve`, whose stub `/etc/resolv.conf` often links to, stays denied with a network too:
 *    Claude Code's proxy resolves names outside the sandbox, so commands need no resolver.
 *  - Unverified with a real Claude Code: that the temp folder, an `allowRead` under the `/tmp` deny, works, and that
 *    the sandbox's proxy bridge puts its sockets in the session's temp folder (its `TMPDIR`), not in `/tmp`. */
export const SOCKET_ROOTS: readonly string[] = [
  "/tmp",
  "/var/tmp",
  "/var/run",
  "/run",
  "/dev/shm",
  ...(process.platform === "darwin" ? ["/var/folders"] : []),
]

/** The `SOCKET_ROOTS` this machine has, resolved, each once. */
export function socketRoots(): string[] {
  return [...new Set(SOCKET_ROOTS.filter((root) => fs.existsSync(root)).map((root) => realPath(root)))]
}

/** The Unix sockets programs have bound outside the socket roots, by `table` (`/proc/net/unix`'s text; default this
 *  machine's, none off Linux), resolved. With open reads each harness is denied them: a read-only mount doesn't stop a
 *  connect, and Codex's sandbox (0.180.0, measured) lets a command make a Unix socket. One bound after the session
 *  starts isn't among them, nor one whose path a harness would read as a pattern. */
export function boundSockets(table: string = unixTable()): string[] {
  const roots = socketRoots()
  const found = table.split("\n").flatMap((line) => {
    // Num RefCount Protocol Flags Type St Inode Path; an abstract socket's name starts with @.
    const p = /^[0-9a-f]+: (?:\S+ +){5}\d+ (\/.*)$/i.exec(line)?.[1]
    if (p === undefined || PATTERN.test(p) || !isSocket(p)) return []
    const real = path.join(realPath(path.dirname(p)), path.basename(p))
    return roots.some((root) => within(real, root)) ? [] : [real]
  })
  return [...new Set(found)].sort()
}

/** Whether `p` is a socket; false when the user can't look at it, and so can't reach it either. */
function isSocket(p: string): boolean {
  try {
    return fs.lstatSync(p).isSocket()
  } catch {
    return false
  }
}

function unixTable(): string {
  if (process.platform !== "linux") return ""
  try {
    return fs.readFileSync("/proc/net/unix", "utf8")
  } catch {
    return ""
  }
}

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
