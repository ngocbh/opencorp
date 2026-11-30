/**
 * The seccomp filter every bubblewrap call loads, as classic BPF built here: it refuses, with EPERM, the two ioctls
 * that put input into a terminal, TIOCSTI (push bytes into its input, CVE-2017-5226) and TIOCLINUX (a virtual
 * console's paste, CVE-2023-28100), on any descriptor, as Flatpak's filter does. A call in the shared terminal keeps
 * the PTY as its controlling terminal, so without it a program the agent leaves running could type into whatever the
 * owner runs there, their ssh included. Everything else is allowed, but a system call in an ABI other than the
 * machine's own (x86-64's 32-bit and x32 ones, arm64's 32-bit one) kills the process, as seccompiler's filters do:
 * there the numbers differ, and the filter would miss an ioctl made that way.
 */
import fs from "node:fs"

// struct seccomp_data (linux/seccomp.h): int nr; __u32 arch; __u64 instruction_pointer; __u64 args[6].
const NR = 0
const ARCH = 4
// The low half of args[1] on a little-endian machine. The kernel takes ioctl's request as an unsigned int, so the
// high half never reaches it: a filter that compared all 64 bits would let junk there pass (CVE-2019-10063).
const REQUEST = 16 + 8

// Classic BPF (linux/bpf_common.h): load a word of seccomp_data, jump on a constant, return a constant.
const LD_W_ABS = 0x20
const JEQ_K = 0x15
const JGE_K = 0x35
const RET_K = 0x06

// linux/seccomp.h
const RET_KILL_PROCESS = 0x80000000
const RET_ERRNO = 0x00050000
const RET_ALLOW = 0x7fff0000
const EPERM = 1

/** The ioctls refused, with the same numbers on x86-64 and arm64. */
export const TIOCSTI = 0x5412
export const TIOCLINUX = 0x541c

/** The native ABI of each machine the office runs on, as seccomp names it (AUDIT_ARCH_*), and its ioctl's number. */
const ABIS: Record<string, { arch: number; ioctl: number }> = {
  x64: { arch: 0xc000003e, ioctl: 16 },
  arm64: { arch: 0xc00000b7, ioctl: 29 },
}
// x86-64's x32 ABI shares its AUDIT_ARCH and marks its calls with this bit.
const X32_BIT = 0x40000000
// x32's own ioctl, which a native call reached by this bare number before Linux 5.4, on a kernel built with x32.
const X32_IOCTL = 514

/** One instruction; a jump names the labels it goes to, the next instruction where it names none. */
type Instruction = { label?: string; code: number; k: number; jt?: string; jf?: string }

/** The filter for `arch` (`process.arch`'s names), as bubblewrap's `--seccomp` reads it: struct sock_filter's, in
 *  the machine's (little-endian) order; null for a machine it has none for. */
export function program(arch: string): Buffer | null {
  const abi = ABIS[arch]
  if (abi === undefined) return null
  const x32: Instruction[] = [
    { code: JGE_K, k: X32_BIT, jf: "native" },
    // -1 is no call at all, which the kernel answers with ENOSYS; tracers and probes make it.
    { code: JEQ_K, k: 0xffffffff, jt: "allow", jf: "kill" },
    { label: "native", code: JEQ_K, k: X32_IOCTL, jt: "ioctl" },
  ]
  return assemble([
    { code: LD_W_ABS, k: ARCH },
    { code: JEQ_K, k: abi.arch, jf: "kill" },
    { code: LD_W_ABS, k: NR },
    ...(arch === "x64" ? x32 : []),
    { code: JEQ_K, k: abi.ioctl, jf: "allow" },
    { label: "ioctl", code: LD_W_ABS, k: REQUEST },
    { code: JEQ_K, k: TIOCSTI, jt: "deny" },
    { code: JEQ_K, k: TIOCLINUX, jt: "deny" },
    { label: "allow", code: RET_K, k: RET_ALLOW },
    { label: "deny", code: RET_K, k: RET_ERRNO | EPERM },
    { label: "kill", code: RET_K, k: RET_KILL_PROCESS },
  ])
}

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
export const SECCOMP_ACTIONS = "/proc/sys/kernel/seccomp/actions_avail"
// The actions the filter returns.
const NEEDED = ["allow", "errno", "kill_process"]

/** The filter for a Linux machine of `arch` whose kernel lists `actions` (`SECCOMP_ACTIONS`'s text, null when there
 *  is no such file), or why it loads none: no filter for that machine, or a kernel without the actions it returns. */
export function filterFor(arch: string, actions: string | null): Filter {
  const built = program(arch)
  if (built === null) return { program: null, problem: `the sandbox has no seccomp filter for ${arch}` }
  if (actions === null) {
    const why = `no ${SECCOMP_ACTIONS}; seccomp filters with them came in Linux 4.14`
    return { program: null, problem: `this kernel lists no seccomp filter actions (${why})` }
  }
  const listed = actions.trim().split(/\s+/)
  const missing = NEEDED.filter((action) => !listed.includes(action))
  if (missing.length > 0) {
    return { program: null, problem: `this kernel's seccomp filters can't return ${missing.join(" or ")}` }
  }
  return { program: built, problem: null }
}

let host: Filter | undefined

/** The filter this machine's bubblewrap calls load, or why they load none (anywhere but Linux, too); read once. */
export function hostFilter(): Filter {
  if (host !== undefined) return host
  if (process.platform !== "linux") return (host = { program: null, problem: "seccomp is Linux's" })
  let actions: string | null
  try {
    actions = fs.readFileSync(SECCOMP_ACTIONS, "utf8")
  } catch {
    actions = null
  }
  return (host = filterFor(process.arch, actions))
}
