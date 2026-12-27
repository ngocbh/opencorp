/** A person's host list: its grammar, what each entry grants, and which addresses a resolved name may reach. Pure,
 *  with no I/O. Lint reports from `parseGrant`'s errors and rules; the office builds a policy from its grant, and
 *  Codex's from `codexDomains`; the proxy decides each connection with `decide`, `publicName` and `pickAddresses`.
 *  Ported in part from sandbox-runtime @ 0bbebed (`src/sandbox/domain-pattern.ts`, `src/sandbox/address.ts`, the pure
 *  half of `resolved-address-guard.ts`).
 *
 *  Lives in util, not runtime/sandbox: company/lint may import only util, and it must read the grammar the proxy
 *  enforces. */
import net from "node:net"

/** One listed entry, parsed. Names are lowercase with no trailing dot. `port` null: any port. */
export type HostRule =
  /** `registry.npmjs.org`, `registry.npmjs.org:443` */
  | { readonly kind: "name"; readonly name: string; readonly port: number | null }
  /** `*.github.com`: every name under `github.com`, not `github.com` itself (`suffix` is `.github.com`). */
  | { readonly kind: "suffix"; readonly suffix: string; readonly port: number | null }
  /** `127.0.0.1:5432`, `[::1]:6379`, `10.0.0.7`, and `localhost:<port>` (read as `127.0.0.1:<port>`). Reached as
   *  written, never through DNS, so a listed literal is allowed even when it is loopback or private: the owner's
   *  explicit choice. A loopback literal must name its port (see `parseGrant`). */
  | { readonly kind: "ip"; readonly address: string; readonly family: 4 | 6; readonly port: number | null }

/** What a host list grants one person's sessions. Built only by `parseGrant`, so every rule in it is valid. */
export interface HostGrant {
  readonly kind: "hosts"
  readonly rules: readonly HostRule[]
  /** Bind and reach loopback: on macOS the owner's whole loopback (Seatbelt can't tell whose port it is), on Linux
   *  the session's own namespace. Adds `NO_PROXY` for loopback. */
  readonly localhost: boolean
}

/** An entry `parseGrant` refused, and why, in words lint shows after the entry. */
export interface HostError {
  readonly entry: string
  readonly why: string
}

/** Parses a person's `network: { hosts, localhost }` into a grant of its valid entries, and the errors of the rest.
 *
 *  An entry is a name (`a.b`), a leading `*.` wildcard, or an IP literal (`1.2.3.4`, `[::1]`), each with an optional
 *  `:port` (1-65535); `localhost` is the loopback literal. Errors: a scheme (`https://`), a path, whitespace, a bare
 *  `*` or a `*` anywhere but a leading `*.`, a bad port, an entry listed twice (after normalizing), a loopback
 *  literal without a port (it would grant every service on the owner's loopback: `localhost: true` says that), and
 *  the unspecified address (`0.0.0.0`, `[::]`), which reaches loopback too.
 *
 *  An invalid entry grants nothing: the office runs with the grant lint would have, less the errors, so a company
 *  that commits a lint error fails closed for that entry alone. */
export function parseGrant(input: { readonly hosts: readonly string[]; readonly localhost: boolean }): {
  grant: HostGrant
  errors: readonly HostError[]
} {
  const rules: HostRule[] = []
  const errors: HostError[] = []
  const seen = new Set<string>()
  for (const entry of input.hosts) {
    const parsed = parseEntry(entry)
    if (typeof parsed === "string") {
      errors.push({ entry, why: parsed })
      continue
    }
    const text = showRule(parsed)
    if (seen.has(text)) {
      errors.push({ entry, why: "is listed twice" })
      continue
    }
    seen.add(text)
    rules.push(parsed)
  }
  return { grant: { kind: "hosts", rules, localhost: input.localhost }, errors }
}

/** Whether a rule reaches a service on the owner's machine or network: a loopback, private, link-local, CGNAT or ULA
 *  literal. Lint warns on each ("reaches a service on your machine"). */
export function isLocalRule(rule: HostRule): boolean {
  return rule.kind === "ip" && isLocalAddress(rule.address)
}

/** The grant as Codex's own filter takes it: each entry without a port as an allowed domain (`*.x` is there, as here,
 *  every name under `x` but `x` itself), and the entries with one, `dropped`: Codex reads the host alone, so one would
 *  open every port of its host. */
export function codexDomains(grant: HostGrant): { domains: Record<string, "allow">; dropped: readonly HostRule[] } {
  const kept = grant.rules.filter((rule) => rule.port === null)
  return {
    domains: Object.fromEntries(kept.map((rule) => [showRule(rule), "allow" as const])),
    dropped: grant.rules.filter((rule) => rule.port !== null),
  }
}

/** A loopback address and port the grant lists. */
export interface LoopbackTarget {
  readonly address: string
  readonly family: 4 | 6
  readonly port: number
}

/** The grant's loopback literals: on Linux the session's namespace forwards each to the owner's through the proxy. */
export function loopbackTargets(grant: HostGrant): readonly LoopbackTarget[] {
  return grant.rules.flatMap((rule) =>
    rule.kind === "ip" && rule.port !== null && isLoopback(rule.address)
      ? [{ address: rule.address, family: rule.family, port: rule.port }]
      : [],
  )
}

/** The ports of the grant's loopback literals, each once: Seatbelt allows each directly on macOS. */
export function loopbackPorts(grant: HostGrant): readonly number[] {
  return [...new Set(loopbackTargets(grant).map((target) => target.port))]
}

/** What the proxy does with a request for `host:port` under `grant`. `host` is as the client sent it (a name or an
 *  IP literal, brackets allowed); `localhost` is read as `127.0.0.1`.
 *
 *  - `dial`: a listed IP literal: connect to `address` as is, no guard.
 *  - `resolve`: a listed name: resolve it once, then connect only to what `pickAddresses` keeps; with `every`
 *    (`decideBrowser` alone), to whatever it resolves to.
 *  - `refuse`: not listed, or not a host name at all. `target` is the refused `host:port` as a list entry would
 *    name it, so it is safe to show whatever the client sent, or null for no valid host; `why` is the 403 body. */
export type Verdict =
  | { readonly kind: "dial"; readonly address: string }
  | { readonly kind: "resolve"; readonly name: string; readonly every?: true }
  | { readonly kind: "refuse"; readonly target: string | null; readonly why: string }

export function decide(grant: HostGrant, host: string, port: number): Verdict {
  const target = normalHost(host)
  const refuse = (shown: string): Verdict => {
    const refused = `${shown}:${port}`
    return { kind: "refuse", target: refused, why: `${refused} is not on the host list` }
  }
  const portOk = (rule: HostRule) => rule.port === null || rule.port === port
  const ip = literal(target)
  if (ip !== null)
    return grant.rules.some((rule) => rule.kind === "ip" && rule.address === ip.address && portOk(rule))
      ? { kind: "dial", address: ip.address }
      : refuse(ip.family === 6 ? `[${ip.address}]` : ip.address)
  // SOCKS carries any bytes: a resolver may stop at a NUL, so `evil.com\0.github.com` must never match `*.github.com`.
  if (!isName(target)) return { kind: "refuse", target: null, why: "the request names no valid host" }
  const listed = grant.rules.some(
    (rule) =>
      portOk(rule) &&
      ((rule.kind === "name" && rule.name === target) || (rule.kind === "suffix" && target.endsWith(rule.suffix))),
  )
  return listed ? { kind: "resolve", name: target } : refuse(target)
}

/** What the proxy does with a browser's request for `host:port`, where the person's browser reaches what their
 *  commands do: under `grant`, what `decide` says, and with `localhost: true` every loopback address and port too,
 *  which a command reaches directly; with no grant (`network: true`, `null` here), every address, and every name at
 *  whatever it resolves to. */
export function decideBrowser(grant: HostGrant | null, host: string, port: number): Verdict {
  const target = normalHost(host)
  const ip = literal(target)
  if (grant === null) {
    if (ip !== null) return { kind: "dial", address: ip.address }
    if (!isName(target)) return { kind: "refuse", target: null, why: "the request names no valid host" }
    return { kind: "resolve", name: target, every: true }
  }
  if (ip !== null && grant.localhost && isLoopback(ip.address)) return { kind: "dial", address: ip.address }
  return decide(grant, host, port)
}

/** Whether `grant` lists canonical name `host` on every port, by itself or under a wildcard. */
export function listsHost(grant: HostGrant, host: string): boolean {
  return grant.rules.some(
    (rule) =>
      rule.port === null &&
      ((rule.kind === "name" && rule.name === host) || (rule.kind === "suffix" && host.endsWith(rule.suffix))),
  )
}

/** The names that reach this machine or its network, with every name under them. */
const LOCAL_NAMES = ["localhost", "local", "internal", "home.arpa"]
/** A last label no resolver reads as part of an address, as one may `127.1` and `0x7f.1`. */
const TOP_LABEL = /^(?:[a-z]+|xn--[a-z0-9-]+)$/u

/** `host` in canonical form when it is a public name a person may be asked about, else null: an IP literal, a single
 *  label, a name whose last label isn't letters or `xn--`, or one under `localhost`, `local`, `internal` or
 *  `home.arpa`. */
export function publicName(host: string): string | null {
  const name = normalHost(host)
  const dot = name.lastIndexOf(".")
  if (!isName(name) || dot === -1 || !TOP_LABEL.test(name.slice(dot + 1))) return null
  return LOCAL_NAMES.some((local) => name === local || name.endsWith(`.${local}`)) ? null : name
}

/** Those of a name's resolved `addresses` the proxy may connect to, or null when none: drops loopback, private,
 *  link-local, CGNAT, ULA, multicast, unspecified, the metadata addresses, v4-mapped and other v4-carrying forms of
 *  each, and `own` (this machine's interface addresses), so a DNS record can't grant more than the list does. In the
 *  order to try them: IPv6 and IPv4 in turn, the first one's family first (RFC 8305). */
export function pickAddresses(addresses: readonly string[], own: ReadonlySet<string>): readonly string[] | null {
  const ownSet = new net.BlockList()
  for (const address of own) addAddress(ownSet, address)
  const kept: string[] = []
  for (const address of addresses) {
    if (net.isIP(address) === 0 || isLocalAddress(address)) continue
    const v4 = embeddedIPv4(address)
    if (inSet(ownSet, address) || (v4 !== undefined && inSet(ownSet, v4))) continue
    kept.push(address)
  }
  if (kept.length === 0) return null
  const first = kept.filter((address) => net.isIP(address) === net.isIP(kept[0]!))
  const second = kept.filter((address) => net.isIP(address) !== net.isIP(kept[0]!))
  return [...first.flatMap((address, i) => [address, ...second.slice(i, i + 1)]), ...second.slice(first.length)]
}

/** Whether `address` (an IP literal) is loopback, private, link-local, CGNAT, ULA, multicast, unspecified, broadcast
 *  or a metadata address, in any form that carries one (v4-mapped, NAT64, 6to4). Not an IP literal: true. */
export function isLocalAddress(address: string): boolean {
  if (net.isIP(stripZone(address)) === 0) return true
  const v4 = embeddedIPv4(address)
  return inSet(LOCAL, address) || (v4 !== undefined && inSet(LOCAL, v4))
}

const LOCAL_RANGES: readonly string[] = [
  "127.0.0.0/8",
  "::1/128",
  "0.0.0.0/8",
  "::/128",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "fe80::/10",
  "fec0::/10",
  "fc00::/7",
  "224.0.0.0/4",
  "ff00::/8",
  "255.255.255.255/32",
  // Cloud metadata endpoints outside link-local space (sandbox-runtime's list).
  "100.100.100.200/32",
  "168.63.129.16/32",
  "192.0.0.192/32",
  "fd00:ec2::/32",
]

const LOCAL = blockList(LOCAL_RANGES)
const LOOPBACK = blockList(["127.0.0.0/8", "::1/128"])

function blockList(ranges: readonly string[]): net.BlockList {
  const list = new net.BlockList()
  for (const range of ranges) {
    const [address, prefix] = range.split("/") as [string, string]
    list.addSubnet(address, Number(prefix), net.isIP(address) === 6 ? "ipv6" : "ipv4")
  }
  return list
}

function isLoopback(address: string): boolean {
  return inSet(LOOPBACK, address)
}

function inSet(list: net.BlockList, address: string): boolean {
  const bare = stripZone(address)
  const family = net.isIP(bare)
  return family !== 0 && list.check(bare, family === 6 ? "ipv6" : "ipv4")
}

function addAddress(list: net.BlockList, address: string): void {
  const bare = stripZone(address)
  const family = net.isIP(bare)
  if (family !== 0) list.addAddress(bare, family === 6 ? "ipv6" : "ipv4")
}

const PORT = /^[1-9][0-9]{0,4}$/u
const LABEL = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/u

/** One entry as a rule, or why it isn't one. */
function parseEntry(entry: string): HostRule | string {
  if (entry === "") return "is empty"
  if (/\s/u.test(entry)) return "has whitespace: list the host alone"
  if (entry.includes("://")) return "has a scheme: list the host alone, as in registry.npmjs.org"
  if (entry.includes("/")) return "has a path: list the host alone, as in registry.npmjs.org"
  let host: string
  let portText: string | null = null
  if (entry.startsWith("[")) {
    const close = entry.indexOf("]")
    if (close === -1) return "has no closing ]"
    host = entry.slice(1, close)
    const rest = entry.slice(close + 1)
    if (rest !== "") {
      if (!rest.startsWith(":")) return "has text after its ]"
      portText = rest.slice(1)
    }
    if (net.isIP(host) !== 6) return "is not an IPv6 address inside its brackets"
  } else {
    const colons = entry.split(":").length - 1
    if (colons > 1) return "is an IPv6 address without brackets: write it as [address] or [address]:port"
    host = entry
    if (colons === 1) {
      host = entry.slice(0, entry.indexOf(":"))
      portText = entry.slice(entry.indexOf(":") + 1)
    }
  }
  let port: number | null = null
  if (portText !== null) {
    if (!PORT.test(portText) || Number(portText) > 65535) return "has a bad port: give one from 1 to 65535"
    port = Number(portText)
  }
  host = normalHost(host)
  const ip = literal(host)
  if (ip !== null) {
    if (ip.address === "0.0.0.0" || ip.address === "::")
      return "is the unspecified address: list 127.0.0.1 and a port instead"
    if (port === null && isLoopback(ip.address))
      return "is a loopback address without a port: list its port, or set localhost: true"
    return { kind: "ip", address: ip.address, family: ip.family, port }
  }
  if (host.includes("*")) {
    if (!host.startsWith("*.") || host.slice(2).includes("*"))
      return "has a * that isn't a leading *.: write *.example.com"
    const base = host.slice(2)
    if (!isName(base)) return "is not a host name after its *."
    if (!base.includes(".")) return "is too broad: a wildcard needs a domain with a dot, as in *.example.com"
    return { kind: "suffix", suffix: `.${base}`, port }
  }
  if (!isName(host) || !host.includes(".")) return "is not a host name, as in registry.npmjs.org"
  return { kind: "name", name: host, port }
}

function isName(host: string): boolean {
  return host.length <= 253 && host.split(".").every((label) => label.length <= 63 && LABEL.test(label))
}

/** Lowercase, brackets and one trailing dot dropped, `localhost` as 127.0.0.1. */
function normalHost(host: string): string {
  let out = host.toLowerCase()
  if (out.startsWith("[") && out.endsWith("]")) out = out.slice(1, -1)
  if (out.endsWith(".") && net.isIP(out) === 0) out = out.slice(0, -1)
  return out === "localhost" ? "127.0.0.1" : out
}

/** `host` as a canonical IP literal (v6 compressed, a v4-mapped v6 as its v4), or null for a name. */
function literal(host: string): { address: string; family: 4 | 6 } | null {
  if (host.includes("%")) return null
  const family = net.isIP(host)
  if (family === 4) return { address: host, family: 4 }
  if (family !== 6) return null
  const mapped = mappedIPv4(host)
  if (mapped !== undefined) return { address: mapped, family: 4 }
  return { address: new URL(`http://[${host}]/`).hostname.slice(1, -1), family: 6 }
}

/** A rule as an entry, canonical: two entries that grant the same show the same. */
export function showRule(rule: HostRule): string {
  const port = rule.port === null ? "" : `:${rule.port}`
  if (rule.kind === "name") return rule.name + port
  if (rule.kind === "suffix") return `*${rule.suffix}${port}`
  return (rule.family === 6 ? `[${rule.address}]` : rule.address) + port
}

function stripZone(address: string): string {
  const pct = address.indexOf("%")
  return pct === -1 ? address : address.slice(0, pct)
}

/** The eight 16-bit groups of an IPv6 literal, or undefined. */
function ipv6Groups(address: string): number[] | undefined {
  let host: string
  try {
    host = new URL(`http://[${stripZone(address)}]/`).hostname.slice(1, -1)
  } catch {
    return undefined
  }
  const [head = "", tail] = host.split("::")
  const lead = head ? head.split(":") : []
  const rest = tail ? tail.split(":") : []
  const fill = tail === undefined ? 0 : 8 - lead.length - rest.length
  if (fill < 0 || lead.length + fill + rest.length !== 8) return undefined
  return [...lead, ...Array<string>(fill).fill("0"), ...rest].map((group) => Number.parseInt(group, 16))
}

function dottedQuad(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
}

function mappedIPv4(address: string): string | undefined {
  const g = ipv6Groups(address)
  return g && g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff ? dottedQuad(g[6]!, g[7]!) : undefined
}

/** The IPv4 address an IPv6 address carries in a form a network delivers to that IPv4 destination: v4-mapped,
 *  v4-compatible, v4-translated, NAT64's well-known prefix and 6to4. */
function embeddedIPv4(address: string): string | undefined {
  if (net.isIP(stripZone(address)) !== 6) return undefined
  const g = ipv6Groups(address)
  if (!g) return undefined
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0)
  if (g[0] === 0x2002) return dottedQuad(g[1]!, g[2]!)
  const low = dottedQuad(g[6]!, g[7]!)
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return low
  if (zero(0, 5) && (g[5] === 0 || g[5] === 0xffff)) return low
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return low
  return undefined
}
