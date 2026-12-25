/** An employee's listed folders in the terminal's sandbox: what each opens, and what stays closed or read-only in
 *  them, through the real sandbox where one runs here. */
import fs from "node:fs"
import path from "node:path"
import { expect, setDefaultTimeout, test } from "bun:test"
import { command as bwrapCommand } from "../../../src/runtime/sandbox/bwrap.ts"
import type { Listed } from "../../../src/runtime/sandbox/listed.ts"
import { SandboxPolicy, UnsafeProfile, UnsafeWorkspace } from "../../../src/runtime/sandbox/policy.ts"
import { run, SAFE_PATH, scrubbedEnv } from "../../../src/runtime/sandbox/run.ts"
import { profile } from "../../../src/runtime/sandbox/seatbelt.ts"
import { shellFolders, type ShellListing } from "../../../src/runtime/sandbox/shell_folders.ts"
import { tempDir } from "../../helpers.ts"
import { goldenPolicy, helperTool, sandboxAvailable } from "./helpers.ts"

setDefaultTimeout(30_000)
const sandboxed = test.skipIf(!sandboxAvailable())
const ON_MAC = process.platform === "darwin"

/** A temp home, resolved, holding a project `code/app` (the workspace) and an office home whose session temp folder is
 *  the shell's; `write` puts a file in the home, `build` makes the folders and `policy` a sandbox with them. */
function layout() {
  const root = fs.realpathSync(tempDir())
  const home = path.join(root, "home")
  const officeHome = path.join(home, ".opencorp")
  const ws = path.join(home, "code/app")
  const tmp = path.join(officeHome, "office/sessions/s1/tmp")
  for (const dir of [ws, tmp]) fs.mkdirSync(dir, { recursive: true })
  const write = (rel: string, text = "decoy") => {
    const p = path.join(home, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text)
    return p
  }
  write(".opencorp/office/auth.json")
  const build = (listed: Record<string, Listed["access"]>, more: Partial<ShellListing> = {}) => {
    const folders = Object.entries(listed).map(([rel, access]) => ({ path: path.resolve(home, rel), access }))
    return shellFolders({ workspace: ws, writable: true, tmpdir: tmp, home, officeHome, folders, ...more })
  }
  const policy = (listed: Record<string, Listed["access"]>, more: Partial<ShellListing> = {}) =>
    new SandboxPolicy({
      workspace: ws, writable: more.writable ?? true, network: false, tmpdir: tmp,
      office: { home, ...more.office }, folders: build(listed, more),
    })
  return { root, home, officeHome, ws, tmp, write, build, policy }
}

/** Whether `script` exits 0 under `policy`, and what it printed. */
async function sh(policy: SandboxPolicy, script: string): Promise<{ ok: boolean; out: string }> {
  const result = await run(policy, ["/bin/sh", "-c", `${script}\necho "[exit $?]"`], { timeout: 20 })
  const out = result.stdout.toString() + result.stderr.toString()
  const exit = out.match(/\[exit (\d+)\]/)
  if (!exit) throw new Error(`the call did not run: ${out}`)
  return { ok: exit[1] === "0", out }
}

sandboxed("a listed folder has the access its list gives, and the home beside it stays closed", async () => {
  const { home, write, policy } = layout()
  write("data/a")
  write("build/a")
  write(".ssh/id")
  const p = policy({ data: "read", build: "write" })
  expect(await sh(p, `cat ${home}/data/a ${home}/build/a`)).toMatchObject({ ok: true })
  expect((await sh(p, `echo x > ${home}/data/b`)).ok).toBe(false)
  expect((await sh(p, `echo x > ${home}/build/b && rm ${home}/build/a`)).ok).toBe(true)
  expect(fs.existsSync(path.join(home, "build/b"))).toBe(true)
  expect((await sh(p, `cat ${home}/.ssh/id`)).out).not.toContain("decoy")
  // On Linux the home is the sandbox's own, holding only the way to the listed folders.
  const seen = await sh(p, `ls -A ${home}`)
  expect(seen.ok ? seen.out : "").not.toContain(".ssh")
})

sandboxed("a listed credential folder opens, as in a harness", async () => {
  const { home, write, policy } = layout()
  write(".ssh/id")
  const p = policy({ ".ssh": "read" })
  expect((await sh(p, `cat ${home}/.ssh/id`)).out).toContain("decoy")
  expect(p.folders!.opened).toEqual([path.join(home, ".ssh")])
})

sandboxed("the office's home stays closed when the whole home is listed, and the call's own temp folder works", async () => {
  const { home, tmp, ws, policy } = layout()
  for (const access of ["read", "write"] as const) {
    const p = policy({ ".": access })
    expect((await sh(p, `cat ${home}/.opencorp/office/auth.json`)).out).not.toContain("decoy")
    expect((await sh(p, `echo x > ${home}/.opencorp/office/auth.json`)).ok).toBe(false)
    expect(await sh(p, `echo x > ${tmp}/a && cat ${tmp}/a && echo y > ${ws}/b`)).toMatchObject({ ok: true })
  }
  expect(fs.readFileSync(path.join(home, ".opencorp/office/auth.json"), "utf8")).toBe("decoy")
  // Listed itself, or a folder in it: closed too.
  const inside = policy({ ".opencorp": "read", ".opencorp/office": "read" })
  expect((await sh(inside, `cat ${home}/.opencorp/office/auth.json`)).out).not.toContain("decoy")
})

sandboxed("the office's home can't be read by moving a folder on the way to it", async () => {
  const { home, tmp, write, policy } = layout()
  write("deep/office/auth.json")
  const p = policy({ ".": "write" }, { officeHome: path.join(home, "deep/office"), tmpdir: tmp })
  expect((await sh(p, `mv ${home}/deep ${home}/moved; cat ${home}/moved/office/auth.json`)).out).not.toContain("decoy")
  expect((await sh(p, `echo x > ${home}/deep/note && mkdir ${home}/a && mv ${home}/a ${home}/b`)).ok).toBe(true)
})

sandboxed("a writable home doesn't let a command change what runs or loads outside the sandbox", async () => {
  const { home, write, policy } = layout()
  const kept = [".codex/config.toml", ".claude/settings.json", ".claude.json", "tools/bin/git", "opt/codex/codex", "code/.git/config"]
  for (const rel of kept) write(rel)
  const office = { path: [path.join(home, "tools/bin")], tools: [path.join(home, "opt/codex/codex")] }
  const p = policy({ ".": "write" }, { office })
  for (const rel of kept) {
    expect((await sh(p, `echo planted > ${home}/${rel}`)).ok, rel).toBe(false)
    expect(fs.readFileSync(path.join(home, rel), "utf8"), rel).toBe("decoy")
  }
  // Nor by moving a folder on the way to it.
  for (const dir of ["tools", "opt", "opt/codex", "code", ".codex", "code/.git"]) {
    expect((await sh(p, `mv ${home}/${dir} ${home}/moved`)).ok, dir).toBe(false)
  }
  // Beside them it writes.
  expect((await sh(p, `echo x > ${home}/tools/note && mkdir ${home}/code/other && echo x > ${home}/opt/codex/b`)).ok).toBe(true)
})

sandboxed("a writable folder's own repository keeps its hooks and config, and can take a commit's files", async () => {
  const { home, write, policy } = layout()
  write("lib/.git/config")
  write("lib/.git/hooks/pre-commit")
  const p = policy({ lib: "write" })
  expect((await sh(p, `echo x > ${home}/lib/.git/config`)).ok).toBe(false)
  expect((await sh(p, `echo x > ${home}/lib/.git/hooks/pre-commit`)).ok).toBe(false)
  expect((await sh(p, `mv ${home}/lib/.git ${home}/lib/git2`)).ok).toBe(false)
  expect((await sh(p, `echo x > ${home}/lib/.git/index`)).ok).toBe(true)
})

sandboxed("a read-only workspace stays so in a writable folder, and a writable one in a read-only folder", async () => {
  const { ws, home, policy } = layout()
  const closed = policy({ code: "write" }, { writable: false })
  expect((await sh(closed, `echo x > ${ws}/a`)).ok).toBe(false)
  expect((await sh(closed, `echo x > ${home}/code/a`)).ok).toBe(true)
  const open = policy({ code: "read" })
  expect((await sh(open, `echo x > ${ws}/a`)).ok).toBe(true)
  expect((await sh(open, `echo x > ${home}/code/b`)).ok).toBe(false)
})

sandboxed("the office's file tools stay on the workspace", async () => {
  const { home, write, policy } = layout()
  const file = write("data/a")
  const p = policy({ data: "read" })
  expect((await sh(p, `cat ${file}`)).ok).toBe(true)
  const reply = await helperTool(p.withoutFolders(), { op: "read_file", path: file })
  expect(reply.ok, home).toBe(false)
})

test("a folder is opened where its link points", () => {
  const { root, home, build } = layout()
  fs.mkdirSync(path.join(root, "disk"))
  fs.symlinkSync(path.join(root, "disk"), path.join(home, "data"))
  expect(build({ data: "write" })!.listed).toEqual([{ path: path.join(root, "disk"), access: "write" }])
})

test("the session's folder, listed, is left to its own setting", () => {
  const { build } = layout()
  expect(build({ "code/app": "write" }, { writable: false })).toBeNull()
  expect(build({})).toBeNull()
})

test("a listing the harnesses refuse is refused", () => {
  const { root, home, ws, build } = layout()
  fs.mkdirSync(path.join(home, "a/b"), { recursive: true })
  expect(() => build({ a: "write", "a/b": "read" })).toThrow(UnsafeProfile)
  expect(() => build({}, { folders: [{ path: "rel", access: "read" }] })).toThrow(UnsafeProfile)
  expect(() => build({}, { folders: [{ path: "/a\0b", access: "read" }] })).toThrow(UnsafeProfile)
  const twice = [{ path: `${home}/a`, access: "read" as const }, { path: `${home}/a/`, access: "write" as const }]
  expect(() => build({}, { folders: twice })).toThrow("listed twice")
  const tempRoot = path.join(root, "private")
  fs.mkdirSync(tempRoot)
  expect(() => build({ [tempRoot]: "read" }, { tempRoot })).toThrow(UnsafeProfile)
  // The employee could point the link at any folder before the next start.
  fs.symlinkSync(ws, path.join(home, "a/link"))
  expect(() => build({ a: "write" }, { workspace: path.join(home, "a/link") })).toThrow(UnsafeWorkspace)
})

test("a read-only folder's bin goes on PATH after the system's, unless someone may write it", () => {
  const { home, tmp, build, policy } = layout()
  for (const rel of ["cargo/bin", "ml/bin", "shared/bin", "open/bin", "nobin"]) {
    fs.mkdirSync(path.join(home, rel), { recursive: true })
    fs.chmodSync(path.join(home, rel), 0o755)
    fs.chmodSync(path.dirname(path.join(home, rel)), 0o755)
  }
  fs.chmodSync(path.join(home, "open/bin"), 0o777)
  const listed = { cargo: "read", ml: "write", shared: "read", open: "read", nobin: "read" } as const
  const more = { othersWritable: [path.join(home, "shared")] }
  expect(build(listed, more)!.bins).toEqual([path.join(home, "cargo/bin")])
  const env = scrubbedEnv(policy(listed, more))
  expect(env.PATH).toBe(`${SAFE_PATH}:${home}/cargo/bin`)
  expect(env.HOME).toBe(tmp)
})

test("only hidden paths a folder opens are marked for the command reader", () => {
  const { home, build } = layout()
  expect(build({ data: "read" })!.opened).toEqual([])
  expect(build({ "Library/Caches": "read" })!.opened).toEqual([])
  expect(build({ "Library/Mail": "read" })!.opened).toEqual([path.join(home, "Library")])
  expect(build({ ".config": "read" })!.opened).toContain(path.join(home, ".config/gcloud"))
})

test.skipIf(!ON_MAC)("with no listed folder the profile has no rule of theirs", () => {
  const { policy } = layout()
  expect(profile(policy({}))).not.toContain("listed folders")
})

test("bubblewrap mounts outer folders first, then what is held, the office's home, the temp folder and the workspace", () => {
  const { home, ws, tmp, officeHome, write, build } = layout()
  write(".codex/config.toml")
  write("tools/bin/git")
  const folders = build({ ".": "write" }, { office: { path: [path.join(home, "tools/bin")] } })!
  const policy = goldenPolicy({ workspace: ws, writable: false, network: false, tmpdir: tmp, folders })
  const argv = bwrapCommand(policy, ["x"])
  const at = (...items: string[]) => {
    const i = argv.findIndex((_, k) => items.every((item, n) => argv[k + n] === item))
    expect(i, items.join(" ")).toBeGreaterThan(-1)
    return i
  }
  const order = [
    at("--bind", home, home),
    at("--bind", path.join(home, "tools"), path.join(home, "tools")),
    at("--ro-bind", path.join(home, "tools/bin"), path.join(home, "tools/bin")),
    at("--tmpfs", officeHome),
    at("--bind", tmp, tmp),
    at("--ro-bind", ws, ws),
    at("--remount-ro", officeHome),
    at("--remount-ro", "/"),
  ]
  expect(order).toEqual([...order].sort((a, b) => a - b))
  at("--ro-bind", path.join(home, ".codex"), path.join(home, ".codex"))
})
