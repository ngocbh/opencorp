/** Open reads (`filesystem.read: system`) and `deny_read` in the harnesses' own sandboxes: what each is told. */
import fs from "node:fs"
import path from "node:path"
import { expect, test } from "bun:test"
import { claudeStart, codexThread, type EmployeePermission, harnessPath } from "../../../src/runtime/sandbox/harness_profile.ts"
import { UnsafeProfile, UnsafeWorkspace } from "../../../src/runtime/sandbox/policy.ts"
import { tempDir } from "../../helpers.ts"

/** A temp home with a project `code/app`, a tool folder `tools/bin` and an office, beside a private temp folder, the
 *  fence and a Codex install. `codex` and `claude` give what each harness is told of a permission over it. */
function layout() {
  const root = fs.realpathSync(tempDir())
  const home = path.join(root, "home")
  const ws = path.join(home, "code/app")
  const tmp = path.join(root, "harness/claude/s1")
  const fence = path.join(root, "fence")
  const install = path.join(root, "codex-install")
  const bin = path.join(home, "tools/bin")
  for (const dir of [ws, bin, path.join(install, "bin"), path.join(home, ".opencorp"), path.join(home, "Library/Caches")]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  for (const dir of [install, path.join(install, "bin")]) fs.chmodSync(dir, 0o755)
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 })
  fs.writeFileSync(fence, "")
  const permission = (fields: Partial<EmployeePermission> = {}): EmployeePermission => ({
    workspace: ws, gitRoot: null, writable: true, network: false, tmpdir: tmp, fence, folders: [], home,
    officeHome: path.join(home, ".opencorp"), ...fields,
  })
  const codex = (p: EmployeePermission) => {
    const { config } = codexThread(p, "opencorp-s1", { install })
    const profiles = config.permissions as Record<string, { filesystem: Record<string, string> }>
    const shell = config.shell_environment_policy as { set: Record<string, string> } | undefined
    return { files: profiles["opencorp-s1"]!.filesystem, shell }
  }
  const claude = (p: EmployeePermission) => {
    const { settings, commandEnv, env } = claudeStart(p)
    const { filesystem } = settings.sandbox as {
      filesystem: Record<"denyRead" | "allowRead" | "allowWrite" | "denyWrite", string[]>
    }
    const permissions = settings.permissions as { deny: string[]; blockReadsOutsideWorkingDirectories: boolean }
    return { ...filesystem, deny: permissions.deny, block: permissions.blockReadsOutsideWorkingDirectories, commandEnv, env }
  }
  const at = (rel: string) => path.join(home, rel)
  return { root, home, ws, tmp, bin, install, permission, codex, claude, at }
}

const OPEN = { openReads: { path: [] } }

test("with open reads Codex reads the disk but the devices, the socket roots and the hidden paths, whose re-opened folders it reads", () => {
  const { ws, tmp, permission, codex, at } = layout()
  const { files } = codex(permission(OPEN))
  expect(files[":root"]).toBe("read")
  expect(files["/dev"]).toBe("deny")
  expect(files[fs.realpathSync("/tmp")]).toBe("deny")
  for (const rel of [".ssh", ".aws", ".zsh_history", ".opencorp", ".codex", ".claude.json", "Library"]) {
    expect(files[at(rel)], rel).toBe("deny")
  }
  expect(files[at("Library/Caches")]).toBe("read")
  // Hidden by folder, so gh's and git's own settings stay readable.
  expect(files[at(".config")]).toBeUndefined()
  expect(files[at(".config/gcloud")]).toBe("deny")
  expect([files[ws], files[tmp]]).toEqual(["write", "write"])
})

test("with open reads Claude Code's commands read the home but the hidden paths, which its file tools are denied too", () => {
  const { home, permission, claude, at } = layout()
  const { denyRead, allowRead, deny, block } = claude(permission(OPEN))
  expect(block).toBe(false)
  expect(denyRead).not.toContain(home)
  expect(denyRead).toEqual(expect.arrayContaining([at(".ssh"), at("Library"), at(".opencorp"), at(".config/gcloud")]))
  expect(denyRead).not.toContain(at(".config"))
  expect(allowRead).toContain(at("Library/Caches"))
  for (const rel of [".ssh", "Library", ".opencorp"]) {
    expect(deny).toEqual(expect.arrayContaining([`Read(/${at(rel)})`, `Read(/${at(rel)}/**)`]))
  }
})

test("with open reads only the commands get the owner's PATH and caches of their own: the harness and the owner's MCP servers run outside the sandbox", () => {
  const { ws, tmp, bin, install, permission, codex, claude } = layout()
  const others = path.join(path.dirname(ws), "other")
  fs.mkdirSync(others)
  const p = permission({ openReads: { path: [bin, path.join(ws, "bin"), others, "relative"] }, othersWritable: [others] })
  const { shell } = codex(p)
  const { commandEnv, env } = claude(p)
  expect(shell?.set).toEqual(commandEnv!)
  expect(commandEnv!.PATH).toBe([bin, harnessPath(p)].join(":"))
  expect(commandEnv!.TMPDIR).toBe(tmp)
  expect(commandEnv!.npm_config_cache).toBe(path.join(tmp, "cache/npm"))
  expect(harnessPath(p).split(":")).not.toContain(bin)
  expect(env.PATH).toBe(harnessPath(p))
  expect(Object.keys(env).filter((key) => /cache/i.test(key))).toEqual([])
  // Codex's own rg comes last, where its install has one.
  fs.mkdirSync(path.join(install, "codex-path"))
  expect(codex(p).shell!.set.PATH).toBe(`${commandEnv!.PATH}:${path.join(install, "codex-path")}`)
  const plain = permission()
  expect([codex(plain).shell, claude(plain).commandEnv]).toEqual([undefined, null])
})

test("deny_read closes its paths in both harnesses, with either read, to reads and writes, whatever is listed", () => {
  const { ws, permission, codex, claude, at } = layout()
  fs.mkdirSync(at("data/private/inner"), { recursive: true })
  const denyRead = ["~/data/private", path.join(ws, "secret")]
  const folders = [
    { path: at("data"), access: "write" as const },
    { path: at("data/private/inner"), access: "read" as const },
  ]
  for (const open of [{}, OPEN]) {
    const p = permission({ ...open, denyRead, folders: folders.slice(0, 1) })
    const { files } = codex(p)
    const { deny, denyWrite, denyRead: hidden } = claude(p)
    expect(files[at("data")]).toBe("write")
    for (const closed of [at("data/private"), path.join(ws, "secret")]) {
      expect(files[closed]).toBe("deny")
      expect(hidden).toContain(closed)
      expect(denyWrite).toContain(closed)
      expect(deny).toEqual(expect.arrayContaining([`Read(/${closed}/**)`, `Edit(/${closed}/**)`]))
    }
    // A folder listed inside one opens nothing.
    const inner = permission({ ...open, denyRead, folders: folders.slice(1) })
    expect(codex(inner).files[at("data/private/inner")]).toBeUndefined()
    expect(claude(inner).allowRead).not.toContain(at("data/private/inner"))
    expect(claudeStart(inner).addDirs).not.toContain(at("data/private/inner"))
  }
  // Nor does what is re-opened in the built-in list, or kept read-only in a writable folder.
  const library = permission({ ...OPEN, denyRead: ["~/Library"] })
  expect(codex(library).files[at("Library/Caches")]).toBeUndefined()
  expect(claude(library).allowRead).not.toContain(at("Library/Caches"))
  const apart = permission({
    denyRead: ["~/data/private"], folders: folders.slice(0, 1), harnessHomes: [at("data/private/inner")],
  })
  expect(codex(apart).files[at("data/private/inner")]).not.toBe("read")
})

test("a session folder deny_read hides, and a path no sandbox can hold, are refused", () => {
  const { permission, codex, claude } = layout()
  for (const start of [codex, claude]) {
    expect(() => start(permission({ denyRead: ["~/code"] }))).toThrow(UnsafeWorkspace)
    expect(() => start(permission({ denyRead: ["~/*.pem"] }))).toThrow(UnsafeProfile)
    expect(() => start(permission({ denyRead: ["~/"] }))).toThrow(UnsafeProfile)
  }
})
