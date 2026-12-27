/** The office proxy, through its TCP listeners, against servers on this machine: a stand-in resolver says which
 *  address a name has, and a stand-in dialer reaches the stand-in public address on a local server. */
import { afterEach, expect, test } from "bun:test"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import { type AskHost, type Blocked, type HostAnswer, NoRoute, OfficeProxy, type Route } from "../../../src/runtime/sandbox/proxy.ts"
import { parseGrant } from "../../../src/util/hosts.ts"
import { shortDir, tempDir, waitFor } from "../../helpers.ts"

/** A public address no test reaches: the stand-in dialer sends it to the local server. */
const PUBLIC = "93.184.216.34"

const stops: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
})

/** An HTTP server on 127.0.0.1 and its port; `requests` gets each one's method, path, host and proxy credentials. */
async function origin(): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = []
  const server = http.createServer((request, response) => {
    const { host, "proxy-authorization": credentials = "-" } = request.headers
    requests.push(`${request.method} ${request.url} ${host} ${credentials}`)
    response.end(`hello from ${request.url}`)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { port: (server.address() as net.AddressInfo).port, requests }
}

/** A proxy whose names resolve by `names` (else to nothing), its dials to `PUBLIC` sent to 127.0.0.1. */
function proxy(names: Record<string, string[]> = {}, closed: () => readonly number[] = () => []) {
  const dialed: string[] = []
  const looked: string[] = []
  const p = new OfficeProxy({
    dir: tempDir,
    platform: "darwin",
    tools: {},
    track: () => () => {},
    lookup: async (name) => {
      looked.push(name)
      return names[name] ?? []
    },
    connect: (address, port) => {
      dialed.push(`${address}:${port}`)
      return net.connect({ host: address === PUBLIC ? "127.0.0.1" : address, port })
    },
    closed,
    log: () => {},
  })
  stops.push(() => p.stop())
  return { proxy: p, dialed, looked }
}

const grant = (...hosts: string[]) => parseGrant({ hosts, localhost: false }).grant

/** Sends `head` to the proxy and reads to the end of the connection. */
async function exchange(route: Route, head: string | Buffer): Promise<string> {
  const socket = net.connect({ host: "127.0.0.1", port: route.port })
  const chunks: Buffer[] = []
  socket.on("data", (chunk: Buffer) => chunks.push(chunk))
  socket.on("error", () => {})
  socket.write(head)
  await new Promise((resolve) => socket.once("close", resolve))
  return Buffer.concat(chunks).toString("latin1")
}

function basic(route: Route, password = route.token, user = route.session): string {
  return `Proxy-Authorization: Basic ${Buffer.from(`${user}:${password}`).toString("base64")}\r\n`
}

/** A CONNECT through the proxy, then one GET of `path` in the tunnel; the whole reply. */
function connectAndGet(route: Route, target: string, path = "/", auth = basic(route)): Promise<string> {
  return exchange(
    route,
    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\nGET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
  )
}

test("a listed name tunnels to its resolved public address", async () => {
  const server = await origin()
  const { proxy: p, dialed } = proxy({ "registry.npmjs.org": ["127.0.0.1", PUBLIC] })
  const route = await p.lease("s1", grant("registry.npmjs.org")).route()
  expect(route).toMatchObject({ session: "s1", join: null })
  const reply = await connectAndGet(route, `registry.npmjs.org:${server.port}`, "/pkg")
  expect(reply).toStartWith("HTTP/1.1 200 Connection Established\r\n\r\nHTTP/1.1 200")
  expect(reply).toEndWith("hello from /pkg")
  expect(dialed).toEqual([`${PUBLIC}:${server.port}`])
})

test("an unlisted host is refused with a 403 that names it, and nothing is dialed", async () => {
  await origin()
  const { proxy: p, dialed } = proxy({ "github.com": [PUBLIC] })
  const route = await p.lease("s1", grant("registry.npmjs.org")).route()
  const reply = await connectAndGet(route, "github.com:443")
  expect(reply).toStartWith("HTTP/1.1 403 Forbidden\r\n")
  expect(reply).toContain("github.com:443 is not on the host list")
  expect(dialed).toEqual([])
})

test("a listed name that resolves only to local or private addresses is refused", async () => {
  const { proxy: p, dialed } = proxy({ "evil.example.com": ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1"] })
  const route = await p.lease("s1", grant("evil.example.com")).route()
  const reply = await connectAndGet(route, "evil.example.com:443")
  expect(reply).toStartWith("HTTP/1.1 403 Forbidden\r\n")
  expect(reply).toContain("evil.example.com resolved to a private or local address")
  expect(dialed).toEqual([])
})

test("a listed loopback literal is dialed as written; another port on it is refused", async () => {
  const server = await origin()
  const { proxy: p } = proxy()
  const route = await p.lease("s1", grant(`127.0.0.1:${server.port}`)).route()
  expect(await connectAndGet(route, `127.0.0.1:${server.port}`, "/db")).toEndWith("hello from /db")
  expect(await connectAndGet(route, `127.0.0.1:${server.port + 1}`)).toStartWith("HTTP/1.1 403")
})

test("a listed port is refused while it is another session's way to the proxy, and dialed once that session's route ends", async () => {
  const { proxy: p, dialed } = proxy()
  const other = p.lease("s0", grant("a.example.com"))
  const { port } = await other.route()
  const route = await p.lease("s1", grant(`127.0.0.1:${port}`)).route()
  for (const host of ["127.0.0.1", "localhost"])
    expect(await connectAndGet(route, `${host}:${port}`)).toStartWith("HTTP/1.1 403")
  expect(dialed).toEqual([])
  await other.release()
  expect(await connectAndGet(route, `127.0.0.1:${port}`)).toStartWith("HTTP/1.1 502")
  expect(dialed).toEqual([`127.0.0.1:${port}`])
})

test("on macOS a session's token works on its own port and gets a 407 on another session's", async () => {
  const server = await origin()
  const { proxy: p, dialed } = proxy({ "a.example.com": [PUBLIC], "b.example.com": [PUBLIC] })
  const a = await p.lease("s1", grant("a.example.com")).route()
  const b = await p.lease("s2", grant("b.example.com")).route()
  expect(a.port).not.toBe(b.port)
  const target = `b.example.com:${server.port}`
  expect(await connectAndGet({ ...b, port: a.port }, target)).toStartWith("HTTP/1.1 407")
  expect(dialed).toEqual([])
  expect(await connectAndGet(b, target)).toEndWith("hello from /")
})

test("a request without the session's token, or with another session's name, gets a 407", async () => {
  const server = await origin()
  const { proxy: p, dialed } = proxy({ "registry.npmjs.org": [PUBLIC] })
  const route = await p.lease("s1", grant("registry.npmjs.org")).route()
  const target = `registry.npmjs.org:${server.port}`
  for (const auth of ["", basic(route, "wrong"), basic(route, route.token, "s2")]) {
    const reply = await connectAndGet(route, target, "/", auth)
    expect(reply).toStartWith("HTTP/1.1 407 Proxy Authentication Required\r\n")
  }
  expect(dialed).toEqual([])
})

test("an absolute-URI request is relayed in origin form, to the checked host and without the proxy's credentials", async () => {
  const server = await origin()
  const { proxy: p } = proxy({ "registry.npmjs.org": [PUBLIC] })
  const route = await p.lease("s1", grant("registry.npmjs.org")).route()
  const url = `http://registry.npmjs.org:${server.port}/a?b=1`
  const reply = await exchange(route, `GET ${url} HTTP/1.1\r\nHost: other.example.com\r\n${basic(route)}\r\n`)
  expect(reply).toStartWith("HTTP/1.1 200")
  expect(reply).toEndWith("hello from /a?b=1")
  expect(server.requests).toEqual([`GET /a?b=1 registry.npmjs.org:${server.port} -`])
  const refused = await exchange(route, `GET http://github.com/ HTTP/1.1\r\nHost: github.com\r\n${basic(route)}\r\n`)
  expect(refused).toStartWith("HTTP/1.1 403")
})

test("a dial that fails is a 502", async () => {
  const { proxy: p } = proxy()
  const closed = await origin()
  await stops.pop()!()
  const route = await p.lease("s1", grant(`127.0.0.1:${closed.port}`)).route()
  expect(await connectAndGet(route, `127.0.0.1:${closed.port}`)).toStartWith("HTTP/1.1 502")
})

/** Public IPv6 addresses that `racing` gives an answer of its own, as it does `OTHER`. */
const V6 = ["2001:db8::1", "2001:db8::2", "2001:db8::3"] as const
const OTHER = "93.184.216.35"

/** A dial the other end refuses. */
function refused(): net.Socket {
  const socket = new net.Socket()
  setImmediate(() => socket.destroy(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })))
  return socket
}

/** A dial that never hears back. */
const silent = () => new net.Socket()

/** A CONNECT and a GET to a listed name that resolves to `addresses`, each dialed by `answers` (else refused), with
 *  `PUBLIC` reaching a server: the reply, the addresses dialed in order with their sockets, and the lookups made. */
async function racing(addresses: string[], answers: Record<string, (port: number) => net.Socket> = {}) {
  const server = await origin()
  const dialed: string[] = []
  const sockets: Record<string, net.Socket> = {}
  let lookups = 0
  const p = new OfficeProxy({
    dir: tempDir,
    platform: "darwin",
    tools: {},
    track: () => () => {},
    lookup: async () => {
      lookups += 1
      return addresses
    },
    connect: (address, port) => {
      dialed.push(address)
      const answer = address === PUBLIC ? () => net.connect({ host: "127.0.0.1", port }) : (answers[address] ?? refused)
      return (sockets[address] = answer(port))
    },
    log: () => {},
  })
  stops.push(() => p.stop())
  const route = await p.lease("s1", grant("a.example.com")).route()
  const reply = await connectAndGet(route, `a.example.com:${server.port}`, "/pkg")
  return { reply, dialed, sockets, lookups }
}

test("a name whose first address refuses is reached at its next of the other family, resolved once", async () => {
  const { reply, dialed, lookups } = await racing([...V6, PUBLIC])
  expect(reply).toEndWith("hello from /pkg")
  expect(dialed).toEqual([V6[0], PUBLIC])
  expect(lookups).toBe(1)
})

test("a name whose first addresses never answer is reached at a later one, and their dials are dropped", async () => {
  const { reply, dialed, sockets } = await racing([V6[0], V6[1], OTHER, PUBLIC], {
    [V6[0]]: silent,
    [V6[1]]: silent,
    [OTHER]: silent,
  })
  expect(reply).toEndWith("hello from /pkg")
  expect(dialed).toEqual([V6[0], OTHER, V6[1], PUBLIC])
  for (const address of [V6[0], OTHER, V6[1]]) expect(sockets[address]!.destroyed).toBe(true)
})

test("an address slow to answer still serves when it connects before the one dialed after it", async () => {
  const slow = new net.Socket()
  const { reply, dialed, sockets } = await racing([V6[0], OTHER], {
    [V6[0]]: () => slow,
    [OTHER]: (port) => {
      slow.connect({ host: "127.0.0.1", port })
      return silent()
    },
  })
  expect(reply).toEndWith("hello from /pkg")
  expect(dialed).toEqual([V6[0], OTHER])
  expect(sockets[OTHER]!.destroyed).toBe(true)
})

test("a name with public and private addresses is dialed at each public one alone, and is a 502 when all fail", async () => {
  const local = ["127.0.0.1", "::1", "10.0.0.5", "fd00::1", "169.254.169.254", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe"]
  const { reply, dialed } = await racing([...local, V6[0], "192.168.1.1", V6[1], OTHER, "::ffff:127.0.0.1"])
  expect(reply).toStartWith("HTTP/1.1 502")
  expect(reply).toContain("(ECONNREFUSED)")
  expect(dialed).toEqual([V6[0], OTHER, V6[1]])
})

test("a name with hundreds of addresses has only a few of each family dialed", async () => {
  const many = Array.from({ length: 300 }, (_, i) => [`2001:db8::${i + 1}`, `93.184.${i % 200}.1`]).flat()
  const { reply, dialed } = await racing(many)
  expect(reply).toStartWith("HTTP/1.1 502")
  expect(dialed.length).toBeLessThanOrEqual(10)
  for (const family of [4, 6]) expect(dialed.filter((address) => net.isIP(address) === family).length).toBeGreaterThan(1)
})

/** A SOCKS5 exchange with user and password auth, asking for `name:port`; the replies, then what the tunnel sent. */
async function socks(route: Route, name: string, port: number, password = route.token): Promise<number[]> {
  const user = Buffer.from(route.session)
  const pass = Buffer.from(password)
  const target = Buffer.from(name)
  const portBytes = Buffer.from([port >> 8, port & 255])
  const request = Buffer.concat([
    Buffer.from([0x05, 0x01, 0x02]),
    Buffer.from([0x01, user.length]),
    user,
    Buffer.from([pass.length]),
    pass,
    Buffer.from([0x05, 0x01, 0x00, 0x03, target.length]),
    target,
    portBytes,
    Buffer.from("GET /s HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"),
  ])
  return [...Buffer.from(await exchange(route, request), "latin1")]
}

test("SOCKS5 reaches a listed name, refuses an unlisted one by ruleset, and refuses a bad password", async () => {
  const server = await origin()
  const { proxy: p } = proxy({ "registry.npmjs.org": [PUBLIC], "github.com": [PUBLIC] })
  const route = await p.lease("s1", grant("registry.npmjs.org")).route()
  const ok = await socks(route, "registry.npmjs.org", server.port)
  expect(ok.slice(0, 6)).toEqual([0x05, 0x02, 0x01, 0x00, 0x05, 0x00])
  expect(Buffer.from(ok.slice(14)).toString()).toEndWith("hello from /s")
  expect((await socks(route, "github.com", server.port)).slice(0, 6)).toEqual([0x05, 0x02, 0x01, 0x00, 0x05, 0x02])
  expect(await socks(route, "registry.npmjs.org", server.port, "wrong")).toEqual([0x05, 0x02, 0x01, 0x01])
})

test("a SOCKS5 name with a NUL byte never passes for a name under a listed wildcard", async () => {
  const server = await origin()
  const { proxy: p, dialed } = proxy({ "a.github.com": [PUBLIC], "evil.com\0.github.com": [PUBLIC] })
  const route = await p.lease("s1", grant("*.github.com")).route()
  expect((await socks(route, "a.github.com", server.port)).slice(4, 6)).toEqual([0x05, 0x00])
  expect((await socks(route, "evil.com\0.github.com", server.port)).slice(4, 6)).toEqual([0x05, 0x02])
  expect(dialed).toEqual([`${PUBLIC}:${server.port}`])
})

test("one lease gives one route to concurrent callers, and a fresh token after release", async () => {
  const { proxy: p } = proxy()
  const lease = p.lease("s1", grant("a.example.com"))
  const [a, b] = await Promise.all([lease.route(), lease.route()])
  expect(a).toEqual(b)
  expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  await lease.release()
  await lease.release()
  const c = await lease.route()
  expect(c.token).not.toBe(a.token)
  expect(await connectAndGet({ ...a, port: c.port }, "a.example.com:443")).toStartWith("HTTP/1.1 407")
})

test("two leases of one session each keep their own token through the other's release", async () => {
  const server = await origin()
  const { proxy: p } = proxy({ "registry.npmjs.org": [PUBLIC] })
  const first = p.lease("s1", grant("registry.npmjs.org"))
  const second = p.lease("s1", grant("registry.npmjs.org"))
  const kept = await second.route()
  await first.route()
  await first.release()
  expect(await connectAndGet(kept, `registry.npmjs.org:${server.port}`)).toEndWith("hello from /")
})

/** Whether something on 127.0.0.1 accepts a connection at `port`. */
function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port })
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
  })
}

test("on macOS release closes the session's port and its open tunnels, and leaves another session's alone", async () => {
  const upstream = net.createServer((socket) => void socket.on("error", () => {}).pipe(socket))
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  stops.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
  const target = `127.0.0.1:${(upstream.address() as net.AddressInfo).port}`
  const { proxy: p } = proxy()
  const tunnel = async (session: string) => {
    const lease = p.lease(session, grant(target))
    const route = await lease.route()
    const socket = net.connect({ host: "127.0.0.1", port: route.port })
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))
    socket.on("error", () => {})
    const next = () => new Promise<string>((resolve) => socket.once("data", (chunk: Buffer) => resolve(chunk.toString())))
    const reply = next()
    socket.write(`CONNECT ${target} HTTP/1.1\r\n${basic(route)}\r\n`)
    expect(await reply).toStartWith("HTTP/1.1 200")
    return { lease, port: route.port, socket, closed, next }
  }
  const released = await tunnel("s1")
  const kept = await tunnel("s2")
  await released.lease.release()
  await released.closed
  expect(await accepts(released.port)).toBe(false)
  const echoed = kept.next()
  kept.socket.write("still open")
  expect(await echoed).toBe("still open")
  expect(await accepts(kept.port)).toBe(true)
})

test("after stop no route is given and every port is closed; stop is idempotent", async () => {
  const { proxy: p } = proxy()
  const routes = [
    await p.lease("s1", grant("a.example.com")).route(),
    await p.lease("s2", grant("a.example.com")).route(),
  ]
  for (const { port } of routes) expect(await accepts(port)).toBe(true)
  await p.stop()
  await p.stop()
  await expect(p.lease("s3", grant("a.example.com")).route()).rejects.toBeInstanceOf(NoRoute)
  for (const { port } of routes) expect(await accepts(port)).toBe(false)
})

test("a route asked for as the proxy stops is refused", async () => {
  const { proxy: p } = proxy()
  const route = p.lease("s1", grant("a.example.com")).route()
  const stopped = p.stop()
  await expect(route).rejects.toBeInstanceOf(NoRoute)
  await stopped
})

test("a Linux proxy whose folder can't be had gives no route, and asks for it again at the next", async () => {
  const program = "/usr/bin/false"
  let asked = 0
  const p = new OfficeProxy({
    dir: () => {
      asked += 1
      throw new Error("not private")
    },
    platform: "linux",
    tools: { socat: program, unshare: program, nsenter: program, ip: program },
    track: () => () => {},
    log: () => {},
  })
  const lease = p.lease("s1", grant("a.example.com"))
  await expect(lease.route()).rejects.toBeInstanceOf(NoRoute)
  await expect(lease.route()).rejects.toBeInstanceOf(NoRoute)
  expect(asked).toBe(2)
})

test("a Linux proxy without the holder's programs gives no route, naming them", async () => {
  const p = new OfficeProxy({ dir: tempDir, platform: "linux", tools: { socat: "/usr/bin/socat" }, track: () => () => {}, log: () => {} })
  stops.push(() => p.stop())
  const route = p.lease("s1", grant("a.example.com")).route()
  await expect(route).rejects.toBeInstanceOf(NoRoute)
  await expect(route).rejects.toThrow("unshare, nsenter, ip")
})

/** `lease`'s refusals from now on, as its holder hears them. */
function heard(lease: ReturnType<OfficeProxy["lease"]>) {
  const blocked: Blocked[] = []
  return { blocked, stop: lease.onBlocked((each) => blocked.push(each)) }
}

test("a lease hears each refused target and why, over CONNECT, plain HTTP and SOCKS5, until it stops listening", async () => {
  const server = await origin()
  const { proxy: p } = proxy({ "registry.npmjs.org": [PUBLIC], "intranet.example.com": ["10.0.0.5"] })
  const lease = p.lease("s1", grant("registry.npmjs.org", "intranet.example.com"))
  const { blocked, stop } = heard(lease)
  const route = await lease.route()
  await connectAndGet(route, `registry.npmjs.org:${server.port}`)
  expect(blocked).toEqual([])
  await connectAndGet(route, "GitHub.com:443")
  await exchange(route, `GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n${basic(route)}\r\n`)
  await socks(route, "pypi.org", 443)
  await connectAndGet(route, "intranet.example.com:8080")
  expect(blocked).toEqual([
    { target: "github.com:443", reason: "unlisted" },
    { target: "example.com:80", reason: "unlisted" },
    { target: "pypi.org:443", reason: "unlisted" },
    { target: "intranet.example.com:8080", reason: "private" },
  ])
  stop()
  await connectAndGet(route, "github.com:443")
  expect(blocked).toHaveLength(4)
})

test("a lease hears nothing of a host that isn't a valid name, of the proxy's own port, of a dial that fails or of a bad token", async () => {
  const { proxy: p } = proxy()
  const closed = await origin()
  await stops.pop()!()
  const { port } = await p.lease("s0", grant("a.example.com")).route()
  const lease = p.lease("s1", grant(`127.0.0.1:${port}`, `127.0.0.1:${closed.port}`))
  const { blocked } = heard(lease)
  const route = await lease.route()
  expect((await socks(route, "a.com\n[approved]", 443)).slice(4, 6)).toEqual([0x05, 0x02])
  expect(await connectAndGet(route, `127.0.0.1:${port}`)).toStartWith("HTTP/1.1 403")
  expect(await connectAndGet(route, `127.0.0.1:${closed.port}`)).toStartWith("HTTP/1.1 502")
  expect(await connectAndGet(route, "github.com:443", "/", basic(route, "wrong"))).toStartWith("HTTP/1.1 407")
  expect(blocked).toEqual([])
})

test("a lease hears only its own route's refusals, and those of the route it takes after a release", async () => {
  const { proxy: p } = proxy()
  const a = p.lease("s1", grant("a.example.com"))
  const b = p.lease("s2", grant("a.example.com"))
  const [ofA, ofB] = [heard(a), heard(b)]
  await connectAndGet(await a.route(), "one.example.com:443")
  await connectAndGet(await b.route(), "two.example.com:443")
  expect(ofA.blocked.map((each) => each.target)).toEqual(["one.example.com:443"])
  expect(ofB.blocked.map((each) => each.target)).toEqual(["two.example.com:443"])
  await a.release()
  await connectAndGet(await a.route(), "three.example.com:443")
  expect(ofA.blocked.map((each) => each.target)).toEqual(["one.example.com:443", "three.example.com:443"])
})

test("on Linux, where every route shares one socket, a lease hears only the refusals under its own token", async () => {
  const dir = shortDir()
  const bin = tempDir()
  // A stand-in namespace holder: ready at once, then held until its group is killed.
  const holder = path.join(bin, "unshare")
  fs.writeFileSync(holder, "#!/bin/sh\necho ready\nexec sleep 60\n", { mode: 0o755 })
  const other = "/usr/bin/true"
  const p = new OfficeProxy({
    dir: () => path.join(dir, "proxy"),
    platform: "linux",
    tools: { socat: other, unshare: holder, nsenter: other, ip: other },
    track: () => () => {},
    log: () => {},
  })
  stops.push(() => p.stop())
  const refused = async (route: Route, target: string) => {
    const socket = net.connect({ path: path.join(dir, "proxy", "proxy.sock") })
    const closed = new Promise((resolve) => socket.once("close", resolve))
    socket.resume().write(`CONNECT ${target} HTTP/1.1\r\n${basic(route)}\r\n`)
    await closed
  }
  const a = p.lease("s1", grant("a.example.com"))
  const b = p.lease("s2", grant("a.example.com"))
  const [ofA, ofB] = [heard(a), heard(b)]
  await refused(await a.route(), "one.example.com:443")
  await refused(await b.route(), "two.example.com:443")
  expect(ofA.blocked).toEqual([{ target: "one.example.com:443", reason: "unlisted" }])
  expect(ofB.blocked).toEqual([{ target: "two.example.com:443", reason: "unlisted" }])
})

test("on Linux a browser's route is a namespace with the bridge and no forward, whatever loopback its grant lists, and the proxy decides each port", async () => {
  const server = await origin()
  const dir = shortDir()
  const bin = tempDir()
  // A stand-in namespace holder that leaves its arguments behind, each on a line.
  const holder = path.join(bin, "unshare")
  const seen = path.join(bin, "seen")
  fs.writeFileSync(holder, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${seen}\necho ready\nexec sleep 60\n`, { mode: 0o755 })
  const other = "/usr/bin/true"
  const p = new OfficeProxy({
    dir: () => path.join(dir, "proxy"),
    platform: "linux",
    tools: { socat: other, unshare: holder, nsenter: "/usr/bin/nsenter", ip: other },
    track: () => () => {},
    log: () => {},
  })
  stops.push(() => p.stop())
  const local = parseGrant({ hosts: [`127.0.0.1:${server.port}`], localhost: true }).grant
  const forwards = () => fs.readFileSync(seen, "utf8").split("\n").filter((line) => /^TCP[46]-LISTEN:/.test(line))
  const terminal = await p.lease("s0", local).route()
  expect(forwards()).toHaveLength(1)
  fs.rmSync(seen)
  const sock = path.join(dir, "proxy", "proxy.sock")
  for (const reach of [local, null]) {
    const route = await p.browserLease("s1", reach).route()
    expect(route.join).toEqual({ pid: expect.any(Number), nsenter: "/usr/bin/nsenter" })
    expect(route.port).toBe(3128)
    expect(forwards()).toEqual([])
    // What the bridge carries: a CONNECT on the shared socket, under the route's token.
    const reply = await new Promise<string>((resolve) => {
      const socket = net.connect({ path: sock })
      let got = ""
      socket.on("data", (chunk) => {
        got += chunk.toString()
        if (got.includes("\r\n\r\n") && got.startsWith("HTTP/1.1 200")) socket.write("GET /app HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
      })
      socket.once("close", () => resolve(got))
      socket.write(`CONNECT 127.0.0.1:${server.port} HTTP/1.1\r\n${basic(route)}\r\n`)
    })
    expect(reply).toEndWith("hello from /app")
  }
  expect(terminal.join).not.toBeNull()
})

/** An `AskHost` whose asks wait until a test answers them: the hosts asked, and each ask's signal, in order. */
function asking() {
  const asked: string[] = []
  const signals: AbortSignal[] = []
  const answers: ((answer: HostAnswer) => void)[] = []
  const ask: AskHost = (host, signal) => {
    asked.push(host)
    signals.push(signal)
    return new Promise((resolve) => answers.push(resolve))
  }
  return { ask, asked, signals, answer: (answer: HostAnswer) => answers.shift()!(answer) }
}

test("an unlisted host waits for its answer with nothing looked up, then connects once allowed", async () => {
  const server = await origin()
  const { proxy: p, dialed, looked } = proxy({ "a.example.com": [PUBLIC], "registry.npmjs.org": [PUBLIC] })
  const { ask, asked, answer } = asking()
  const lease = p.lease("s1", grant("registry.npmjs.org"), ask)
  const { blocked } = heard(lease)
  const route = await lease.route()
  const reply = connectAndGet(route, `A.Example.com:${server.port}`, "/pkg")
  await waitFor(() => asked.length === 1, { what: "the ask" })
  expect([asked, looked, dialed]).toEqual([["a.example.com"], [], []])
  answer("allowed")
  expect(await reply).toEndWith("hello from /pkg")
  expect(looked).toEqual(["a.example.com"])
  expect(blocked).toEqual([])
  // A listed host is nobody's question.
  expect(await connectAndGet(route, `registry.npmjs.org:${server.port}`)).toEndWith("hello from /")
  expect(asked).toHaveLength(1)
})

test("an allowed host that resolves to a private address is still refused", async () => {
  const { proxy: p, dialed } = proxy({ "a.example.com": ["10.0.0.5", "127.0.0.1"] })
  const lease = p.lease("s1", grant(), async () => "allowed")
  const { blocked } = heard(lease)
  expect(await connectAndGet(await lease.route(), "a.example.com:443")).toStartWith("HTTP/1.1 403")
  expect(dialed).toEqual([])
  expect(blocked).toEqual([{ target: "a.example.com:443", reason: "private" }])
})

test.each([
  ["refused", async () => "refused"],
  ["unanswered", async () => "unanswered"],
  ["closed", async () => "closed"],
  ["unasked", async () => "unasked"],
  ["unasked", async () => Promise.reject(new Error("no store"))],
  [
    "unasked",
    () => {
      throw new Error("no actor")
    },
  ],
] as [Blocked["reason"], AskHost][])("any answer but an allow refuses, and the lease hears why [%s]", async (reason, ask) => {
  const { proxy: p, looked } = proxy({ "a.example.com": [PUBLIC] })
  const lease = p.lease("s1", grant(), ask)
  const { blocked } = heard(lease)
  const route = await lease.route()
  expect(await connectAndGet(route, "a.example.com:443")).toStartWith("HTTP/1.1 403")
  expect((await socks(route, "a.example.com", 443)).slice(4, 6)).toEqual([0x05, 0x02])
  expect(blocked).toEqual([
    { target: "a.example.com:443", reason },
    { target: "a.example.com:443", reason },
  ])
  expect(looked).toEqual([])
})

test("an IP literal, loopback or a local name is refused without an ask, even by one that allows all", async () => {
  const server = await origin()
  const { proxy: p, dialed, looked } = proxy({ "api.internal": [PUBLIC] })
  const asked: string[] = []
  const lease = p.lease("s1", grant(), async (host) => {
    asked.push(host)
    return "allowed"
  })
  const { blocked } = heard(lease)
  const route = await lease.route()
  for (const host of ["127.0.0.1", "localhost", "[::1]", PUBLIC, "127.1", "api.internal"])
    expect(await connectAndGet(route, `${host}:${server.port}`)).toStartWith("HTTP/1.1 403")
  expect((await socks(route, "a.com\n[approved]", 443)).slice(4, 6)).toEqual([0x05, 0x02])
  expect([asked, dialed, looked]).toEqual([[], [], []])
  expect(blocked.map((each) => each.reason)).toEqual(Array(6).fill("unasked"))
})

test("a client that hangs up, or whose route ends, stops waiting for its answer, and the lease hears what came of it", async () => {
  const { proxy: p } = proxy()
  const { ask, signals, answer } = asking()
  const lease = p.lease("s1", grant(), ask)
  const { blocked } = heard(lease)
  const route = await lease.route()
  const connect = () => {
    const socket = net.connect({ host: "127.0.0.1", port: route.port })
    socket.on("error", () => {})
    socket.write(`CONNECT a.example.com:443 HTTP/1.1\r\n${basic(route)}\r\n`)
    return socket
  }
  const [ended, destroyed] = [connect(), connect()]
  connect()
  await waitFor(() => signals.length === 3, { what: "three asks" })
  expect(signals.map((signal) => signal.aborted)).toEqual([false, false, false])
  ended.end()
  destroyed.destroy()
  await waitFor(() => signals.filter((signal) => signal.aborted).length === 2, { what: "two hang-ups" })
  await lease.release()
  await waitFor(() => signals.every((signal) => signal.aborted), { what: "the route's end" })
  for (let i = 0; i < 3; i++) answer("unanswered")
  await waitFor(() => blocked.length === 3, { what: "the refusals" })
  expect(blocked).toEqual(Array(3).fill({ target: "a.example.com:443", reason: "unanswered" }))
})

test("a browser's route reaches any loopback port with localhost: true, where a terminal's reaches only the listed", async () => {
  const server = await origin()
  const { proxy: p } = proxy()
  const local = parseGrant({ hosts: ["a.example.com"], localhost: true }).grant
  const browser = await p.browserLease("s1", local).route()
  for (const host of ["127.0.0.1", "localhost"])
    expect(await connectAndGet(browser, `${host}:${server.port}`, "/app")).toEndWith("hello from /app")
  expect(await connectAndGet(browser, "github.com:443")).toContain("github.com:443 is not on the host list")
  const terminal = await p.lease("s1", local).route()
  expect(await connectAndGet(terminal, `127.0.0.1:${server.port}`)).toStartWith("HTTP/1.1 403")
  const none = await p.browserLease("s2", grant("a.example.com")).route()
  expect(await connectAndGet(none, `127.0.0.1:${server.port}`)).toStartWith("HTTP/1.1 403")
})

test("a browser's route refuses the office's own ports on this machine, by address or by a name that resolves here", async () => {
  const hq = await origin()
  const app = await origin()
  const { proxy: p, dialed } = proxy({ "rebind.example.com": ["127.0.0.1"] }, () => [hq.port])
  const blocked: Blocked[] = []
  for (const reach of [parseGrant({ hosts: [], localhost: true }).grant, null]) {
    const lease = p.browserLease("s1", reach)
    lease.onBlocked((b) => blocked.push(b))
    const route = await lease.route()
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      const reply = await connectAndGet(route, `${host}:${hq.port}`)
      expect(reply).toStartWith("HTTP/1.1 403")
      expect(reply).toContain(`:${hq.port} is the office's own port`)
    }
    expect(await connectAndGet(route, `127.0.0.1:${app.port}`, "/app")).toEndWith("hello from /app")
    await lease.release()
  }
  const route = await p.browserLease("s2", null).route()
  expect(await connectAndGet(route, `rebind.example.com:${hq.port}`)).toStartWith("HTTP/1.1 403")
  expect(await connectAndGet(route, `rebind.example.com:${app.port}`, "/app")).toEndWith("hello from /app")
  expect(dialed).not.toContain(`127.0.0.1:${hq.port}`)
  expect(hq.requests).toEqual([])
  expect(blocked).toEqual([])
})

test("a browser's route with every host reaches a name at a private address, which a host list's never does", async () => {
  const server = await origin()
  const { proxy: p, dialed } = proxy({ "intranet.example.com": ["127.0.0.1"], "site.example.com": [PUBLIC] })
  const route = await p.browserLease("s1", null).route()
  expect(await connectAndGet(route, `intranet.example.com:${server.port}`, "/wiki")).toEndWith("hello from /wiki")
  expect(await connectAndGet(route, `site.example.com:${server.port}`, "/home")).toEndWith("hello from /home")
  expect(dialed).toEqual([`127.0.0.1:${server.port}`, `${PUBLIC}:${server.port}`])
  const listed = await p.browserLease("s2", grant("intranet.example.com")).route()
  expect(await connectAndGet(listed, `intranet.example.com:${server.port}`)).toContain("resolved to a private or local address")
})
