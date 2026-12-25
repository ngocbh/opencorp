/**
 * The seccomp filter every bubblewrap call loads, as classic BPF built here. It refuses, with EPERM:
 * - the two ioctls that put input into a terminal, TIOCSTI (push bytes into its input, CVE-2017-5226) and TIOCLINUX (a
 *   virtual console's paste, CVE-2023-28100), on any descriptor, as Flatpak's filter does. A call in the shared
 *   terminal keeps the PTY as its controlling terminal, so without it a program the agent leaves running could type
 *   into whatever the owner runs there, their ssh included;
 * - the calls that reach another process's memory or descriptors: `ptrace` (every request, as Flatpak's filter
 *   outside its devel mode refuses it), `process_vm_readv`, `process_vm_writev`, `perf_event_open` (which samples a
 *   process's stack and registers) and `pidfd_getfd`, as Codex's filter refuses the first three. Where Yama's
 *   `ptrace_scope` is 0, a program could otherwise read the memory of the shell that started it, and with it the
 *   nonces of the shell's markers, or the owner's ssh's. So `strace`, `gdb`, `perf` and other tracers don't work in
 *   the sandbox. `/proc/<pid>/mem` is an `open`, which a filter can't tell apart: the programs a terminal call runs
 *   sealed (`sealed.ts`) keep their memory from it.
 * - with `sockets: false` (a call with open reads), making a Unix socket. A read-only mount doesn't stop a connect, so a
 *   call that sees the owner's home could reach a socket in it (Docker's, a password manager's agent) and act as them;
 *   Seatbelt refuses the same on macOS. `socketpair` stays, for a program's own children, but for a datagram pair, which
 *   can still be connected elsewhere; `io_uring_setup` goes, since a ring makes sockets no filter sees.
 *
 * Everything else is allowed. x86-64's 32-bit ABI has its own numbers, checked the same way, so 32-bit programs run.
 * A system call in any other ABI (x86-64's x32, arm64's 32-bit one) kills the process, as seccompiler's filters do:
 * there the filter would miss a call made that way. A kernel before Linux 4.14, which can't kill a whole process,
 * kills the thread that made the call.
 */
import fs from "node:fs"

// struct seccomp_data (linux/seccomp.h): int nr; __u32 arch; __u64 instruction_pointer; __u64 args[6].
const NR = 0
const ARCH = 4
// The low half of args[1] on a little-endian machine. The kernel takes ioctl's request as an unsigned int, so the
// high half never reaches it: a filter that compared all 64 bits would let junk there pass (CVE-2019-10063).
const REQUEST = 16 + 8
const FAMILY = 16
const TYPE = 16 + 8

// Classic BPF (linux/bpf_common.h): load a word of seccomp_data, jump on a constant, return a constant.
const LD_W_ABS = 0x20
const JEQ_K = 0x15
const JGE_K = 0x35
const RET_K = 0x06
const AND_K = 0x54

// linux/seccomp.h
const RET_KILL_PROCESS = 0x80000000
const RET_KILL_THREAD = 0x00000000
const RET_ERRNO = 0x00050000
const RET_ALLOW = 0x7fff0000
const EPERM = 1

/** The ioctls refused, with the same numbers in every ABI the filter checks. */
export const TIOCSTI = 0x5412
export const TIOCLINUX = 0x541c

/** An ABI as seccomp names it (AUDIT_ARCH_*), its ioctl's number, and the numbers of the calls it refuses whatever
 *  their arguments: ptrace, process_vm_readv, process_vm_writev, perf_event_open and pidfd_getfd. */
type Abi = { arch: number; ioctl: number; refused: readonly number[]; sockets: SocketCalls }
/** An ABI's `socket` and `socketpair`, and i386's `socketcall`, which makes either from arguments in memory, where no
 *  filter can see them. */
type SocketCalls = { socket: number; pair: number; multiplexed?: number }
/** The native ABI of each machine the office runs on, and the 32-bit one the filter checks too: x86-64's i386. */
const ABIS: Record<string, { native: Abi; compat?: Abi }> = {
  x64: {
    native: { arch: 0xc000003e, ioctl: 16, refused: [101, 310, 311, 298, 438], sockets: { socket: 41, pair: 53 } },
    compat: {
      arch: 0x40000003, ioctl: 54, refused: [26, 347, 348, 336, 438],
      sockets: { socket: 359, pair: 360, multiplexed: 102 },
    },
  },
  arm64: {
    native: { arch: 0xc00000b7, ioctl: 29, refused: [117, 270, 271, 241, 438], sockets: { socket: 198, pair: 199 } },
  },
}
/** io_uring_setup, with one number in every ABI. */
const IO_URING_SETUP = 425
const AF_UNIX = 1
// Linux makes a Unix SOCK_RAW a datagram socket. The type's low four bits are the type, the rest flags.
const [SOCK_DGRAM, SOCK_RAW, SOCK_TYPE_MASK] = [2, 3, 0xf]
// x86-64's x32 ABI shares its AUDIT_ARCH and marks its calls with this bit.
const X32_BIT = 0x40000000
// x32's own ioctl, ptrace, process_vm_readv and process_vm_writev, which a native call reached by these bare numbers
// before Linux 5.4, on a kernel built with x32. x32 shares the native perf_event_open and pidfd_getfd.
const X32_IOCTL = 514
const X32_REFUSED = [521, 539, 540]

/** One instruction; a jump names the labels it goes to, the next instruction where it names none. */
type Instruction = { label?: string; code: number; k: number; jt?: string; jf?: string }

/** The filter for `arch` (`process.arch`'s names), as bubblewrap's `--seccomp` reads it: struct sock_filter's, in
 *  the machine's (little-endian) order, returning `kill` for a call in an ABI it doesn't check (default: kill the
 *  process); null for a machine it has none for. Without `sockets` it refuses Unix sockets too. */
export function program(
  arch: string,
  kill: number = RET_KILL_PROCESS,
  { sockets = true }: { sockets?: boolean } = {},
): Buffer | null {
  const abi = ABIS[arch]
  if (abi === undefined) return null
  const x32: Instruction[] = [
    { code: JGE_K, k: X32_BIT, jf: "native" },
    // -1 is no call at all, which the kernel answers with ENOSYS; tracers and probes make it.
    { code: JEQ_K, k: 0xffffffff, jt: "allow", jf: "kill" },
    { label: "native", code: JEQ_K, k: X32_IOCTL, jt: "ioctl" },
    ...refuse(X32_REFUSED),
  ]
  // Reached with the arch still loaded, from its check below.
  const compat: Instruction[] =
    abi.compat === undefined
      ? []
      : [
          { label: "compat", code: JEQ_K, k: abi.compat.arch, jf: "kill" },
          { code: LD_W_ABS, k: NR },
          ...refuse(abi.compat.refused),
          ...(sockets ? [] : unixCalls(abi.compat.sockets)),
          { code: JEQ_K, k: abi.compat.ioctl, jt: "ioctl", jf: "allow" },
        ]
  return assemble([
    { code: LD_W_ABS, k: ARCH },
    { code: JEQ_K, k: abi.native.arch, jf: abi.compat === undefined ? "kill" : "compat" },
    { code: LD_W_ABS, k: NR },
    ...(arch === "x64" ? x32 : []),
    ...refuse(abi.native.refused),
    ...(sockets ? [] : unixCalls(abi.native.sockets)),
    { code: JEQ_K, k: abi.native.ioctl, jt: "ioctl", jf: "allow" },
    ...compat,
    { label: "ioctl", code: LD_W_ABS, k: REQUEST },
    { code: JEQ_K, k: TIOCSTI, jt: "deny" },
    { code: JEQ_K, k: TIOCLINUX, jt: "deny" },
    ...(sockets ? [] : UNIX),
    { label: "allow", code: RET_K, k: RET_ALLOW },
    { label: "deny", code: RET_K, k: RET_ERRNO | EPERM },
    { label: "kill", code: RET_K, k: kill },
  ])
}

/** With the call's number loaded: refuse each of `calls`, and go on to the next instruction for any other. */
function refuse(calls: readonly number[]): Instruction[] {
  return calls.map((k) => ({ code: JEQ_K, k, jt: "deny" }))
}

/** With the call's number loaded: refuse a ring, and check a call that makes a socket (`UNIX`). `socketcall` is refused
 *  whole: a 32-bit program made since Linux 4.3 calls `socket` itself. */
function unixCalls({ socket, pair, multiplexed }: SocketCalls): Instruction[] {
  return [
    ...refuse([IO_URING_SETUP, ...(multiplexed === undefined ? [] : [multiplexed])]),
    { code: JEQ_K, k: socket, jt: "socket" },
    { code: JEQ_K, k: pair, jt: "pair" },
  ]
}

/** Refuses a Unix socket, and a Unix datagram pair. The first line ends the ioctl check, which comes before. */
const UNIX: readonly Instruction[] = [
  { code: RET_K, k: RET_ALLOW },
  { label: "socket", code: LD_W_ABS, k: FAMILY },
  { code: JEQ_K, k: AF_UNIX, jt: "deny", jf: "allow" },
  { label: "pair", code: LD_W_ABS, k: FAMILY },
  { code: JEQ_K, k: AF_UNIX, jf: "allow" },
  { code: LD_W_ABS, k: TYPE },
  { code: AND_K, k: SOCK_TYPE_MASK },
  { code: JEQ_K, k: SOCK_DGRAM, jt: "deny" },
  { code: JEQ_K, k: SOCK_RAW, jt: "deny" },
]

/** `instructions` as struct sock_filter's: each jump's labels as offsets past the next instruction. */
function assemble(instructions: readonly Instruction[]): Buffer {
  const at = new Map<string, number>()
  instructions.forEach((instruction, i) => instruction.label !== undefined && at.set(instruction.label, i))
  const out = Buffer.alloc(instructions.length * 8)
  instructions.forEach((instruction, i) => {
    const offset = (label: string | undefined): number => {
      if (label === undefined) return 0
      const to = at.get(label)
      // Classic BPF jumps only forward, at most 255 past the next instruction.
      if (to === undefined || to <= i || to - i - 1 > 255) throw new Error(`no forward jump to ${label} from ${i}`)
      return to - i - 1
    }
    out.writeUInt16LE(instruction.code, i * 8)
    out.writeUInt8(offset(instruction.jt), i * 8 + 2)
    out.writeUInt8(offset(instruction.jf), i * 8 + 3)
    out.writeUInt32LE(instruction.k >>> 0, i * 8 + 4)
  })
  return out
}

/** The filter's program, or why the sandbox loads none here. */
export type Filter = { program: Buffer; problem: null } | { program: null; problem: string }

/** Where Linux lists the actions its seccomp filters may return (4.14 and later). */
const SECCOMP_ACTIONS = "/proc/sys/kernel/seccomp/actions_avail"

/** The filter for a Linux machine of `arch` whose kernel has seccomp (`seccomp`: `/proc/self/status` has a Seccomp
 *  field) and lists `actions` (`SECCOMP_ACTIONS`'s text, null without it), or why it loads none: no filter for that
 *  machine, or a kernel without seccomp or without the actions it needs to refuse a call. A kernel that can't kill a
 *  process kills the thread instead (before Linux 4.14, which lists no actions, all filters can), or else refuses
 *  the call with EPERM. `options` are `program`'s. */
export function filterFor(
  arch: string,
  kernel: { actions: string | null; seccomp: boolean },
  options: { sockets?: boolean } = {},
): Filter {
  if (program(arch) === null) return { program: null, problem: `the sandbox has no seccomp filter for ${arch}` }
  if (!kernel.seccomp) {
    return { program: null, problem: "this kernel has no seccomp (no Seccomp field in /proc/self/status)" }
  }
  const listed = kernel.actions?.trim().split(/\s+/) ?? ["allow", "errno", "kill_thread"]
  const missing = ["allow", "errno"].filter((action) => !listed.includes(action))
  if (missing.length > 0) {
    return { program: null, problem: `this kernel's seccomp filters can't return ${missing.join(" or ")}` }
  }
  const kill = listed.includes("kill_process")
    ? RET_KILL_PROCESS
    : listed.includes("kill_thread")
      ? RET_KILL_THREAD
      : RET_ERRNO | EPERM
  return { program: program(arch, kill, options)!, problem: null }
}

const hosts = new Map<boolean, Filter>()

/** The filter this machine's bubblewrap calls load, or why they load none (anywhere but Linux, too); read once. Without
 *  `sockets`, the one for a call with open reads. */
export function hostFilter({ sockets = true }: { sockets?: boolean } = {}): Filter {
  const known = hosts.get(sockets)
  if (known !== undefined) return known
  const found = readFilter(sockets)
  hosts.set(sockets, found)
  return found
}

function readFilter(sockets: boolean): Filter {
  if (process.platform !== "linux") return { program: null, problem: "seccomp is Linux's" }
  const read = (file: string): string | null => {
    try {
      return fs.readFileSync(file, "utf8")
    } catch {
      return null
    }
  }
  const seccomp = /^Seccomp:/m.test(read("/proc/self/status") ?? "")
  return filterFor(process.arch, { actions: read(SECCOMP_ACTIONS), seccomp }, { sockets })
}
