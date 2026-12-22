/** The paths of the owner's home no employee's commands may read, as written: the one place the list is defined.
 *  `runtime/sandbox/hidden.ts` resolves it for the sandboxes; the company's lint reads it as it is. */
import path from "node:path"

/** One hidden path, relative to the home, and the folders inside it that stay readable. */
export interface HiddenHomePath {
  readonly path: string
  readonly reopen?: readonly string[]
}

/** The home's credentials, shell histories and the harnesses' own state. `~/.npmrc` and `~/.config/gh` are left out:
 *  everyday commands need them. `~/.config` is listed by folder, so those tools' settings stay readable. */
export const HIDDEN_HOME_PATHS: readonly HiddenHomePath[] = [
  ...[
    // Keys and logins, each a folder.
    ".ssh", ".aws", ".gnupg", ".azure", ".okta", ".kube", ".docker", ".terraform.d", ".password-store",
    // Files.
    ".netrc", ".git-credentials", ".vault-token", ".terraformrc", ".pgpass",
    // What was typed into a shell or a REPL, secrets included.
    ".bash_history", ".bash_sessions", ".zsh_history", ".zsh_sessions", ".zhistory", ".sh_history", ".histfile",
    ".local/share/fish/fish_history", ".python_history", ".node_repl_history", ".irb_history", ".psql_history",
    ".mysql_history", ".sqlite_history", ".rediscli_history",
    ".config/gcloud", ".config/op", ".config/sops", ".config/rclone", ".config/doctl", ".config/hub",
    ".config/stripe", ".config/git/credentials",
    // Model logins: yian's, OpenCode's, and the office's and the harnesses' own state.
    ".config/yian", ".yian", ".local/share/opencode/auth.json",
    ".opencorp", ".claude", ".claude.json", ".codex",
  ].map((p) => ({ path: p })),
  // Whole, since a list of its credential folders would miss browser profiles, Mail and app containers.
  { path: "Library", reopen: ["Library/Caches", "Library/pnpm", "Library/Preferences/pnpm"] },
]

/** The hidden paths, each as `~/…`, that a folder listed as `folder` opens, whole or in part: those it is, holds or
 *  lies in. Compared as written, so only a `~/…` folder names any. */
export function hiddenUnder(folder: string): string[] {
  if (!folder.startsWith("~/")) return []
  const at = path.posix.normalize(folder.slice(2) || ".").replace(/(?<=.)\/+$/, "")
  const inside = (p: string, root: string) => root === "." || p === root || p.startsWith(`${root}/`)
  return HIDDEN_HOME_PATHS.filter(
    (entry) => inside(entry.path, at) || (inside(at, entry.path) && !entry.reopen?.some((open) => inside(at, open))),
  ).map((entry) => `~/${entry.path}`)
}
