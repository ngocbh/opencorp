/** The office proxy, through its TCP listener, against servers on this machine: a stand-in resolver says which
 *  address a name has, and a stand-in dialer reaches the stand-in public address on a local server. */
import { afterEach, expect, test } from "bun:test"
import http from "node:http"
import net from "node:net"
import { NoRoute, OfficeProxy, type Route } from "../../../src/runtime/sandbox/proxy.ts"
import { parseGrant } from "../../../src/util/hosts.ts"
import { tempDir } from "../../helpers.ts"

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
function proxy(names: Record<string, string[]> = {}) {
  const dialed: string[] = []
  const p = new OfficeProxy({
    dir: tempDir,
    platform: "darwin",
    tools: {},
    track: () => () => {},
    lookup: async (name) => names[name] ?? [],
    connect: (address, port) => {
      dialed.push(`${address}:${port}`)
      return net.connect({ host: address === PUBLIC ? "127.0.0.1" : address, port })
    },
    log: () => {},
  })
  stops.push(() => p.stop())
  return { proxy: p, dialed }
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

test("the proxy's own port is refused even when listed", async () => {
  const { proxy: p } = proxy()
  const first = await p.lease("s0", grant("a.example.com")).route()
  const route = await p.lease("s1", grant(`127.0.0.1:${first.port}`)).route()
  const reply = await connectAndGet(route, `127.0.0.1:${first.port}`)
  expect(reply).toStartWith("HTTP/1.1 403")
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
  // A `Host` other than the URL's would ask a shared server for a site the list doesn't name.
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
  expect(await connectAndGet(a, "a.example.com:443")).toStartWith("HTTP/1.1 407")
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

test("after stop no route is given and the listener is closed; stop is idempotent", async () => {
  const { proxy: p } = proxy()
  const route = await p.lease("s1", grant("a.example.com")).route()
  await p.stop()
  await p.stop()
  await expect(p.lease("s2", grant("a.example.com")).route()).rejects.toBeInstanceOf(NoRoute)
  const refused = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: route.port })
    socket.once("connect", () => resolve(false))
    socket.once("error", () => resolve(true))
  })
  expect(refused).toBe(true)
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
