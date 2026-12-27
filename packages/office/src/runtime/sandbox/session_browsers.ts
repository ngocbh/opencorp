/** The office's browser for a harness's sessions: whether a session gets one, the route it holds through the office
 *  proxy for as long as it lives, and the Chromium a killed server left behind. Codex's and Claude Code's sessions
 *  each have one of these. */
import fs from "node:fs"
import path from "node:path"
import { type HostGrant, showRule } from "../../util/hosts.ts"
import { BROWSER_SERVER, type BrowserInstall, type BrowserStart, reapBrowsers } from "./browser.ts"
import type { EmployeePermission } from "./harness_profile.ts"
import type { Lease, OfficeProxy } from "./proxy.ts"

/** What a harness's sessions hand their browsers. */
export interface SessionBrowsersOptions {
  /** Names the sessions in the log. */
  harness: "claude" | "codex"
  platform: NodeJS.Platform
  /** The office's proxy, which leases a browser's route; read when a session starts, since it is set after the
   *  sessions are made. */
  proxy: () => Partial<Pick<OfficeProxy, "browserLease">> | undefined
  /** The installed browser, or null for none. */
  install: () => BrowserInstall | null
  /** Where the browser is installed, for the log. */
  installRoot: string
  /** The Bun that runs the browser's server. */
  runtime: () => string
  /** The harness's MCP folder in the office's home, which holds a folder per session. */
  mcpRoot: () => string
  /** `ps`, as the daemon resolved it; with none, nothing is reaped. */
  ps: string | undefined
  log: (line: string) => void
}

/** What one start of a session's browser server is given, besides its folders. */
export type SessionBrowser = Pick<BrowserStart, "install" | "runtime" | "route" | "platform">

/** The most of a host list a note names. */
const HOSTS_SHOWN = 20

/** What a harness is told of its session's browser, for `person` whose network is `network`: that it starts empty,
 *  what it reaches, and that a page on any other host fails with a connection error that is the office's refusal,
 *  with the setting the owner changes. Chromium shows only a tunnel error for a refused HTTPS host, so nothing in a
 *  tool's result says why. */
export function browserNote(person: string, network: true | HostGrant): string {
  const tools = `You have a browser: the ${BROWSER_SERVER} tools. It starts empty each time and is signed in nowhere.`
  if (network === true) {
    return `${tools} It reaches every host but the office's own ports on this machine, and opens no file:// address.`
  }
  const rules = network.rules.map(showRule)
  const more = rules.length - HOSTS_SHOWN
  const listed = rules.slice(0, HOSTS_SHOWN).join(", ") + (more > 0 ? ` and ${more} more` : "")
  const local = "apps on this machine's localhost"
  const reaches = [...(rules.length > 0 ? [listed] : []), ...(network.localhost ? [local] : [])].join(", and ")
  return [
    tools,
    `It reaches only what @${person}'s host list does: ${reaches}. It opens no file:// address.`,
    "A page on any other host fails with a connection error such as net::ERR_TUNNEL_CONNECTION_FAILED: that is the",
    "office refusing the host, not an outage, so don't retry it.",
    `The owner can add hosts under permissions.network.hosts in people/${person}/person.yaml, for new chats.`,
  ].join(" ")
}

export class SessionBrowsers {
  readonly #o: SessionBrowsersOptions
  /** Each live session's route for its browser. */
  readonly #routes = new Map<string, Lease>()

  constructor(options: SessionBrowsersOptions) {
    this.#o = options
  }

  /** The browser for one start of session `sessionId`, whose employee `person` has `permission`: the installed
   *  browser, the Bun to run its server, the platform whose sandbox it starts in, and the session's route through the
   *  office proxy, which reaches what the employee's network does (every host, or their host list) and is leased once
   *  for the session. Null where the permission grants none (`tools: [browser]`), and, with a log line saying why,
   *  where the session gets none: off macOS and Linux, a network that reaches nothing, no proxy, no browser installed,
   *  or no route (on Linux, a machine without the programs a route's namespace needs). */
  async start(sessionId: string, person: string, permission: EmployeePermission): Promise<SessionBrowser | null> {
    if (permission.browser !== true) return null
    const none = (why: string) => {
      this.#o.log(`${this.#o.harness} session ${sessionId}: @${person} is granted browser but gets none: ${why}`)
      return null
    }
    if (this.#o.platform !== "darwin" && this.#o.platform !== "linux") return none("it works on macOS and Linux only")
    const { network } = permission
    if (network === false) return none("their network reaches nothing")
    const proxy = this.#o.proxy()
    const lease = proxy?.browserLease
    if (lease === undefined) return none("the office proxy isn't running")
    const install = this.#o.install()
    if (install === null) {
      return none(`no browser is installed in ${this.#o.installRoot}; run \`opencorp browser install\``)
    }
    // One the session already holds was killed with its harness: nothing of it may outlive this start.
    this.reap(sessionId)
    let held = this.#routes.get(sessionId)
    if (held === undefined) {
      held = lease.call(proxy, sessionId, network === true ? null : network)
      this.#routes.set(sessionId, held)
    }
    try {
      return { install, runtime: this.#o.runtime(), route: await held.route(), platform: this.#o.platform }
    } catch (error) {
      return none(`the office proxy gave it no route (${error instanceof Error ? error.name : typeof error})`)
    }
  }

  /** Kills the Chromium the browser of session `sessionId` left running, if its server didn't close it. */
  reap(sessionId: string): void {
    const { ps } = this.#o
    if (ps === undefined) return
    try {
      reapBrowsers(path.join(fs.realpathSync(this.#o.mcpRoot()), sessionId), ps)
    } catch (error) {
      const why = error instanceof Error ? error.name : typeof error
      this.#o.log(`${this.#o.harness} session ${sessionId}: its browser wasn't looked for (${why})`)
    }
  }

  /** Ends session `sessionId`'s route, if it holds one, and kills a Chromium its browser left running. */
  end(sessionId: string): void {
    const route = this.#routes.get(sessionId)
    if (route === undefined) return
    this.#routes.delete(sessionId)
    void route.release().catch(() => {})
    this.reap(sessionId)
  }

  /** Kills the Chromium of every session an earlier office didn't close: each under the MCP folder but those of the
   *  sessions `live` names. */
  sweep(live: (sessionId: string) => boolean): void {
    const { ps } = this.#o
    try {
      if (ps !== undefined) reapBrowsers(fs.realpathSync(this.#o.mcpRoot()), ps, live)
    } catch (error) {
      const why = error instanceof Error ? error.name : typeof error
      this.#o.log(`${this.#o.harness}: the browsers an earlier run left weren't looked for (${why})`)
    }
  }
}
