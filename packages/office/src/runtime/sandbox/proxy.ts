/** The office proxy: the one way out of a terminal sandbox whose person has a host list.
 *
 *  One proxy per office, one listener, one map. The listener opens on the first route and closes on `stop`: a TCP
 *  port on 127.0.0.1 on macOS, which Seatbelt lets a call reach and nothing else; a unix socket in `dir` on Linux,
 *  which only a session's namespace holder reaches. Each connection names its session and token as the proxy URL's
 *  user and password; the map, keyed by token, holds each route's session and grant, so two leases of one session
 *  never touch each other's entry. Ported in trimmed form from sandbox-runtime @ 0bbebed (see `proxy_wire.ts`).
 *
 *  On Linux a route also holds the session's network namespace: one process group led by `unshare`, with lo up, a
 *  socat on 127.0.0.1:3128 (the bridge) to the proxy's socket, and one socat per listed loopback address and port that
 *  reaches it through the bridge with a CONNECT (so the proxy still checks the list and the token). Each call joins it with
 *  nsenter. On macOS a route is the map entry alone.
 *
 *  Crash: the holder's group is a reaper row (`track`), which the next office's start-up reap kills; `dir` is emptied
 *  when the listener next opens, and a token that outlived its office matches nothing. */
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import dns from "node:dns"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { killGroup } from "../../util/proc.ts"
import { decide, type HostGrant, loopbackPorts, type LoopbackTarget, loopbackTargets, pickAddress } from "../../util/hosts.ts"
import { type Gate, Refusal, serve } from "./proxy_wire.ts"
import { SAFE_PATH, SandboxUnavailable } from "./run.ts"

/** How a call in the sandbox reaches the proxy. One shape on both platforms; built by the proxy, read by
 *  `scrubbedEnv` (the proxy variables), `seatbelt.profile` (the port) and `bwrap.command` (the namespace to join). */
export interface Route {
  /** The proxy URL's user: the session. */
  readonly session: string
  /** The proxy URL's password: 32 random bytes, base64url. In the call's env only: never argv, never a log. */
  readonly token: string
  /** The proxy's port on the call's 127.0.0.1: the listener's own on macOS, the holder's bridge on Linux. */
  readonly port: number
  /** Linux: the holder whose network namespace the call joins, and the nsenter that joins it. macOS: null. */
  readonly join: { readonly pid: number; readonly nsenter: string } | null
}

/** One session's claim on the proxy, for the session's terminal pipes. Cheap to make: nothing happens until `route`. */
export interface Lease {
  /** The session's route, acquired on the first call and the same until `release`; a call after `release` acquires
   *  a fresh one (new token, new holder), as does one after a Linux holder died. Concurrent calls share one
   *  acquisition. Rejects with `NoRoute` when the proxy can't serve it (stopped, or Linux lacking a program the
   *  holder needs, or a holder that didn't start). */
  route(): Promise<Route>
  /** Ends the session's route: forgets its token, kills its holder's group, removes its reaper row and auth file.
   *  Idempotent; a no-op for a session never routed. Waits for an acquisition in flight, then ends it. */
  release(): Promise<void>
}

/** The proxy can't route a session's calls; the call fails closed, as when the sandbox can't run. */
export class NoRoute extends SandboxUnavailable {
  override name = "NoRoute"
}

/** The programs a Linux holder runs. */
export const HOLDER_TOOLS = ["socat", "unshare", "nsenter", "ip"] as const

export interface ProxyOptions {
  /** A private folder of the office's: the Linux socket and the holders' auth files. Asked for, emptied and made 0700
   *  only as the listener opens on Linux, so one that can't be had fails a route, never the office's start. Short, as
   *  a unix socket's path must be. */
  dir(): string
  /** Default `process.platform`. */
  readonly platform?: string
  /** The programs a Linux holder runs, as the office resolved them; unused on macOS. */
  readonly tools: { readonly [K in (typeof HOLDER_TOOLS)[number]]?: string }
  /** Records a holder's group for the start-up reaper; returns its removal. */
  track(session: string, pid: number): () => void
  /** Resolves a name for the guard; tests pass a stand-in. Default `dns.lookup(name, { all: true })`. */
  readonly lookup?: (name: string) => Promise<readonly string[]>
  /** Connects to a checked address; tests pass a stand-in. Default `net.connect`. */
  readonly connect?: (address: string, port: number) => net.Socket
  /** Error types only, never a token or a URL with one. */
  log(line: string): void
}

/** The listener: a TCP port on macOS, a unix socket on Linux. */
type Door = { readonly server: net.Server; readonly port: number | null; readonly socket: string | null }

/** One acquired route and how to end it. */
interface Held {
  readonly route: Route
  end(): void
}

/** How long a Linux holder has to say it is ready. */
const HOLDER_READY_MS = 5_000
/** How long a dial has to connect. */
const DIAL_MS = 10_000
/** The holder's bridge to the proxy, on the namespace's own 127.0.0.1: this port, or the next the list leaves free. */
const BRIDGE_PORT = 3128

// The Linux holder: lo up, the bridge to the proxy's socket, one forward per listed loopback address and port through
// the bridge (the token from a 0600 file, never argv), then "ready" once each listens, and a sleep that holds the
// namespace. Its arguments: ip, socat, the proxy's socket, the auth file, the bridge's port, then three per forward:
// its socat listener, its CONNECT target, and the line /proc/net/tcp or tcp6 shows once it listens.
const HOLDER_SCRIPT = `ip=$1 socat=$2 sock=$3 auth=$4 bridge=$5; shift 5
listening() {
  i=0
  until cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -q "$1"; do
    i=$((i+1)); [ "$i" -gt 200 ] && exit 1; sleep 0.02
  done
}
"$ip" link set lo up || exit 1
"$socat" TCP4-LISTEN:"$bridge",bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:"$sock" &
listening "$(printf ':%04X 0*:0000 0A' "$bridge")"
while [ $# -gt 0 ]; do
  "$socat" "$1" "PROXY:127.0.0.1:$2,proxyport=$bridge,proxy-authorization-file=$auth" &
  listening "$3"
  shift 3
done
echo ready
exec sleep infinity`

/** The holder script's three arguments for one forward (see `HOLDER_SCRIPT`). */
function forward({ address, family, port }: LoopbackTarget): string[] {
  const host = family === 6 ? `[${address}]` : address
  const remote = "0".repeat(family === 6 ? 32 : 8)
  const listens = `:${port.toString(16).toUpperCase().padStart(4, "0")} ${remote}:0000 0A`
  return [`TCP${family}-LISTEN:${port},bind=${host},fork,reuseaddr`, `${host}:${port}`, listens]
}

/** The office's proxy (see the module). */
export class OfficeProxy {
  readonly #options: ProxyOptions
  readonly #platform: string
  readonly #tokens = new Map<string, { readonly session: string; readonly grant: HostGrant }>()
  /** The release of each lease holding or acquiring a route, for `stop`. */
  readonly #live = new Set<() => Promise<void>>()
  readonly #sockets = new Set<net.Socket>()
  #door: Promise<Door> | null = null
  #stopped = false

  constructor(options: ProxyOptions) {
    this.#options = options
    this.#platform = options.platform ?? process.platform
  }

  /** `session`'s lease under `grant`. */
  lease(session: string, grant: HostGrant): Lease {
    let held: Promise<Held> | null = null
    const release = async () => {
      const current = held
      held = null
      this.#live.delete(release)
      if (current !== null) (await current.catch(() => null))?.end()
    }
    const route = () => {
      if (held === null) {
        const acquiring = this.#acquire(session, grant, () => {
          if (held === acquiring) void release()
        })
        held = acquiring
        this.#live.add(release)
        acquiring.catch(() => {
          if (held !== acquiring) return
          held = null
          this.#live.delete(release)
        })
      }
      return held.then((h) => h.route)
    }
    return { route, release }
  }

  /** Releases every held route, closes the listener and empties `dir`. After `stop`, `route` rejects `NoRoute`.
   *  Idempotent. */
  async stop(): Promise<void> {
    this.#stopped = true
    await Promise.all([...this.#live].map((release) => release()))
    const door = this.#door
    this.#door = null
    if (door === null) return
    const opened = await door.catch(() => null)
    if (opened === null) return
    for (const socket of this.#sockets) socket.destroy()
    await new Promise<void>((resolve) => opened.server.close(() => resolve()))
    if (opened.socket !== null) fs.rmSync(path.dirname(opened.socket), { recursive: true, force: true })
  }

  /** A route's acquisition: the door, a token, and on Linux the holder, whose own end calls `lost`. */
  async #acquire(session: string, grant: HostGrant, lost: () => void): Promise<Held> {
    if (this.#stopped) throw new NoRoute("the office proxy has stopped")
    const linux = this.#platform.startsWith("linux")
    if (linux) {
      const missing = HOLDER_TOOLS.filter((name) => this.#options.tools[name] === undefined)
      if (missing.length > 0) throw new NoRoute(`a host list needs ${missing.join(", ")}, which this machine lacks`)
    } else if (this.#platform !== "darwin") {
      throw new NoRoute(`no office proxy for platform ${JSON.stringify(this.#platform)}`)
    }
    const opening = (this.#door ??= this.#open(linux))
    const door = await opening.catch((error: unknown) => {
      // Forgotten, so the next route tries again.
      if (this.#door === opening) this.#door = null
      throw new NoRoute(`the office proxy can't listen (${errorType(error)})`)
    })
    if (this.#stopped) throw new NoRoute("the office proxy has stopped")
    const token = randomBytes(32).toString("base64url")
    if (!linux) {
      this.#tokens.set(token, { session, grant })
      return { route: { session, token, port: door.port!, join: null }, end: () => this.#tokens.delete(token) }
    }
    const held = await this.#holder(session, grant, token, door.socket!, lost)
    this.#tokens.set(token, { session, grant })
    return {
      route: held.route,
      end: () => {
        this.#tokens.delete(token)
        held.end()
      },
    }
  }

  async #open(linux: boolean): Promise<Door> {
    const gate: Gate<{ session: string; grant: HostGrant }> = {
      authorize: (user, password) => {
        const entry = this.#tokens.get(password)
        return entry !== undefined && entry.session === user ? entry : null
      },
      open: (entry, host, port) => this.#dial(entry.grant, host, port),
    }
    const server = net.createServer((socket) => {
      this.#sockets.add(socket)
      socket.once("close", () => this.#sockets.delete(socket))
      serve(socket, gate)
    })
    server.on("error", (error) => this.#options.log(`office proxy listener error (${errorType(error)})`))
    if (!linux) {
      await listen(server, (done) => server.listen(0, "127.0.0.1", done))
      return { server, port: (server.address() as net.AddressInfo).port, socket: null }
    }
    const dir = this.#options.dir()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
    const socket = path.join(dir, "proxy.sock")
    await listen(server, (done) => server.listen(socket, done))
    return { server, port: null, socket }
  }

  /** A connected socket to what `grant` lets `host:port` reach, or a `Refusal`. */
  async #dial(grant: HostGrant, host: string, port: number): Promise<net.Socket | Refusal> {
    const verdict = decide(grant, host, port)
    if (verdict.kind === "refuse") return new Refusal(verdict.why)
    let address: string
    if (verdict.kind === "dial") {
      address = verdict.address
      if (await this.#isDoor(address, port)) return new Refusal(`${host}:${port} is the office proxy`)
    } else {
      const lookup = this.#options.lookup ?? lookupAll
      const picked = pickAddress(await lookup(verdict.name), ownAddresses())
      if (picked === null) return new Refusal(`${verdict.name} resolved to a private or local address`)
      address = picked
    }
    return connected((this.#options.connect ?? defaultConnect)(address, port))
  }

  async #isDoor(address: string, port: number): Promise<boolean> {
    const door = this.#door === null ? null : await this.#door.catch(() => null)
    return door?.port === port && (address === "::1" || address.startsWith("127."))
  }

  /** Starts `session`'s namespace holder and waits for it to say it is ready; `NoRoute` if it doesn't. */
  async #holder(session: string, grant: HostGrant, token: string, socket: string, lost: () => void): Promise<Held> {
    const { tools, track, log } = this.#options
    const targets = loopbackTargets(grant)
    const listed = loopbackPorts(grant)
    let bridge = BRIDGE_PORT
    while (listed.includes(bridge)) bridge += 1
    const auth = path.join(path.dirname(socket), `${randomBytes(8).toString("hex")}.auth`)
    if (targets.length > 0) fs.writeFileSync(auth, `${session}:${token}`, { mode: 0o600, flag: "wx" })
    const removeAuth = () => fs.rmSync(auth, { force: true })
    const args = ["--user", "--map-current-user", "--net", "--keep-caps", "--", "/bin/sh", "-c", HOLDER_SCRIPT, "sh"]
    let child: ReturnType<typeof spawn>
    try {
      const given = [tools.ip!, tools.socat!, socket, auth, String(bridge), ...targets.flatMap(forward)]
      child = spawn(tools.unshare!, [...args, ...given], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: SAFE_PATH },
      })
    } catch (error) {
      removeAuth()
      throw new NoRoute(`the session's network namespace didn't start (${errorType(error)})`)
    }
    const pid = child.pid
    if (pid === undefined) {
      removeAuth()
      const error = await new Promise<Error>((resolve) => child.once("error", resolve))
      throw new NoRoute(`the session's network namespace didn't start (${errorType(error)})`)
    }
    let untrack: () => void = () => {}
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      killGroup(pid)
      untrack()
      removeAuth()
    }
    let stderr = ""
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString("utf8")
    })
    child.on("error", () => {})
    try {
      untrack = track(session, pid)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new NoRoute("the session's network namespace wasn't ready in time")), HOLDER_READY_MS)
        let out = ""
        child.stdout!.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8")
          if (out.includes("ready\n")) {
            clearTimeout(timer)
            resolve()
          }
        })
        child.once("exit", () => {
          clearTimeout(timer)
          const why = stderr.trim().split("\n").at(-1)?.slice(0, 200) ?? ""
          reject(new NoRoute(`the session's network namespace didn't start${why === "" ? "" : `: ${why}`}`))
        })
      })
    } catch (error) {
      end()
      log(`office proxy: a session's network namespace didn't start (${errorType(error)})`)
      throw error
    }
    child.once("exit", () => {
      if (!ended) {
        log("office proxy: a session's network namespace ended on its own")
        lost()
      }
    })
    return { route: { session, token, port: bridge, join: { pid, nsenter: tools.nsenter! } }, end }
  }
}

function listen(server: net.Server, start: (done: () => void) => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    start(() => {
      server.off("error", reject)
      resolve()
    })
  })
}

async function lookupAll(name: string): Promise<readonly string[]> {
  const found = await dns.promises.lookup(name, { all: true })
  return found.map((entry) => entry.address)
}

function defaultConnect(address: string, port: number): net.Socket {
  return net.connect({ host: address, port })
}

/** `socket` once connected; rejects with its error, or after `DIAL_MS`. */
function connected(socket: net.Socket): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy()
      reject(Object.assign(new Error("connect timed out"), { code: "ETIMEDOUT" }))
    }, DIAL_MS)
    socket.once("connect", () => {
      clearTimeout(timer)
      // The tunnel adds its own handler; until then an error must not go unhandled.
      socket.on("error", () => {})
      resolve(socket)
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/** This machine's interface addresses, which a resolved name may not reach. */
function ownAddresses(): ReadonlySet<string> {
  try {
    return new Set(
      Object.values(os.networkInterfaces())
        .flat()
        .flatMap((entry) => (entry ? [entry.address] : [])),
    )
  } catch {
    return new Set()
  }
}

function errorType(error: unknown): string {
  if (error instanceof Error) return (error as NodeJS.ErrnoException).code ?? error.name
  return typeof error
}
