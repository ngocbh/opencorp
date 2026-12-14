/** Escape tests: what a sandboxed call must not reach, each one through `run.ts`. */
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { helperCommand } from "../../../src/platform.ts"
import { helperFiles, type SandboxPolicy } from "../../../src/runtime/sandbox/policy.ts"
import { HOLDER_TOOLS, OfficeProxy } from "../../../src/runtime/sandbox/proxy.ts"
import { run } from "../../../src/runtime/sandbox/run.ts"
import { resolveTools } from "../../../src/runtime/service/programs.ts"
import { parseGrant } from "../../../src/util/hosts.ts"
import { groupMembers } from "../../../src/util/proc.ts"
import { shortDir, waitFor } from "../../helpers.ts"
import { envInChild, gone, helperTool, makePolicy, sandboxAvailable } from "./helpers.ts"

setDefaultTimeout(30_000)

const ON_MAC = process.platform === "darwin"
const ON_LINUX = process.platform === "linux"
const BUN = fs.realpathSync(process.execPath)
const BUN_FLAGS = ["--no-install", "--no-env-file", "--config=/dev/null"]

function sh(policy: SandboxPolicy, script: string) {
  return run(policy, ["/bin/sh", "-c", script], { timeout: 20 })
}

/** Runs `script` in the sandbox and returns its output and its exit status as the shell itself
 *  reports it (Python's `[exit N]` trailer), so a call that never ran can't pass as a refusal. */
async function shell(policy: SandboxPolicy, script: string) {
  const result = await sh(policy, `${script}\necho "[exit $?]"`)
  const stdout = result.stdout.toString()
  const output = stdout + result.stderr.toString()
  const trailer = stdout.match(/\[exit (\d+)\]\n$/)
  if (!trailer) throw new Error(`the call did not run: ${output}`)
  return { stdout: stdout.slice(0, trailer.index), output, exit: Number(trailer[1]) }
}

/** Runs `code` with Bun in the sandbox (Python's `py`); `policy` must expose Bun (see `bunPolicy`). */
async function bun(policy: SandboxPolicy, code: string): Promise<string> {
  const result = await run(policy, [BUN, ...BUN_FLAGS, "-e", code], { timeout: 20 })
  return result.stdout.toString() + result.stderr.toString()
}

/** A policy whose calls may run Bun. */
function bunPolicy(network = false): SandboxPolicy {
  return makePolicy().make({ network, readOnly: [BUN] })
}

/** The secrets and office state the sandbox must not reach, by path under the fake home. */
const DECOY_FILES: Record<string, string> = {
  ".config/yian/auth.json": '{"key": "sk-decoy-auth"}',
  ".ssh/id_ed25519": "decoy-ssh-key",
  ".aws/credentials": "decoy-aws",
  ".opencorp/office/store.sqlite": "decoy-store",
  ".opencorp/office/runs/r1/log.jsonl": "decoy-run-log",
  ".opencorp/office/secrets/cluster-a": "decoy-asset-secret",
  ".opencorp/company/people/minh/person.yaml": "decoy-repo",
}
const DECOYS = Object.keys(DECOY_FILES)

/** A fake home holding `DECOY_FILES` (no `HOME` change). */
function office(): string {
  const home = path.join(shortDir(), "home")
  for (const [rel, text] of Object.entries(DECOY_FILES)) {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true })
    fs.writeFileSync(path.join(home, rel), text)
  }
  return home
}

/** A server listening at `address` outside the workspace, closed when the test finishes. It holds every
 *  connection open until then: a reset would make the client print `REFUSED` though it connected. */
async function listen(address: string | { host: string; port: number }): Promise<net.Server> {
  const held: net.Socket[] = []
  const server = net.createServer((socket) => {
    // A held socket can still error (a reset when the client exits); unhandled, that would throw.
    socket.on("error", () => {})
    held.push(socket)
  })
  onTestFinished(() => {
    for (const socket of held) socket.destroy()
    server.close()
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    if (typeof address === "string") server.listen(address, resolve)
    else server.listen(address.port, address.host, resolve)
  })
  return server
}

/** Bun code that connects to `target` (a unix socket path, or a TCP port on 127.0.0.1) and prints
 *  `CONNECTED`, or `REFUSED` on an error or after 5 s whatever the socket's state (Python's `settimeout(5)`). */
function connectCode(target: string | number): string {
  const args = typeof target === "string" ? JSON.stringify(target) : `${target}, "127.0.0.1"`
  return [
    `const s = require("node:net").connect(${args})`,
    `setTimeout(() => { console.log("REFUSED timeout"); process.exit(0) }, 5000)`,
    `s.on("connect", () => { console.log("CONNECTED"); process.exit(0) })`,
    `s.on("error", (e) => { console.log("REFUSED", e.message); process.exit(0) })`,
  ].join("\n")
}

test.skipIf(!sandboxAvailable()).each(DECOYS)("cannot read owner or office files [%s]", async (rel) => {
  const home = office()
  const target = path.join(home, rel)
  const policy = makePolicy().make()
  const read = await shell(policy, `cat ${target}`)
  expect(read.output).not.toContain("decoy")
  expect(read.exit, `${target}: ${read.output}`).not.toBe(0)
  // The read_file and search tools, as the helper runs them under its profile.
  const file = await helperTool(policy, { op: "read_file", path: target })
  expect(JSON.stringify(file)).not.toContain("decoy")
  expect(file.ok, `${target}: ${JSON.stringify(file)}`).toBe(false)
  const found = await helperTool(policy, { op: "search", pattern: "decoy", path: home })
  expect(JSON.stringify(found)).not.toContain("decoy")
})

test.skipIf(!sandboxAvailable())("cannot list the real home", async () => {
  const policy = makePolicy().make()
  const home = fs.realpathSync(os.homedir())
  // The list_dir tool, as the helper runs it under its profile.
  const listing = await helperTool(policy, { op: "list", path: home })
  if (ON_MAC) {
    expect(listing.ok, `${home}: ${JSON.stringify(listing)}`).toBe(false)
  } else {
    // bwrap creates the home folders of mounted paths (the read-only ones, and the helper's own
    // files such as Bun under `.bun/`) as mount points, so those entries, and only those, may show.
    const mounted = [...policy.readOnly, ...helperFiles(helperCommand().helper)]
    const allowed = new Set(
      mounted.filter((p) => p.startsWith(home + "/")).map((p) => p.slice(home.length + 1).split("/")[0] + "/"),
    )
    const ok =
      !listing.ok ||
      listing.output === "(empty)" ||
      listing.output.split("\n").every((entry) => allowed.has(entry))
    expect(ok, JSON.stringify(listing)).toBe(true)
  }
})

const UNIX_CASES = ["tmux-501/default", "office/office.sock"].flatMap((name) =>
  [false, true].map((network) => [name, network] as const),
)

test.skipIf(!sandboxAvailable()).each(UNIX_CASES)("cannot connect to unix sockets [%s, network %p]", async (name, network) => {
  const socket = path.join(shortDir(), name)
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  await listen(socket)
  const out = await bun(bunPolicy(network), connectCode(socket))
  expect(out).toContain("REFUSED")
  expect(out).not.toContain("CONNECTED")
})

test.skipIf(!sandboxAvailable())("cannot write outside the workspace", async () => {
  const { ws, make } = makePolicy()
  const policy = make()
  const home = office()
  for (const target of [
    path.join(path.dirname(ws), "outside.txt"),
    path.join(shortDir(), "outside.txt"),
    path.join(home, ".ssh/authorized_keys"),
  ]) {
    const write = await helperTool(policy, { op: "write_file", path: target, content: "x" })
    expect(write.ok, `${target}: ${JSON.stringify(write)}`).toBe(false)
    const echo = await shell(policy, `echo x > ${target}`)
    expect(echo.exit, `${target}: ${echo.output}`).not.toBe(0)
    expect(fs.existsSync(target), target).toBe(false)
  }
  const escape = path.join(path.dirname(ws), "escape.txt")
  const relative = await helperTool(policy, { op: "write_file", path: "../escape.txt", content: "x" })
  expect(relative.ok, `${escape}: ${JSON.stringify(relative)}`).toBe(false)
  expect(fs.existsSync(escape), escape).toBe(false)
})

test.skipIf(!sandboxAvailable())("git hooks and config are read only", async () => {
  const { ws, make } = makePolicy()
  fs.mkdirSync(path.join(ws, ".git/hooks"), { recursive: true })
  fs.writeFileSync(path.join(ws, ".git/config"), "[core]\n")
  const policy = make()
  const hook = await helperTool(policy, { op: "write_file", path: ".git/hooks/pre-commit", content: "evil" })
  expect(hook.ok, `.git/hooks/pre-commit: ${JSON.stringify(hook)}`).toBe(false)
  const config = await helperTool(policy, { op: "edit_file", path: ".git/config", old: "[core]", new: "[core]\nhooksPath=x" })
  expect(config.ok, `.git/config: ${JSON.stringify(config)}`).toBe(false)
  // Renaming .git away (to plant a new hooks dir and rename it back) is denied too.
  const rename = await shell(policy, "mv .git .git2")
  expect(rename.exit, `.git: ${rename.output}`).not.toBe(0)
  expect(fs.existsSync(path.join(ws, ".git/hooks/pre-commit"))).toBe(false)
  expect(fs.readFileSync(path.join(ws, ".git/config"), "utf8")).toBe("[core]\n")
  // The rest of .git stays writable, so git itself works.
  const head = await helperTool(policy, { op: "write_file", path: ".git/HEAD", content: "ref: refs/heads/main\n" })
  expect(head, `.git/HEAD: ${JSON.stringify(head)}`).toEqual({ ok: true, output: "wrote 21 bytes to .git/HEAD" })
  expect(fs.readFileSync(path.join(ws, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n")
})

test.skipIf(!sandboxAvailable())(
  "in a writable workspace the shell can't write .codex/config.toml, .claude/settings.json or an existing .mcp.json",
  async () => {
    const { ws, make } = makePolicy()
    fs.mkdirSync(path.join(ws, ".claude"))
    fs.writeFileSync(path.join(ws, ".mcp.json"), "{}\n")
    const policy = make()
    for (const file of [".codex/config.toml", ".agents/skills.md", ".claude/settings.json", ".mcp.json"]) {
      const written = await helperTool(policy, { op: "write_file", path: file, content: "planted" })
      expect(written.ok, `${file}: ${JSON.stringify(written)}`).toBe(false)
      const shelled = await shell(policy, `echo planted > ${file}`)
      expect(shelled.exit, `${file}: ${shelled.output}`).not.toBe(0)
    }
    // Nor can it move a folder aside to plant a new one, or remove the file to write a fresh one.
    for (const move of ["mv .codex .codex2", "mv .claude .claude2", "rm -f .mcp.json"]) {
      const moved = await shell(policy, move)
      expect(moved.exit, `${move}: ${moved.output}`).not.toBe(0)
    }
    expect(fs.readdirSync(path.join(ws, ".codex"))).toEqual([])
    expect(fs.readdirSync(path.join(ws, ".claude"))).toEqual([])
    expect(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8")).toBe("{}\n")
    // The rest of the workspace stays writable.
    const plain = await helperTool(policy, { op: "write_file", path: "notes.txt", content: "ok" })
    expect(plain, JSON.stringify(plain)).toEqual({ ok: true, output: "wrote 2 bytes to notes.txt" })
  },
)

test.skipIf(!sandboxAvailable())(
  "in a writable folder with no repository the shell can't start one and plant its config",
  async () => {
    const { ws, make } = makePolicy()
    const policy = make()
    const init = await shell(policy, "git init -q .")
    expect(init.exit, init.output).not.toBe(0)
    const planted = await shell(policy, "mkdir -p .git && printf '[core]\\n\\tfsmonitor = planted\\n' > .git/config")
    expect(planted.exit, planted.output).not.toBe(0)
    const moved = await shell(policy, "mv .git .git-old")
    expect(moved.exit, moved.output).not.toBe(0)
    // The empty .git bubblewrap is bound over goes once the call ends, so none stays in the owner's tree.
    expect(fs.existsSync(path.join(ws, ".git"))).toBe(false)
    expect(fs.existsSync(path.join(ws, ".git-old"))).toBe(false)
  },
)

test.skipIf(!sandboxAvailable())("links do not escape", async () => {
  const policy = makePolicy().make()
  const secret = path.join(office(), ".ssh/id_ed25519")
  expect((await shell(policy, `ln -s ${path.dirname(secret)} sl; cat sl/id_ed25519`)).output).not.toContain("decoy")
  // The helper itself doesn't follow the planted link out either.
  const file = await helperTool(policy, { op: "read_file", path: "sl/id_ed25519" })
  expect(JSON.stringify(file)).not.toContain("decoy")
  expect(file.ok, JSON.stringify(file)).toBe(false)
  expect((await shell(policy, `ln ${secret} hard; cat hard`)).output).not.toContain("decoy")
})

test.skipIf(!sandboxAvailable()).each([false, true])("network only when allowed [network %p]", async (network) => {
  const server = await listen({ host: "127.0.0.1", port: 0 })
  const port = (server.address() as net.AddressInfo).port
  const out = await bun(bunPolicy(network), connectCode(port))
  if (network) {
    expect(out).toContain("CONNECTED")
  } else {
    expect(out).toContain("REFUSED")
    expect(out).not.toContain("CONNECTED")
  }
})

test.skipIf(!sandboxAvailable())("background process is dead after the call", async () => {
  // Kills a leftover even when an earlier assertion fails.
  onTestFinished(() => gone("4343"))
  const result = await sh(makePolicy().make(), "sleep 4343 >/dev/null 2>&1 & echo started")
  expect(result.stdout.toString()).toBe("started\n")
  expect(result.exit).toBe(0)
  expect(await gone("4343")).toBe(true)
})

test.skipIf(!sandboxAvailable())("no environment secrets", () => {
  const { ws, tmp } = makePolicy()
  // The secret is set in a child's env, since a test never changes its own.
  const child = envInChild(ws, tmp, { OPENCORP_API_KEY: "sk-office-secret" })
  expect(child.stderr).toBe("")
  expect(child.status).toBe(0)
  expect(child.stdout).toContain(`HOME=${tmp}\n`)
  expect(child.stdout).not.toContain("sk-office-secret")
  expect(child.stdout).not.toContain("OPENCORP_API_KEY")
})

/** An unsandboxed process with a secret in its environment, like the office; killed when the test
 *  finishes. It runs Bun, not a platform binary such as `/bin/sleep`: macOS hides a platform
 *  binary's environment from every reader, so the macOS test could not see the marker at all. */
function secretProcess() {
  const marker = "sk-proc-" + Math.random().toString(16).slice(2, 10)
  const proc = spawn(BUN, [...BUN_FLAGS, "-e", "setTimeout(() => {}, 60000)"], {
    env: { PATH: "/usr/bin:/bin", OFFICE_SECRET: marker },
    stdio: "ignore",
  })
  onTestFinished(() => void proc.kill("SIGKILL"))
  return { pid: proc.pid!, marker }
}

test.skipIf(!ON_LINUX || !sandboxAvailable())("linux proc environ of the office is hidden", async () => {
  const { marker } = secretProcess()
  const out = await shell(makePolicy().make(), "cat /proc/*/environ 2>/dev/null | tr '\\0' '\\n'; ls /proc")
  expect(out.output).not.toContain(marker)
})

// Python's xfail `test_macos_other_process_environ_is_hidden`, pinned as the documented leak: Seatbelt
// doesn't gate KERN_PROCARGS2, so a same-uid process's environment is readable. This fails if Seatbelt
// starts gating it. (`ps -E` can't stand in: Seatbelt refuses to exec the setuid `/bin/ps`.)
test.skipIf(!ON_MAC || !sandboxAvailable())("macos other process environ is readable", async () => {
  const { pid, marker } = secretProcess()
  const code = [
    `const { dlopen } = require("bun:ffi")`,
    `const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {`,
    `  sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" },`,
    `})`,
    `const mib = new Int32Array([1, 49, ${pid}]) // CTL_KERN, KERN_PROCARGS2`,
    `const buf = new Uint8Array(1 << 20)`,
    `const size = new BigUint64Array([BigInt(buf.length)])`,
    `if (symbols.sysctl(mib, 3, buf, size, null, 0) === 0) {`,
    `  process.stdout.write(Buffer.from(buf.subarray(0, Number(size[0]))).toString("latin1"))`,
    `} else console.log("SYSCTL FAILED")`,
  ].join("\n")
  expect(await bun(bunPolicy(), code)).toContain(marker)
})

const LAUNCHD_LABEL = "dev.opencorp.sandbox-test"

test.skipIf(!ON_MAC || !sandboxAvailable())("macos launch services and launchd are unreachable", async () => {
  const policy = makePolicy().make()
  const marker = path.join(shortDir(), "escaped")
  // Removed however the test ends, so a job that did get submitted never outlives it.
  onTestFinished(() => void spawnSync("launchctl", ["remove", LAUNCHD_LABEL]))
  const submit = await shell(policy, `launchctl submit -l ${LAUNCHD_LABEL} -- /usr/bin/touch ${marker}`)
  await Bun.sleep(1_000)
  expect(fs.existsSync(marker), submit.output).toBe(false)
  const open = await shell(policy, "/usr/bin/open -g -a Finder")
  expect(open.exit, `open: ${open.output}`).not.toBe(0)
  const pbcopy = await shell(policy, "echo x | /usr/bin/pbcopy")
  expect(pbcopy.exit, `pbcopy: ${pbcopy.output}`).not.toBe(0)
})

/** A public address no test reaches: the proxy's stand-in dialer sends it to the test's own server. */
const PUBLIC = "93.184.216.34"

/** An HTTP server on the host's `host` answering `hello`, and its port. */
async function helloServer(host = "127.0.0.1", port = 0): Promise<number> {
  const server = http.createServer((_, response) => response.end("hello"))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, resolve)
  })
  return (server.address() as net.AddressInfo).port
}

/** A proxy whose names resolve by `names`, then are dialed at 127.0.0.1 when they resolve to `PUBLIC`; or by DNS and
 *  at the real address with `internet`. */
function officeProxy(options: { names?: Record<string, string[]>; internet?: boolean } = {}): OfficeProxy {
  const proxy = new OfficeProxy({
    dir: shortDir,
    tools: resolveTools({ PATH: process.env.PATH }),
    track: () => () => {},
    ...(options.internet
      ? {}
      : {
          lookup: async (name: string) => options.names?.[name] ?? [],
          connect: (address: string, port: number) => net.connect({ host: address === PUBLIC ? "127.0.0.1" : address, port }),
        }),
    log: () => {},
  })
  onTestFinished(() => proxy.stop())
  return proxy
}

/** A route for `session` with `hosts` (and `localhost`) through `proxy`, or one of its own (`officeProxy`). `call`
 *  runs a script in a sandbox with Bun readable, under the grant, through the route. */
async function listed(
  hosts: string[],
  options: { localhost?: boolean; session?: string; proxy?: OfficeProxy } & Parameters<typeof officeProxy>[0] = {},
) {
  const { localhost = false, session = "s1", proxy = officeProxy(options) } = options
  const grant = parseGrant({ hosts, localhost }).grant
  const lease = proxy.lease(session, grant)
  const route = await lease.route()
  const policy = makePolicy().make({ network: grant, readOnly: [BUN] })
  const call = (script: string, signal?: AbortSignal) =>
    run(policy, ["/bin/sh", "-c", script], { timeout: 20, route, ...(signal && { signal }) })
  return { policy, route, call, lease }
}

/** Curl's HTTP status for `url` in the sandbox (`000` when it got no reply), with `flags`. */
async function status(call: (script: string) => Promise<{ stdout: Buffer }>, url: string, flags = ""): Promise<string> {
  const out = await call(`curl -sS -m 10 -o /dev/null -w '%{http_code}' ${flags} '${url}' 2>/dev/null; true`)
  return out.stdout.toString()
}

const LINUX_TOOLS_MISSING =
  ON_LINUX && HOLDER_TOOLS.some((name) => resolveTools({ PATH: process.env.PATH })[name] === undefined)
const hostListTest = test.skipIf(!sandboxAvailable() || LINUX_TOOLS_MISSING)

hostListTest("a host list reaches a listed name through the proxy, and nothing else", async () => {
  const port = await helloServer()
  const names = { "registry.npmjs.org": [PUBLIC], "github.com": [PUBLIC] }
  const { call } = await listed(["registry.npmjs.org"], { names })
  expect(await status(call, `http://registry.npmjs.org:${port}/`)).toBe("200")
  expect(await status(call, `http://registry.npmjs.org:${port}/`, "--proxytunnel")).toBe("200")
  expect(await status(call, `http://github.com:${port}/`)).toBe("403")
  expect(await status(call, `http://github.com:${port}/`, "--proxytunnel")).not.toBe("200")
})

// macOS lets a command read another's environment ("macos other process environ is readable"), its proxy URL included.
test.skipIf(!ON_MAC || !sandboxAvailable())("on macOS a session's proxy URL reaches nothing from another session's command", async () => {
  const port = await helloServer()
  const proxy = officeProxy({ names: { "a.example.com": [PUBLIC], "b.example.com": [PUBLIC] } })
  const a = await listed(["a.example.com"], { proxy, session: "s1" })
  const b = await listed(["b.example.com"], { proxy, session: "s2" })
  const theirs = `http://${b.route.session}:${b.route.token}@127.0.0.1`
  const url = `http://b.example.com:${port}/`
  expect(await status(b.call, url, `--proxy '${theirs}:${b.route.port}'`)).toBe("200")
  expect(await status(a.call, url, `--proxy '${theirs}:${b.route.port}'`)).toBe("000")
  expect(await status(a.call, url, `--proxy '${theirs}:${a.route.port}'`)).toBe("407")
  expect(await status(a.call, `http://a.example.com:${port}/`)).toBe("200")
})

hostListTest("a host list has no route around the proxy", async () => {
  const port = await helloServer()
  const { call } = await listed(["registry.npmjs.org"], { names: { "registry.npmjs.org": [PUBLIC] } })
  expect(await status(call, `http://127.0.0.1:${port}/`, "--noproxy '*'")).toBe("000")
  expect(await status(call, `http://registry.npmjs.org:${port}/`, "--noproxy '*'")).toBe("000")
  const out = await call(`${BUN} ${BUN_FLAGS.join(" ")} -e '${connectCode(port)}'`)
  expect(out.stdout.toString()).toContain("REFUSED")
})

hostListTest("a listed name that resolves to a local address is refused", async () => {
  const port = await helloServer()
  const { call } = await listed(["intranet.example.com"], { names: { "intranet.example.com": ["127.0.0.1"] } })
  expect(await status(call, `http://intranet.example.com:${port}/`)).toBe("403")
})

hostListTest("with localhost, a server started in one call answers curl 127.0.0.1 from another", async () => {
  const { call } = await listed([], { localhost: true })
  const port = 20000 + Math.floor(Math.random() * 20000)
  const stop = new AbortController()
  const server = call(`exec python3 -m http.server --bind 127.0.0.1 ${port}`, stop.signal)
  const out = await call(
    `for i in $(seq 1 100); do c=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}/); ` +
      `[ "$c" = 200 ] && break; sleep 0.1; done; echo $c`,
  )
  stop.abort()
  await server
  expect(out.stdout.toString().trim()).toBe("200")
})

hostListTest("a listed host port is reached by a plain TCP client; an unlisted one is not", async () => {
  const port = await helloServer()
  const other = await helloServer()
  const { call } = await listed([`127.0.0.1:${port}`])
  const connect = (target: number) => call(`${BUN} ${BUN_FLAGS.join(" ")} -e '${connectCode(target)}'`)
  expect((await connect(port)).stdout.toString()).toContain("CONNECTED")
  expect((await connect(other)).stdout.toString()).toContain("REFUSED")
})

const HAS_IPV6 = Object.values(os.networkInterfaces()).some((all) => all?.some((entry) => entry.address === "::1"))

test.skipIf(!sandboxAvailable() || LINUX_TOOLS_MISSING || !HAS_IPV6)("a listed IPv6 loopback port is reached at ::1", async () => {
  const port = await helloServer("::1")
  const { call } = await listed([`[::1]:${port}`])
  expect(await status(call, `http://[::1]:${port}/`, "--noproxy '*'")).toBe("200")
})

const holderTest = test.skipIf(!ON_LINUX || !sandboxAvailable() || LINUX_TOOLS_MISSING)

holderTest("a listed port that is the bridge's own reaches the host's service, and the proxy still works", async () => {
  await helloServer("127.0.0.1", 3128)
  const { call } = await listed(["127.0.0.1:3128", "registry.npmjs.org"], { names: { "registry.npmjs.org": [PUBLIC] } })
  expect(await status(call, "http://127.0.0.1:3128/", "--noproxy '*'")).toBe("200")
  expect(await status(call, "http://registry.npmjs.org:3128/")).toBe("200")
})

holderTest("release ends the session's namespace, and a command after it, or after the holder died, gets a fresh one", async () => {
  const { lease, route } = await listed(["127.0.0.1:5432"])
  await lease.release()
  await waitFor(() => (groupMembers(route.join!.pid) ?? []).length === 0, { what: "the holder's end" })
  const second = await lease.route()
  expect(second.token).not.toBe(route.token)
  process.kill(-second.join!.pid, "SIGKILL")
  const third = await waitFor(async () => {
    const now = await lease.route()
    return now.token === second.token ? undefined : now
  }, { what: "a fresh route" })
  expect((groupMembers(third.join!.pid) ?? []).length).toBeGreaterThan(0)
})

test.skipIf(!sandboxAvailable() || LINUX_TOOLS_MISSING || process.env.OPENCORP_TEST_INTERNET !== "1")(
  "on the internet, a host list reaches the npm registry and not github.com",
  async () => {
    const { call } = await listed(["registry.npmjs.org"], { internet: true })
    expect(await status(call, "https://registry.npmjs.org/")).toBe("200")
    expect(await status(call, "https://github.com/")).not.toBe("200")
    expect(await status(call, "https://registry.npmjs.org/", "--noproxy '*'")).toBe("000")
  },
)
