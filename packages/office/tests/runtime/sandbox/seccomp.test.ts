/** The sandbox's seccomp filter: its program, run here by a small classic-BPF interpreter over each case's
 *  seccomp_data (the real kernel's answers are in terminal.test.ts and run.test.ts), and when a machine loads it. */
import { expect, test } from "bun:test"
import { filterFor, program, TIOCLINUX, TIOCSTI } from "../../../src/runtime/sandbox/seccomp.ts"

const ALLOW = 0x7fff0000
const EPERM = 0x00050001
const KILL = 0x80000000
const KILL_THREAD = 0x00000000

const X86_64 = 0xc000003e
const AARCH64 = 0xc00000b7
const I386 = 0x40000003
const ARM = 0x40000028
const X32 = 0x40000000

/** What `filter` returns for a call `nr` in `arch` with request `args[1]` (a bigint, all 64 bits), as the kernel would
 *  run it: struct seccomp_data laid out little-endian, and only the instructions the filter may use. */
function verdict(filter: Buffer, arch: number, nr: number, request = 0n, first = 0n): number {
  const data = Buffer.alloc(64)
  data.writeInt32LE(nr | 0, 0)
  data.writeUInt32LE(arch >>> 0, 4)
  data.writeBigUInt64LE(BigInt.asUintN(64, first), 16)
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
    else if (code === 0x54) a = (a & k) >>> 0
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

// The calls that reach another process's memory or descriptors: ptrace, process_vm_readv, process_vm_writev,
// perf_event_open (which samples a process's stack) and pidfd_getfd, by ABI.
const X86_64_MEMORY = [101, 310, 311, 298, 438]
const I386_MEMORY = [26, 347, 348, 336, 438]
const AARCH64_MEMORY = [117, 270, 271, 241, 438]
// x32's own numbers for them, which a native call reached on a kernel before 5.4 built with x32.
const X32_MEMORY = [521, 539, 540]

test("the filter refuses the calls that reach another process's memory, whatever their arguments, in every ABI", () => {
  const x64 = program("x64")!
  for (const nr of [...X86_64_MEMORY, ...X32_MEMORY]) {
    // PTRACE_ATTACH, PTRACE_SEIZE and PTRACE_TRACEME alike: every request is refused.
    for (const request of [16n, 0x4206n, 0n]) expect(verdict(x64, X86_64, nr, request)).toBe(EPERM)
  }
  for (const nr of I386_MEMORY) expect(verdict(x64, I386, nr)).toBe(EPERM)
  const arm64 = program("arm64")!
  for (const nr of AARCH64_MEMORY) expect(verdict(arm64, AARCH64, nr)).toBe(EPERM)
  // Under x32's bit they kill, as any x32 call does.
  for (const nr of X32_MEMORY) expect(verdict(x64, X86_64, X32 | nr)).toBe(KILL)
  // The same numbers in another ABI are other calls: x86-64's 26 is msync, 101 is i386's ioperm, arm64's 101 nanosleep.
  expect(verdict(x64, X86_64, 26)).toBe(ALLOW)
  expect(verdict(x64, I386, 101)).toBe(ALLOW)
  expect(verdict(arm64, AARCH64, 101)).toBe(ALLOW)
  // Their neighbours run: x86-64's getuid (102) and kcmp (312), i386's 346 (setns) and 349 (kcmp), arm64's 272, and
  // pidfd_open (434) and pidfd_send_signal (424) everywhere.
  for (const nr of [100, 102, 309, 312, 297, 299, 424, 434, 437, 439]) expect(verdict(x64, X86_64, nr)).toBe(ALLOW)
  for (const nr of [25, 27, 346, 349, 335, 337, 424, 434]) expect(verdict(x64, I386, nr)).toBe(ALLOW)
  for (const nr of [116, 118, 269, 272, 240, 242, 424, 434]) expect(verdict(arm64, AARCH64, nr)).toBe(ALLOW)
  // A kernel without SECCOMP_RET_KILL_PROCESS refuses them just the same.
  const old = filterFor("x64", { actions: null, seccomp: true }).program!
  for (const nr of X86_64_MEMORY) expect(verdict(old, X86_64, nr)).toBe(EPERM)
  for (const nr of I386_MEMORY) expect(verdict(old, I386, nr)).toBe(EPERM)
})

test("on x86-64 the 32-bit ABI's ioctl (54) is checked as the native one is, and its other calls run", () => {
  const filter = program("x64")!
  for (const request of [TIOCSTI, TIOCLINUX]) {
    expect(verdict(filter, I386, 54, BigInt(request))).toBe(EPERM)
    expect(verdict(filter, I386, 54, (1n << 32n) | BigInt(request))).toBe(EPERM)
  }
  for (const request of [TIOCSPGRP, TIOCGWINSZ, TCSETS]) expect(verdict(filter, I386, 54, BigInt(request))).toBe(ALLOW)
  // getpid, and 16: the native ioctl's number, the 32-bit ABI's lchown.
  expect(verdict(filter, I386, 20, BigInt(TIOCSTI))).toBe(ALLOW)
  expect(verdict(filter, I386, 16, BigInt(TIOCSTI))).toBe(ALLOW)
})

test("on x86-64 an x32 call, or another machine's, kills the process, but a call numbered -1 is let through", () => {
  const filter = program("x64")!
  for (const nr of [X32 | 16, X32 | 514, X32 | 39]) expect(verdict(filter, X86_64, nr, BigInt(TIOCSTI))).toBe(KILL)
  expect(verdict(filter, X86_64, -2)).toBe(KILL)
  // No call at all: the kernel answers ENOSYS.
  expect(verdict(filter, X86_64, -1)).toBe(ALLOW)
  expect(verdict(filter, AARCH64, 29, BigInt(TIOCSTI))).toBe(KILL)
  expect(verdict(filter, ARM, 54, BigInt(TIOCSTI))).toBe(KILL)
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

test("a machine the filter has no program for, or a kernel without seccomp or EPERM, loads none, saying why", () => {
  const all = "kill_process kill_thread trap errno trace log allow\n"
  expect(program("ia32")).toBeNull()
  expect(filterFor("ia32", { actions: all, seccomp: true })).toEqual({
    program: null,
    problem: "the sandbox has no seccomp filter for ia32",
  })
  expect(filterFor("x64", { actions: null, seccomp: false })).toEqual({
    program: null,
    problem: "this kernel has no seccomp (no Seccomp field in /proc/self/status)",
  })
  expect(filterFor("x64", { actions: "kill_process kill_thread trap allow\n", seccomp: true })).toEqual({
    program: null,
    problem: "this kernel's seccomp filters can't return errno",
  })
  expect(filterFor("arm64", { actions: all, seccomp: true })).toEqual({ program: program("arm64")!, problem: null })
})

test("a kernel without SECCOMP_RET_KILL_PROCESS still loads the filter: it kills the thread, or refuses the call", () => {
  // Before Linux 4.14 there is no list of actions, and no kill_process: SECCOMP_RET_KILL ends the thread.
  for (const actions of [null, "kill_thread trap errno trace allow\n"]) {
    const { program: filter, problem } = filterFor("x64", { actions, seccomp: true })
    expect(problem).toBeNull()
    expect(verdict(filter!, X86_64, X32 | 39)).toBe(KILL_THREAD)
    expect(verdict(filter!, X86_64, 16, BigInt(TIOCSTI))).toBe(EPERM)
    expect(verdict(filter!, I386, 54, BigInt(TIOCSTI))).toBe(EPERM)
    expect(filter).toEqual(program("x64", KILL_THREAD)!)
  }
  // With neither kill, the call in another ABI is refused.
  const { program: filter } = filterFor("arm64", { actions: "errno allow", seccomp: true })
  expect(verdict(filter!, ARM, 54, BigInt(TIOCSTI))).toBe(EPERM)
  expect(verdict(filter!, AARCH64, 29, BigInt(TIOCSTI))).toBe(EPERM)
})

test("without sockets the filter refuses Unix sockets, their datagram pairs and rings, in every ABI, and no other socket", () => {
  const [UNIX, INET, NETLINK] = [1n, 2n, 16n]
  const [STREAM, DGRAM, RAW, CLOEXEC] = [1n, 2n, 3n, 0o2000000n]
  const abis = [
    { filter: program("x64", KILL, { sockets: false })!, arch: X86_64, socket: 41, pair: 53 },
    { filter: program("x64", KILL, { sockets: false })!, arch: I386, socket: 359, pair: 360 },
    { filter: program("arm64", KILL, { sockets: false })!, arch: AARCH64, socket: 198, pair: 199 },
  ]
  for (const { filter, arch, socket, pair } of abis) {
    // The kernel takes the family and the type as ints, whatever the high half holds.
    for (const family of [UNIX, (1n << 32n) | UNIX]) expect(verdict(filter, arch, socket, STREAM, family)).toBe(EPERM)
    for (const family of [INET, NETLINK]) expect(verdict(filter, arch, socket, STREAM, family)).toBe(ALLOW)
    for (const type of [DGRAM, RAW, DGRAM | CLOEXEC]) expect(verdict(filter, arch, pair, type, UNIX)).toBe(EPERM)
    for (const type of [STREAM, 5n, STREAM | CLOEXEC]) expect(verdict(filter, arch, pair, type, UNIX)).toBe(ALLOW)
    expect(verdict(filter, arch, 425)).toBe(EPERM)
    // What the filter always refuses, and what it doesn't.
    expect(verdict(filter, arch, 438)).toBe(EPERM)
    expect(verdict(filter, arch, 434)).toBe(ALLOW)
  }
  const x64 = abis[0]!.filter
  expect(verdict(x64, X86_64, 16, BigInt(TIOCSTI))).toBe(EPERM)
  expect(verdict(x64, X86_64, 16, BigInt(TIOCGWINSZ))).toBe(ALLOW)
  // i386's socketcall takes its arguments from memory, out of a filter's sight.
  expect(verdict(x64, I386, 102)).toBe(EPERM)
  // With sockets, all of them run.
  expect(verdict(program("x64")!, X86_64, 41, STREAM, UNIX)).toBe(ALLOW)
  expect(verdict(program("x64")!, X86_64, 425)).toBe(ALLOW)
})
