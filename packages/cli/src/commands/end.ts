import { realpathSync } from "node:fs"
import { parseArgs } from "node:util"
import type { CommandRun } from "../main"
import { localIdentity, officeClient, officeNotRunning } from "../office"
import type { Session } from "@opencorp/protocol"
import { type OfficeClient, OfficeError, OfficeUnavailable, whoActed } from "@opencorp/client"

// An ending session is already on its way out, and a debriefing or later one is not live.
const ENDABLE = new Set<Session["status"]>(["starting", "queued", "idle", "busy", "waiting"])

/**
 * Ends session `id`, or else (no `id`) the most recently updated live main session in `cwd`, the newest that `me`
 * opened when there is one; resolves to the session. An empty `id` is refused. The office interrupts a busy session
 * first, and refuses (403 `not_your_chat`) anyone but the chat's people: its opener and the CEO. A session that has
 * no live run says who ended it, or last pressed Esc on it, when someone did.
 */
export async function endSession(opts: { client: OfficeClient; cwd: string; id?: string; me?: string }): Promise<Session> {
  const { client, cwd, me } = opts
  // An empty id names no session; it must not end the folder's newest one instead.
  if (opts.id === "") throw new Error("the session id is empty")
  const newest = async () => {
    // This folder's main sessions, up to the office's largest page. The filter stays here too: an office from
    // before the kind and cwd parameters ignores them and lists every folder's sessions.
    const live = (await client.sessions.list({ kind: "main", cwd, limit: 500 }))
      .filter((s) => s.kind === "main" && s.cwd === cwd && ENDABLE.has(s.status))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    return live.find((s) => me !== undefined && s.opened_by === me) ?? live[0]
  }
  const session = opts.id !== undefined ? await client.sessions.get(opts.id) : await newest()
  if (!session) throw new Error("no live session in this folder")
  try {
    await client.sessions.end(session.id)
  } catch (e) {
    // One that has ended, or that someone pressed Esc on, says who did.
    if (!(e instanceof OfficeError) || e.code !== "not_live") throw e
    const acted = whoActed(await client.sessions.get(session.id).catch(() => session), me)
    if (acted.length > 0) e.message += `; ${acted.join(", ")}`
    throw e
  }
  return session
}

const USAGE = "usage: opencorp end [SESSION_ID]"

/** `opencorp end [SESSION_ID]`: ends that session, or else this folder's newest live main session. */
export const run: CommandRun = async (argv, env) => {
  let positionals: string[]
  try {
    let values: { help?: boolean }
    ;({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { help: { type: "boolean", short: "h" } },
    }))
    if (values.help) {
      console.log(USAGE)
      return 0
    }
  } catch (e) {
    console.error(`opencorp end: ${e instanceof Error ? e.message : e}`)
    return 2
  }
  if (positionals.length > 1) {
    console.error("opencorp end: give at most one session id")
    return 2
  }
  const [id] = positionals
  if (id === "") {
    console.error("opencorp end: the session id is empty")
    return 2
  }
  const me = localIdentity(env)
  const client = officeClient(me, env)
  try {
    // The office keys folders by their real path.
    const session = await endSession({ client, cwd: realpathSync(process.cwd()), id, me: me?.handle })
    const who = `@${session.person}`
    if (session.kind === "main") console.log(`Ending ${who}'s session ${session.id}.`)
    else console.log(`Ending ${who}'s ${session.kind.replace("_", " ")} session ${session.id}.`)
    return 0
  } catch (e) {
    if (e instanceof OfficeUnavailable) return officeNotRunning(e, env)
    console.error(`opencorp end: ${e instanceof Error ? e.message : e}`)
    return 1
  }
}
