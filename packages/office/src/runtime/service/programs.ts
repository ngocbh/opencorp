/** The programs the daemon runs, each the absolute path found on the pinned `PATH` at start, so a package
 *  manager's upgrade (a link repointed to a new versioned folder) and a multi-call binary dispatching on `argv[0]`
 *  keep working; a folder a sandboxed call can write can't plant one. And the paths every workspace must stay
 *  clear of. */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { selfCommand } from "../../platform.ts"
import { type OfficePaths as SandboxOfficePaths, isInside, realPath } from "../sandbox/policy.ts"
import { binaryCheckout } from "../../util/checkout.ts"
import { type Env, which } from "../../util/env.ts"

/** The programs the daemon, its workers and the harnesses run; `socat` is what Claude Code's sandbox needs on Linux,
 *  and `socat`, `unshare`, `nsenter` and `ip` what a host list's namespace needs there. `gh` holds the owner's GitHub
 *  sign-in, for the employees granted GitHub. */
export const TOOL_NAMES = ["git", "gh", "codex", "claude", "socat", "tmux", "bwrap", "ps", "who", "unshare", "nsenter", "ip"] as const

/** One of `TOOL_NAMES`. */
export type ToolName = (typeof TOOL_NAMES)[number]

/** Each tool found, as the absolute path found on the pinned `PATH` at start; a missing one is absent. */
export type Tools = { readonly [K in ToolName]?: string }

/** An npm platform package's folder name, `opencorp-<os>-<cpu>`. */
const PLATFORM_PACKAGE = /^opencorp-[a-z0-9]+-[a-z0-9]+$/

/**
 * Each tool as the absolute path `env.PATH`'s absolute entries find it at, not its realpath. Codex is
 * `OPENCORP_CODEX_BIN` when set (a name looked up on the path, or an absolute path; a relative path finds nothing),
 * else `codex`; a missing override never falls back to `codex`. Claude Code is `OPENCORP_CLAUDE_BIN`, alike, and
 * socat `OPENCORP_SOCAT_BIN`.
 */
export function resolveTools(env: Env): Tools {
  const tools: { [K in ToolName]?: string } = {}
  const overrides: { [K in ToolName]?: string } = {
    codex: env.OPENCORP_CODEX_BIN,
    claude: env.OPENCORP_CLAUDE_BIN,
    socat: env.OPENCORP_SOCAT_BIN,
  }
  for (const name of TOOL_NAMES) {
    // `||`: an empty override means the tool's own name.
    const found = which(overrides[name] || name, env.PATH)
    if (found !== null) tools[name] = found
  }
  return tools
}

/**
 * The office's install folders, as realpaths. A checkout command
 * (`[bun, ...flags, <checkout>/packages/cli/src/main.ts]`) is the checkout root, and so is a binary built in the
 * checkout (`binaryCheckout`), which serves HQ's app from it. Any other compiled binary at
 * `<pkg>/bin/opencorp`, with `<pkg>` an `opencorp-<os>-<cpu>` package, is that package, plus the `opencorp` shim
 * package when npm's layouts put it there: hoisted beside `<pkg>` in the same `node_modules`, or nested, with `<pkg>`
 * in the `node_modules` of a shim that itself sits in a `node_modules`. pnpm's store isn't searched: a workspace
 * containing the store already contains the package. Any other binary is its own folder.
 */
export function installPaths([program, ...rest]: readonly [string, ...string[]] = selfCommand()): string[] {
  const entry = rest.at(-1)
  if (entry !== undefined) return [path.dirname(path.dirname(path.dirname(path.dirname(realPath(entry)))))]
  const binary = realPath(program)
  const checkout = binaryCheckout(binary)
  if (checkout !== null) return [checkout]
  const bin = path.dirname(binary)
  const pkg = path.dirname(bin)
  const inPackage =
    path.basename(binary) === "opencorp" && path.basename(bin) === "bin" && PLATFORM_PACKAGE.test(path.basename(pkg))
  if (!inPackage) return [bin]
  const parent = path.dirname(pkg)
  if (path.basename(parent) !== "node_modules") return [pkg]
  const sibling = path.join(parent, "opencorp")
  if (fs.existsSync(sibling)) return [pkg, realPath(sibling)]
  const shim = path.dirname(parent)
  // A project folder that happens to be named opencorp is not the shim; npm's nested shim is itself a package.
  if (path.basename(shim) === "opencorp" && path.basename(path.dirname(shim)) === "node_modules") return [pkg, shim]
  return [pkg]
}

/**
 * The folder a program at the realpath `real` is installed in, whose files it may run or load: under a Homebrew
 * `Cellar`, the Homebrew prefix (the tool loads its dependencies' libraries through `opt/<dep>` links and reads its
 * config from `etc`, and an upgrade repoints the pinned link to a new version); in the Nix store, the whole store,
 * since a tool loads libraries from other entries; in a `bin` folder, that folder's parent; else its own folder. A
 * candidate holding one of `keep` (the home dir and the office's own folders) or the whole disk falls back to the
 * program's own folder, and then to none.
 */
export function toolRoot(real: string, keep: readonly string[] = [os.homedir()]): string | undefined {
  const parts = real.split("/")
  const cellar = parts.indexOf("Cellar")
  const store = parts.findIndex((part, i) => part === "nix" && parts[i + 1] === "store")
  const bin = path.dirname(real)
  let root = path.basename(bin) === "bin" ? path.dirname(bin) : bin
  if (cellar > 0 && cellar + 2 < parts.length) root = parts.slice(0, cellar).join("/") || "/"
  else if (store >= 0 && store + 3 < parts.length) root = parts.slice(0, store + 2).join("/")
  for (const candidate of [root, bin]) {
    if (path.dirname(candidate) !== candidate && !keep.some((dir) => isInside(dir, candidate))) return candidate
  }
  return undefined
}

/**
 * What every workspace must stay clear of: the install plus each tool's install folder (`toolRoot`, kept clear of
 * `keep`), each tool's found path and its realpath, then, last, the program running the office (`command[0]`'s
 * realpath: the binary, or a checkout's Bun, which doctor judges the daemon's code by), and the absolute entries of
 * `env.PATH`. The policy also refuses every folder or link a tool or
 * `PATH` entry's path walks through; a relative `PATH` entry is already gone (`daemonEnv`), and would refuse every
 * workspace if kept.
 */
export function workspaceGuards(
  tools: Tools,
  env: Env,
  command: readonly [string, ...string[]] = selfCommand(),
  keep: readonly string[] = [os.homedir()],
): SandboxOfficePaths {
  const found = Object.values(tools).filter((tool) => tool !== undefined)
  const reals = [...found.map((tool) => realPath(tool)), realPath(command[0])]
  return {
    install: [...new Set([...installPaths(command), ...reals.flatMap((real) => toolRoot(real, keep) ?? [])])],
    tools: [...new Set(found.flatMap((tool) => [tool, realPath(tool)])), realPath(command[0])],
    path: (env.PATH ?? "").split(":").filter((entry) => entry.startsWith("/")),
  }
}
