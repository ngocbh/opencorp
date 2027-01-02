/** The office proxy: the one way out of a terminal sandbox whose person has a host list, and of a person's browser
 *  (`browserLease`), which reaches what their commands do but the office's own ports.
 *
 *  One proxy per office. Each connection names its session and token as the proxy URL's user and password. Ported in
 *  trimmed form from sandbox-runtime @ 0bbebed (see `proxy_wire.ts`).
 *
 *  On macOS a route is a listener of its own, a TCP port on 127.0.0.1 that takes only that route's token and closes
 *  with it. A macOS command can read another's environment, its token included, so what keeps a token to its session
 *  is the port: Seatbelt lets a session's calls reach their own route's, and of the rest only what its list allows.
 *
 *  On Linux, where a command sees no other session's processes, every route shares one unix socket in `dir`, opened
 *  on the first route and closed on `stop`, which only a session's namespace holder reaches; a map keyed by token
 *  holds each route's claim (its session, grant and listeners), so two leases of one session never touch each other's
 *  entry. A route also holds the session's network namespace: one process group led by `unshare`, with lo up, a socat
 *  on 127.0.0.1 (the bridge) to the proxy's socket, and one socat per listed loopback address and port that reaches
 *  it through the bridge with a CONNECT (so the proxy still checks the list and the token). Each call joins it with
 *  nsenter.
 *
 *  Crash: the holder's group is a reaper row (`track`), which the next office's start-up reap kills; `dir` is emptied
 *  when the socket next opens, and a token that outlived its office matches nothing. */
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import dns from "node:dns"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { killGroup } from "../../util/proc.ts"
import { decide, decideBrowser, type HostGrant, loopbackPorts, type LoopbackTarget, loopbackTargets, pickAddresses, publicName } from "../../util/hosts.ts"
import { type Gate, Refusal, serve } from "./proxy_wire.ts"
import { SAFE_PATH, SandboxUnavailable } from "./run.ts"

/** How a call in the sandbox reaches the proxy. One shape on both platforms; built by the proxy, read by
 *  `scrubbedEnv` (the proxy variables), `seatbelt.profile` (the port) and `bwrap.command` (the namespace to join). */
export interface Route {
  /** The proxy URL's user: the session. */
  readonly session: string
  /** The proxy URL's password: 32 random bytes, base64url. In the call's env only: never argv, never a log. */
  readonly token: string
  /** The proxy's port on the call's 127.0.0.1: the route's own listener on macOS, the holder's bridge on Linux. */
  readonly port: number
  /** Linux: the holder whose network namespace the call joins, and the nsenter that joins it. macOS: null. */
  readonly join: { readonly pid: number; readonly nsenter: string } | null
}

/** A target the proxy refused a command, and why. */
export interface Blocked {
  /** `host:port` in canonical form (`decide`'s), so it is safe to show: never the client's own bytes. */
  readonly target: string
  /** `unlisted`: the host list doesn't name it, and the lease asks no one. `unasked`: the same, where the lease asks
   *  but not about this one. `refused`: a person said no to it. `unanswered`: a person was asked and hasn't answered.
   *  `closed`: a person was asked, and the question closed with no answer. `private`: it is listed or allowed, but
   *  resolved only to private or local addresses, which neither opens. */
  readonly reason: "unlisted" | "unasked" | "refused" | "unanswered" | "closed" | "private"
}

/** What came of asking a person about a host: `unasked` when nobody was, `closed` when their question closed before they
 *  answered it. */
export type HostAnswer = "allowed" | "refused" | "unanswered" | "closed" | "unasked"

/** How long a connection waits for its host's answer. */
export interface HostWait {
  /** Aborts once nothing waits any more: the client hung up, or its command was stopped. */
  readonly signal: AbortSignal
  readonly waitMs: number
  /** Called once the connection is about to wait on a card, raised now or open already: the card's id, who must
   *  answer it and when it was raised. Never called for a host answered with no wait. */
  onCard?(card: { id: string; addressee: string | null; since: string }): void
}

/** Asks a person whether the session's commands may reach `host`, a public name in canonical form; `signal` aborts
 *  once nothing waits for the answer. */
export type AskHost = (host: string, signal: AbortSignal) => Promise<HostAnswer>

/** One session's claim on the proxy, for the session's terminal pipes. Cheap to make: nothing happens until `route`. */
export interface Lease {
  /** The session's route, acquired on the first call and the same until `release`; a call after `release` acquires
   *  a fresh one (new token, new holder), as does one after a Linux holder died. Concurrent calls share one
   *  acquisition. Rejects with `NoRoute` when the proxy can't serve it (stopped, or Linux lacking a program the
   *  holder needs, or a holder that didn't start). */
  route(): Promise<Route>
  /** Calls `listener` with each target refused on the lease's route, a route taken after `release` included, before
   *  the command that asked hears of it; returns the listener's removal. A request that names no valid host, or the
   *  proxy's own port, is refused unheard. */
  onBlocked(listener: (blocked: Blocked) => void): () => void
  /** Resolves once no connection on the lease's route waits for a person's answer, or after `HANG_UP_MS`. A command's
   *  end can be seen before the hang-up of its connections, whose refusals the listeners have heard by then. */
  hangUps(): Promise<void>
  /** Ends the session's route: on macOS closes its listener and that listener's connections; on Linux forgets its
   *  token, kills its holder's group, and removes its reaper row and auth file. Idempotent; a no-op for a session
   *  never routed. Waits for an acquisition in flight, then ends it. */
  release(): Promise<void>
}

/** The proxy can't route a session's calls; the call fails closed, as when the sandbox can't run. */
export class NoRoute extends SandboxUnavailable {
  override name = "NoRoute"
}

/** The programs a Linux route needs: the holder's, and the nsenter each call joins it with. */
export const HOLDER_TOOLS = ["socat", "unshare", "nsenter", "ip"] as const

export interface ProxyOptions {
  /** A private folder of the office's: the Linux socket and the holders' auth files. Asked for, emptied and made 0700
   *  only as that socket opens, so one that can't be had fails a route, never the office's start. Short, as a unix
   *  socket's path must be. */
  dir(): string
  /** Default `process.platform`. */
  readonly platform?: string
  /** `HOLDER_TOOLS`, as the office resolved them; unused on macOS. */
  readonly tools: { readonly [K in (typeof HOLDER_TOOLS)[number]]?: string }
  /** Records a holder's group for the start-up reaper; returns its removal. */
  track(session: string, pid: number): () => void
  /** Resolves a name for the guard; tests pass a stand-in. Default `dns.lookup(name, { all: true })`. */
  readonly lookup?: (name: string) => Promise<readonly string[]>
  /** Connects to a checked address; tests pass a stand-in. Default `net.connect`. */
  readonly connect?: (address: string, port: number) => net.Socket
  /** The office's own TCP ports on this machine now (HQ's web port), which no browser route reaches. Default none. */
  readonly closed?: () => readonly number[]
  /** Error types only, never a token or a URL with one. */
  log(line: string): void
}

/** A listening server. `close` stops it and destroys its open connections. */
interface Listener {
  readonly server: net.Server
  close(): Promise<void>
}

/** What a lease's route serves: the session and grant `lease` was given, and who hears its refusals. */
interface Claim {
  readonly session: string
  /** Null only for a browser's route whose person reaches every host. */
  readonly grant: HostGrant | null
  /** A browser's route (`browserLease`): decided by `decideBrowser`, and shut out of the office's own ports. */
  readonly browser: boolean
  readonly ask: AskHost | undefined
  readonly listeners: ReadonlySet<(blocked: Blocked) => void>
  /** The asks that wait for an answer now. */
  readonly asking: Set<Promise<HostAnswer>>
}

/** One acquired route and how to end it. */
interface Held {
  readonly route: Route
  end(): void | Promise<void>
}

/** How long a Linux holder has to say it is ready. */
const HOLDER_READY_MS = 5_000
/** How long a dial has to connect, at whichever of a name's addresses. */
const DIAL_MS = 10_000
/** How long an address has to connect before the next is tried beside it (RFC 8305's recommended delay). */
const NEXT_DIAL_MS = 250
/** How long an ended command's connections have to be seen hanging up. */
const HANG_UP_MS = 250
/** The most of a name's addresses one dial tries. */
const MAX_ADDRESSES = 8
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
  /** macOS: the port of each route's listener. */
  readonly #ports = new Set<number>()
  /** Linux: the listener every route shares, on the unix socket at `path`. */
  #shared: Promise<Listener & { readonly path: string }> | null = null
  /** Linux: each route's claim, by token. */
  readonly #tokens = new Map<string, Claim>()
  /** The release of each lease holding or acquiring a route, for `stop`. */
  readonly #live = new Set<() => Promise<void>>()
  #stopped = false

  constructor(options: ProxyOptions) {
    this.#options = options
    this.#platform = options.platform ?? process.platform
  }

  /** `session`'s lease under `grant`. With `ask`, a connection to a public name the grant doesn't list waits for its
   *  answer, and only an allow looks the name up: a lookup alone can carry data out. */
  lease(session: string, grant: HostGrant, ask?: AskHost): Lease {
    return this.#lease({ session, grant, browser: false, ask, listeners: new Set(), asking: new Set() })
  }

  /** `session`'s lease for its browser, which reaches what the person's commands do: `grant`'s hosts, every loopback
   *  port too with its `localhost` (a command reaches those directly, past the proxy), or with no grant (`null`,
   *  `network: true`) every host. Never the office's own ports on this machine (`ProxyOptions.closed`), and never
   *  asked about: a host off the list is refused. On Linux its namespace has the bridge and no forward: the browser
   *  loads a loopback page through the proxy, as it loads every host. */
  browserLease(session: string, grant: HostGrant | null): Lease {
    return this.#lease({ session, grant, browser: true, ask: undefined, listeners: new Set(), asking: new Set() })
  }

  #lease(claim: Claim & { readonly listeners: Set<(blocked: Blocked) => void> }): Lease {
    let held: Promise<Held> | null = null
    const { listeners } = claim
    const release = async () => {
      const current = held
      held = null
      this.#live.delete(release)
      if (current !== null) await (await current.catch(() => null))?.end()
    }
    const route = () => {
      if (held === null) {
        const acquiring = this.#acquire(claim, () => {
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
    const onBlocked = (listener: (blocked: Blocked) => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    }
    const hangUps = async () => {
      if (claim.asking.size === 0) return
      let timer: NodeJS.Timeout | undefined
      const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, HANG_UP_MS)))
      await Promise.race([Promise.all(claim.asking), limit])
      clearTimeout(timer)
    }
    return { route, onBlocked, hangUps, release }
  }

  /** Releases every held route, closes Linux's socket and removes `dir`. After `stop`, `route` rejects `NoRoute`.
   *  Idempotent. */
  async stop(): Promise<void> {
    this.#stopped = true
    await Promise.all([...this.#live].map((release) => release()))
    const opening = this.#shared
    this.#shared = null
    const shared = await opening?.catch(() => null)
    if (!shared) return
    await shared.close()
    fs.rmSync(path.dirname(shared.path), { recursive: true, force: true })
  }

  /** A route's acquisition; on Linux its holder's own end calls `lost`. */
  async #acquire(claim: Claim, lost: () => void): Promise<Held> {
    if (this.#stopped) throw new NoRoute("the office proxy has stopped")
    const token = randomBytes(32).toString("base64url")
    if (this.#platform === "darwin") return this.#ownPort(claim, token)
    if (this.#platform.startsWith("linux")) return this.#ownNamespace(claim, token, lost)
    throw new NoRoute(`no office proxy for platform ${JSON.stringify(this.#platform)}`)
  }

  /** A macOS route: a listener on a port of its own that takes only `token`. */
  async #ownPort(claim: Claim, token: string): Promise<Held> {
    const listener = await this.#listen({ host: "127.0.0.1", port: 0 }, (user, password) =>
      user === claim.session && password === token ? claim : null,
    ).catch(cantListen)
    const { port } = listener.server.address() as net.AddressInfo
    this.#ports.add(port)
    const end = () => {
      this.#ports.delete(port)
      return listener.close()
    }
    if (this.#stopped) {
      await end()
      throw new NoRoute("the office proxy has stopped")
    }
    return { route: { session: claim.session, token, port, join: null }, end }
  }

  /** A Linux route: the shared socket, and the holder of the session's namespace. */
  async #ownNamespace(claim: Claim, token: string, lost: () => void): Promise<Held> {
    const missing = HOLDER_TOOLS.filter((name) => this.#options.tools[name] === undefined)
    if (missing.length > 0) throw new NoRoute(`a host list needs ${missing.join(", ")}, which this machine lacks`)
    const opening = (this.#shared ??= this.#openShared())
    const shared = await opening.catch((error: unknown) => {
      if (this.#shared === opening) this.#shared = null
      return cantListen(error)
    })
    if (this.#stopped) throw new NoRoute("the office proxy has stopped")
    // A browser reaches loopback through the proxy, which decides each port, so its namespace forwards none.
    const forwarded = claim.browser ? null : claim.grant
    const held = await this.#holder(claim.session, forwarded, token, shared.path, lost)
    this.#tokens.set(token, claim)
    return {
      route: held.route,
      end: () => {
        this.#tokens.delete(token)
        return held.end()
      },
    }
  }

  async #openShared(): Promise<Listener & { readonly path: string }> {
    const dir = this.#options.dir()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
    const socket = path.join(dir, "proxy.sock")
    const listener = await this.#listen({ path: socket }, (user, password) => {
      const claim = this.#tokens.get(password)
      return claim !== undefined && claim.session === user ? claim : null
    })
    return { ...listener, path: socket }
  }

  /** Serves the proxy at `where`, each connection under the claim `authorize` gives it. */
  async #listen(where: net.ListenOptions, authorize: Gate<Claim>["authorize"]): Promise<Listener> {
    const gate: Gate<Claim> = { authorize, open: (claim, host, port, signal) => this.#dial(claim, host, port, signal) }
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
      serve(socket, gate)
    })
    server.on("error", (error) => this.#options.log(`office proxy listener error (${errorType(error)})`))
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(where, () => {
        server.off("error", reject)
        resolve()
      })
    })
    const close = () => {
      for (const socket of sockets) socket.destroy()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }
    return { server, close }
  }

  /** A connected socket to what `claim`'s grant, or the person its ask reaches, lets `host:port` reach, or a `Refusal`,
   *  which its listeners hear, also when the client hung up (`signal`) before the answer. */
  async #dial(claim: Claim, host: string, port: number, signal: AbortSignal): Promise<net.Socket | Refusal> {
    // Only a browser's claim has no grant.
    let verdict = claim.grant === null || claim.browser ? decideBrowser(claim.grant, host, port) : decide(claim.grant, host, port)
    const blocked = (target: string, reason: Blocked["reason"], why: string) => {
      for (const listener of claim.listeners) listener({ target, reason })
      return new Refusal(why)
    }
    if (verdict.kind === "refuse") {
      const { target, why } = verdict
      if (target === null) return new Refusal(why)
      if (claim.ask === undefined) return blocked(target, "unlisted", why)
      const name = publicName(host)
      let answer: HostAnswer = "unasked"
      if (name !== null) {
        const asking = this.#asked(claim.ask, name, signal)
        claim.asking.add(asking)
        answer = await asking
        claim.asking.delete(asking)
      }
      if (answer !== "allowed") return blocked(target, answer, why)
      verdict = { kind: "resolve", name: name! }
    }
    let addresses: readonly string[]
    if (verdict.kind === "dial") {
      const { address } = verdict
      addresses = [address]
      const loopback = address === "::1" || address.startsWith("127.")
      if (loopback && this.#ports.has(port)) return new Refusal(`${host}:${port} is the office proxy`)
    } else {
      const lookup = this.#options.lookup ?? lookupAll
      const found = await lookup(verdict.name)
      const picked = verdict.every ? found.filter((address) => net.isIP(address) !== 0) : pickAddresses(found, ownAddresses())
      if (picked === null) {
        return blocked(`${verdict.name}:${port}`, "private", `${verdict.name} resolved to a private or local address`)
      }
      addresses = picked.slice(0, MAX_ADDRESSES)
    }
    if (claim.browser && (this.#options.closed?.() ?? []).includes(port)) {
      // Whatever named it: an address, or a name that resolves here.
      const own = ownAddresses()
      const here = (address: string) => address === "::1" || address.startsWith("127.") || own.has(address)
      if (addresses.length > 0 && addresses.every(here)) return new Refusal(`${host}:${port} is the office's own port`)
      addresses = addresses.filter((address) => !here(address))
    }
    const connect = this.#options.connect ?? defaultConnect
    return connected(addresses, (address) => connect(address, port))
  }

  /** What `ask` answers for `name`; one that fails asked no one. */
  async #asked(ask: AskHost, name: string, signal: AbortSignal): Promise<HostAnswer> {
    try {
      return await ask(name, signal)
    } catch (error) {
      this.#options.log(`office proxy: a host can't be asked about (${errorType(error)})`)
      return "unasked"
    }
  }

  /** Starts `session`'s namespace holder and waits for it to say it is ready; `NoRoute` if it doesn't. */
  async #holder(session: string, grant: HostGrant | null, token: string, socket: string, lost: () => void): Promise<Held> {
    const { tools, track, log } = this.#options
    const targets = grant === null ? [] : loopbackTargets(grant)
    const listed = grant === null ? [] : loopbackPorts(grant)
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

function cantListen(error: unknown): never {
  throw new NoRoute(`the office proxy can't listen (${errorType(error)})`)
}

async function lookupAll(name: string): Promise<readonly string[]> {
  const found = await dns.promises.lookup(name, { all: true })
  return found.map((entry) => entry.address)
}

function defaultConnect(address: string, port: number): net.Socket {
  return net.connect({ host: address, port })
}

/** The first socket to connect of those `connect` opens to `addresses`, each opened once one before it fails or
 *  `NEXT_DIAL_MS` passes; the others are destroyed. Rejects with the last error once every one failed, or after
 *  `DIAL_MS`. */
function connected(addresses: readonly string[], connect: (address: string) => net.Socket): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const waiting = [...addresses]
    const pending = new Set<net.Socket>()
    let nextTimer: NodeJS.Timeout | undefined
    const finish = () => {
      clearTimeout(limit)
      clearTimeout(nextTimer)
      for (const socket of pending) socket.destroy()
      pending.clear()
    }
    const limit = setTimeout(() => {
      finish()
      reject(Object.assign(new Error("connect timed out"), { code: "ETIMEDOUT" }))
    }, DIAL_MS)
    const next = () => {
      clearTimeout(nextTimer)
      const socket = connect(waiting.shift()!)
      pending.add(socket)
      if (waiting.length > 0) nextTimer = setTimeout(next, NEXT_DIAL_MS)
      socket.once("connect", () => {
        if (!pending.delete(socket)) return
        finish()
        resolve(socket)
      })
      // Stays on, so a destroyed socket's late error is never unhandled.
      socket.on("error", (error) => {
        if (!pending.delete(socket)) return
        if (waiting.length > 0) return next()
        if (pending.size > 0) return
        finish()
        reject(error)
      })
    }
    next()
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
