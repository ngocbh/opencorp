/** Sealed programs: the execute-only copies the office makes for a sealed terminal call. */
import fs from "node:fs"
import path from "node:path"
import { expect, test } from "bun:test"
import { isBinary, sealedCopy } from "../../../src/runtime/sandbox/sealed.ts"
import { tempDir } from "../../helpers.ts"

/** A binary every Linux and macOS machine has. */
const BINARY = fs.realpathSync("/bin/sh")

test("a sealed copy is the program's bytes, the user's own, executable and unreadable by anyone, in a private folder", () => {
  const dir = path.join(tempDir(), "sealed")
  const copy = sealedCopy(dir, "/bin/sh")
  expect(copy).toBe(path.join(dir, "sh"))
  const stat = fs.statSync(copy)
  expect(stat.mode & 0o7777).toBe(0o111)
  expect([stat.uid, stat.gid]).toEqual([process.getuid!(), process.getgid!()])
  expect(stat.size).toBe(fs.statSync(BINARY).size)
  // Made private when missing, and nothing else is left there.
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  expect(fs.readdirSync(dir)).toEqual(["sh"])
  fs.chmodSync(copy, 0o400)
  expect(fs.readFileSync(copy).equals(fs.readFileSync(BINARY))).toBe(true)
})

test("each call makes the copy afresh, by a rename, so a call binding the last one keeps it whole", () => {
  const dir = path.join(tempDir(), "sealed")
  const first = sealedCopy(dir, "/bin/sh")
  const inode = fs.statSync(first).ino
  // A copy changed meanwhile (here made readable and cut) is replaced, not trusted.
  fs.chmodSync(first, 0o600)
  fs.truncateSync(first, 1)
  const second = sealedCopy(dir, "/bin/sh")
  expect(second).toBe(first)
  expect(fs.statSync(second).ino).not.toBe(inode)
  expect(fs.statSync(second).mode & 0o7777).toBe(0o111)
  expect(fs.statSync(second).size).toBe(fs.statSync(BINARY).size)
})

test("only an absolute path to a binary is sealed, into the user's private folder", () => {
  const root = tempDir()
  const dir = path.join(root, "sealed")
  expect(() => sealedCopy(dir, "sh")).toThrow("absolute path")
  // An interpreter can't read a script it can't read, so one can't run sealed.
  const script = path.join(root, "script")
  fs.writeFileSync(script, "#!/bin/sh\necho hi\n", { mode: 0o755 })
  expect(isBinary(script)).toBe(false)
  expect(() => sealedCopy(dir, script)).toThrow("only a binary")
  expect(isBinary(BINARY)).toBe(true)
  expect(isBinary(path.join(root, "missing"))).toBe(false)
  // A folder others may enter, or a link, is refused.
  const open = path.join(root, "open")
  fs.mkdirSync(open, { mode: 0o755 })
  fs.chmodSync(open, 0o755)
  expect(() => sealedCopy(open, "/bin/sh")).toThrow("private")
  const link = path.join(root, "link")
  fs.symlinkSync(dir, link)
  expect(() => sealedCopy(link, "/bin/sh")).toThrow("link")
})
