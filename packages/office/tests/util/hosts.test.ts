/** A person's host list: its grammar, what it grants, and which resolved addresses the proxy may dial. */
import { expect, test } from "bun:test"
import {
  codexDomains,
  decide,
  decideBrowser,
  isLocalAddress,
  isLocalRule,
  loopbackPorts,
  loopbackTargets,
  parseGrant,
  pickAddresses,
  publicName,
} from "../../src/util/hosts.ts"

const grantOf = (hosts: string[], localhost = false) => parseGrant({ hosts, localhost }).grant
const errorsOf = (...hosts: string[]) => parseGrant({ hosts, localhost: false }).errors

test("names, wildcards and IP literals parse, with an optional port", () => {
  const { grant, errors } = parseGrant({
    hosts: [
      "Registry.NPMjs.org.",
      "api.github.com:443",
      "*.github.com",
      "10.0.0.7",
      "127.0.0.1:5432",
      "[::1]:6379",
      "[2001:DB8::0:1]",
      "localhost:3000",
      "[::ffff:127.0.0.1]:8080",
    ],
    localhost: true,
  })
  expect(errors).toEqual([])
  expect(grant).toEqual({
    kind: "hosts",
    localhost: true,
    rules: [
      { kind: "name", name: "registry.npmjs.org", port: null },
      { kind: "name", name: "api.github.com", port: 443 },
      { kind: "suffix", suffix: ".github.com", port: null },
      { kind: "ip", address: "10.0.0.7", family: 4, port: null },
      { kind: "ip", address: "127.0.0.1", family: 4, port: 5432 },
      { kind: "ip", address: "::1", family: 6, port: 6379 },
      { kind: "ip", address: "2001:db8::1", family: 6, port: null },
      { kind: "ip", address: "127.0.0.1", family: 4, port: 3000 },
      { kind: "ip", address: "127.0.0.1", family: 4, port: 8080 },
    ],
  })
})

test.each([
  ["https://registry.npmjs.org", "scheme"],
  ["registry.npmjs.org/path", "path"],
  [" registry.npmjs.org", "whitespace"],
  ["registry .npmjs.org", "whitespace"],
  ["*", "bare star"],
  ["*.com", "wildcard over a top-level domain"],
  ["api.*.github.com", "star inside"],
  ["*github.com", "star without a dot"],
  ["*.*.github.com", "two stars"],
  ["registry.npmjs.org:0", "port 0"],
  ["registry.npmjs.org:65536", "port past 65535"],
  ["registry.npmjs.org:080", "port with a leading zero"],
  ["registry.npmjs.org:http", "named port"],
  ["registry.npmjs.org:", "empty port"],
  ["::1", "unbracketed IPv6"],
  ["[::1", "unclosed bracket"],
  ["[example.com]:443", "name in brackets"],
  ["127.0.0.1", "loopback without a port"],
  ["localhost", "localhost without a port"],
  ["[::1]", "IPv6 loopback without a port"],
  ["0.0.0.0", "unspecified address"],
  ["0.0.0.0:5432", "unspecified address with a port"],
  ["[::]:5432", "unspecified IPv6 address"],
  ["intranet", "single-label name"],
  ["exa_mple-.com", "label ending in a dash"],
  ["", "empty entry"],
])("%p is refused (%s) and grants nothing", (entry) => {
  const { grant, errors } = parseGrant({ hosts: [entry, "a.example.com"], localhost: false })
  expect(errors.map((error) => error.entry)).toEqual([entry])
  expect(errors[0]!.why.length).toBeGreaterThan(0)
  expect(grant.rules).toEqual([{ kind: "name", name: "a.example.com", port: null }])
})

test("an entry listed twice, once normalized, is an error the second time", () => {
  expect(errorsOf("a.example.com", "A.Example.com.").map((e) => e.entry)).toEqual(["A.Example.com."])
  expect(errorsOf("localhost:5432", "127.0.0.1:5432").map((e) => e.entry)).toEqual(["127.0.0.1:5432"])
  expect(errorsOf("[2001:db8::1]", "[2001:db8:0::1]").map((e) => e.entry)).toEqual(["[2001:db8:0::1]"])
  expect(errorsOf("a.example.com", "a.example.com:443")).toEqual([])
})

test("a name matches itself on any port, or only on its listed port", () => {
  const grant = grantOf(["registry.npmjs.org", "api.github.com:443"])
  expect(decide(grant, "registry.npmjs.org", 8443)).toEqual({ kind: "resolve", name: "registry.npmjs.org" })
  expect(decide(grant, "REGISTRY.npmjs.org.", 443)).toEqual({ kind: "resolve", name: "registry.npmjs.org" })
  expect(decide(grant, "api.github.com", 443)).toEqual({ kind: "resolve", name: "api.github.com" })
  expect(decide(grant, "api.github.com", 22)).toEqual({
    kind: "refuse", target: "api.github.com:22", why: "api.github.com:22 is not on the host list",
  })
  expect(decide(grant, "github.com", 443)).toEqual({
    kind: "refuse", target: "github.com:443", why: "github.com:443 is not on the host list",
  })
  expect(decide(grant, "evil-registry.npmjs.org", 443).kind).toBe("refuse")
})

test("a wildcard matches names under its domain, never the domain itself or an IP literal", () => {
  const grant = grantOf(["*.github.com"])
  expect(decide(grant, "api.github.com", 443)).toEqual({ kind: "resolve", name: "api.github.com" })
  expect(decide(grant, "a.b.github.com", 443).kind).toBe("resolve")
  expect(decide(grant, "github.com", 443).kind).toBe("refuse")
  expect(decide(grant, "evilgithub.com", 443).kind).toBe("refuse")
  expect(decide(grant, "github.com.evil.com", 443).kind).toBe("refuse")
})

test.each(["evil.com\0.github.com", "evil.com/.github.com", "::ffff:1.2.3.4%x.github.com", "evil.com .github.com", ".github.com"])(
  "%j is no host name, so a wildcard never matches it",
  (host) => {
    expect(decide(grantOf(["*.github.com"]), host, 443).kind).toBe("refuse")
  },
)

test("an IP target is dialed as written only when the same literal is listed", () => {
  const grant = grantOf(["127.0.0.1:5432", "[::1]:6379", "10.0.0.7"])
  expect(decide(grant, "127.0.0.1", 5432)).toEqual({ kind: "dial", address: "127.0.0.1" })
  expect(decide(grant, "localhost", 5432)).toEqual({ kind: "dial", address: "127.0.0.1" })
  expect(decide(grant, "::ffff:127.0.0.1", 5432)).toEqual({ kind: "dial", address: "127.0.0.1" })
  expect(decide(grant, "[0:0::1]", 6379)).toEqual({ kind: "dial", address: "::1" })
  expect(decide(grant, "10.0.0.7", 22)).toEqual({ kind: "dial", address: "10.0.0.7" })
  expect(decide(grant, "127.0.0.1", 5433)).toEqual({
    kind: "refuse", target: "127.0.0.1:5433", why: "127.0.0.1:5433 is not on the host list",
  })
  expect(decide(grant, "::1", 5432)).toEqual({
    kind: "refuse", target: "[::1]:5432", why: "[::1]:5432 is not on the host list",
  })
  expect(decide(grant, "127.0.0.2", 5432).kind).toBe("refuse")
})

test("a name is never matched by a listed IP literal", () => {
  expect(decide(grantOf(["10.0.0.7"]), "intranet.example.com", 80).kind).toBe("refuse")
})

test.each([
  "127.0.0.1",
  "127.255.0.1",
  "::1",
  "0.0.0.0",
  "::",
  "10.1.2.3",
  "172.16.0.1",
  "172.31.255.255",
  "192.168.1.1",
  "100.64.0.1",
  "169.254.169.254",
  "fe80::1",
  "fe80::1%en0",
  "fd12:3456::1",
  "fc00::1",
  "224.0.0.1",
  "ff02::1",
  "255.255.255.255",
  "100.100.100.200",
  "168.63.129.16",
  "fd00:ec2::254",
  "::ffff:127.0.0.1",
  "::ffff:10.0.0.1",
  "::ffff:7f00:1",
  "64:ff9b::a9fe:a9fe",
  "2002:7f00:0001::",
  "::127.0.0.1",
  "not-an-address",
])("%p is local: a resolved name never dials it", (address) => {
  expect(isLocalAddress(address)).toBe(true)
  expect(pickAddresses([address], new Set())).toBeNull()
})

test.each(["93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:2800:220:1::1", "::ffff:93.184.216.34"])(
  "%p is public: a resolved name may dial it",
  (address) => {
    expect(isLocalAddress(address)).toBe(false)
    expect(pickAddresses([address], new Set())).toEqual([address])
  },
)

test("every public address not the machine's own is picked", () => {
  const own = new Set(["93.184.216.34", "2606:2800:220:1::1"])
  const resolved = ["127.0.0.1", "93.184.216.34", "151.101.0.1", "10.0.0.1", "151.101.64.1"]
  expect(pickAddresses(resolved, own)).toEqual(["151.101.0.1", "151.101.64.1"])
  expect(pickAddresses(["::ffff:93.184.216.34", "2606:2800:220:1::1"], own)).toBeNull()
  expect(pickAddresses([], own)).toBeNull()
})

test("picked addresses take turns by family, the first one's first, then the longer family's rest", () => {
  const [a4, b4, c4] = ["151.101.0.1", "151.101.64.1", "151.101.128.1"] as const
  const [a6, b6, c6] = ["2001:db8::1", "2001:db8::2", "2001:db8::3"] as const
  expect(pickAddresses([a6, b6, c6, a4, b4], new Set())).toEqual([a6, a4, b6, b4, c6])
  expect(pickAddresses([a4, a6, b6, c6], new Set())).toEqual([a4, a6, b6, c6])
  expect(pickAddresses([a4, b4, c4, a6], new Set())).toEqual([a4, a6, b4, c4])
})

test("a local or private literal is a local rule; a public one or a name is not", () => {
  const grant = grantOf(["127.0.0.1:5432", "10.0.0.7", "[fd00::1]", "93.184.216.34", "a.example.com"])
  expect(grant.rules.map(isLocalRule)).toEqual([true, true, true, false, false])
})

test("the loopback ports are those of listed loopback literals, each once", () => {
  const grant = grantOf(["127.0.0.1:5432", "[::1]:5432", "localhost:6379", "10.0.0.7:22", "a.example.com:80"])
  expect(loopbackPorts(grant)).toEqual([5432, 6379])
  expect(loopbackPorts(grantOf(["a.example.com"]))).toEqual([])
  expect(loopbackTargets(grant)).toEqual([
    { address: "127.0.0.1", family: 4, port: 5432 },
    { address: "::1", family: 6, port: 5432 },
    { address: "127.0.0.1", family: 4, port: 6379 },
  ])
})

test("Codex gets each entry without a port as an allowed domain, and an entry with one, which it would open on every port, is dropped", () => {
  const hosts = ["Registry.npmjs.org", "*.github.com", "10.0.0.7", "[2001:db8::1]", "github.com:443", "127.0.0.1:5432"]
  expect(codexDomains(grantOf(hosts))).toEqual({
    domains: { "registry.npmjs.org": "allow", "*.github.com": "allow", "10.0.0.7": "allow", "[2001:db8::1]": "allow" },
    dropped: [
      { kind: "name", name: "github.com", port: 443 },
      { kind: "ip", address: "127.0.0.1", family: 4, port: 5432 },
    ],
  })
  expect(codexDomains(grantOf([], true))).toEqual({ domains: {}, dropped: [] })
})

test("a refusal names its target as a list entry would, and names none for a host that isn't a valid name", () => {
  const grant = grantOf(["registry.npmjs.org"])
  const target = (host: string, port = 443) => {
    const verdict = decide(grant, host, port)
    return verdict.kind === "refuse" ? verdict.target : "let through"
  }
  expect(target("GitHub.com.")).toBe("github.com:443")
  expect(target("localhost", 3000)).toBe("127.0.0.1:3000")
  expect(target("[0:0::1]", 6379)).toBe("[::1]:6379")
  expect(target("::ffff:10.0.0.7", 80)).toBe("10.0.0.7:80")
  // U+212A, the Kelvin sign, lowercases to a plain k.
  expect(target("\u212aernel.org")).toBe("kernel.org:443")
  const forged = [
    "a.com\n[approved]", "a.com\r\n", "a.com\x1b[2J", "a.com\0.b.com", "a.com]", "a b.com", "a.com\u2028x",
    "\u202emoc.a", "fe80::1%en0", "",
  ]
  for (const host of forged) expect([host, target(host)]).toEqual([host, null])
})

test("a public name is one a person may be asked about, in canonical form", () => {
  expect(["Registry.YarnPKG.com.", "a_b.example.io", "xn--e1afmkfd.xn--p1ai", "1.2.3.example"].map(publicName)).toEqual([
    "registry.yarnpkg.com", "a_b.example.io", "xn--e1afmkfd.xn--p1ai", "1.2.3.example",
  ])
})

test.each([
  "93.184.216.34", "127.0.0.1", "::1", "[2606:4700::1111]", "localhost", "LOCALHOST.", "registry",
  // What a resolver may still read as an address.
  "127.1", "0x7f.1", "0x7f.0x1", "2130706433", "1.2.3.4.5",
  "db.localhost", "printer.local", "api.internal", "router.home.arpa",
  "", ".", "a..com", "a.com\0.github.com", "a.com\n[approved]", "a b.com", "пример.рф", "a.com:443", "*.example.com",
])("no one is asked about an address, a bare or local name, or what isn't a name [%j]", (host) => {
  expect(publicName(host)).toBeNull()
})

test("a browser reaches all of loopback with localhost: true, and otherwise what the list names", () => {
  const { grant } = parseGrant({ hosts: ["example.com"], localhost: true })
  expect(decideBrowser(grant, "localhost", 3000)).toEqual({ kind: "dial", address: "127.0.0.1" })
  expect(decideBrowser(grant, "127.0.0.2", 80)).toEqual({ kind: "dial", address: "127.0.0.2" })
  expect(decideBrowser(grant, "[::1]", 5173)).toEqual({ kind: "dial", address: "::1" })
  expect(decideBrowser(grant, "example.com", 443)).toEqual({ kind: "resolve", name: "example.com" })
  expect(decideBrowser(grant, "other.com", 443).kind).toBe("refuse")
  expect(decideBrowser(grant, "10.0.0.5", 80).kind).toBe("refuse")
  const closed = parseGrant({ hosts: ["example.com", "127.0.0.1:5432"], localhost: false }).grant
  expect(decideBrowser(closed, "localhost", 3000)).toEqual({
    kind: "refuse", target: "127.0.0.1:3000", why: "127.0.0.1:3000 is not on the host list",
  })
  expect(decideBrowser(closed, "localhost", 5432)).toEqual({ kind: "dial", address: "127.0.0.1" })
})

test("a browser with every host reaches any name at whatever it resolves to, and any address", () => {
  expect(decideBrowser(null, "Other.com.", 443)).toEqual({ kind: "resolve", name: "other.com", every: true })
  expect(decideBrowser(null, "10.0.0.5", 80)).toEqual({ kind: "dial", address: "10.0.0.5" })
  expect(decideBrowser(null, "localhost", 3000)).toEqual({ kind: "dial", address: "127.0.0.1" })
  expect(decideBrowser(null, "evil.com\0.x", 443)).toEqual({
    kind: "refuse", target: null, why: "the request names no valid host",
  })
})
