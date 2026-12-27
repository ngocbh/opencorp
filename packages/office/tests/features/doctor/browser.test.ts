/** Doctor's browser line: who is granted one, and what on this machine keeps them from it. The start is a stand-in
 *  but in the last test, which starts a real browser where the machine has one. */
import { expect, test } from "bun:test"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import {
  type BrowserCheckOptions,
  type BrowserProbe,
  browserCheck,
  browserProblem,
} from "../../../src/features/doctor/browser.ts"
import { PLAYWRIGHT_VERSION, browserInstall } from "../../../src/runtime/sandbox/browser.ts"
import { HOLDER_TOOLS } from "../../../src/runtime/sandbox/proxy.ts"
import { resolveTools } from "../../../src/runtime/service/programs.ts"
import { sandboxAvailable } from "../../runtime/sandbox/helpers.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { makeCompany, person } from "../../company/helpers.ts"
import { tempDir } from "../../helpers.ts"

const TOOLS = { socat: "/usr/bin/socat", unshare: "/usr/bin/unshare", nsenter: "/usr/bin/nsenter", ip: "/usr/sbin/ip" }

/** A company where @minh, and @ann with `both`, are granted browser. */
function company(tools: string[] = ["yian", "claude", "browser"], both = false) {
  const network = { hosts: ["example.com"] }
  const files: Record<string, unknown> = { "people/minh/person.yaml": person("minh", { tools, permissions: { network } }) }
  if (both) files["people/ann/person.yaml"] = person("minh", { handle: "ann", name: "Ann", tools, permissions: { network } })
  return loadRepo(makeCompany(files))
}

/** An office's browser folder with the build for `shell` in it (none with null), and the check's options there for
 *  `platform`; `started` collects what was started, which `problem` is said of. */
function machine(platform: NodeJS.Platform, shell: string | null, given: Partial<BrowserCheckOptions> = {}, problem: string | null = null) {
  const root = path.join(fs.realpathSync(tempDir()), "browser")
  if (shell !== null) {
    const pw = path.join(root, "node_modules", "playwright-core")
    fs.mkdirSync(pw, { recursive: true })
    fs.writeFileSync(path.join(pw, "package.json"), JSON.stringify({ version: PLAYWRIGHT_VERSION }))
    fs.writeFileSync(path.join(pw, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium-headless-shell", revision: "7" }] }))
    const file = path.join(root, "builds", "chromium_headless_shell-7", shell)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "")
  }
  const started: BrowserProbe[] = []
  const options: BrowserCheckOptions = {
    platform,
    arch: "arm64",
    root,
    runtime: "/opt/office/opencorp",
    tools: TOOLS,
    libraries: async () => [],
    starts: async (start) => {
      started.push(start)
      return problem
    },
    ...given,
  }
  return { root, started, options }
}

const MAC = "chrome-headless-shell-mac-arm64/chrome-headless-shell"
const LINUX = "chrome-linux/headless_shell"

test("a company where no one is granted browser has no browser line, and nothing is started", async () => {
  const m = machine("darwin", MAC)
  expect(await browserCheck(company(["yian", "claude"]), m.options)).toBeNull()
  expect(m.started).toEqual([])
})

test("an installed browser that starts is ok, naming who is granted it and where it is", async () => {
  const m = machine("darwin", MAC)
  expect(await browserCheck(company(undefined, true), m.options)).toEqual({
    name: "browser",
    status: "ok",
    detail: `@ann, @minh are granted browser: playwright-core ${PLAYWRIGHT_VERSION} in ${m.root} starts in its sandbox`,
  })
  expect(m.started).toEqual([
    {
      install: { playwright: path.join(m.root, "node_modules", "playwright-core"), builds: path.join(m.root, "builds") },
      runtime: "/opt/office/opencorp",
      platform: "darwin",
      tools: TOOLS,
    },
  ])
})

test("with no browser installed, the line says to install one", async () => {
  const m = machine("darwin", null)
  expect(await browserCheck(company(), m.options)).toEqual({
    name: "browser",
    status: "warn",
    detail: `@minh is granted browser, but none is installed in ${m.root}; run \`opencorp browser install\``,
  })
  // A build for another machine is no install either.
  const other = machine("linux", MAC)
  expect((await browserCheck(company(), other.options))!.detail).toContain("none is installed")
  expect([...m.started, ...other.started]).toEqual([])
})

test("an installed browser that doesn't start is a warning with why", async () => {
  const m = machine("darwin", MAC, {}, "the server ended (exit 71): sandbox-exec: sandbox_apply: Operation not permitted")
  expect(await browserCheck(company(), m.options)).toEqual({
    name: "browser",
    status: "warn",
    detail:
      "@minh is granted browser, but it doesn't start: the server ended (exit 71): sandbox-exec: sandbox_apply:"
      + " Operation not permitted",
  })
})

test("on Linux the line names the programs its route lacks, then the shared libraries Chromium lacks, before any start", async () => {
  const lacking = machine("linux", LINUX, { tools: { socat: "/usr/bin/socat", ip: "/usr/sbin/ip" } })
  expect((await browserCheck(company(), lacking.options))!.detail).toBe(
    "@minh is granted browser, but its route on Linux needs unshare, nsenter, not found on the office's PATH; install"
    + " util-linux",
  )
  const asked: string[] = []
  const libraries = async (shell: string) => {
    asked.push(shell)
    return ["libnss3.so", "libgbm.so.1"]
  }
  const m = machine("linux", LINUX, { libraries })
  expect(await browserCheck(company(), m.options)).toEqual({
    name: "browser",
    status: "warn",
    detail:
      "@minh is granted browser, but Chromium needs system libraries this machine lacks: libnss3.so, libgbm.so.1;"
      + " install the packages that hold them",
  })
  expect(asked).toEqual([path.join(m.root, "builds", "chromium_headless_shell-7", LINUX)])
  expect([...lacking.started, ...m.started]).toEqual([])
  const fine = machine("linux", LINUX)
  expect((await browserCheck(company(), fine.options))!.status).toBe("ok")
  expect(fine.started).toHaveLength(1)
})

test("on a machine that is neither macOS nor Linux, the line says the browser doesn't work there", async () => {
  const m = machine("win32", MAC)
  expect((await browserCheck(company(), m.options))!.detail).toBe(
    "@minh is granted browser, but the office's browser works on macOS and Linux only",
  )
})

/** A real install's playwright-core and builds folders: on a Mac the package the repo pins and the owner's build
 *  cache, on Linux the install `OPENCORP_TEST_BROWSER` names where the sandbox and the route's programs are there
 *  too. Null where any is missing. */
function realParts(tools: Record<string, string | undefined>): { core: string; builds: string } | null {
  if (process.platform === "linux") {
    const root = process.env.OPENCORP_TEST_BROWSER
    if (root === undefined || !sandboxAvailable() || HOLDER_TOOLS.some((name) => tools[name] === undefined)) return null
    return { core: path.join(root, "node_modules", "playwright-core"), builds: path.join(root, "builds") }
  }
  if (process.platform !== "darwin") return null
  try {
    const app = path.resolve(import.meta.dir, "../../../../app")
    const test = createRequire(path.join(app, "package.json")).resolve("@playwright/test/package.json")
    const core = path.dirname(createRequire(test).resolve("playwright-core/package.json"))
    const builds = path.join(os.homedir(), "Library", "Caches", "ms-playwright")
    return fs.statSync(builds).isDirectory() ? { core, builds } : null
  } catch {
    return null
  }
}

const REAL_TOOLS = resolveTools({ PATH: process.env.PATH })
const real = realParts(REAL_TOOLS)

test.skipIf(real === null)("a real browser starts in its sandbox and opens a page; one whose Chromium is gone says why; neither leaves a file or a process", async () => {
  const root = fs.realpathSync(tempDir())
  fs.mkdirSync(path.join(root, "node_modules"))
  fs.symlinkSync(real!.core, path.join(root, "node_modules", "playwright-core"))
  fs.symlinkSync(real!.builds, path.join(root, "builds"))
  const install = browserInstall(root)
  if (install === null) return // The cache holds another Playwright's build.
  const made = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("oc-browser-"))
  const before = made()
  const start = { install, runtime: process.execPath, platform: process.platform, tools: REAL_TOOLS }
  expect(await browserProblem(start)).toBeNull()
  // The same server with no Chromium to launch.
  const empty = path.join(fs.realpathSync(tempDir()), "builds")
  fs.mkdirSync(empty)
  const problem = await browserProblem({ ...start, install: { ...install, builds: empty } })
  expect(problem).toMatch(/chrom|executable|install/i)
  expect(problem).not.toContain("\n")
  expect(made()).toEqual(before)
}, 90_000)
