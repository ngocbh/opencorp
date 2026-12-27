/** The office's browser: what a start writes, and, where this machine has Playwright's headless shell, the real
 *  server in its sandbox behind the real office proxy. */
import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import { createRequire } from "node:module"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import {
  BROWSER_HIDDEN_TOOLS,
  type BrowserInstall,
  PLAYWRIGHT_VERSION,
  browserInstall,
  browserServer,
  headlessShell,
  reapBrowsers,
} from "../../../src/runtime/sandbox/browser.ts"
import { HOLDER_TOOLS, OfficeProxy, type Route } from "../../../src/runtime/sandbox/proxy.ts"
import { resolveTools } from "../../../src/runtime/service/programs.ts"
import { parseGrant } from "../../../src/util/hosts.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { sandboxAvailable } from "./helpers.ts"

const stops: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
})

const ROUTE: Route = { session: "s1", token: "the-route-token", port: 41234, join: null }

/** A browser install laid out in a temp folder: a `playwright-core` of `version` naming build `1217`, and that build
 *  as Playwright unpacks it at `shell` (a Mac's arm64 one by default). */
function fakeInstall(version = PLAYWRIGHT_VERSION, shell = "chrome-headless-shell-mac-arm64/chrome-headless-shell"): string {
  const root = fs.realpathSync(tempDir())
  const pw = path.join(root, "node_modules", "playwright-core")
  fs.mkdirSync(pw, { recursive: true })
  fs.writeFileSync(path.join(pw, "package.json"), JSON.stringify({ version }))
  const browsers = [{ name: "chromium", revision: "9" }, { name: "chromium-headless-shell", revision: "1217" }]
  fs.writeFileSync(path.join(pw, "browsers.json"), JSON.stringify({ browsers }))
  const file = path.join(root, "builds", "chromium_headless_shell-1217", shell)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, "")
  return root
}

/** The folders one start is given: the office's private one, and the one the employee reads. */
function folders(): { dir: string; out: string } {
  const top = fs.realpathSync(tempDir())
  const [dir, out] = [path.join(top, "private"), path.join(top, "out")]
  for (const folder of [dir, out]) fs.mkdirSync(folder, { mode: 0o700 })
  return { dir, out }
}

test("an install is the pinned playwright-core and the headless shell its browsers.json names, for this CPU", () => {
  const root = fakeInstall()
  const found = browserInstall(root, "arm64", "darwin")
  expect(found).toEqual({
    playwright: path.join(root, "node_modules", "playwright-core"),
    builds: path.join(root, "builds"),
  })
  // The build is another CPU's, the package another version, or nothing is there.
  expect(browserInstall(root, "x64", "darwin")).toBeNull()
  expect(browserInstall(fakeInstall("1.58.0"), "arm64", "darwin")).toBeNull()
  expect(browserInstall(fs.realpathSync(tempDir()), "arm64", "darwin")).toBeNull()
})

test("an install's headless shell is where Playwright unpacks it for the platform and CPU, and nowhere on another", () => {
  const arm = fakeInstall(PLAYWRIGHT_VERSION, "chrome-linux/headless_shell")
  const intel = fakeInstall(PLAYWRIGHT_VERSION, "chrome-headless-shell-linux64/chrome-headless-shell")
  expect(headlessShell(arm, "arm64", "linux")).toBe(
    path.join(arm, "builds", "chromium_headless_shell-1217", "chrome-linux", "headless_shell"),
  )
  expect(browserInstall(intel, "x64", "linux")).toEqual({
    playwright: path.join(intel, "node_modules", "playwright-core"),
    builds: path.join(intel, "builds"),
  })
  expect(browserInstall(arm, "x64", "linux")).toBeNull()
  expect(browserInstall(arm, "arm64", "darwin")).toBeNull()
  expect(browserInstall(intel, "x64", "win32")).toBeNull()
})

test("a start runs the server in sandbox-exec with a clean environment, and keeps the route's token in its private config", () => {
  const install = browserInstall(fakeInstall(), "arm64", "darwin")!
  const { dir, out } = folders()
  const server = browserServer({ dir, out, install, runtime: process.execPath, route: ROUTE, platform: "darwin" })
  const tmp = path.join(dir, "tmp")
  const runtime = fs.realpathSync(process.execPath)
  expect(server.command).toBe("/bin/sh")
  expect(server.args).toEqual([
    "-c",
    'cd -- "$1" || exit 1; shift; exec "$@"',
    "opencorp-browser",
    tmp,
    "/usr/bin/env",
    "-i",
    "PATH=/usr/bin:/bin",
    `HOME=${tmp}`,
    `TMPDIR=${tmp}`,
    `PLAYWRIGHT_BROWSERS_PATH=${install.builds}`,
    "BUN_BE_BUN=1",
    "/usr/bin/sandbox-exec",
    "-f",
    path.join(dir, "profile.sb"),
    runtime,
    "--no-install",
    "--no-env-file",
    "--config=/dev/null",
    path.join(dir, "launcher.cjs"),
    "--config",
    path.join(dir, "config.json"),
    "--no-sandbox",
  ])
  expect(JSON.stringify(server)).not.toContain(ROUTE.token)
  for (const name of ["config.json", "profile.sb", "launcher.cjs"]) {
    expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o600)
  }
  expect(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"))).toEqual({
    browser: {
      browserName: "chromium",
      isolated: true,
      launchOptions: {
        channel: "chromium-headless-shell",
        headless: true,
        proxy: { server: "http://127.0.0.1:41234", username: "s1", password: "the-route-token" },
      },
    },
    outputDir: out,
  })
  expect(fs.readFileSync(path.join(dir, "launcher.cjs"), "utf8")).toContain(
    JSON.stringify(path.join(install.playwright, "lib/tools/mcp/program")),
  )
})

test("the profile opens the proxy's port and loopback TCP, and no other network; writes only the two folders", () => {
  const install = browserInstall(fakeInstall(), "arm64", "darwin")!
  const { dir, out } = folders()
  browserServer({ dir, out, install, runtime: process.execPath, route: ROUTE, platform: "darwin" })
  const profile = fs.readFileSync(path.join(dir, "profile.sb"), "utf8")
  expect(profile).toStartWith("(version 1)\n(deny default)")
  expect(profile).not.toContain(ROUTE.token)
  const network = profile.split("\n").filter((line) => /^\(allow network/.test(line))
  expect(network).toEqual([
    '(allow network-outbound (remote ip "localhost:41234"))',
    '(allow network-bind network-inbound (local tcp "localhost:*"))',
    '(allow network-outbound (remote tcp "localhost:*"))',
  ])
  const written = profile.split("\n").filter((line) => line.includes("file-write*") && line.startsWith("(allow"))
  expect(written).toEqual([
    `(allow file-read* file-write* (subpath "${out}"))`,
    `(allow file-read* file-write* (subpath "${path.join(dir, "tmp")}"))`,
  ])
  for (const read of [install.playwright, install.builds, fs.realpathSync(process.execPath)]) {
    expect(profile).toContain(`(subpath "${read}")`)
  }
})

test("a start refuses a private folder it was started in before", () => {
  const install = browserInstall(fakeInstall(), "arm64", "darwin")!
  const { dir, out } = folders()
  const start = { dir, out, install, runtime: process.execPath, route: ROUTE, platform: "darwin" }
  browserServer(start)
  expect(() => browserServer(start)).toThrow("EEXIST")
})

const LINUX_ROUTE: Route = { ...ROUTE, port: 3128, join: { pid: 4242, nsenter: "/usr/bin/nsenter" } }

test("on Linux a start joins the route's namespace and runs the server in bubblewrap, with the seccomp filter and a clean environment", () => {
  const install = browserInstall(fakeInstall(), "arm64", "darwin")!
  const { dir, out } = folders()
  const filter = { program: Buffer.from("the filter"), problem: null }
  const server = browserServer({ dir, out, install, runtime: process.execPath, route: LINUX_ROUTE, platform: "linux", filter })
  const tmp = path.join(dir, "tmp")
  const runtime = fs.realpathSync(process.execPath)
  const [launcher, config, seccomp] = ["launcher.cjs", "config.json", "seccomp.bpf"].map((name) => path.join(dir, name))
  expect(fs.readFileSync(seccomp!, "utf8")).toBe("the filter")
  expect(server.command).toBe("/bin/sh")
  const bwrap = server.args.indexOf("bwrap")
  expect(server.args.slice(0, bwrap + 1)).toEqual([
    "-c",
    'exec 9<"$1" || exit 1; shift; exec "$@"',
    "opencorp-browser",
    seccomp!,
    "/usr/bin/env",
    "-i",
    "PATH=/usr/bin:/bin",
    `HOME=${tmp}`,
    `TMPDIR=${tmp}`,
    `PLAYWRIGHT_BROWSERS_PATH=${install.builds}`,
    "BUN_BE_BUN=1",
    "/usr/bin/nsenter",
    "-U",
    "-n",
    "--preserve-credentials",
    "-t",
    "4242",
    "--",
    "bwrap",
  ])
  const mounts = server.args.slice(bwrap + 1, server.args.indexOf("--", bwrap))
  // Its own network is the namespace it joined, so bubblewrap makes none and shares none.
  expect(mounts).not.toContain("--unshare-net")
  expect(mounts).not.toContain("--share-net")
  expect(mounts.slice(0, 8)).toEqual([
    "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--new-session",
    "--seccomp", "9",
  ])
  const bound = (flag: string) => mounts.flatMap((arg, at) => (arg === flag ? [mounts[at + 1]!] : []))
  // Written: the two folders. What the server could leave in `out` for a harness to load is held read-only.
  expect(bound("--bind")).toEqual([tmp, out])
  expect(bound("--ro-bind")).toEqual([".git", ".codex", ".agents", ".claude"].map((name) => path.join(out, name)))
  for (const read of [runtime, install.playwright, install.builds, launcher!, config!]) {
    expect(bound("--ro-bind-try")).toContain(read)
  }
  expect(bound("--ro-bind-try")).not.toContain(dir)
  expect(server.args.slice(server.args.indexOf("--", bwrap) + 1)).toEqual([
    "/bin/sh",
    "-c",
    'cd -- "$1" || exit 1; shift; exec "$@"',
    "opencorp-browser",
    tmp,
    runtime,
    "--no-install",
    "--no-env-file",
    "--config=/dev/null",
    launcher!,
    "--config",
    config!,
    "--no-sandbox",
  ])
  expect(JSON.stringify(server)).not.toContain(ROUTE.token)
  for (const file of [launcher!, config!, seccomp!]) expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  expect(JSON.parse(fs.readFileSync(config!, "utf8")).browser.launchOptions.proxy.server).toBe("http://127.0.0.1:3128")
})

test("on Linux a machine with no seccomp filter starts the server without one, and a route with no namespace is refused", () => {
  const install = browserInstall(fakeInstall(), "arm64", "darwin")!
  const filter = { program: null, problem: "this kernel has no seccomp" }
  const one = folders()
  const server = browserServer({ ...one, install, runtime: process.execPath, route: LINUX_ROUTE, platform: "linux", filter })
  expect(server.command).toBe("/usr/bin/env")
  expect(server.args).not.toContain("--seccomp")
  expect(fs.existsSync(path.join(one.dir, "seccomp.bpf"))).toBe(false)
  const start = { ...folders(), install, runtime: process.execPath, route: ROUTE, platform: "linux", filter }
  expect(() => browserServer(start)).toThrow("needs its session's network namespace")
})

test("reaping kills the processes whose profile folder lies in the office's folder, but a spared session's", async () => {
  const under = fs.realpathSync(tempDir())
  const ps = ["/bin/ps", "/usr/bin/ps"].find((file) => fs.existsSync(file))!
  const stay = (flag: string) => {
    const child = spawn("/bin/sh", ["-c", "while :; do sleep 1; done", "sh", flag], { stdio: "ignore" })
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
    stops.push(() => void child.kill("SIGKILL"))
    return { pid: child.pid!, exited }
  }
  const left = stay(`--user-data-dir=${under}/s1/browser/tmp/profile-1`)
  const spared = stay(`--user-data-dir=${under}/s2/browser/tmp/profile-2`)
  const elsewhere = stay(`--user-data-dir=${under}-other/s1/browser/tmp/profile-3`)
  await waitFor(() => (reapBrowsers(under, ps, (folder) => folder === "s2").length > 0 ? true : undefined), { what: "ps to list it" })
  await left.exited
  expect(reapBrowsers(under, ps, (folder) => folder === "s2")).toEqual([])
  expect(reapBrowsers(path.join(under, "s2"), ps)).toEqual([spared.pid])
  for (const pid of [elsewhere.pid]) expect(() => process.kill(pid, 0)).not.toThrow()
  expect(reapBrowsers(under, "ps")).toEqual([])
})

/** A real Playwright for the tests below. On a Mac, as the web app's tests install it: the package the repo pins and
 *  the owner's build cache. On Linux, the install `OPENCORP_TEST_BROWSER` names (a folder `opencorp browser install`
 *  filled), where the sandbox and the route's programs are there too. Null where any is missing. */
function realParts(): { core: string; cache: string } | null {
  if (process.platform === "linux") {
    const root = process.env.OPENCORP_TEST_BROWSER
    if (root === undefined || !sandboxAvailable() || HOLDER_TOOLS.some((name) => TOOLS[name] === undefined)) return null
    return { core: path.join(root, "node_modules", "playwright-core"), cache: path.join(root, "builds") }
  }
  if (process.platform !== "darwin") return null
  try {
    const app = path.resolve(import.meta.dir, "../../../../app")
    const test = createRequire(path.join(app, "package.json")).resolve("@playwright/test/package.json")
    const core = path.dirname(createRequire(test).resolve("playwright-core/package.json"))
    const cache = path.join(os.homedir(), "Library", "Caches", "ms-playwright")
    return fs.statSync(cache).isDirectory() ? { core, cache } : null
  } catch {
    return null
  }
}

/** The route's programs on this machine. */
const TOOLS = resolveTools({ PATH: process.env.PATH })

/** `parts` linked into a temp folder as an install. */
function realInstall(parts: { core: string; cache: string }): BrowserInstall | null {
  const root = fs.realpathSync(tempDir())
  fs.mkdirSync(path.join(root, "node_modules"))
  fs.symlinkSync(parts.core, path.join(root, "node_modules", "playwright-core"))
  fs.symlinkSync(parts.cache, path.join(root, "builds"))
  return browserInstall(root)
}

/** An HTTP server on 127.0.0.1 answering `body`, and its port. */
async function origin(body: string): Promise<number> {
  const server = http.createServer((_request, response) => {
    response.setHeader("content-type", "text/html")
    response.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return (server.address() as net.AddressInfo).port
}

/** The MCP server `command` runs, on stdio: `call` returns a tool's text, `tools` its tools' names. */
async function mcp(command: string, args: string[]) {
  const child = spawn(command, args, { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"] })
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))
  stops.push(() => void child.kill("SIGKILL"))
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
  const waiting = new Map<number, (message: { result?: any; error?: { message: string } }) => void>()
  let buffer = ""
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString()
    for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      if (line.trim() === "") continue
      const message = JSON.parse(line)
      waiting.get(message.id)?.(message)
    }
  })
  let id = 0
  const rpc = (method: string, params: unknown) =>
    new Promise<any>((resolve, reject) => {
      const mine = ++id
      const timer = setTimeout(() => reject(new Error(`${method} got no answer; stderr: ${stderr.slice(-600)}`)), 40_000)
      waiting.set(mine, (message) => {
        clearTimeout(timer)
        if (message.error) reject(new Error(message.error.message))
        else resolve(message.result)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: mine, method, params })}\n`)
    })
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
  return {
    tools: async () => ((await rpc("tools/list", {})).tools as { name: string }[]).map((tool) => tool.name),
    call: async (name: string, input: unknown) => {
      const result = await rpc("tools/call", { name, arguments: input })
      return (result.content as { type: string; text?: string }[]).map((part) => part.text ?? `<${part.type}>`).join("\n")
    },
    /** Closes its input, as a harness that exits does; resolves with its exit code. */
    close: () => {
      child.stdin.end()
      return exited
    },
  }
}

const parts = realParts()

test.skipIf(parts === null)(
  "the real server opens the employee's local app through the proxy, is refused another host, reads no file outside, and leaves when its input closes",
  async () => {
    const install = realInstall(parts!)
    // The cache holds another Playwright's builds.
    if (install === null) return
    const app = await origin("<title>the employee's app</title><h1>hello</h1>")
    const other = await origin("<title>not theirs</title>")
    const proxy = new OfficeProxy({
      dir: tempDir,
      platform: process.platform,
      tools: TOOLS,
      track: () => () => {},
      closed: () => [other],
      log: () => {},
    })
    stops.push(() => proxy.stop())
    const lease = proxy.browserLease("s1", parseGrant({ hosts: [], localhost: true }).grant)
    const { dir, out } = folders()
    const secret = path.join(path.dirname(dir), "secret.txt")
    fs.writeFileSync(secret, "the owner's secret")
    const start = browserServer({ dir, out, install, runtime: process.execPath, route: await lease.route() })
    const server = await mcp(start.command, start.args)

    const tools = await server.tools()
    expect(tools).toContain("browser_navigate")
    for (const hidden of BROWSER_HIDDEN_TOOLS) expect(tools).toContain(hidden)

    expect(await server.call("browser_navigate", { url: `http://localhost:${app}/` })).toContain("the employee's app")
    // The office's own port, and a file, by the browser and by the server's own process.
    expect(await server.call("browser_navigate", { url: `http://localhost:${other}/` })).not.toContain("not theirs")
    expect(await server.call("browser_navigate", { url: `file://${secret}` })).toContain("Error")
    const escaped = await server.call("browser_run_code", {
      code: `async (page) => { const p = page.constructor.constructor("return process")(); try { return "READ " + p.mainModule.require("fs").readFileSync(${JSON.stringify(secret)}, "utf8") } catch (e) { return "refused " + e.code } }`,
    })
    // Seatbelt refuses the read; in bubblewrap the file isn't there.
    expect(escaped).toContain(process.platform === "darwin" ? "refused EPERM" : "refused ENOENT")
    expect(escaped).not.toContain("the owner's secret")

    await server.call("browser_navigate", { url: `http://localhost:${app}/` })
    await server.call("browser_take_screenshot", {})
    expect(fs.readdirSync(out).some((name) => name.endsWith(".png"))).toBe(true)
    expect(await server.close()).toBe(0)
  },
  120_000,
)
