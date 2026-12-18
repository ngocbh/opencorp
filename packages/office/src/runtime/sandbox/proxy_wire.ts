/** The proxy's wire protocols on one socket: HTTP CONNECT, absolute-URI HTTP, and SOCKS5 with username and password
 *  auth; the first byte decides (0x05: SOCKS). No MITM, no parent proxy, no credentials of its own, no decider: every
 *  policy comes in through `Gate`. Ported in trimmed form from sandbox-runtime @ 0bbebed (`src/sandbox/http-proxy.ts`,
 *  `socks-proxy.ts`, `mux-proxy.ts`).
 *
 *  Used only by `proxy.ts`. It knows nothing of sessions, grants or DNS. */
import type net from "node:net"

/** A refused connection: the HTTP reply is 403 with `why` as its body; SOCKS replies 0x02, "connection not allowed
 *  by ruleset". */
export class Refusal {
  constructor(readonly why: string) {}
}

/** What the proxy decides for one connection. `G` is whatever `authorize` hands back (the proxy: the route's claim). */
export interface Gate<G> {
  /** The grant of the user and password the client sent (HTTP: `Proxy-Authorization: Basic`, SOCKS5: method 0x02),
   *  or null: HTTP 407, SOCKS auth failure. */
  authorize(user: string, password: string): G | null
  /** A connected socket to `host:port`, or a `Refusal`. Rejects when the dial fails: HTTP 502, SOCKS 0x05. It may
   *  take as long as a person does to answer; `signal` aborts once the client's socket closes. */
  open(grant: G, host: string, port: number, signal: AbortSignal): Promise<net.Socket | Refusal>
}

/** How long a client has to finish its request or handshake before the socket is closed. */
const HANDSHAKE_MS = 10_000
/** The most bytes of an HTTP request's head the proxy reads. */
const MAX_HEAD = 64 * 1024

/** Serves one accepted connection to its end: reads the first byte, speaks that protocol, asks `gate`, then pipes
 *  both ways. Absolute-URI HTTP serves one request per connection (sent upstream with `Connection: close`), so each
 *  request's host is asked. Never throws: a protocol error closes the socket. */
export function serve<G>(socket: net.Socket, gate: Gate<G>): void {
  socket.on("error", () => socket.destroy())
  socket.setTimeout(HANDSHAKE_MS, () => socket.destroy())
  const reader = new Reader(socket)
  void (async () => {
    const first = await reader.need(1)
    if (first === null) return socket.destroy()
    if (first[0] === 0x05) await socks(socket, reader, gate)
    else await http(socket, reader, gate)
  })().catch(() => socket.destroy())
}

/** Buffers what a socket sends until a handler has read its handshake, then hands the rest to a tunnel. Past
 *  `MAX_HEAD` unread bytes it stops reading, so a client can't fill the office's memory while its dial is pending. */
class Reader {
  #buffer = Buffer.alloc(0)
  #ended = false
  #wake: (() => void) | null = null
  readonly #socket: net.Socket
  readonly #onData = (chunk: Buffer) => {
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    if (this.#buffer.length > MAX_HEAD) this.#socket.pause()
    this.#wake?.()
  }
  readonly #onEnd = () => {
    this.#ended = true
    this.#wake?.()
  }

  constructor(socket: net.Socket) {
    this.#socket = socket
    socket.on("data", this.#onData)
    socket.once("end", this.#onEnd)
    socket.once("close", this.#onEnd)
  }

  /** The buffer once it holds at least `n` bytes, or null if the socket ends first. */
  async need(n: number): Promise<Buffer | null> {
    while (this.#buffer.length < n) {
      if (this.#ended) return null
      await new Promise<void>((resolve) => (this.#wake = resolve))
      this.#wake = null
    }
    return this.#buffer
  }

  /** Takes `n` bytes off the front. */
  take(n: number): Buffer {
    const taken = this.#buffer.subarray(0, n)
    this.#buffer = this.#buffer.subarray(n)
    return taken
  }

  /** The head up to `delimiter` (taken with it), or null if the socket ends first or the head passes `max`. */
  async until(delimiter: string, max: number): Promise<Buffer | null> {
    for (;;) {
      const at = this.#buffer.indexOf(delimiter)
      if (at !== -1) return this.take(at + delimiter.length).subarray(0, at)
      if (this.#buffer.length > max) return null
      if ((await this.need(this.#buffer.length + 1)) === null) return null
    }
  }

  /** Stops reading and returns what is buffered, for the tunnel to send first. */
  detach(): Buffer {
    this.#socket.off("data", this.#onData)
    this.#socket.off("end", this.#onEnd)
    this.#socket.off("close", this.#onEnd)
    this.#socket.pause()
    return this.take(this.#buffer.length)
  }
}

/** Pipes `client` and `upstream` both ways, `rest` (what the client sent past its handshake) first. */
function tunnel(client: net.Socket, upstream: net.Socket, rest: Buffer): void {
  const destroy = () => {
    client.destroy()
    upstream.destroy()
  }
  client.on("error", destroy)
  upstream.on("error", destroy)
  client.once("close", () => upstream.destroy())
  // `end`, not `destroy`, so what is still queued for the client reaches it.
  upstream.once("close", () => client.end())
  if (rest.length > 0) upstream.write(rest)
  client.pipe(upstream)
  upstream.pipe(client)
}

async function http<G>(socket: net.Socket, reader: Reader, gate: Gate<G>): Promise<void> {
  const head = await reader.until("\r\n\r\n", MAX_HEAD)
  if (head === null) return void socket.destroy()
  const [requestLine = "", ...headerLines] = head.toString("latin1").split("\r\n")
  const [method = "", target = "", version = ""] = requestLine.split(" ")
  if (!/^HTTP\/1\.[01]$/u.test(version)) return reply(socket, 400, "not an HTTP/1 proxy request")
  const grant = authorized(headerLines, gate)
  if (grant === null) return reply(socket, 407, "proxy authentication required", ['Proxy-Authenticate: Basic realm="opencorp"'])
  if (method === "CONNECT") {
    const where = hostPort(target)
    if (where === null) return reply(socket, 400, "CONNECT needs host:port")
    const upstream = await opened(socket, gate, grant, where.host, where.port)
    if (upstream === null) return
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    return tunnel(socket, upstream, reader.detach())
  }
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return reply(socket, 400, "not an absolute http:// URL")
  }
  if (url.protocol !== "http:") return reply(socket, 400, "not an absolute http:// URL")
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname
  const upstream = await opened(socket, gate, grant, host, url.port === "" ? 80 : Number(url.port))
  if (upstream === null) return
  // The URL's host was checked, so it replaces whatever `Host` the client sent.
  const dropped = /^(proxy-authorization|proxy-connection|connection|keep-alive|host):/iu
  const headers = [`Host: ${url.host}`, ...headerLines.filter((line) => !dropped.test(line)), "Connection: close"]
  upstream.write([`${method} ${url.pathname}${url.search} ${version}`, ...headers, "", ""].join("\r\n"), "latin1")
  tunnel(socket, upstream, reader.detach())
}

/** The grant of the request's `Proxy-Authorization: Basic`, or null. */
function authorized<G>(headerLines: readonly string[], gate: Gate<G>): G | null {
  for (const line of headerLines) {
    const match = /^proxy-authorization:\s*basic\s+(\S+)\s*$/iu.exec(line)
    if (match === null) continue
    const decoded = Buffer.from(match[1]!, "base64").toString("utf8")
    const colon = decoded.indexOf(":")
    if (colon === -1) return null
    return gate.authorize(decoded.slice(0, colon), decoded.slice(colon + 1))
  }
  return null
}

/** `host:port` or `[v6]:port` of a CONNECT target, brackets dropped. */
function hostPort(target: string): { host: string; port: number } | null {
  const colon = target.lastIndexOf(":")
  if (colon === -1) return null
  let host = target.slice(0, colon)
  const port = Number(target.slice(colon + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1)
  return host === "" ? null : { host, port }
}

/** What `gate` opens for the client on `socket`, which may wait for it as long as it takes. */
function open<G>(socket: net.Socket, gate: Gate<G>, grant: G, host: string, port: number): Promise<net.Socket | Refusal> {
  socket.setTimeout(0)
  const gone = new AbortController()
  if (socket.destroyed) gone.abort()
  else socket.once("close", () => gone.abort())
  return gate.open(grant, host, port, gone.signal)
}

/** The upstream `gate` opens, or null once the client has had its 403 or 502. */
async function opened<G>(
  socket: net.Socket,
  gate: Gate<G>,
  grant: G,
  host: string,
  port: number,
): Promise<net.Socket | null> {
  let upstream: net.Socket | Refusal
  try {
    upstream = await open(socket, gate, grant, host, port)
  } catch (error) {
    reply(socket, 502, `can't reach ${host}:${port} (${(error as NodeJS.ErrnoException).code ?? "error"})`)
    return null
  }
  if (upstream instanceof Refusal) {
    reply(socket, 403, upstream.why)
    return null
  }
  if (socket.destroyed) {
    upstream.destroy()
    return null
  }
  return upstream
}

const STATUS: Readonly<Record<number, string>> = {
  400: "Bad Request",
  403: "Forbidden",
  407: "Proxy Authentication Required",
  502: "Bad Gateway",
}

function reply(socket: net.Socket, status: number, body: string, headers: readonly string[] = []): void {
  const text = `${body}\n`
  socket.end(
    [
      `HTTP/1.1 ${status} ${STATUS[status]}`,
      "Content-Type: text/plain; charset=utf-8",
      `Content-Length: ${Buffer.byteLength(text)}`,
      "Connection: close",
      ...headers,
      "",
      text,
    ].join("\r\n"),
  )
}

/** SOCKS5 reply codes (RFC 1928). */
const SOCKS = { ok: 0x00, notAllowed: 0x02, refused: 0x05, command: 0x07, addressType: 0x08 } as const

async function socks<G>(socket: net.Socket, reader: Reader, gate: Gate<G>): Promise<void> {
  const greeting = await reader.need(2)
  if (greeting === null) return void socket.destroy()
  const count = greeting[1]!
  if ((await reader.need(2 + count)) === null) return void socket.destroy()
  const methods = reader.take(2 + count).subarray(2)
  if (!methods.includes(0x02)) return void socket.end(Buffer.from([0x05, 0xff]))
  socket.write(Buffer.from([0x05, 0x02]))
  const auth = await reader.need(2)
  if (auth === null || auth[0] !== 0x01) return void socket.destroy()
  const userLength = auth[1]!
  const withPassword = await reader.need(3 + userLength)
  if (withPassword === null) return void socket.destroy()
  const passwordLength = withPassword[2 + userLength]!
  if ((await reader.need(3 + userLength + passwordLength)) === null) return void socket.destroy()
  const credentials = reader.take(3 + userLength + passwordLength)
  const user = credentials.subarray(2, 2 + userLength).toString("utf8")
  const password = credentials.subarray(3 + userLength).toString("utf8")
  const grant = gate.authorize(user, password)
  if (grant === null) return void socket.end(Buffer.from([0x01, 0x01]))
  socket.write(Buffer.from([0x01, 0x00]))
  const request = await reader.need(5)
  if (request === null || request[0] !== 0x05) return void socket.destroy()
  if (request[1] !== 0x01) return socksReply(socket, SOCKS.command)
  const type = request[3]
  const address = type === 0x01 ? [4, 4] : type === 0x03 ? [5, request[4]!] : type === 0x04 ? [4, 16] : null
  if (address === null) return socksReply(socket, SOCKS.addressType)
  const [start, size] = address as [number, number]
  if ((await reader.need(start + size + 2)) === null) return void socket.destroy()
  const message = reader.take(start + size + 2)
  const bytes = message.subarray(start, start + size)
  const port = message.readUInt16BE(start + size)
  const host =
    type === 0x01
      ? [...bytes].join(".")
      : type === 0x03
        ? bytes.toString("utf8")
        : Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16)).join(":")
  let upstream: net.Socket | Refusal
  try {
    upstream = await open(socket, gate, grant, host, port)
  } catch {
    return socksReply(socket, SOCKS.refused)
  }
  if (upstream instanceof Refusal) return socksReply(socket, SOCKS.notAllowed)
  if (socket.destroyed) return void upstream.destroy()
  socket.write(Buffer.from([0x05, SOCKS.ok, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
  tunnel(socket, upstream, reader.detach())
}

function socksReply(socket: net.Socket, code: number): void {
  socket.end(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
}
