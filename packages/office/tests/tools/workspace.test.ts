/** The workspace tool group: the file tools, none gated; and the pipes the terminal runs an employee's commands
 *  through, under the workspace's shell policy, each call tracked for the reaper. */
import fs from "node:fs"
import path from "node:path"
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { helperCommand } from "../../src/platform.ts"
import { HOLDER_TOOLS, type Lease, OfficeProxy } from "../../src/runtime/sandbox/proxy.ts"
import { SandboxUnavailable } from "../../src/runtime/sandbox/run.ts"
import { resolveTools } from "../../src/runtime/service/programs.ts"
import { TOOL_NAMES, tools as workspaceGroup, WorkspaceTools } from "../../src/tools/workspace.ts"
import { parseGrant } from "../../src/util/hosts.ts"
import { makePolicy, sandboxAvailable } from "../runtime/sandbox/helpers.ts"
import { openStore, session, tempDir } from "./helpers.ts"
import { shortDir, waitFor } from "../helpers.ts"

setDefaultTimeout(30_000)

/** Workspace tools over a fresh, writable (unless `writable` is false) workspace, `helper` given to its policy. */
function workspaceTools({ writable = true, helper }: { writable?: boolean; helper?: ReturnType<typeof helperCommand>["helper"] } = {}) {
  const { ws, tmp, root, make } = makePolicy()
  const store = openStore()
  return { tools: new WorkspaceTools(make({ writable, helper }), { officeHome: tempDir(), store }), ws, tmp, root, store }
}

test("the workspace group is the file tools, with no shell", async () => {
  const calls: string[] = []
  const workspace = {
    call: async (name: string): Promise<string> => {
      calls.push(name)
      return "ok"
    },
  }
  const group = workspaceGroup({ workspace, session: session({ person: "minh" }), runId: "r1" })
  expect(Object.keys(group)).toEqual(["read_file", "write_file", "edit_file", "list", "search"])
  expect(Object.keys(group)).toEqual([...TOOL_NAMES])
  expect(await group.list!.call({}, { callId: "r1/chat#0/reply/0/0" })).toBe("ok")
  expect(calls).toEqual(["list"])
  // A side chat's read-only group.
  expect(Object.keys(workspaceGroup({ workspace, session: session(), readOnly: true }))).toEqual([
    "read_file",
    "list",
    "search",
  ])
  const { tools } = workspaceTools()
  await expect(tools.call("shell", { command: "ls" })).rejects.toThrow("unknown workspace tool 'shell'")
})

test("pipes are the workspace's sandbox, without the file helper, for the terminal's pipes shell", () => {
  const { helper } = helperCommand()
  const { tools, ws, tmp } = workspaceTools({ writable: false, helper })
  const pipes = tools.pipes()
  expect(pipes.kind).toBe("pipes")
  expect([pipes.sandbox.workspace, pipes.sandbox.tmpdir, pipes.sandbox.writable, pipes.sandbox.helper]).toEqual([
    ws,
    tmp,
    false,
    undefined,
  ])
})

test.skipIf(!sandboxAvailable())("pipes runs each command under the shell policy, tracked for the reaper while it runs", async () => {
  const { helper } = helperCommand()
  const { tools, ws, root, store } = workspaceTools({ helper })
  const pipes = tools.pipes()
  const outside = path.join(root, "escaped.txt")
  const argv = ["/bin/sh", "-c", `echo in > inside.txt; echo out > ${outside}; env`]
  const ran = await pipes.run(argv, { timeout: 30, maxOutput: 64 * 1024 })
  expect(ran.exit).toBe(0)
  expect(fs.readFileSync(path.join(ws, "inside.txt"), "utf8")).toBe("in\n")
  expect(fs.existsSync(outside)).toBe(false)
  // The shell policy: none of the file helper's env.
  expect(ran.stdout.toString()).not.toContain("BUN_RUNTIME_TRANSPILER_CACHE_PATH")
  const stop = new AbortController()
  const sleeping = pipes.run(["/bin/sh", "-c", "sleep 30.53"], { timeout: 60, maxOutput: 0, signal: stop.signal })
  let ended
  try {
    const row = await waitFor(() => store.listWorkers().find((w) => w.key.startsWith("call:")), {
      timeout: 10_000,
      what: "a call: row",
    })
    expect(row.pgid).toBe(row.pid)
    expect(row.startTime).toBeGreaterThan(0)
  } finally {
    // Awaited even when a check fails, so the store isn't closed while run() still removes the row.
    stop.abort()
    ended = await sleeping
  }
  expect(ended.interrupted).toBe(true)
  expect(store.listWorkers()).toEqual([])
})

/** Workspace tools under a host list, over `lease` when given. */
function listedTools(lease?: Lease) {
  return new WorkspaceTools(makePolicy().make({ network: LISTED }), { officeHome: tempDir(), store: openStore(), lease })
}

const LISTED = parseGrant({ hosts: ["registry.npmjs.org"], localhost: false }).grant
const PROGRAMS = resolveTools({ PATH: process.env.PATH })
const ROUTABLE = process.platform !== "linux" || HOLDER_TOOLS.every((name) => PROGRAMS[name] !== undefined)

test.skipIf(!sandboxAvailable() || !ROUTABLE)(
  "under a host list commands share the lease's route until release",
  async () => {
    const proxy = new OfficeProxy({ dir: shortDir(), tools: PROGRAMS, track: () => () => {}, log: () => {} })
    onTestFinished(() => proxy.stop())
    const tools = listedTools(proxy.lease("s1", LISTED))
    const pipes = tools.pipes()
    const proxied = async () => {
      const ran = await pipes.run(["/bin/sh", "-c", "echo $HTTPS_PROXY"], { timeout: 30, maxOutput: 4096 })
      return ran.stdout.toString()
    }
    const first = await proxied()
    expect(first).toMatch(/^http:\/\/s1:[\w-]{43}@127\.0\.0\.1:\d+\n$/)
    expect(await proxied()).toBe(first)
    await pipes.release()
    expect(await proxied()).not.toBe(first)
  },
)

test.skipIf(!sandboxAvailable())("under a host list the file tools run without the office proxy", async () => {
  const tools = listedTools()
  expect(await tools.call("write_file", { path: "a.txt", content: "x" })).not.toStartWith("error")
  expect(await tools.call("read_file", { path: "a.txt" })).toContain("x")
})

test("under a host list with no lease, a command fails as a sandbox that can't run", async () => {
  const pipes = listedTools().pipes()
  await expect(pipes.run(["/bin/true"], { timeout: 30 })).rejects.toBeInstanceOf(SandboxUnavailable)
  await pipes.release()
})
