/** A Codex session of a person granted `browser`: the office's browser server in its thread's config, on a route the
 *  session holds, and the cases where it gets none. */
import { expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { BROWSER_HIDDEN_TOOLS, PLAYWRIGHT_VERSION, browserInstall } from "../../../src/runtime/sandbox/browser.ts"
import type { Lease, Route } from "../../../src/runtime/sandbox/proxy.ts"
import type { HostGrant } from "../../../src/util/hosts.ts"
import { harnessTemp } from "../../../src/features/codex/thread.ts"
import { person } from "../../company/helpers.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { makeCodex, start, status } from "./helpers.ts"

/** A browser install in a temp folder: a `playwright-core` at the pinned version, and the headless shell it names. */
function browserIn() {
  const root = fs.realpathSync(tempDir())
  const pw = path.join(root, "node_modules", "playwright-core")
  fs.mkdirSync(pw, { recursive: true })
  fs.writeFileSync(path.join(pw, "package.json"), JSON.stringify({ version: PLAYWRIGHT_VERSION }))
  const browsers = [{ name: "chromium-headless-shell", revision: "7" }]
  fs.writeFileSync(path.join(pw, "browsers.json"), JSON.stringify({ browsers }))
  const build = path.join(root, "builds", "chromium_headless_shell-7", "chrome-headless-shell-mac-arm64")
  fs.mkdirSync(build, { recursive: true })
  fs.writeFileSync(path.join(build, "chrome-headless-shell"), "")
  return browserInstall(root, "arm64", "darwin")!
}

/** A stand-in for the office proxy's browser routes: `leased` gets each lease's session and grant, `released` each
 *  release. */
function browserProxy() {
  const leased: [string, HostGrant | null][] = []
  const released: string[] = []
  const route: Route = { session: "browser", token: "the-route-token", port: 41234, join: null }
  const browserLease = (session: string, grant: HostGrant | null): Lease => {
    leased.push([session, grant])
    return {
      route: async () => route,
      onBlocked: () => () => {},
      hangUps: async () => {},
      release: async () => void released.push(session),
    }
  }
  return { proxy: { browserLease }, leased, released }
}

const granted = (network: unknown) => ({
  "people/minh/person.yaml": person("minh", {
    tools: ["yian", "codex", "browser"],
    permissions: { filesystem: { write: "workspace" }, network },
  }),
})

test("an employee granted browser gets the office's browser server in their Codex thread on macOS: sandboxed, its tools unasked but the hidden ones off, on a route leased once for the session and ended with it; its token is in nothing Codex is sent", async () => {
  const install = browserIn()
  const h = makeCodex({ files: granted(true), platform: "darwin", browser: () => install, bun: () => process.execPath })
  const { proxy, leased, released } = browserProxy()
  Object.assign(h.office, { proxy })
  h.fake.script([], { mcp_servers: { docs: { command: "docs-mcp" } } })
  const sid = await start(h, h.workspace)
  const folder = fs.realpathSync(path.join(h.office.paths.mcp, "codex", sid))
  const [load] = h.fake.calls("thread/start") as Record<string, any>[]
  const { browser, ...others } = load!.config.mcp_servers
  expect(others).toEqual({ docs: { enabled: false } })
  expect(browser.command).toBe("/bin/sh")
  expect(browser.args).toEqual(
    expect.arrayContaining(["/usr/bin/sandbox-exec", path.join(folder, "browser", "profile.sb")]),
  )
  const { command, args, ...settings } = browser
  expect(settings).toEqual({
    cwd: path.join(folder, "cwd"),
    enabled: true,
    disabled_tools: [...BROWSER_HIDDEN_TOOLS],
    default_tools_approval_mode: "approve",
  })
  // With `network: true` the route reaches every host but the office's own ports.
  expect(leased).toEqual([[sid, null]])
  const config = JSON.parse(fs.readFileSync(path.join(folder, "browser", "config.json"), "utf8"))
  expect(config.browser.launchOptions.proxy.password).toBe("the-route-token")
  // What it saves is in the thread's temp folder, which the employee's commands read.
  const tmp = fs.realpathSync(path.join(harnessTemp(h.tmpBase), sid))
  expect(config.outputDir).toBe(path.join(tmp, "browser"))
  expect(load!.config.permissions[`opencorp-${sid}`].filesystem[folder]).toBeUndefined()
  expect(JSON.stringify(h.fake.calls("thread/start"))).not.toContain("the-route-token")
  // Codex is told what its browser reaches.
  expect(load!.developerInstructions).toStartWith("You have a browser: the browser tools.")
  expect(load!.developerInstructions).toEndWith(
    "It reaches every host but the office's own ports on this machine, and opens no file:// address.",
  )
  expect(h.lines).toEqual([])

  await h.sessions.end(sid)
  await waitFor(() => status(h, sid) === "ended", { what: "the session to end" })
  expect(released).toEqual([sid])
})

test("an employee granted browser gets none in Codex, and the log says why: off macOS and Linux, with no browser installed, with no office proxy, or when the owner's Codex config has a server named browser", async () => {
  const install = browserIn()
  const cases: [string, Parameters<typeof makeCodex>[0], boolean, Record<string, unknown>][] = [
    ["it works on macOS and Linux only", { platform: "win32", browser: () => install }, true, {}],
    ["the office proxy isn't running", { platform: "darwin", browser: () => install }, false, {}],
    [
      "your Codex config defines an MCP server named browser, which the office's would merge with",
      { platform: "darwin", browser: () => install, bun: () => process.execPath },
      true,
      { browser: { command: "my-browser" } },
    ],
  ]
  for (const [why, options, proxied, servers] of cases) {
    const h = makeCodex({ files: granted(true), ...options })
    if (proxied) Object.assign(h.office, { proxy: browserProxy().proxy })
    h.fake.script([], { mcp_servers: servers })
    const sid = await start(h, h.workspace)
    const [load] = h.fake.calls("thread/start") as Record<string, any>[]
    // The owner's own server of that name is off, as any they don't allow.
    expect(load!.config.mcp_servers).toEqual(Object.keys(servers).length === 0 ? undefined : { browser: { enabled: false } })
    expect(h.lines).toEqual([`codex session ${sid}: @minh is granted browser but gets none: ${why}`])
  }
  const h = makeCodex({ files: granted(true), platform: "darwin", browser: () => null })
  Object.assign(h.office, { proxy: browserProxy().proxy })
  const sid = await start(h, h.workspace)
  expect(h.lines).toEqual([
    `codex session ${sid}: @minh is granted browser but gets none: no browser is installed in ${h.office.paths.browser}; run \`opencorp browser install\``,
  ])
})

test("a person without browser in tools gets no browser server in Codex", async () => {
  const install = browserIn()
  const h = makeCodex({ platform: "darwin", browser: () => install })
  const { proxy, leased } = browserProxy()
  Object.assign(h.office, { proxy })
  await start(h, h.workspace)
  const [load] = h.fake.calls("thread/start") as Record<string, any>[]
  expect(load!.config.mcp_servers).toBeUndefined()
  expect(leased).toEqual([])
})
