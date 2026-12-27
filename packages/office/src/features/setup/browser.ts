/** `opencorp browser install`: puts the office's browser in its folder (`OfficePaths.browser`), once. It is the
 *  `playwright-core` package the office drives, fetched from npm and checked against the hash pinned here, and the
 *  one Chromium build that package names, fetched by the package's own installer. Nothing else installs them: the
 *  download is about 100 MB, and the owner starts it. On Linux Chromium also needs shared libraries of the system's,
 *  which only the owner can install: the command names the ones this machine lacks. */
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { PLAYWRIGHT_VERSION, browserInstall, headlessShell } from "../../runtime/sandbox/browser.ts"
import { privateDir } from "../../runtime/sandbox/harness_temp.ts"
import { type Completed, runCommand } from "../../runtime/service/launch.ts"
import { CHECKOUT_FLAGS } from "../../platform.ts"
import type { Env } from "../../util/env.ts"

/** npm's hash of the `playwright-core` tarball of `PLAYWRIGHT_VERSION`. */
export const PLAYWRIGHT_INTEGRITY =
  "sha512-HBV/RJg81z5BiiZ9yPzIiClYV/QMsDCKUyogwH9p3MCP6IYjUFu/MActgYAvK0oWyV9NlwM3GLBjADyWgydVyg=="

/** How long Playwright's installer has for the build. */
const INSTALL_TIMEOUT_MS = 15 * 60_000

/** The environment's names the installer is given, when set: how this machine reaches the network. */
const PROXY_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"]

/** Why the browser wasn't installed, in words for the owner. */
export class BrowserInstallError extends Error {}

/** What an install is given; tests pass stand-ins for the network and the installer. */
export interface InstallOptions {
  /** The office's browser folder (`OfficePaths.browser`). */
  root: string
  /** The Bun that runs Playwright's installer: the office's own binary, or the Bun a checkout runs on. */
  runtime: string
  platform: NodeJS.Platform
  arch: string
  /** The owner's environment, read only for `PROXY_ENV`. */
  environ: Env
  /** Prints a line of progress. */
  say: (line: string) => void
  /** The hash the package must have (default `PLAYWRIGHT_INTEGRITY`). */
  integrity?: string
  /** The bytes at `url` (default an HTTPS GET). */
  fetch?: (url: string) => Promise<Uint8Array>
  /** Runs Playwright's installer with exactly `env` (default `runCommand`, in a process group of its own). */
  run?: (argv: readonly [string, ...string[]], options: { env: Record<string, string> }) => Promise<Completed>
  /** Linux: the shared libraries the program at `shell` needs and this machine lacks (default `missingLibraries`). */
  libraries?: (shell: string) => Promise<readonly string[]>
}

/** Installs the browser in `root`, unless one is there (`browserInstall`): makes `root` private, replaces
 *  `<root>/node_modules/playwright-core` with the pinned package, and has that package's installer fetch the headless
 *  shell into `<root>/builds`. Throws `BrowserInstallError` off macOS and Linux, for a download that fails or a
 *  package whose hash differs, for an installer that fails, when the browser still isn't found afterwards, and on
 *  Linux, installed just now or before, when Chromium lacks a shared library of the system's. */
export async function installBrowser(options: InstallOptions): Promise<void> {
  const { root, say, platform, arch } = options
  if (platform !== "darwin" && platform !== "linux") {
    throw new BrowserInstallError("the office's browser works on macOS and Linux only")
  }
  if (browserInstall(root, arch, platform) !== null) {
    await checkLibraries(options)
    say(`The office's browser is already installed in ${root}.`)
    return
  }
  fs.mkdirSync(path.dirname(root), { recursive: true })
  try {
    privateDir(root)
  } catch (error) {
    throw new BrowserInstallError(error instanceof Error ? error.message : String(error))
  }
  say(`Downloading playwright-core ${PLAYWRIGHT_VERSION}…`)
  const playwright = await installPackage(options)
  say("Downloading Chromium's headless shell (about 100 MB)…")
  // The installer's home, where Bun keeps a cache: thrown away once it is done.
  const scratch = path.join(root, `home.${process.pid}`)
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: scratch,
    PLAYWRIGHT_BROWSERS_PATH: path.join(root, "builds"),
    // The office's compiled binary runs a script as Bun does.
    BUN_BE_BUN: "1",
  }
  for (const name of PROXY_ENV) {
    const value = options.environ[name]
    if (value !== undefined && value !== "") env[name] = value
  }
  const run = options.run ?? ((argv, o) => runCommand(argv, { env: o.env, group: true, timeoutMs: INSTALL_TIMEOUT_MS }))
  const cli = path.join(playwright, "cli.js")
  let done: Completed
  try {
    fs.rmSync(scratch, { recursive: true, force: true })
    fs.mkdirSync(scratch, { mode: 0o700 })
    done = await run([options.runtime, ...CHECKOUT_FLAGS, cli, "install", "chromium-headless-shell"], { env })
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
  if (done.code !== 0) {
    const last = `${done.stdout}\n${done.stderr}`.split("\n").filter((line) => line.trim() !== "").slice(-3)
    throw new BrowserInstallError(`Playwright's installer failed (exit ${done.code}): ${last.join(" | ")}`)
  }
  if (browserInstall(root, arch, platform) === null) {
    throw new BrowserInstallError(`the browser still isn't found in ${root} after the install`)
  }
  await checkLibraries(options)
  say(`The office's browser is installed in ${root}.`)
}

/** On Linux, throws `BrowserInstallError` naming the shared libraries the installed Chromium needs and this machine
 *  lacks. Playwright's installer only warns of them, and Chromium then fails at its first page. */
async function checkLibraries(options: InstallOptions): Promise<void> {
  if (options.platform !== "linux") return
  const shell = headlessShell(options.root, options.arch, options.platform)
  if (shell === null) return
  const missing = await (options.libraries ?? missingLibraries)(shell)
  if (missing.length === 0) return
  throw new BrowserInstallError(
    `the browser is in ${options.root}, but Chromium needs system libraries this machine lacks: ${missing.join(", ")}.`
    + " Install the packages that hold them, then run `opencorp browser install` again",
  )
}

/** The shared libraries `ldd` finds none of for the program at `file`, by name; none where `ldd` can't say. */
export async function missingLibraries(file: string): Promise<string[]> {
  let listed: Completed
  try {
    listed = await runCommand(["/usr/bin/ldd", file], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } })
  } catch {
    return []
  }
  const names = listed.stdout.split("\n").flatMap((line) => /^\s*(\S+) => not found/.exec(line)?.[1] ?? [])
  return [...new Set(names)]
}

/** Fetches the pinned package, checks its hash, and unpacks it as `<root>/node_modules/playwright-core`, in place of
 *  one that is there; returns that folder. The tarball and a half-unpacked folder are removed, whatever happens. */
async function installPackage(options: InstallOptions): Promise<string> {
  const { root } = options
  const url = `https://registry.npmjs.org/playwright-core/-/playwright-core-${PLAYWRIGHT_VERSION}.tgz`
  let bytes: Uint8Array
  try {
    bytes = await (options.fetch ?? download)(url)
  } catch (error) {
    throw new BrowserInstallError(`couldn't download playwright-core: ${error instanceof Error ? error.message : error}`)
  }
  const hash = `sha512-${createHash("sha512").update(bytes).digest("base64")}`
  if (hash !== (options.integrity ?? PLAYWRIGHT_INTEGRITY)) {
    throw new BrowserInstallError(
      "the playwright-core package downloaded isn't the one this office expects (its hash differs)",
    )
  }
  const modules = path.join(root, "node_modules")
  const target = path.join(modules, "playwright-core")
  const part = `${target}.${process.pid}.part`
  const file = path.join(root, `playwright-core.${process.pid}.tgz`)
  try {
    fs.writeFileSync(file, bytes, { mode: 0o600 })
    fs.rmSync(part, { recursive: true, force: true })
    fs.mkdirSync(part, { recursive: true, mode: 0o700 })
    // npm's tarball holds the package as `package/…`.
    const unpacked = await runCommand(["/usr/bin/tar", "-xzf", file, "-C", part, "--strip-components", "1"], {
      env: { PATH: "/usr/bin:/bin" },
    })
    if (unpacked.code !== 0) {
      throw new BrowserInstallError(`couldn't unpack playwright-core: ${unpacked.stderr.trim()}`)
    }
    fs.rmSync(target, { recursive: true, force: true })
    fs.renameSync(part, target)
  } finally {
    fs.rmSync(file, { force: true })
    fs.rmSync(part, { recursive: true, force: true })
  }
  return target
}

/** The bytes at `url`; throws for any answer but 200. */
async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { redirect: "error" })
  if (response.status !== 200) throw new Error(`${new URL(url).host} answered ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}
