/** An employee's permission for their harness, from their person: the session's folder writable or read-only and the
 *  network on, off or a host list as their `permissions` sets them, whether other hosts are asked about, the
 *  folders it lists, each mounted as listed, what it reads beyond them and what is hidden from it, and the owner's MCP
 *  servers it allows. */
import fs from "node:fs"
import path from "node:path"
import type { PersonPermissions } from "@opencorp/protocol"
import { extraFolders } from "../../company/extra_folders.ts"
import type { CompanyRepo } from "../../company/loader.ts"
import { MCP_SERVER_NAME } from "../../company/naming.ts"
import { type HostGrant, parseGrant } from "../../util/hosts.ts"
import type { EmployeePermission } from "../sandbox/harness_profile.ts"
import type { OfficePaths as SandboxOfficePaths } from "../sandbox/policy.ts"

/** What a harness's start makes for one thread, beside the session's folder; the rest comes from the person. */
export type HarnessThread = Pick<EmployeePermission, "gitRoot" | "tmpdir" | "fence" | "harnessHomes" | "tempRoot">

/** The owner's home (where `~/` points), `<OPENCORP_HOME>`, and the guards every workspace stays clear of. */
export interface PermissionOffice {
  home: string
  officeHome: string
  /** Their `path` is the owner's PATH, which open reads put first on the commands'. */
  guards: SandboxOfficePaths
  /** Default this machine's. */
  platform?: NodeJS.Platform
}

/** The `deny_read` paths that hold for `handle` in `repo`, as written: the company's, then their own. */
export function denyReadOf(repo: Pick<CompanyRepo, "people" | "company">, handle: string): string[] {
  const own = repo.people.get(handle)?.permissions?.filesystem.deny_read ?? []
  return [...(repo.company?.sandbox.deny_read ?? []), ...own]
}

/** What the log hears where `filesystem.read: system` or `deny_read` is set and the sandboxes don't hold it. */
export const READS_NOT_APPLIED =
  "filesystem.read: system and deny_read aren't applied on this platform, only on macOS and Linux"

/** Whether the sandboxes on `platform` hold `filesystem.read: system` and `deny_read`. */
export function holdsReads(platform: string): boolean {
  return platform === "darwin" || platform.startsWith("linux")
}

/** What else others may write, beside other people's writable folders in the session's own commit: the company at
 *  other commits the office runs (its head), and the folders of live sessions. */
export interface Others {
  repos?: readonly Pick<CompanyRepo, "people">[]
  workspaces?: readonly string[]
}

/** The permission of `session`'s person in `repo` for one harness thread in the session's folder: read-only, offline
 *  and with no MCP server when they have no `permissions` (or aren't in `repo`), their folders as `listedFolders`
 *  gives them, their open reads and what is hidden from them (`holdsReads`; elsewhere neither, which `note` hears), and the
 *  MCP servers they may use (`allowedMcp`: allowed in `repo` and in `others.repos`), and whether they are granted the
 *  office's browser (`browser`: in `repo` and in `others.repos` alike, so taking it away reaches a session started
 *  before).
 *  What others may write stays off the harness PATH: every other person's writable folders in `repo`, everyone's in
 *  `others.repos` (this person's too, since a session of theirs started there may write them), and
 *  `others.workspaces`. */
export function employeePermission(
  repo: Pick<CompanyRepo, "people" | "company">,
  session: { person: string; cwd: string },
  thread: HarnessThread,
  office: PermissionOffice,
  note: (line: string) => void,
  others: Others = {},
): EmployeePermission {
  const policy = repo.people.get(session.person)?.permissions ?? null
  const denyRead = denyReadOf(repo, session.person)
  const system = policy?.filesystem.read === "system"
  const held = holdsReads(office.platform ?? process.platform)
  if (!held && (system || denyRead.length > 0)) note(READS_NOT_APPLIED)
  const everywhere = [repo, ...(others.repos ?? [])]
  return {
    workspace: session.cwd,
    ...thread,
    writable: policy?.filesystem.write === "workspace",
    network: harnessNetwork(policy),
    asksHosts: typeof policy?.network === "object" && policy.network.ask === true,
    folders: listedFolders(session.person, policy, office.home, note),
    ...(held && system ? { openReads: { path: office.guards.path ?? [] } } : {}),
    ...(held && denyRead.length > 0 ? { denyRead } : {}),
    home: office.home,
    officeHome: office.officeHome,
    office: office.guards,
    othersWritable: othersWritable(repo, session.person, office.home, others),
    allowedMcp: allowedMcp(repo, others.repos ?? [], session.person),
    ...(everywhere.every((r) => r.people.get(session.person)?.tools?.includes("browser")) ? { browser: true } : {}),
  }
}

/** The folders others than `handle`'s own session may write: every other person's writable ones in `repo`, everyone's
 *  in `others.repos`, and `others.workspaces`. */
export function othersWritable(
  repo: Pick<CompanyRepo, "people">,
  handle: string,
  home: string,
  others: Others,
): string[] {
  const people = [
    ...[...repo.people].filter(([other]) => other !== handle),
    ...(others.repos ?? []).flatMap((other) => [...other.people]),
  ]
  const listed = people
    .flatMap(([, person]) => person.permissions?.filesystem.allow_write ?? [])
    .map((folder) => inHome(folder, home))
    // One that isn't absolute names no folder that person's harness can write: their permission refuses it.
    .filter((p) => path.isAbsolute(p) && !p.includes("\0"))
  return [...new Set([...listed, ...(others.workspaces ?? [])])]
}

/** A person's network, from their `permissions.network`: `true`, `false`, or the grant of their host list's valid
 *  entries. A list that grants no host and no `localhost` is `false`, the same sandbox as no network, unless it asks
 *  about the hosts it doesn't list (`ask`). Their terminal, Codex and Claude Code are each held to a grant. */
export function personNetwork(policy: Pick<PersonPermissions, "network"> | null | undefined): boolean | HostGrant {
  const network = policy?.network
  if (typeof network !== "object") return network === true
  const { grant } = parseGrant({ hosts: network.hosts ?? [], localhost: network.localhost ?? false })
  return grantsNothing(grant) && network.ask !== true ? false : grant
}

/** `personNetwork` for a harness's own sandbox: a list that grants nothing is no network there. Claude Code asks about
 *  other hosts beside it (`asksHosts`), and Codex asks no one. */
function harnessNetwork(policy: Pick<PersonPermissions, "network"> | null): boolean | HostGrant {
  const network = personNetwork(policy)
  return typeof network === "object" && grantsNothing(network) ? false : network
}

function grantsNothing(grant: HostGrant): boolean {
  return grant.rules.length === 0 && !grant.localhost
}

/** The MCP servers `handle` may use: each plain name (as lint has it) that their person allows in `repo`, the
 *  session's commit, and in each of `others` (the company at head), so a revocation reaches the sessions started
 *  before it; once each, in `repo`'s order. */
function allowedMcp(
  repo: Pick<CompanyRepo, "people">,
  others: readonly Pick<CompanyRepo, "people">[],
  handle: string,
): string[] {
  const allows = (r: Pick<CompanyRepo, "people">) => r.people.get(handle)?.permissions?.mcp_servers ?? []
  const everywhere = (name: string) => others.every((r) => allows(r).includes(name))
  return [...new Set(allows(repo).filter((name) => MCP_SERVER_NAME.test(name) && everywhere(name)))]
}

/** Every writable folder the people in `repo` list, `~/…` in `home`, as each person's harness may write them: what
 *  no harness may run a program from. One that isn't absolute, or holds a null byte, names nothing. */
export function writableFolders(repo: Pick<CompanyRepo, "people">, home: string): string[] {
  const all = [...repo.people.values()]
    .flatMap((person) => person.permissions?.filesystem.allow_write ?? [])
    .map((folder) => inHome(folder, home))
    .filter((p) => path.isAbsolute(p) && !p.includes("\0"))
  return [...new Set(all)]
}

/** `policy`'s folders as `handle`'s shell and harness mount them, in `extraFolders`' order and each with its access:
 *  `~/…` in `home`, and one that isn't a folder there (missing, a file, or one the office can't look at) left out, with
 *  a `note` saying so. A path that is neither absolute nor `~/…`, or holds a null byte, is kept as written, so the
 *  permission's check refuses it, as lint reports it. None is left out for what it holds. */
export function listedFolders(
  handle: string,
  policy: PersonPermissions | null,
  home: string,
  note: (line: string) => void,
): EmployeePermission["folders"][number][] {
  const folders: EmployeePermission["folders"][number][] = []
  for (const folder of extraFolders(policy)) {
    const p = inHome(folder.path, home)
    const missing = path.isAbsolute(p) && !p.includes("\0") ? notAFolder(p) : null
    if (missing !== null) {
      const shown = JSON.stringify(folder.path)
      note(`@${handle}'s listed folder ${shown} ${missing}, so their commands get nothing for it`)
      continue
    }
    folders.push({ path: p, access: folder.access })
  }
  return folders
}

/** `p` with a leading `~/` as `home`, joined as text: a `..` after it is resolved where a link points, as the OS
 *  resolves it, when the permission resolves the path. */
function inHome(p: string, home: string): string {
  if (!p.startsWith("~/")) return p
  return home.endsWith("/") ? home + p.slice(2) : `${home}/${p.slice(2)}`
}

/** Why `p` mounts nothing ("isn't there", "isn't a folder", or why the office can't look at it), or null for a folder
 *  (a link to one included). */
function notAFolder(p: string): string | null {
  try {
    return fs.statSync(p).isDirectory() ? null : "isn't a folder"
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return "isn't there"
    return `can't be looked at (${code ?? (error as Error).name})`
  }
}
