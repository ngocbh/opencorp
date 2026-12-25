/** Open reads (`filesystem.read: system`) and `deny_read` in the terminal's sandbox, through real sandboxed commands on
 *  a home of the test's own. */
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { expect, setDefaultTimeout, test } from "bun:test"
import { spawnPty } from "../../../src/platform.ts"
import { command as bubblewrap } from "../../../src/runtime/sandbox/bwrap.ts"
import { hiddenPaths } from "../../../src/runtime/sandbox/hidden.ts"
import type { Listed } from "../../../src/runtime/sandbox/listed.ts"
import { SandboxPolicy, UnsafeWorkspace } from "../../../src/runtime/sandbox/policy.ts"
import { command, run, SAFE_PATH, scrubbedEnv } from "../../../src/runtime/sandbox/run.ts"
import { shellFolders } from "../../../src/runtime/sandbox/shell_folders.ts"
import { openReads } from "../../../src/runtime/sandbox/shell_reads.ts"
import { tempDir, waitFor } from "../../helpers.ts"
import { helperTool, sandboxAvailable } from "./helpers.ts"

setDefaultTimeout(30_000)
const ON_MAC = process.platform === "darwin"
const ON_LINUX = process.platform === "linux"
const sandboxed = test.skipIf(!sandboxAvailable())
const onLinux = test.skipIf(!ON_LINUX || !sandboxAvailable())
const onMac = test.skipIf(!ON_MAC)

interface Setup {
  read?: "system" | "workspace"
  denyRead?: string[]
  listed?: Record<string, Listed["access"]>
  writable?: boolean
  officeHome?: string
  harnessHomes?: string[]
  workspace?: string
  othersWritable?: string[]
  path?: string[]
}

/** A temp home holding a project `code/app` and an office home whose session temp folder is the call's. `write` puts a
 *  file in the home, and `policy` gives a sandbox there, with open reads unless `read` says. */
function layout() {
  const root = fs.realpathSync(tempDir())
  const home = path.join(root, "home")
  const ws = path.join(home, "code/app")
  const tmp = path.join(home, ".opencorp/office/sessions/s1/tmp")
  for (const dir of [ws, tmp]) fs.mkdirSync(dir, { recursive: true })
  const write = (rel: string, text = "decoy") => {
    const p = path.resolve(home, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text)
    return p
  }
  const policy = (setup: Setup = {}) => {
    const { read = "system", denyRead = [], listed = {}, writable = true, harnessHomes, workspace = ws } = setup
    const { officeHome = path.join(home, ".opencorp"), othersWritable = [] } = setup
    const hidden = hiddenPaths({ home, officeHome, harnessHomes, denyRead })
    const call = { workspace, writable, tmpdir: tmp, othersWritable }
    const folders = shellFolders({
      ...call, home, officeHome, harnessHomes,
      folders: Object.entries(listed).map(([rel, access]) => ({ path: path.resolve(home, rel), access })),
    })
    const open = read === "system" ? openReads(hidden, { ...call, folders, path: setup.path ?? [] }) : null
    return new SandboxPolicy({
      workspace, writable, network: false, tmpdir: tmp, office: { home }, folders, denied: hidden.denied, open,
    })
  }
  return { root, home, ws, tmp, write, policy }
}

/** Whether `script` exits 0 under `policy`, and what it printed. */
async function sh(policy: SandboxPolicy, script: string): Promise<{ ok: boolean; out: string }> {
  const result = await run(policy, ["/bin/sh", "-c", `${script}\necho "[exit $?]"`], { timeout: 20 })
  const out = result.stdout.toString() + result.stderr.toString()
  const exit = out.match(/\[exit (\d+)\]/)
  if (!exit) throw new Error(`the call did not run: ${out}`)
  return { ok: exit[1] === "0", out }
}

/** The ones of `files` that `cat` can read under `policy`. */
async function readable(policy: SandboxPolicy, files: readonly string[]): Promise<string[]> {
  const found: string[] = []
  for (const file of files) if ((await sh(policy, `cat '${file}'`)).ok) found.push(file)
  return found
}

sandboxed("open reads reach the home's ordinary files and the system's, and none of the hidden ones", async () => {
  const { home, write, policy } = layout()
  const ordinary = [write("notes/a"), write(".gitconfig"), write("Library/Caches/tool/a"), write("Library/pnpm/a"), "/etc/hosts"]
  const hidden = [
    ".ssh/id", ".aws/credentials", ".netrc", ".zsh_history", ".config/gcloud/a", ".claude/a", ".codex/auth.json",
    "Library/Mail/a", ".opencorp/office/auth.json", ".opencorp/office/sessions/s2/tmp/a",
  ].map((rel) => write(rel))
  const open = policy()
  expect(await readable(open, [...ordinary, ...hidden])).toEqual(ordinary)
  expect(await readable(policy({ read: "workspace" }), [...ordinary, ...hidden])).toEqual(["/etc/hosts"])
  if (!ON_MAC) return
  // Nor by another path to the same file.
  const info = fs.statSync(hidden[0]!)
  const others = [`/System/Volumes/Data${hidden[0]}`, `/.vol/${info.dev}/${info.ino}`, `${home}/.SSH/id`]
  expect(await readable(open, others)).toEqual([])
  expect(await readable(open, [`/System/Volumes/Data${ordinary[0]}`])).toHaveLength(1)
})

sandboxed("a program finds its own path through Library to a folder that stays readable there", async () => {
  const { home, write, policy } = layout()
  write("Library/pnpm/tool")
  expect((await sh(policy(), `cd ${home}/Library/pnpm && /bin/pwd -P && stat ${home}/Library >/dev/null`)).ok).toBe(true)
  // On Linux the folder is the sandbox's own, with nothing in it but what stays readable.
  write("Library/Mail/a")
  const listed = await sh(policy(), `ls ${home}/Library`)
  expect(listed.ok ? listed.out : "").not.toContain("Mail")
})

sandboxed("a credential folder that is a link is hidden where it points too", async () => {
  const { home, write, policy } = layout()
  const target = write("dotfiles/aws/credentials")
  const beside = write("dotfiles/vimrc")
  fs.symlinkSync(path.dirname(target), path.join(home, ".aws"))
  expect(await readable(policy(), [target, path.join(home, ".aws/credentials"), beside])).toEqual([beside])
})

sandboxed("an office's home or a harness's config inside a readable cache folder stays hidden", async () => {
  const { home, write, policy } = layout()
  const cached = write("Library/Caches/tool/a")
  const kept = [write("Library/Caches/oc/auth.json"), write("Library/Caches/codex/auth.json")]
  const p = policy({ officeHome: path.join(home, "Library/Caches/oc"), harnessHomes: [path.join(home, "Library/Caches/codex")] })
  expect(await readable(p, [cached, ...kept])).toEqual([cached])
})

sandboxed("temp files outside the home are hidden, the call's own temp folder isn't", async () => {
  const { root, tmp, write, policy } = layout()
  const other = write(path.join(root, "other/a"))
  const p = policy()
  expect(await readable(p, [other])).toEqual([])
  expect((await sh(p, `echo x > ${tmp}/a && cat ${tmp}/a && ls "$TMPDIR"`)).ok).toBe(true)
  if (ON_MAC) expect((await sh(p, "ls /tmp/")).ok).toBe(false)
  else expect((await sh(p, "touch /tmp/new")).ok).toBe(false)
})

sandboxed("the usual devices work, and no other terminal opens", async () => {
  const { policy } = layout()
  expect((await sh(policy(), "echo x > /dev/null && head -c 4 /dev/urandom | wc -c && echo y > /dev/stderr")).ok).toBe(true)
  // A terminal of the owner's own.
  let name = ""
  const pty = spawnPty(["/bin/sh", "-c", "tty; cat"], {
    cwd: "/", env: {}, cols: 80, rows: 24, onData: (chunk) => void (name += Buffer.from(chunk).toString()),
  })
  try {
    const device = await waitFor(() => /\/dev\/(ttys|pts\/)\d+/.exec(name)?.[0], { what: "the terminal's name" })
    fs.closeSync(fs.openSync(device, "r"))
    expect((await sh(policy(), `(exec 3<${device})`)).ok).toBe(false)
    if (ON_MAC) expect((await sh(policy(), "ls /dev/")).ok).toBe(false)
  } finally {
    pty.kill("SIGKILL")
    pty.close()
    await pty.exited
  }
})

sandboxed("open reads leave the home read-only and the project writable as set", async () => {
  const { home, ws, write, policy } = layout()
  const note = write("notes/a")
  expect((await sh(policy(), `echo x > ${note}`)).ok).toBe(false)
  expect((await sh(policy(), `echo x > ${home}/new || mkdir ${home}/dir || rm ${note}`)).ok).toBe(false)
  expect((await sh(policy(), `echo x > ${ws}/a`)).ok).toBe(true)
  expect((await sh(policy({ writable: false }), `echo x > ${ws}/a`)).ok).toBe(false)
})

sandboxed("a listed folder opens the built-in hidden paths it covers, but no deny_read path", async () => {
  const { home, write, policy } = layout()
  const [key, secret] = [write(".ssh/id"), write("data/secret/k")]
  const beside = write("data/a")
  const listed = { ".ssh": "read", data: "write" } as const
  const p = policy({ listed, denyRead: ["~/data/secret"] })
  expect(await readable(p, [key, beside, secret])).toEqual([key, beside])
  expect(await readable(policy({ listed: { ".ssh": "read" }, denyRead: ["~/.ssh"] }), [key])).toEqual([])
  // Listed itself, or inside the hidden one.
  expect(await readable(policy({ listed: { "data/secret": "read" }, denyRead: ["~/data"] }), [secret, beside])).toEqual([])
  expect((await sh(p, `mv ${home}/data ${home}/moved`)).ok).toBe(false)
})

for (const read of ["system", "workspace"] as const) {
  sandboxed(`a deny_read path in the project can't be read, written, linked or moved into view, with read: ${read}`, async () => {
    const { ws, tmp, write, policy } = layout()
    const secret = write("code/app/a/secret/k")
    write("code/app/a/open/k")
    write("code/app/c/d/k")
    const p = policy({ read, denyRead: ["~/code/app/a/secret"] })
    const dir = path.dirname(secret)
    for (const script of [
      `cat ${secret}`, `echo x > ${secret}`, `echo x > ${dir}/new`, `rm ${secret}`, `ln ${secret} ${ws}/hard`,
      `ln -s ${secret} ${ws}/soft && cat ${ws}/soft`, `mv ${secret} ${ws}/k`, `mv ${dir} ${ws}/moved`,
      `mv ${ws}/a ${ws}/b`, `mv ${ws}/a ${tmp}/a`, `cp ${secret} ${ws}/clone`,
      ...(ON_MAC ? [`cp -c ${secret} ${ws}/clone`, `ls ${dir}`] : [`ls ${dir} | grep k`]),
    ]) {
      expect((await sh(p, `cd ${ws}; ${script}`)).ok, script).toBe(false)
    }
    expect(fs.readFileSync(secret, "utf8")).toBe("decoy")
    // The same on what is beside it, which Linux's mv copied and then removed, as it does between two mounts.
    write("code/app/a/open/k")
    for (const script of [
      `cat a/open/k`, `echo x > a/new`, `ln a/open/k a/hard2`, `mv a/open a/shut`, `mv c e && cat e/d/k`, `rm a/shut/k`,
    ]) {
      expect((await sh(p, `cd ${ws}; ${script}`)).ok, script).toBe(true)
    }
  })
}

sandboxed("a project in a writable folder can't be moved to uncover its deny_read path", async () => {
  const { home, ws, write, policy } = layout()
  const secret = write("code/app/secret")
  const p = policy({ listed: { code: "write" }, denyRead: ["~/code/app/secret"] })
  expect((await sh(p, `mv ${ws} ${home}/code/b`)).ok).toBe(false)
  expect(await readable(p, [secret])).toEqual([])
  expect((await sh(p, `mkdir ${home}/code/x && mv ${home}/code/x ${home}/code/y`)).ok).toBe(true)
})

sandboxed("a deny_read over the office's home leaves the call its temp folder", async () => {
  const { tmp, write, policy } = layout()
  const auth = write(".opencorp/office/auth.json")
  for (const read of ["system", "workspace"] as const) {
    const p = policy({ read, denyRead: ["~/.opencorp"] })
    expect(await readable(p, [auth])).toEqual([])
    expect((await sh(p, `echo x > "$TMPDIR/a" && cat ${tmp}/a && cd "$TMPDIR" && /bin/pwd -P && f=$(mktemp) && rm "$f"`)).ok).toBe(true)
    // As node's realpath does with each folder on the way.
    expect((await sh(p, 'stat "$TMPDIR/.." "$TMPDIR/../../.."')).ok).toBe(true)
  }
})

sandboxed("the office's file tools get no open reads, and hold to deny_read", async () => {
  const { write, policy } = layout()
  const outside = write("notes/a")
  const secret = write("code/app/secret/k")
  write("code/app/b", "decoy")
  const p = policy({ denyRead: ["~/code/app/secret"] })
  expect(await readable(p, [outside])).toEqual([outside])
  const files = p.withoutHosts().withoutFolders().withWorkspaceReads()
  const ok = async (request: Record<string, unknown>) => (await helperTool(files, request)).ok
  expect(await ok({ op: "read_file", path: outside })).toBe(false)
  expect(await ok({ op: "read_file", path: secret })).toBe(false)
  expect(await ok({ op: "write_file", path: secret, content: "x" })).toBe(false)
  expect(await ok({ op: "read_file", path: "b" })).toBe(true)
  // A hidden folder in the project is passed over, not a failure.
  expect(await helperTool(files, { op: "search", pattern: "decoy", path: "." })).toMatchObject({ ok: true, output: "b:1:decoy" })
  expect(await ok({ op: "list", path: "." })).toBe(true)
})

test("a workspace that is or lies in a deny_read path is refused, one beside it isn't", () => {
  const { home, ws, policy } = layout()
  expect(() => policy({ denyRead: ["~/code/app"] })).toThrow(UnsafeWorkspace)
  expect(() => policy({ read: "workspace", denyRead: ["~/code"] })).toThrow(UnsafeWorkspace)
  fs.symlinkSync(ws, path.join(home, "link"))
  expect(() => policy({ denyRead: ["~/link"] })).toThrow(UnsafeWorkspace)
  expect(policy({ denyRead: ["~/code/app2", "~/code/app/secret"] }).workspace).toBe(ws)
})

test("with open reads HOME is the owner's, PATH starts with theirs, and caches go to the temp folder", () => {
  const { home, ws, tmp, policy } = layout()
  for (const rel of ["tools/bin", "shared/bin", "out/bin", "cargo/bin"]) {
    fs.mkdirSync(path.join(home, rel), { recursive: true })
    // Group-writable, as Homebrew's is.
    fs.chmodSync(path.join(home, rel), rel === "tools/bin" ? 0o775 : 0o755)
  }
  fs.symlinkSync(path.join(home, "tools/bin"), path.join(ws, "link"))
  const [tools, shared, out, cargo] = ["tools/bin", "shared/bin", "out/bin", "cargo/bin"].map((rel) => path.join(home, rel))
  const env = scrubbedEnv(policy({
    path: [tools!, "rel/bin", `${ws}/bin`, `${ws}/link`, `${tmp}/bin`, shared!, out!, "/usr/bin", tools!],
    listed: { out: "write", cargo: "read" },
    othersWritable: [path.join(home, "shared")],
  }))
  const system = SAFE_PATH.split(":").filter((entry) => entry !== "/usr/bin")
  expect(env.PATH!.split(":")).toEqual([tools!, "/usr/bin", ...system, cargo!])
  expect(env).toMatchObject({ HOME: home, TMPDIR: tmp, COREPACK_HOME: `${home}/.cache/node/corepack` })
  for (const name of [
    "XDG_CACHE_HOME", "npm_config_cache", "YARN_CACHE_FOLDER", "PIP_CACHE_DIR", "UV_CACHE_DIR", "GOCACHE",
    "pnpm_config_store_dir", "npm_config_store_dir",
  ]) {
    expect(env[name]!.startsWith(`${tmp}/cache`), name).toBe(true)
  }
  expect(scrubbedEnv(policy({ read: "workspace", path: [tools!] }))).toEqual({
    PATH: SAFE_PATH, HOME: tmp, TMPDIR: tmp, LANG: "en_US.UTF-8", TERM: "dumb", GIT_CONFIG_NOSYSTEM: "1",
  })
})

onMac("neither setting leaves a trace in the profile when unset", () => {
  const { policy } = layout()
  const text = (p: SandboxPolicy) => command(p, ["true"], undefined, "darwin", null)[2]!
  expect(text(policy({ read: "workspace" }))).not.toMatch(/Open reads|deny_read|\(allow file-read\*\)/)
  expect(text(policy({ denyRead: ["~/x"] }))).toMatch(/Open reads[^]*deny_read/)
})

onLinux("a hidden file stays hidden from a running command when the host replaces it, or makes a new one", async () => {
  const { home, ws, write, policy } = layout()
  const [netrc, note] = [write(".netrc"), write("notes/a", "one")]
  const late = path.join(home, ".git-credentials")
  const script = `echo up > ${ws}/up; while [ ! -e ${ws}/go ]; do sleep 0.02; done; cat ${netrc} ${late}; cat ${note}`
  const running = sh(policy(), script)
  await waitFor(() => fs.existsSync(path.join(ws, "up")), { what: "the command" })
  for (const p of [netrc, late, note]) {
    fs.writeFileSync(`${p}.new`, p === note ? "two" : "fresh-secret")
    fs.renameSync(`${p}.new`, p)
  }
  write("code/app/go")
  const { out } = await running
  expect(out).not.toContain("fresh-secret")
  // An ordinary file in a folder of the home follows the host's.
  expect(out).toContain("two")
})

onLinux("with open reads no command makes a Unix socket, so none reaches the owner's, and pipes and pairs still work", async () => {
  const { home, policy } = layout()
  const socket = path.join(home, "agent.sock")
  const server = net.createServer((c) => c.end("owner")).listen(socket)
  await new Promise((resolve) => server.once("listening", resolve))
  try {
    const python = (code: string) => `python3 -c '${code}'`
    const connect = python(`import socket; s=socket.socket(1); s.connect("${socket}"); print(s.recv(9))`)
    const p = policy()
    expect((await sh(p, connect)).out).toContain("Operation not permitted")
    expect((await sh(p, python("import socket; socket.socketpair(1, 2)"))).out).toContain("Operation not permitted")
    expect((await sh(p, python("import socket; socket.socketpair(); socket.socket(2, 1)"))).ok).toBe(true)
    // Without open reads the socket isn't there, and a program may use its own.
    const own = policy({ read: "workspace" })
    expect((await sh(own, connect)).out).toContain("No such file")
  } finally {
    server.close()
  }
})

onLinux("a listed home keeps its access, and what deny_read hides in it stays shut", async () => {
  const { home, write, policy } = layout()
  const secret = write("a/b/secret/k")
  const p = policy({ listed: { "": "write" }, denyRead: ["~/a/b/secret"] })
  expect((await sh(p, `echo x > ${home}/new && mkdir ${home}/a/c`)).ok).toBe(true)
  expect(await readable(p, [secret])).toEqual([])
  for (const script of [`mv ${home}/a ${home}/z`, `mv ${home}/a/b ${home}/z`, `echo x > ${path.dirname(secret)}/new`]) {
    expect((await sh(p, script)).ok, script).toBe(false)
  }
})

test("neither setting changes bubblewrap's mounts when unset, and a deny_read path outside what is mounted adds none", () => {
  const { policy } = layout()
  const plain = bubblewrap(policy({ read: "workspace" }), ["true"])
  expect(plain).not.toContain("--tmpfs")
  expect(bubblewrap(policy({ read: "workspace", denyRead: ["~/x"] }), ["true"]).toSorted()).toEqual(plain.toSorted())
})
