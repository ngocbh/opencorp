/** The paths no employee's commands may read, resolved on a home of the test's own. */
import fs from "node:fs"
import os from "node:os"
import net from "node:net"
import path from "node:path"
import { expect, onTestFinished, test } from "bun:test"
import { boundSockets, hiddenPaths } from "../../../src/runtime/sandbox/hidden.ts"
import { UnsafeProfile } from "../../../src/runtime/sandbox/policy.ts"

/** A temp home, resolved, with an office home in it. */
function makeHome() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-hidden-")))
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, "home")
  fs.mkdirSync(home)
  return { root, home, officeHome: path.join(home, ".opencorp") }
}

test("a missing credential path is hidden too, so one made later is", () => {
  const { home, officeHome } = makeHome()
  const { builtin, denied } = hiddenPaths({ home, officeHome })
  expect(builtin).toContain(path.join(home, ".ssh"))
  expect(builtin).toContain(path.join(home, ".config/gcloud"))
  expect(builtin).not.toContain(path.join(home, ".config"))
  expect(denied).toEqual([])
})

test("a linked credential folder is hidden where it is and where it points", () => {
  const { root, home, officeHome } = makeHome()
  const target = path.join(root, "dotfiles/aws")
  fs.mkdirSync(target, { recursive: true })
  fs.symlinkSync(target, path.join(home, ".aws"))
  const { builtin } = hiddenPaths({ home, officeHome })
  expect(builtin).toContain(path.join(home, ".aws"))
  expect(builtin).toContain(target)
})

test("a home reached through a link is resolved", () => {
  const { root, home, officeHome } = makeHome()
  const link = path.join(root, "link")
  fs.symlinkSync(home, link)
  expect(hiddenPaths({ home: link, officeHome }).builtin).toContain(path.join(home, ".ssh"))
})

test("the office's home and the harnesses' config folders are hidden wherever they are, each once", () => {
  const { root, home, officeHome } = makeHome()
  const codex = path.join(root, "codex-home")
  const { builtin } = hiddenPaths({ home, officeHome, harnessHomes: [codex, path.join(home, ".claude")] })
  expect(builtin).toContain(codex)
  expect(builtin).toContain(officeHome)
  expect(new Set(builtin).size).toBe(builtin.length)
})

test("Library's caches are re-opened, but not through a link out of Library", () => {
  const { home, officeHome } = makeHome()
  const caches = path.join(home, "Library/Caches")
  expect(hiddenPaths({ home, officeHome }).reopened).toContain(caches)
  fs.mkdirSync(path.join(home, "Library"))
  fs.mkdirSync(path.join(home, ".ssh"))
  fs.symlinkSync(path.join(home, ".ssh"), caches)
  const { reopened } = hiddenPaths({ home, officeHome })
  expect(reopened).not.toContain(caches)
  expect(reopened).not.toContain(path.join(home, ".ssh"))
})

test("deny_read paths are kept apart from the built-in list, from the home or absolute, links followed", () => {
  const { root, home, officeHome } = makeHome()
  const notes = path.join(root, "notes")
  fs.mkdirSync(notes)
  fs.symlinkSync(notes, path.join(home, "notes"))
  const { builtin, denied } = hiddenPaths({ home, officeHome, denyRead: ["~/notes", "/data/secret", "~/notes/"] })
  expect(denied).toEqual([path.join(home, "notes"), notes, "/data/secret"])
  expect(builtin).not.toContain(notes)
})

test.each(["notes", "~", "~ann/x", "/a\0b", "~/env*", "/", "~/", "~/x/.."])(
  "a deny_read path that can't be held is refused, not skipped: %j",
  (entry) => {
    const { home, officeHome } = makeHome()
    expect(() => hiddenPaths({ home, officeHome, denyRead: [entry] })).toThrow(UnsafeProfile)
  },
)

test("the sockets bound outside the socket roots are found from the kernel's table, and nothing else in it", async () => {
  // Outside /tmp, whose sockets are hidden with it.
  const dir = fs.mkdtempSync(path.join(import.meta.dir, ".sock-"))
  const socket = path.join(dir, "a b.sock")
  const server = net.createServer().listen(path.relative(process.cwd(), socket))
  await new Promise((resolve) => server.once("listening", resolve))
  try {
    const line = (p: string) => `ffff0000: 00000002 00000000 00010000 0001 01 12345 ${p}`
    const file = path.join(dir, "plain")
    fs.writeFileSync(file, "")
    const table = ["Num       RefCount Protocol Flags    Type St Inode Path", line(socket), line(socket), line(file),
      line(path.join(dir, "gone")), line("@abstract"), "ffff0000: 00000002 00000000 00010000 0001 01 12345", ""]
    expect(boundSockets(table.join("\n"))).toEqual([fs.realpathSync(dir) + "/a b.sock"])
  } finally {
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

