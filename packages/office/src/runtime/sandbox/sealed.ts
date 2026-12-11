/**
 * Sealed programs: on Linux, execute-only copies of the programs a terminal call runs that hold its secrets (the
 * shell, the `od` sh makes its nonces with, ssh), which bubblewrap binds read-only into the sandbox.
 *
 * Linux makes a process that runs a file it can't read non-dumpable (fs/exec.c's `would_dump`), and only a process with
 * `CAP_SYS_PTRACE` over its user namespace may then trace it, which nothing in the sandbox has. So no other process
 * in the sandbox, its own children included, can read or write a sealed program's memory, through `/proc/<pid>/mem`,
 * `ptrace` or `process_vm_readv`, or open its other `/proc/<pid>/` files that need that (`maps`, `environ`, `fd`,
 * `exe`), even where Yama's `ptrace_scope` is 0; its forks keep the flag until they `exec` another program. It holds
 * while `fs.suid_dumpable` isn't 1 (0, the default, and 2 both work). A process of the user's outside the sandbox
 * owns bubblewrap's user namespace, so it still can: the office reads where a sealed program's `/proc/<pid>/exe`
 * leads.
 *
 * The office makes each copy outside the sandbox, in a private folder no sandbox can write, and bubblewrap binds it
 * read-only over a file of the sandbox's read-only root: in there it can't be read, changed, removed or renamed. Only
 * a binary runs unreadable: an interpreter can't read a script it was given.
 */
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { privateDir } from "./harness_temp.ts"

/** Where a sealed terminal call finds its programs: each at `<SEALED_DIR>/<its name>`. Not under `/run/opencorp`,
 *  where the SSH-only sandbox keeps the real ssh. */
export const SEALED_DIR = "/run/sealed"

/** An execute-only copy of `program` (an absolute path; a link is followed), the user's own, 0111, made fresh in `dir`
 *  under the program's name, which `dir`, made private (0700) when missing, holds; returns its path. Throws when
 *  `program` isn't an absolute path to a binary (`isBinary`), or `dir` isn't the user's private folder. */
export function sealedCopy(dir: string, program: string): string {
  if (!path.isAbsolute(program)) throw new Error(`a sealed program must be an absolute path, not ${JSON.stringify(program)}`)
  const real = fs.realpathSync(program)
  if (!isBinary(real)) throw new Error(`${program} can't be sealed: only a binary runs where it can't be read`)
  privateDir(dir)
  const name = path.basename(program)
  const copy = path.join(dir, name)
  const temp = path.join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}`)
  try {
    fs.copyFileSync(real, temp, fs.constants.COPYFILE_EXCL)
    // The user's group, which bubblewrap maps: one it can't would leave the office unable to read where it runs.
    fs.chownSync(temp, process.getuid!(), process.getgid!())
    fs.chmodSync(temp, 0o111)
    // Whole or not at all: a call binding the old copy as this one lands gets either.
    fs.renameSync(temp, copy)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
  return copy
}

/** Whether `file` is an ELF binary, which runs where it can't be read; false when it can't be read. */
export function isBinary(file: string): boolean {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, "r")
    const head = Buffer.alloc(4)
    return fs.readSync(fd, head, 0, 4, 0) === 4 && head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
  } catch {
    return false
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}
