/** Doctor's line for the office's browser: whether the people granted `tools: [browser]` get one on this machine. It
 *  looks for the install, on Linux for the programs a browser's route needs and the shared libraries Chromium needs,
 *  and then starts the real server in its sandbox, behind a proxy of its own, and has it open a blank page. */
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { CompanyRepo } from "../../company/loader.ts"
import {
  type BrowserInstall,
  PLAYWRIGHT_VERSION,
  browserInstall,
  browserServer,
  headlessShell,
  missingLibraries,
  reapBrowsers,
} from "../../runtime/sandbox/browser.ts"
import { HOLDER_TOOLS, OfficeProxy } from "../../runtime/sandbox/proxy.ts"
import { parseGrant } from "../../util/hosts.ts"
import { killGroup } from "../../util/proc.ts"

/** How long the server has to open its page. */
const START_MS = 30_000
/** How long it has to leave once its input closes. */
const CLOSE_MS = 5_000

/** The programs a browser's route needs on Linux, and `ps`, as the office resolved them. */
type RouteTools = { readonly [K in (typeof HOLDER_TOOLS)[number] | "ps"]?: string }

/** The package that has each program a browser's route needs on Linux. */
const PACKAGES: Readonly<Record<(typeof HOLDER_TOOLS)[number], string>> = {
  socat: "socat",
  unshare: "util-linux",
  nsenter: "util-linux",
  ip: "iproute2",
}

/** What the browser check reads of the machine; tests pass stand-ins for the last two. */
export interface BrowserCheckOptions {
  platform: NodeJS.Platform
  arch: string
  /** The office's browser folder (`OfficePaths.browser`). */
  root: string
  /** The Bun that runs the browser's server. */
  runtime: string
  tools: RouteTools
  /** Linux: the shared libraries the program at `shell` lacks (default `missingLibraries`). */
  libraries?: (shell: string) => Promise<readonly string[]>
  /** Why the installed browser doesn't start, or null when it does (default `browserProblem`). */
  starts?: (start: BrowserProbe) => Promise<string | null>
}

/** A browser to start: the install, the Bun for its server, and the machine. */
export interface BrowserProbe {
  install: BrowserInstall
  runtime: string
  platform: NodeJS.Platform
  tools: RouteTools
}

/** The browser line for `repo`: null when no one is granted `browser`; a warning naming who is and what keeps them
 *  from one (a machine that is neither macOS nor Linux, no install, on Linux a missing program or shared library, or a
 *  server that doesn't start); else that it starts. A warning, not a failure: their sessions run without the tools. */
export async function browserCheck(
  repo: Pick<CompanyRepo, "people">,
  options: BrowserCheckOptions,
): Promise<{ name: string; status: "ok" | "warn"; detail: string } | null> {
  const granted = [...repo.people].filter(([, person]) => person.tools.includes("browser")).map(([handle]) => `@${handle}`)
  if (granted.length === 0) return null
  const { platform, arch, root, tools } = options
  const who = `${granted.sort().join(", ")} ${granted.length === 1 ? "is" : "are"} granted browser`
  const warn = (why: string) => ({ name: "browser", status: "warn" as const, detail: `${who}, but ${why}` })
  if (platform !== "darwin" && platform !== "linux") return warn("the office's browser works on macOS and Linux only")
  const install = browserInstall(root, arch, platform)
  if (install === null) return warn(`none is installed in ${root}; run \`opencorp browser install\``)
  if (platform === "linux") {
    const absent = HOLDER_TOOLS.filter((name) => tools[name] === undefined)
    if (absent.length > 0) {
      const packages = [...new Set(absent.map((name) => PACKAGES[name]))]
      return warn(
        `its route on Linux needs ${absent.join(", ")}, not found on the office's PATH; install ${packages.join(" and ")}`,
      )
    }
    const shell = headlessShell(root, arch, platform)
    const lacks = shell === null ? [] : await (options.libraries ?? missingLibraries)(shell)
    if (lacks.length > 0) {
      return warn(
        `Chromium needs system libraries this machine lacks: ${lacks.join(", ")}; install the packages that hold them`,
      )
    }
  }
  const problem = await (options.starts ?? browserProblem)({ install, runtime: options.runtime, platform, tools })
  if (problem !== null) return warn(`it doesn't start: ${problem}`)
  return { name: "browser", status: "ok", detail: `${who}: playwright-core ${PLAYWRIGHT_VERSION} in ${root} starts in its sandbox` }
}

/** Starts the browser's server as a session does, in its sandbox, on a route of a proxy made for this, and has it
 *  open a blank page: null when Chromium opened it, else why not, in a line. Everything it made is gone when it
 *  returns. */
export async function browserProblem(start: BrowserProbe): Promise<string | null> {
  // Short, as the Linux proxy's socket path must be.
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oc-browser-")))
  const [dir, out] = [path.join(top, "private"), path.join(top, "out")]
  for (const folder of [dir, out]) fs.mkdirSync(folder, { mode: 0o700 })
  const proxy = new OfficeProxy({
    dir: () => path.join(top, "proxy"),
    platform: start.platform,
    tools: start.tools,
    track: () => () => {},
    log: () => {},
  })
  let child: ReturnType<typeof spawn> | undefined
  try {
    const route = await proxy.browserLease("doctor", parseGrant({ hosts: [], localhost: false }).grant).route()
    const { command, args } = browserServer({ dir, out, install: start.install, runtime: start.runtime, route, platform: start.platform })
    child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], detached: true, env: { PATH: "/usr/bin:/bin" } })
    const problem = await opensPage(child)
    // Its input closed, the server closes Chromium and leaves.
    const left = new Promise<void>((resolve) => child!.once("exit", () => resolve()))
    child.stdin!.end()
    await Promise.race([left, new Promise((resolve) => setTimeout(resolve, CLOSE_MS))])
    return problem
  } catch (error) {
    return oneLine(error instanceof Error ? error.message : String(error))
  } finally {
    if (child?.pid !== undefined) killGroup(child.pid)
    // Chromium is in a group of its own, which a server that was killed leaves behind.
    if (start.tools.ps !== undefined) reapBrowsers(top, start.tools.ps)
    await proxy.stop().catch(() => {})
    fs.rmSync(top, { recursive: true, force: true })
  }
}

/** Speaks MCP to the server `child` on its pipes: initializes it and has it open `about:blank`. Null when the page
 *  opened; else the tool's error, or what the server wrote before it ended or the time ran out. */
function opensPage(child: ReturnType<typeof spawn>): Promise<string | null> {
  return new Promise((resolve) => {
    let [out, err] = ["", ""]
    const said = () => oneLine(err.trim().split("\n").at(-1) ?? "")
    const done = (problem: string | null) => {
      clearTimeout(timer)
      resolve(problem)
    }
    const timer = setTimeout(() => done(`no page in ${START_MS / 1000} s${said() === "" ? "" : ` (${said()})`}`), START_MS)
    const send = (message: Record<string, unknown>) => child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
    child.once("error", (error) => done(`the server didn't run: ${oneLine(error.message)}`))
    child.once("exit", (code) => done(`the server ended (exit ${code})${said() === "" ? "" : `: ${said()}`}`))
    child.stdin!.on("error", () => {})
    child.stderr!.on("data", (chunk: Buffer) => {
      if (err.length < 16_384) err += chunk.toString("utf8")
    })
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8")
      for (let at = out.indexOf("\n"); at !== -1; at = out.indexOf("\n")) {
        const line = out.slice(0, at)
        out = out.slice(at + 1)
        let message: { id?: unknown; error?: { message?: unknown }; result?: { isError?: unknown; content?: { text?: unknown }[] } }
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.id === 1) {
          send({ method: "notifications/initialized" })
          send({ id: 2, method: "tools/call", params: { name: "browser_navigate", arguments: { url: "about:blank" } } })
        } else if (message.id === 2) {
          const text = (message.result?.content ?? []).map((part) => String(part.text ?? "")).join("\n")
          const failed = message.error !== undefined || message.result?.isError === true || !text.includes("about:blank")
          done(failed ? oneLine(String(message.error?.message ?? text).replace(/^#+\s*Error\s*/, "")) : null)
        }
      }
    })
    const client = { name: "opencorp-doctor", version: "0" }
    send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: client } })
  })
}

/** `text` as one line of at most 300 characters. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 300)
}
