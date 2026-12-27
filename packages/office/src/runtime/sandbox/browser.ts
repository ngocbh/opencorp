/** The office's browser for a harness session: Playwright's MCP server (in `playwright-core`) driving Chromium's
 *  headless shell, the two inside one Seatbelt sandbox the office writes. macOS only.
 *
 *  The harness starts the server as it starts any stdio MCP server, as the owner. So the server's own command is
 *  `sandbox-exec` with the office's profile, and nothing of it runs outside: the server, the code a tool has it run,
 *  and Chromium read the system, their own programs and the two folders given, write only those two, and reach the
 *  network only through the office proxy's route for the browser (`OfficeProxy.browserLease`), which decides each
 *  host. Chromium's own sandbox can't nest in Seatbelt, so it is off: the office's profile is the boundary.
 *
 *  Playwright talks to Chromium over a loopback TCP port it picks, so the profile opens loopback TCP. A page still
 *  loads loopback through the proxy, as it loads every host; only code that took over a Chromium process could dial a
 *  loopback port itself. UDP stays shut, which is what holds WebRTC. */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parseGrant } from "../../util/hosts.ts"
import { type OfficePaths, SandboxPolicy } from "./policy.ts"
import type { Route } from "./proxy.ts"
import { profile } from "./seatbelt.ts"

/** The MCP server's name in a harness: its tools are `mcp__browser__<tool>`. */
export const BROWSER_SERVER = "browser"

/** The server's tools no session gets: one runs code the model writes in the server's own process, the other reads
 *  the files it names. Both stay inside the sandbox, and neither is a browser's job here. */
export const BROWSER_HIDDEN_TOOLS: readonly string[] = ["browser_run_code", "browser_file_upload"]

/** The `playwright-core` the office runs, whose `browsers.json` names the one Chromium build it drives. */
export const PLAYWRIGHT_VERSION = "1.59.1"

/** Playwright's name for the build: Chromium without a window or the services a window needs, which a full Chromium
 *  can't register under the profile. */
const CHANNEL = "chromium-headless-shell"

/** What the profile adds to a terminal call's, each found by taking it away under the real profile: the loopback
 *  port Playwright drives Chromium over, and the mach and IOKit calls Chromium's start makes. */
const BROWSER_RULES: readonly string[] = [
  ";; Playwright drives Chromium over a loopback TCP port it picks.",
  '(allow network-bind network-inbound (local tcp "localhost:*"))',
  '(allow network-outbound (remote tcp "localhost:*"))',
  ";; Chromium's start.",
  "(allow mach-lookup)",
  "(allow mach-register)",
  "(allow iokit-open)",
]

/** A browser the office can start: where its programs are. */
export interface BrowserInstall {
  /** The `playwright-core` package folder. */
  playwright: string
  /** The folder of Chromium builds, as Playwright lays it out (`PLAYWRIGHT_BROWSERS_PATH`). */
  builds: string
}

/** The browser installed in `root` (`<root>/node_modules/playwright-core` at `PLAYWRIGHT_VERSION`, and in
 *  `<root>/builds` the headless shell its `browsers.json` names, for `arch`), each path resolved; null when either is
 *  missing or the package is another version. */
export function browserInstall(root: string, arch: string = process.arch): BrowserInstall | null {
  try {
    const playwright = fs.realpathSync(path.join(root, "node_modules", "playwright-core"))
    const read = (name: string) => JSON.parse(fs.readFileSync(path.join(playwright, name), "utf8")) as unknown
    if ((read("package.json") as { version?: unknown }).version !== PLAYWRIGHT_VERSION) return null
    const listed = (read("browsers.json") as { browsers?: { name?: unknown; revision?: unknown }[] }).browsers ?? []
    const revision = listed.find((browser) => browser.name === CHANNEL)?.revision
    if (typeof revision !== "string" || !/^\d+$/.test(revision)) return null
    const builds = fs.realpathSync(path.join(root, "builds"))
    const folder = `chrome-headless-shell-mac-${arch === "arm64" ? "arm64" : "x64"}`
    const shell = path.join(builds, `chromium_headless_shell-${revision}`, folder, "chrome-headless-shell")
    return fs.statSync(shell).isFile() ? { playwright, builds } : null
  } catch {
    return null
  }
}

/** What one start of the browser's server is given. */
export interface BrowserStart {
  /** A fresh private folder of the office's, which the employee can't read: the server's files go here. */
  dir: string
  /** Where the server leaves screenshots and page snapshots: a folder the employee reads. */
  out: string
  install: BrowserInstall
  /** The Bun that runs the server: the office's own binary, or the Bun a checkout runs on. */
  runtime: string
  /** The browser's route through the office proxy. */
  route: Route
  /** What the profile keeps the server off, as for any sandboxed call. */
  office?: OfficePaths
}

/** Writes what one start needs into `dir`, and returns the server's MCP definition for a harness: `sandbox-exec`
 *  under the profile, with a clean environment, in a private folder.
 *
 *  In `dir`: `launcher.cjs`, which starts Playwright's MCP server on stdio; `config.json` (0600), which holds the
 *  proxy's address and the route's token, so the token is in no argument and no environment; `profile.sb`; and `tmp`,
 *  the server's `HOME`, `TMPDIR` and working folder, where Chromium keeps the profile it throws away. The browser
 *  starts empty each time (`isolated`), so it is signed in nowhere.
 *
 *  Throws as `SandboxPolicy` does, for an `out` the sandbox refuses as a workspace. */
export function browserServer(start: BrowserStart): { command: string; args: string[] } {
  const { dir, install, route } = start
  const tmp = path.join(dir, "tmp")
  fs.mkdirSync(tmp, { mode: 0o700 })
  const real = { dir: fs.realpathSync(dir), tmp: fs.realpathSync(tmp), out: fs.realpathSync(start.out) }
  const runtime = fs.realpathSync(start.runtime)
  const launcher = write(real.dir, "launcher.cjs", launcherSource(install.playwright))
  const config = write(real.dir, "config.json", JSON.stringify(configOf(real.out, route)))
  const policy = new SandboxPolicy({
    workspace: real.out,
    writable: true,
    // No host of its own: every connection but Playwright's goes to the proxy's port.
    network: parseGrant({ hosts: [], localhost: false }).grant,
    tmpdir: real.tmp,
    readOnly: [runtime, install.playwright, install.builds, launcher, config],
    ...(start.office === undefined ? {} : { office: start.office }),
  })
  const rules = [
    ";; Bun lists the folder of the file it runs.",
    `(allow file-read-data (literal ${JSON.stringify(real.dir)}))`,
    ...BROWSER_RULES,
  ]
  const text = `${profile(policy, { developerDir: null, route })}\n${rules.join("\n")}\n`
  const sandbox = write(real.dir, "profile.sb", text)
  const env = [
    "PATH=/usr/bin:/bin",
    `HOME=${real.tmp}`,
    `TMPDIR=${real.tmp}`,
    `PLAYWRIGHT_BROWSERS_PATH=${install.builds}`,
    // The office's compiled binary runs a script as Bun does.
    "BUN_BE_BUN=1",
  ]
  const bun = [runtime, "--no-install", "--no-env-file", "--config=/dev/null", launcher]
  return {
    command: "/bin/sh",
    args: [
      "-c",
      'cd -- "$1" || exit 1; shift; exec "$@"',
      "opencorp-browser",
      real.tmp,
      "/usr/bin/env",
      "-i",
      ...env,
      "/usr/bin/sandbox-exec",
      "-f",
      sandbox,
      ...bun,
      "--config",
      config,
      "--no-sandbox",
    ],
  }
}

/** Playwright's MCP server's config: an empty headless browser behind the office proxy, its files in `out`. */
function configOf(out: string, route: Route): Record<string, unknown> {
  return {
    browser: {
      browserName: "chromium",
      isolated: true,
      launchOptions: {
        channel: CHANNEL,
        headless: true,
        proxy: { server: `http://127.0.0.1:${route.port}`, username: route.session, password: route.token },
      },
    },
    outputDir: out,
  }
}

/** The script that runs `playwright`'s MCP server as its own CLI does. */
function launcherSource(playwright: string): string {
  const from = (file: string) => JSON.stringify(path.join(playwright, file))
  return [
    `const { program } = require(${from("lib/utilsBundle")})`,
    `const { decorateMCPCommand } = require(${from("lib/tools/mcp/program")})`,
    "decorateMCPCommand(program)",
    'program.parseAsync(process.argv.slice(2), { from: "user" })',
    "",
  ].join("\n")
}

/** Writes `text` to `<dir>/<name>`, made fresh and 0600; returns its path. */
function write(dir: string, name: string, text: string): string {
  const file = path.join(dir, name)
  fs.rmSync(file, { force: true })
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  try {
    fs.writeFileSync(fd, text)
  } finally {
    fs.closeSync(fd)
  }
  return file
}

/** Kills the Chromium a browser left running: each process whose profile folder (`--user-data-dir`) lies in
 *  `<under>/<folder>/…`, for every `folder` but those `spare` names, and returns their pids. Playwright starts
 *  Chromium in a process group of its own and closes it when the server ends in order, so one is left only when the
 *  server was killed. `under` is a private folder of the office's, so no other program's profile is there. `ps` is an
 *  absolute path; with none, or when it fails, nothing is killed. */
export function reapBrowsers(under: string, ps: string, spare: (folder: string) => boolean = () => false): number[] {
  if (!path.isAbsolute(ps)) return []
  let out: string
  try {
    out = execFileSync(ps, ["-ww", "-A", "-o", "pid=,args="], {
      env: { LC_ALL: "C.UTF-8" },
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch {
    return []
  }
  const flag = `--user-data-dir=${under.endsWith("/") ? under : `${under}/`}`
  const killed: number[] = []
  for (const line of out.split("\n")) {
    const at = line.indexOf(flag)
    const pid = Number(/^\s*(\d+)\s/.exec(line)?.[1])
    if (at === -1 || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue
    const folder = line.slice(at + flag.length).split(/[/\s]/)[0]!
    if (folder === "" || spare(folder)) continue
    try {
      process.kill(pid, "SIGKILL")
      killed.push(pid)
    } catch {
      // Gone since ps listed it.
    }
  }
  return killed
}
