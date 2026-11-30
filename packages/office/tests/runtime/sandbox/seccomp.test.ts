/** The sandbox's seccomp filter: its program, run here by a small classic-BPF interpreter over each case's
 *  seccomp_data (the real kernel's answers are in terminal.test.ts and run.test.ts), and when a machine loads it. */
import { expect, test } from "bun:test"
import { filterFor, program, SECCOMP_ACTIONS, TIOCLINUX, TIOCSTI } from "../../../src/runtime/sandbox/seccomp.ts"

const ALLOW = 0x7fff0000
const EPERM = 0x00050001
const KILL = 0x80000000

const X86_64 = 0xc000003e
const AARCH64 = 0xc00000b7
const I386 = 0x40000003
const ARM = 0x40000028
const X32 = 0x40000000

/** What `filter` returns for a call `nr` in `arch` with request `args[1]` (a bigint, all 64 bits), as the kernel would
 *  run it: struct seccomp_data laid out little-endian, and only the instructions the filter may use. */
function verdict(filter: Buffer, arch: number, nr: number, request = 0n): number {
  const data = Buffer.alloc(64)
  data.writeInt32LE(nr | 0, 0)
  data.writeUInt32LE(arch >>> 0, 4)
  data.writeBigUInt64LE(BigInt.asUintN(64, request), 24)
  let a = 0
  for (let pc = 0; pc < filter.length / 8; pc++) {
    const code = filter.readUInt16LE(pc * 8)
    const jt = filter.readUInt8(pc * 8 + 2)
    const jf = filter.readUInt8(pc * 8 + 3)
    const k = filter.readUInt32LE(pc * 8 + 4)
    if (code === 0x20) a = data.readUInt32LE(k)
    else if (code === 0x15) pc += a === k ? jt : jf
    else if (code === 0x35) pc += a >= k ? jt : jf
    else if (code === 0x06) return k
    else throw new Error(`opcode ${code} at ${pc}`)
  }
  throw new Error("the filter ran off its end")
}

const TIOCSPGRP = 0x5410
const TIOCGWINSZ = 0x5413
const TCSETS = 0x5402

test("on x86-64 the filter refuses TIOCSTI and TIOCLINUX, whatever the request's high half holds, and nothing else", () => {
  const filter = program("x64")!
  expect(filter.length % 8).toBe(0)
  for (const request of [TIOCSTI, TIOCLINUX]) {
    expect(verdict(filter, X86_64, 16, BigInt(request))).toBe(EPERM)
    // The kernel takes the request as an unsigned int, so these are the same ioctl.
    expect(verdict(filter, X86_64, 16, (1n << 32n) | BigInt(request))).toBe(EPERM)
    expect(verdict(filter, X86_64, 16, (0xffffffffn << 32n) | BigInt(request))).toBe(EPERM)
  }
  // The shell's job control, the line settings and the window size stay.
  for (const request of [TIOCSPGRP, TIOCGWINSZ, TCSETS, TIOCSTI + 1, 0]) {
    expect(verdict(filter, X86_64, 16, BigInt(request))).toBe(ALLOW)
  }
  // Another call with TIOCSTI's number as its second argument (write, here) is no ioctl.
  expect(verdict(filter, X86_64, 1, BigInt(TIOCSTI))).toBe(ALLOW)
  // x32's ioctl, which a native call reached by its bare number on a kernel before 5.4 built with x32.
  expect(verdict(filter, X86_64, 514, BigInt(TIOCSTI))).toBe(EPERM)
  expect(verdict(filter, X86_64, 514, BigInt(TIOCGWINSZ))).toBe(ALLOW)
})

test("on x86-64 a call in its 32-bit or x32 ABI kills the process, but a call numbered -1 is let through", () => {
  const filter = program("x64")!
  // i386's ioctl is 54, its getpid 20: neither is checked by number.
  for (const nr of [54, 20]) expect(verdict(filter, I386, nr, BigInt(TIOCSTI))).toBe(KILL)
  for (const nr of [X32 | 16, X32 | 514, X32 | 39]) expect(verdict(filter, X86_64, nr, BigInt(TIOCSTI))).toBe(KILL)
  expect(verdict(filter, X86_64, -2)).toBe(KILL)
  // No call at all: the kernel answers ENOSYS.
  expect(verdict(filter, X86_64, -1)).toBe(ALLOW)
  expect(verdict(filter, AARCH64, 29, BigInt(TIOCSTI))).toBe(KILL)
})

test("on arm64 the filter refuses TIOCSTI and TIOCLINUX on its own ioctl, and kills a 32-bit call", () => {
  const filter = program("arm64")!
  expect(filter.length % 8).toBe(0)
  for (const request of [TIOCSTI, TIOCLINUX]) {
    expect(verdict(filter, AARCH64, 29, BigInt(request))).toBe(EPERM)
    expect(verdict(filter, AARCH64, 29, (1n << 32n) | BigInt(request))).toBe(EPERM)
  }
  expect(verdict(filter, AARCH64, 29, BigInt(TIOCSPGRP))).toBe(ALLOW)
  // x86-64's ioctl number is arm64's dup3; arm64 has no x32.
  expect(verdict(filter, AARCH64, 16, BigInt(TIOCSTI))).toBe(ALLOW)
  expect(verdict(filter, AARCH64, X32 | 29, BigInt(TIOCSTI))).toBe(ALLOW)
  expect(verdict(filter, ARM, 54, BigInt(TIOCSTI))).toBe(KILL)
  expect(verdict(filter, X86_64, 16, BigInt(TIOCSTI))).toBe(KILL)
})

test("a machine the filter has no program for, or a kernel without the actions it returns, loads none, saying why", () => {
  expect(program("ia32")).toBeNull()
  expect(filterFor("ia32", "kill_process kill_thread trap errno trace log allow")).toEqual({
    program: null,
    problem: "the sandbox has no seccomp filter for ia32",
  })
  expect(filterFor("x64", null)).toEqual({
    program: null,
    problem: `this kernel lists no seccomp filter actions (no ${SECCOMP_ACTIONS}; seccomp filters with them came in Linux 4.14)`,
  })
  expect(filterFor("x64", "kill_thread trap errno allow\n")).toEqual({
    program: null,
    problem: "this kernel's seccomp filters can't return kill_process",
  })
  expect(filterFor("arm64", "kill_process kill_thread trap errno trace log allow\n")).toEqual({
    program: program("arm64")!,
    problem: null,
  })
})
