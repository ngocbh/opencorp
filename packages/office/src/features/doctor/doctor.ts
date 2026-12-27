/** `opencorp doctor`: check the office home (there and private), company repo, provider and connections, the run and
 *  session folders (writable) and the run logs (of a schema this office reads), service, daemon, HQ, sandbox and its
 *  terminals, whether a program can read its shell's memory (Linux's ptrace scope, or the sandbox's seccomp filter and
 *  sealed shell) or type into its terminal (the sandbox's seccomp filter, or the kernel's TIOCSTI switch), worked
 *  folders, Codex and Claude Code, the MCP servers employees may use, and whether the paths hidden from an employee
 *  who may read the machine stay closed. */
import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { HqStatus, OfficeInfo } from "@opencorp/protocol"
import { VERSION } from "@opencorp/protocol/version"
import { isLocked, openSqlite, type Sqlite, sqliteErrorCode } from "@ngocbh/yian/platform"
import { iterRunRecords, RunLogSchemaError } from "@ngocbh/yian/run"
import { type Identity, IdentityUnreadable, identityPath, loadIdentity } from "../../runtime/auth/identity.ts"
import { AuthError, type SavedConnection } from "@ngocbh/yian/llm_clients"
import { OFFICE } from "@opencorp/protocol"
import {
  connectionLabel,
  Connections,
  leftSignIns,
  PENDING_PREFIX,
  PRICES_FILE,
  STORE_FILE,
  SUMMARIES_FILE,
} from "../../models/connections.ts"
import { ProviderError } from "../../models/provider.ts"
import { CompanyGit, CompanyGitError } from "../../company/git.ts"
import type { RepoIssue } from "../../company/issues.ts"
import { lint } from "../../company/lint.ts"
import { type CompanyRepo, loadRepo } from "../../company/loader.ts"
import { MCP_SERVER_NAME } from "../../company/naming.ts"
import { companyState, missingFiles } from "../../company/template.ts"
import { CodexMissing, codexCommand, nativeCodex } from "../../tools/codex/codex.ts"
import {
  CLAUDE_FLOOR,
  ClaudeMissing,
  ClaudeSandboxUnavailable,
  ClaudeSignedOut,
  ClaudeStartError,
  READ_ONLY_FIX,
  SOCAT_MISSING,
  claudeCommand,
  nativeClaude,
  olderThan,
  readOnlyFails,
  socatNeeded,
} from "../../tools/claude/claude.ts"
import { claudeJson, ownerMcpServers } from "../../tools/claude/mcp.ts"
import { probeStart } from "../../tools/claude/probe.ts"
import { SocatUnusable } from "../../tools/claude/socat.ts"
import { type Probed, threadProbe } from "../codex/thread.ts"
import { LINE_CAP as LOG_LINE_CAP, SCHEMA } from "../../runtime/runs/reader.ts"
import { denyReadOf, holdsReads, personNetwork, writableFolders } from "../../runtime/sessions/permission.ts"
import { type HarnessInstall, checkHarnessBinary, harnessHomes } from "../../runtime/sandbox/harness_profile.ts"
import { type HiddenFrom, hiddenPaths } from "../../runtime/sandbox/hidden.ts"
import { openReads } from "../../runtime/sandbox/shell_reads.ts"
import { SANDBOX_FIX } from "../../tools/terminal/terminal.ts"
import { bunRuntime, selfCommand, tuiAssetRoot } from "../../platform.ts"
import {
  checkClearOf,
  checkWorkspace,
  type OfficePaths as Guards,
  SandboxPolicy,
  UnsafeProfile,
  UnsafeWorkspace,
} from "../../runtime/sandbox/policy.ts"
import { HOLDER_TOOLS } from "../../runtime/sandbox/proxy.ts"
import { browserCheck } from "./browser.ts"
import { fsHelper, run, startOnTerminal } from "../../runtime/sandbox/run.ts"
import { hostFilter } from "../../runtime/sandbox/seccomp.ts"
import { SEALED_DIR } from "../../runtime/sandbox/sealed.ts"
import { latestVersion, newerStore, userVersion } from "../../runtime/store/migrate.ts"
import { storeProblem } from "../../runtime/store/problem.ts"
import { LIVE, StoreError } from "../../runtime/store/store.ts"
import { CHECKOUT, binaryCheckout, newestSource } from "../../util/checkout.ts"
import { type Env, which } from "../../util/env.ts"
import { strerror } from "../../util/errors.ts"
import { OfficePaths } from "../../util/home.ts"
import { plainAuthError } from "../../runtime/worker/rpc.ts"
import { workerEnv } from "../../runtime/worker/spawn.ts"
import * as fallback from "../../runtime/service/fallback.ts"
import { readRegular } from "../../util/files.ts"
import { defaultHost, type Host, type Launch, launch, runCommand } from "../../runtime/service/launch.ts"
import * as launchd from "../../runtime/service/launchd.ts"
import { checkSocket, damageMessage, lexists, SET_UP, stopToTopUp } from "../setup/onboard.ts"
import { OnboardError, clean } from "../setup/prompts.ts"
import * as service from "../../runtime/service/service.ts"
import * as systemd from "../../runtime/service/systemd.ts"
import { installPaths, resolveTools, workspaceGuards } from "../../runtime/service/programs.ts"

/** How `codex login status` starts the line it prints when nobody is signed in, lowercased. */
const SIGNED_OUT = "not logged in"

/** The most of a line from `codex --version` or `codex login status` the report shows. */
const LINE_CAP = 200

/** The oldest Codex the office runs: its threads take an employee's permission profile in the form the office sends. */
const CODEX_FLOOR = [0, 167, 0] as const
/** How to update Codex past the floor. */
const UPDATE_CODEX =
  "update Codex: `npm install -g @openai/codex@latest` (or `brew upgrade codex`), then `opencorp doctor`"
/** How to update Claude Code past its floor (`CLAUDE_FLOOR`). */
const UPDATE_CLAUDE =
  "update Claude Code: `claude update` (or `brew upgrade claude-code`, or " +
  "`npm install -g @anthropic-ai/claude-code@latest`), then `opencorp doctor`"

/** The most of a plist or unit file doctor reads: `opencorp onboard` writes about 2 KiB. */
const SERVICE_FILE_CAP = 64 * 1024

/** Seconds each sandboxed call of the sandbox probe may take. */
const PROBE_TIMEOUT = 30

/** SQLite's primary result code for a file it can't open. */
const SQLITE_CANTOPEN = 14

/** A whole CSI or OSC escape sequence, its text included: a color code Codex prints around a line, or a title. */
const ESCAPE = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

/**
 * How Bun words a program that never started: `<code>: <strerror>, posix_spawn '<path>'` (Node's `spawn <path> <code>`
 * differs). Bun's wording on Linux hasn't been probed here, so a plain `spawn` is accepted too.
 */
const SPAWN_ERROR = /^E[A-Z0-9]+: (.*), (?:posix_)?spawn\b/

/** One line of the report: `fail` needs fixing, `warn` is worth knowing. */
export interface Check {
  name: string
  status: "ok" | "warn" | "fail"
  detail: string
}

/** The Codex check's line, and the MCP servers the owner's Codex config defines, by name, when its probe read them. */
export type CodexCheck = Check & { mcpServers?: string[] }

function errnoCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === "string" ? code : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

/** `mode`'s permission bits as four octal digits. */
function octal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, "0")
}

/** Whether the compiled binary's assets folder is there: without it `opencorp` can't load OpenTUI. */
function assetsCheck(assets: string): Check {
  let folder = false
  try {
    fs.accessSync(assets, fs.constants.R_OK | fs.constants.X_OK)
    folder = fs.statSync(assets).isDirectory()
  } catch {
    // Missing, a symlink loop, or no read or search permission: OpenTUI can't load from it either.
  }
  if (folder) return { name: "tui assets", status: "ok", detail: `found at ${assets}` }
  return {
    name: "tui assets",
    status: "fail",
    detail:
      `no readable folder at ${assets}: \`opencorp\` can't start its TUI; reinstall opencorp, or keep bin/ and ` +
      "assets/ together",
  }
}

function homeCheck(paths: OfficePaths): Check {
  try {
    checkSocket(paths.socket)
  } catch (error) {
    if (!(error instanceof OnboardError)) throw error
    return { name: "home", status: "fail", detail: error.message }
  }
  let st: fs.Stats
  try {
    st = fs.statSync(paths.home)
  } catch (error) {
    const code = errnoCode(error)
    if (code === undefined) throw error
    if (code === "ENOENT") return { name: "home", status: "fail", detail: `no office home at ${paths.home}; ${SET_UP}` }
    return { name: "home", status: "fail", detail: `can't read ${paths.home}: ${strerror(error) ?? code}` }
  }
  if (!st.isDirectory()) return { name: "home", status: "fail", detail: `${paths.home} is not a directory` }
  if ((st.mode & 0o7777) !== 0o700) {
    return {
      name: "home",
      status: "warn",
      detail: `${paths.home} is mode ${octal(st.mode)}, not 0700; \`opencorp onboard\` makes it private`,
    }
  }
  return { name: "home", status: "ok", detail: paths.home }
}

/** What the company line says about `paths`, uncommitted changes that sessions don't run: a few named, the rest
 *  counted. */
function uncommittedNote(paths: string[]): string {
  const shown = paths.slice(0, 3).map(oneLine).join(", ") + (paths.length > 3 ? ", …" : "")
  const [s, are, them] = paths.length === 1 ? ["", "isn't", "it"] : ["s", "aren't", "them"]
  const counted = `${paths.length} uncommitted change${s} (${shown}) ${are} in the last commit`
  return `${counted}, which sessions run: commit ${them} to use ${them}`
}

/**
 * Lints the company repo's last commit, which sessions run, with the profile hand edits a new session commits first
 * laid over it, and says what uncommitted changes sessions won't see. The working tree's company, person, group and
 * asset files, which the daemon also reads live, must load too. It reads the clone without writing to it, so it can
 * run beside the daemon; missing template files are looked for in the working tree, where onboard adds them.
 */
async function companyCheck(paths: OfficePaths, running: boolean): Promise<Check> {
  const root = paths.company
  const state = await companyState(root)
  if (state.kind === "absent") {
    return { name: "company", status: "fail", detail: `no company repo at ${root}; ${SET_UP}` }
  }
  if (state.kind === "damaged") return { name: "company", status: "fail", detail: damageMessage(root, state) }
  if (state.kind === "unfinished") {
    return {
      name: "company",
      status: "fail",
      detail: `${root} has no company yet (no first commit); run \`opencorp init\` to finish it`,
    }
  }
  let tmp: string | undefined
  let issues: RepoIssue[]
  let uncommitted: string[]
  try {
    // Not `pin`: the daemon owns the pinned worktrees, and its lock doesn't reach this process.
    const git = new CompanyGit(root, paths.worktrees)
    const pending = await git.pending()
    uncommitted = pending.uncommitted
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-doctor-"))
    const tree = path.join(tmp, path.basename(root))
    fs.mkdirSync(tree)
    await git.exportTree("HEAD", tree, pending.handEdits)
    // Messages name the copy's paths; show them as the company's, and a path beside the copy as one beside it.
    const [copied, real, home] = [tmp, fs.realpathSync(tmp), path.dirname(root)]
    const shown = (text: string) => text.replaceAll(real, home).replaceAll(copied, home)
    try {
      issues = (await lint(loadRepo(tree))).map((i) => ({ ...i, message: shown(i.message) }))
      // Logins, devices, passwords and asset grants read the working tree's company, person, group and asset files
      // live, so what won't load there fails too; once, when the last commit has the same issue.
      const key = (i: RepoIssue) => `${i.path}\0${i.code}\0${i.message}`
      const linted = new Set(issues.map(key))
      issues.unshift(...loadRepo(root).errors.filter((i) => !linted.has(key(i))))
    } catch (error) {
      // A repo that won't even load is the finding.
      return { name: "company", status: "fail", detail: `${root} doesn't load: ${shown(messageOf(error))}` }
    }
  } catch (error) {
    const why = error instanceof CompanyGitError ? oneLine(error.message) : (errnoCode(error) ?? nameOf(error))
    return { name: "company", status: "fail", detail: `can't read the last commit of ${root}: ${why}` }
  } finally {
    if (tmp !== undefined) fs.rmSync(tmp, { recursive: true, force: true })
  }
  const errors = issues.filter((i) => i.severity === "error")
  if (errors.length) {
    // Some of Yian's messages run over indented lines; the report has one row per check.
    const found = errors.map((i) => `${i.path}: ${i.code}: ${oneLine(i.message)}`)
    if (uncommitted.length) found.push(uncommittedNote(uncommitted))
    return { name: "company", status: "fail", detail: found.join("; ") }
  }
  const notes = issues.length ? [`${issues.length} lint warnings`] : []
  if (uncommitted.length) notes.push(uncommittedNote(uncommitted))
  const missing = missingFiles(root)
  if (missing.length) {
    const todo = running ? stopToTopUp(missing.length) : "`opencorp onboard` adds them"
    notes.push(`missing ${missing.join(", ")} from the template; ${todo}`)
  }
  return {
    name: "company",
    status: notes.length ? "warn" : "ok",
    detail: root + (notes.length ? ` (${notes.join("; ")})` : ""),
  }
}

/** How to start clean: plain onboard sets the office up again on a company offboard kept, which init refuses. */
const START_CLEAN =
  "`opencorp offboard`, then `opencorp onboard` for a company it kept, `opencorp onboard --from URL` for one you " +
  "pushed, or `opencorp init` for a new one"

/** What to do when the office holds what an older OpenCorp left: there's no migration while OpenCorp isn't deployed. */
const REINIT = `re-initialise the office (${START_CLEAN}), then add your keys again and sign in to ChatGPT again`

/** The files an older OpenCorp kept logins in, which this one never reads and which may still hold a key or a
 *  sign-in: in office/connections each connection's file and sign-in and the default's pointer, and in hq the learning
 *  model's. Null when there are none. */
function oldFilesCheck(paths: OfficePaths): Check | null {
  const folder = path.join(paths.office, "connections")
  const own = new Set([STORE_FILE, `${STORE_FILE}.lock`, PRICES_FILE, SUMMARIES_FILE])
  let names: string[] = []
  try {
    names = fs.readdirSync(folder).filter((name) => name.endsWith(".json") && !own.has(name))
  } catch {
    // No folder, or one that can't be read: the connections line says why.
  }
  const old = names.sort().map((name) => path.join(folder, name))
  for (const name of ["provider.json", "auth.json"]) {
    const file = path.join(paths.home, "hq", name)
    if (lexists(file)) old.push(file)
  }
  if (old.length === 0) return null
  return {
    name: "old files",
    status: "warn",
    detail: `an older OpenCorp left ${old.join(", ")}, which this one doesn't read and which may hold keys; ${REINIT}`,
  }
}

/** The sign-ins a crash or a kill left unfinished in office/connections and hq/connections (`leftSignIns`), each with
 *  its key or tokens, named; null when there are none. A folder that can't be listed is skipped: the office's
 *  connections line says why. */
function leftSignInsCheck(paths: OfficePaths): Check | null {
  const left = [path.join(paths.office, "connections"), path.join(paths.home, "hq", "connections")].flatMap((dir) => {
    try {
      return leftSignIns(dir)
    } catch (error) {
      if (errnoCode(error) === undefined && sqliteErrorCode(error) === undefined) throw error
      return []
    }
  })
  if (left.length === 0) return null
  return {
    name: "unfinished sign-ins",
    status: "warn",
    detail:
      `${left.join(", ")} hold sign-ins that never finished, each with its key or tokens; they're safe to delete, and ` +
      "the office, or `opencorp hq` for hq's, removes them when it starts",
  }
}

/** How a connection signs in, as the doctor says it. */
function loginKind(saved: SavedConnection): string {
  if (saved.method === "subscription") return "ChatGPT subscription"
  return saved.method === "api_key" ? "key saved" : "no key"
}

/**
 * Whether the login of `saved`, in `connections`' store, can be read: null when it can, else why not. Offline: a
 * subscription's expired token is refreshed by the office's next run, not here, and is only said.
 */
async function loginProblem(
  connections: Connections,
  saved: SavedConnection,
): Promise<{ status: "warn" | "fail"; why: string } | null> {
  try {
    // No refresh: a token that expires soon throws instead.
    await connections.store.credentials(saved.id, { name: saved.name })
    return null
  } catch (error) {
    if (!(error instanceof AuthError)) throw error
    // yian's store says which file and how to fix it; its plain errors hold no value either.
    const why = error.message.replace(/\.$/, "")
    if (plainAuthError(error) && why.includes("expired")) {
      return {
        status: "warn",
        why: "its token has expired; the office's next run refreshes it, and `opencorp onboard` signs in again if OpenAI refuses",
      }
    }
    return { status: "fail", why: `its login can't be read: ${why}` }
  }
}

/** The office's own connection (`office`): saved, and its login readable. */
async function providerCheck(paths: OfficePaths): Promise<Check> {
  const connections = new Connections(paths.office, { log: () => {} })
  const fail = (detail: string): Check => ({ name: "provider", status: "fail", detail })
  let saved: SavedConnection
  try {
    saved = await connections.get(OFFICE)
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error
    if (error.name === "ConnectionGone") {
      return { name: "provider", status: "warn", detail: "no model connection; `opencorp onboard` asks for one" }
    }
    // Its message names the store's file, never a value.
    return fail(`${error.message}; run \`opencorp onboard\`, or ${REINIT}`)
  }
  const what = `${connectionLabel(saved)}, ${loginKind(saved)}${saved.method === "subscription" ? " signed in" : ""}`
  const problem = await loginProblem(connections, saved)
  if (problem === null) return { name: "provider", status: "ok", detail: what }
  const fix = problem.status === "fail" ? "; run `opencorp onboard` to set it up again" : ""
  return { name: "provider", status: problem.status, detail: `${what}, but ${problem.why}${fix}` }
}

/**
 * Every connection of the office, by name, provider, login and id (which its own prices are kept under), and whether
 * its login can be read; null when there is none or the store can't be read (the provider line says why). A
 * connection on Yian's own azure provider saved without its API version is named: it needs `OPENAI_API_VERSION`,
 * which the office's runs aren't given, where one the office adds goes to the resource's v1 endpoint.
 */
async function savedConnectionsCheck(paths: OfficePaths): Promise<Check | null> {
  const connections = new Connections(paths.office, { log: () => {} })
  let all: readonly SavedConnection[]
  try {
    all = connections.store.list()
  } catch (error) {
    if (error instanceof AuthError) return null
    throw error
  }
  if (all.length === 0) return null
  let status: Check["status"] = "ok"
  const lines: string[] = []
  for (const saved of [...all].sort((a, b) => a.name.localeCompare(b.name))) {
    const problem = await loginProblem(connections, saved)
    let line = `${saved.name} (${connectionLabel(saved)}, ${loginKind(saved)}, ${saved.id})`
    if (problem !== null) {
      line += `: ${problem.why}`
      if (problem.status === "fail" || status === "ok") status = problem.status
    } else if (saved.provider === "azure" && saved.apiVersion === null) {
      line += ": Yian's azure provider needs OPENAI_API_VERSION, which the office's runs aren't given; add it again"
      if (status === "ok") status = "warn"
    }
    lines.push(line)
  }
  return { name: "logins", status, detail: lines.join("; ") }
}

/** A warning naming each key connection whose model no price list prices: a chat on it counts $0 toward its cost cap.
 *  A subscription pays nothing and no cap counts it, so one without a price only loses its estimate and isn't named.
 *  Null when there is none, or the connections can't be read (the provider and connections lines say why). */
async function pricesCheck(paths: OfficePaths): Promise<Check | null> {
  const connections = new Connections(paths.office, { log: () => {} })
  const unpriced: string[] = []
  try {
    for (const name of await connections.names()) {
      const saved = await connections.get(name)
      if (saved.method === "subscription") continue
      if (!Object.hasOwn((await connections.capPrices(name)).prices, saved.model)) {
        unpriced.push(`${name}'s ${saved.model}`)
      }
    }
  } catch (error) {
    if (error instanceof ProviderError || errnoCode(error) !== undefined) return null
    throw error
  }
  if (unpriced.length === 0) return null
  return {
    name: "prices",
    status: "warn",
    detail:
      `no price for ${unpriced.join(", ")} in office/connections/${PRICES_FILE} or models.dev, so its chats count ` +
      "nothing toward a cost cap and show no cost; add its price there, by the connection's id",
  }
}

/** Whether office/connections and every file in it are private; null when there is no such folder. */
function connectionsCheck(paths: OfficePaths, lstat: (p: string) => fs.Stats): Check | null {
  const folder = path.join(paths.office, "connections")
  let st: fs.Stats
  try {
    st = lstat(folder)
  } catch (error) {
    const code = errnoCode(error)
    if (code === "ENOENT") return null
    if (code === undefined) throw error
    return { name: "connections", status: "fail", detail: `can't read ${folder}: ${strerror(error) ?? code}` }
  }
  if (st.isSymbolicLink()) {
    return { name: "connections", status: "fail", detail: `${folder} must be a directory, not a symlink` }
  }
  if (!st.isDirectory()) return { name: "connections", status: "fail", detail: `${folder} is not a directory` }
  if ((st.mode & 0o7777) !== 0o700) {
    return { name: "connections", status: "fail", detail: `${folder} is mode ${octal(st.mode)}, not 0700` }
  }
  let entries: string[]
  try {
    entries = fs.readdirSync(folder).sort()
  } catch (error) {
    const code = errnoCode(error)
    if (code === undefined) throw error
    return { name: "connections", status: "fail", detail: `can't read ${folder}: ${strerror(error) ?? code}` }
  }
  const links: string[] = []
  const odd: string[] = []
  const loose: string[] = []
  for (const entry of entries) {
    // Yian's lock beside the store holds nothing.
    if (entry === `${STORE_FILE}.lock`) continue
    let m: fs.Stats
    try {
      m = lstat(path.join(folder, entry))
    } catch (error) {
      if (errnoCode(error) === "ENOENT") continue // removed while this ran
      throw error
    }
    // A login waiting to be checked has a private folder of its own.
    const pending = entry.startsWith(PENDING_PREFIX) && m.isDirectory()
    if (m.isSymbolicLink()) links.push(entry)
    else if (pending) {
      if (m.mode & 0o077) loose.push(entry)
    } else if (!m.isFile()) odd.push(entry)
    else if (m.mode & 0o077) loose.push(entry)
  }
  const problems = [
    ...(links.length ? [`${links.join(", ")} in ${folder} must be a regular file, not a symlink`] : []),
    ...(odd.length ? [`${odd.join(", ")} in ${folder} must be a regular file`] : []),
    ...(loose.length ? [`${loose.join(", ")} in ${folder} must be private to its owner (mode 0600)`] : []),
  ]
  if (problems.length) return { name: "connections", status: "fail", detail: problems.join("; ") }
  return { name: "connections", status: "ok", detail: `${folder} is private` }
}

/** Whether the office can write `folder` (office/runs, office/sessions), as check `name`, or make it under its
 *  nearest folder that exists when it doesn't exist yet; null when there is no office home at `home`. */
function writableFolderCheck(name: string, folder: string, home: string): Check | null {
  if (!fs.existsSync(home)) return null
  const fail = (detail: string): Check => ({ name, status: "fail", detail })
  const access = fs.constants.W_OK | fs.constants.X_OK
  let st: fs.Stats
  try {
    st = fs.statSync(folder)
  } catch (error) {
    const code = errnoCode(error)
    if (code === undefined) throw error
    if (code !== "ENOENT") return fail(`can't read ${folder}: ${strerror(error) ?? code}`)
    // Init doesn't make it: the office does, at the first run or session.
    let parent = path.dirname(folder)
    while (parent !== home && !fs.existsSync(parent)) parent = path.dirname(parent)
    try {
      if (!fs.statSync(parent).isDirectory()) return fail(`can't make ${folder}: ${parent} is not a directory`)
      fs.accessSync(parent, access)
    } catch (error) {
      const code = errnoCode(error)
      if (code === undefined) throw error
      return fail(`can't make ${folder}: ${strerror(error) ?? code}`)
    }
    return { name, status: "ok", detail: `${folder} doesn't exist yet; the office makes it` }
  }
  if (!st.isDirectory()) return fail(`${folder} is not a directory`)
  try {
    fs.accessSync(folder, access)
  } catch (error) {
    const code = errnoCode(error)
    if (code === undefined) throw error
    return fail(`can't write ${folder}: ${strerror(error) ?? code}`)
  }
  return { name, status: "ok", detail: folder }
}

/**
 * A warning for the run logs in `runs` that yian refuses as of another run-log schema than the one this office reads
 * (`SCHEMA`): older ones, as an update leaves them, and how to start clean, since there's no migration; and newer ones,
 * as a downgrade leaves them, and to update OpenCorp, which reads them. How many of each. Null when there are none, or
 * no runs folder (the runs line says why one can't be read). Only each regular file's first record is read; a log
 * that can't be read for any other reason is no concern of this check.
 */
export function runLogsCheck(runs: string): Check | null {
  let ids: string[]
  try {
    ids = fs.readdirSync(runs)
  } catch {
    return null
  }
  const older = new Map<number, number>()
  const newer = new Map<number, number>()
  for (const id of ids) {
    const log = path.join(runs, id, "log.jsonl")
    try {
      // Never a FIFO or a symlink, which could hang the read or lead out of the folder.
      if (!fs.lstatSync(log).isFile()) continue
      for (const _ of iterRunRecords(log, { maxLineBytes: LOG_LINE_CAP })) break
    } catch (error) {
      if (!(error instanceof RunLogSchemaError) || error.schema === null || error.schema === SCHEMA) continue
      const counts = error.schema < SCHEMA ? older : newer
      counts.set(error.schema, (counts.get(error.schema) ?? 0) + 1)
    }
  }
  /** How many logs `counts` holds, and of which schemas, as the start of a sentence; with its pronouns. */
  const which = (counts: Map<number, number>) => {
    const n = [...counts.values()].reduce((sum, count) => sum + count, 0)
    const named = [...counts.keys()].sort((a, b) => a - b).join(" or ")
    const logs = n === 1 ? `1 run log in ${runs} uses` : `${n} run logs in ${runs} use`
    const its = n === 1 ? "its session starts" : "their sessions start"
    return { logs: `${logs} run-log schema ${named}`, it: n === 1 ? "it" : "them", its }
  }
  const parts: string[] = []
  if (older.size) {
    const { logs, it, its } = which(older)
    parts.push(
      `${logs}, older than the ${SCHEMA} this office reads, so Run Logs can't show ${it} and ${its} over without` +
        " that history. There's no migration while OpenCorp isn't deployed: to start clean, re-initialise the office" +
        ` (${START_CLEAN})`,
    )
  }
  if (newer.size) {
    const { logs, it, its } = which(newer)
    parts.push(
      `${logs}, newer than the ${SCHEMA} this office reads, as a later OpenCorp writes them, so Run Logs can't show` +
        ` ${it} and ${its} over without that history. To read ${it}, update OpenCorp: run install.sh again, then` +
        " `opencorp restart`",
    )
  }
  if (!parts.length) return null
  return { name: "run logs", status: "warn", detail: parts.join(". ") }
}

/** Where Linux's Yama says which processes a program may trace, and so read the memory of. */
const PTRACE_SCOPE = "/proc/sys/kernel/yama/ptrace_scope"

/** `PTRACE_SCOPE`'s value, or null when there is no such file (a kernel without Yama) or it can't be read. */
function readPtraceScope(): string | null {
  try {
    return fs.readFileSync(PTRACE_SCOPE, "utf8")
  } catch {
    return null
  }
}

/**
 * On Linux, whether a program a shell's command starts can read that shell's memory, by Yama's `scope`
 * (`PTRACE_SCOPE`'s text, null without Yama) and `unsealed`, why the sandbox can't keep it from them (null: it does).
 * At 0, or without Yama, a process may trace any of its user's, its parent included, and so read the nonces the
 * shell's markers carry, unless the sandbox stops it: its seccomp filter refuses ptrace and process_vm_readv, and its
 * sealed shell keeps `/proc/<pid>/mem` closed. Null elsewhere: macOS lets no program read another's memory without the
 * system's leave.
 */
export function ptraceCheck(platform: NodeJS.Platform, scope: string | null, unsealed: string | null): Check | null {
  if (platform !== "linux") return null
  const value = scope?.trim()
  if (value !== undefined && value !== "" && value !== "0") {
    const detail = `kernel.yama.ptrace_scope is ${value}: no program can read the memory of the shell that runs it`
    return { name: "ptrace", status: "ok", detail }
  }
  const kernel =
    value === undefined ? `this kernel has no Yama (no ${PTRACE_SCOPE})` : "kernel.yama.ptrace_scope is 0"
  if (unsealed === null) {
    const detail =
      `${kernel}, but the sandbox keeps a shell's memory from the programs your employee's command starts: it ` +
      "refuses ptrace and process_vm_readv, and runs the shell, and the od sh makes its nonces with, sealed, so no " +
      "other process in the sandbox may open their /proc/<pid>/mem; a program of yours outside the sandbox still can"
    return { name: "ptrace", status: "ok", detail }
  }
  const reads =
    "a program your employee's command starts can read its shell's memory, and with it the nonces that say where " +
    "a command ends and that the prompt is back, so it can fake them while the shell itself holds its terminal"
  const fix =
    value === undefined
      ? "a kernel with Yama, at ptrace_scope 1, stops it"
      : "set it to 1 (`sudo sysctl kernel.yama.ptrace_scope=1`, and `kernel.yama.ptrace_scope = 1` in a file in " +
        "/etc/sysctl.d to keep it)"
  return { name: "ptrace", status: "warn", detail: `${kernel} and ${unsealed}: ${reads}; ${fix}` }
}

/** On Linux where Yama's `scope` doesn't stop a program reading its shell's memory, why the sandbox can't either (null:
 *  it does): it doesn't run (`sandbox`, the sandbox line's problem), loads no seccomp filter (`filter`, why), or a
 *  sealed shell's memory is open to what it starts (`probe`, asked only past those). Null where Yama stops it, or off
 *  Linux, where `ptraceCheck` reads none. */
async function unsealed(
  platform: NodeJS.Platform,
  scope: string | null,
  sandbox: string | null,
  filter: string | null,
  probe: () => Promise<string | null> = shellMemoryProblem,
): Promise<string | null> {
  const value = scope?.trim()
  if (platform !== "linux" || (value !== undefined && value !== "" && value !== "0")) return null
  if (sandbox !== null) return "the sandbox doesn't run (see the sandbox line)"
  if (filter !== null) return `the sandbox loads no seccomp filter (${filter})`
  return await probe()
}

/** Where Linux 6.2 and later say whether a program may push input into its terminal (TIOCSTI): 0 refuses it. */
const LEGACY_TIOCSTI = "/proc/sys/dev/tty/legacy_tiocsti"

/** `LEGACY_TIOCSTI`'s value, or null when there is no such file (a kernel before 6.2) or it can't be read. */
function readLegacyTiocsti(): string | null {
  try {
    return fs.readFileSync(LEGACY_TIOCSTI, "utf8")
  } catch {
    return null
  }
}

/** The package that has each program a host list needs on Linux. */
const HOLDER_PACKAGES: Readonly<Record<(typeof HOLDER_TOOLS)[number], string>> = {
  socat: "socat",
  unshare: "util-linux",
  nsenter: "util-linux",
  ip: "iproute2",
}

/** On Linux, with an employee whose terminal has a host list (`listed`), a failing check naming each program the
 *  list needs that the office didn't find in `tools`, since without it their commands can't run; null elsewhere, or
 *  when none is missing. */
export function hostListCheck(
  platform: NodeJS.Platform,
  listed: boolean,
  tools: { readonly [K in (typeof HOLDER_TOOLS)[number]]?: string },
): Check | null {
  if (platform !== "linux" || !listed) return null
  const missing = HOLDER_TOOLS.filter((name) => tools[name] === undefined)
  if (missing.length === 0) return null
  const packages = [...new Set(missing.map((name) => HOLDER_PACKAGES[name]))]
  return {
    name: "host list",
    status: "fail",
    detail:
      `an employee's terminal has a host list, which on Linux needs ${missing.join(", ")}, not found on the office's`
      + ` PATH, so their commands can't run; install ${packages.join(" and ")}`,
  }
}

/** Who in a company may read the machine, and what is hidden from its people. */
export interface ReadSettings {
  /** The employees whose `filesystem.read` is `system`, by handle, in order. */
  system: string[]
  /** Every `deny_read` path as written, each once: the company's, then each person's. */
  denyRead: string[]
}

/** `repo`'s `ReadSettings`. */
export function readSettings(repo: Pick<CompanyRepo, "people" | "company">): ReadSettings {
  const handles = [...repo.people.keys()].sort()
  return {
    system: handles.filter((handle) => repo.people.get(handle)?.permissions?.filesystem.read === "system"),
    denyRead: [...new Set(handles.flatMap((handle) => denyReadOf(repo, handle)))],
  }
}

/** `handles` as a sentence names them: "@a", "@a and @b", "@a, @b and @c". */
function named(handles: readonly string[]): string {
  const tagged = handles.map((handle) => `@${handle}`)
  return tagged.length < 2 ? tagged.join("") : `${tagged.slice(0, -1).join(", ")} and ${tagged.at(-1)}`
}

/**
 * The line for a company that uses `filesystem.read: system` or `deny_read` (`settings`); null for one that uses
 * neither. Where the sandboxes hold them (`holdsReads`), `problem` is what the probe found (`hiddenReadsProblem`): a
 * failure, or null when the hidden paths stay closed. Elsewhere it warns which do nothing.
 */
export function readsCheck(platform: NodeJS.Platform, settings: ReadSettings, problem: string | null): Check | null {
  const { system, denyRead } = settings
  if (system.length === 0 && denyRead.length === 0) return null
  const hiding = denyRead.length > 0
  if (holdsReads(platform)) {
    if (problem !== null) return { name: "reads", status: "fail", detail: problem }
    const detail = `an employee's commands can't read the hidden paths${hiding ? ", or what deny_read hides" : ""}`
    return { name: "reads", status: "ok", detail }
  }
  const which = [...(system.length > 0 ? ["filesystem.read: system"] : []), ...(hiding ? ["deny_read"] : [])]
  const reading =
    system.length > 0 ? `${named(system)} still read${system.length === 1 ? "s" : ""} what workspace allows` : ""
  const hidden = hiding ? (system.length > 0 ? "deny_read hides nothing" : "it hides nothing") : ""
  const effect = [reading, hidden].filter((part) => part !== "").join(", and ")
  const detail = `${which.join(" and ")} work${which.length === 1 ? "s" : ""} only on macOS and Linux: here ${effect}`
  return { name: "reads", status: "warn", detail }
}

/** What the read probe prints for a path it read, and when it can't list the home; `READ_DONE` ends it. */
const [READ_OPEN, READ_SHUT, READ_DONE] = ["[read] ", "[home shut]", "[done]"]
/** The read probe, as `/bin/sh -c` runs it with the home in `$1`, then each path tagged `d:` (a folder, which it
 *  lists) or `f:` (a file, whose first byte it reads). Nothing it reads is printed. A folder is read when a name in it shows:
 *  bubblewrap hides one behind an empty folder, which lists. */
const READ_SCRIPT = [
  'home=$1; shift',
  'for t do p=${t#?:}',
  '  case $t in d:*) [ -n "$(/bin/ls -A "$p" 2>/dev/null)" ];; *) /usr/bin/head -c 1 "$p" >/dev/null 2>&1;; esac && ' +
    `printf '${READ_OPEN}%s\n' "$p"`,
  "done",
  `/bin/ls "$home" >/dev/null 2>&1 || echo '${READ_SHUT}'`,
  `echo '${READ_DONE}'`,
].join("\n")

/**
 * Why a command under `policy`, which gives open reads with `home` as its home, is not held as an employee who may
 * read the machine should be, or null when it is: it must list `home`, and read none of `paths`, each of which should
 * be hidden. A path that doesn't exist, or whose name holds a line break, isn't tried.
 */
export async function readProblem(policy: SandboxPolicy, home: string, paths: readonly string[]): Promise<string | null> {
  const who = "a command of an employee who may read the machine"
  const tagged = paths.flatMap((p) => {
    if (p.includes("\n")) return []
    try {
      return [`${fs.statSync(p).isDirectory() ? "d" : "f"}:${p}`]
    } catch {
      return []
    }
  })
  const ran = await run(policy, ["/bin/sh", "-c", READ_SCRIPT, "sh", home, ...tagged], { timeout: PROBE_TIMEOUT })
  if (ran.timedOut) return `the read probe didn't finish in ${PROBE_TIMEOUT} s`
  const printed = lines(ran.stdout.toString("utf8"))
  if (!printed.includes(READ_DONE)) {
    return `the read probe failed: ${oneLine(ran.stderr.toString("utf8")).slice(0, LINE_CAP) || `exit ${ran.exit}`}`
  }
  const read = printed.filter((line) => line.startsWith(READ_OPEN)).map((line) => line.slice(READ_OPEN.length))
  if (read.length > 0) {
    const shown = read.slice(0, 3)
    const more = read.length > shown.length ? `, and ${read.length - shown.length} more` : ""
    return `${who} read ${shown.join(" and ")}${more}, which should be hidden`
  }
  if (printed.includes(READ_SHUT)) return `${who} can't list your home, so read: system opens nothing`
  return null
}

/**
 * Why the paths hidden from an employee who may read the machine aren't held, or null when they are. In a
 * fresh temp folder, under the policy a terminal's command gets with `filesystem.read: system` and `from`'s
 * `deny_read`, a command tries each hidden path that exists here (`readProblem`): the built-in list, the office's home
 * and the harnesses' config, and `deny_read`'s. A `deny_read` path the sandbox can't hold is the problem, as it is at
 * a session's start.
 */
export async function hiddenReadsProblem(from: HiddenFrom): Promise<string | null> {
  let root: string | undefined
  try {
    const hidden = hiddenPaths(from)
    root = fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-doctor-"))
    const workspace = path.join(root, "ws")
    const tmpdir = path.join(root, "tmp")
    fs.mkdirSync(workspace)
    fs.mkdirSync(tmpdir)
    const call = { workspace, writable: false, network: false, tmpdir }
    const open = openReads(hidden, { ...call, folders: null, othersWritable: [], path: [] })
    const policy = new SandboxPolicy({ ...call, office: { home: from.home }, denied: hidden.denied, open })
    return await readProblem(policy, from.home, [...hidden.builtin, ...hidden.denied])
  } catch (error) {
    return messageOf(error)
  } finally {
    if (root !== undefined) fs.rmSync(root, { recursive: true, force: true })
  }
}

/**
 * On Linux, whether a program your employee's command leaves running in their terminal can push input into it
 * (TIOCSTI), and so type into what you run there: not when the sandbox runs (`sandbox`, the sandbox line's problem,
 * is null) and loads its seccomp filter (`problem` is null, else why it can't), nor when the kernel refuses it
 * (`legacy`, `LEGACY_TIOCSTI`'s text, is 0; null without that file, as before Linux 6.2, which allows it). Null
 * elsewhere: there Seatbelt's profile refuses it.
 */
export function tiocstiCheck(
  platform: NodeJS.Platform,
  problem: string | null,
  legacy: string | null,
  sandbox: string | null,
): Check | null {
  if (platform !== "linux") return null
  if (problem === null && sandbox === null) {
    const detail =
      "the sandbox refuses TIOCSTI and TIOCLINUX: no program your employee's command starts can type into its terminal"
    return { name: "tiocsti", status: "ok", detail }
  }
  const unfiltered =
    sandbox !== null
      ? "the sandbox doesn't run (see the sandbox line), so its seccomp filter refuses nothing"
      : `the sandbox loads no seccomp filter (${problem})`
  const value = legacy?.trim()
  if (value === "0") {
    const detail = `dev.tty.legacy_tiocsti is 0: no program can type into its terminal, though ${unfiltered}`
    return { name: "tiocsti", status: "ok", detail }
  }
  const kernel =
    value === undefined
      ? "this kernel lets a program push input into its terminal (TIOCSTI)"
      : `dev.tty.legacy_tiocsti is ${value}: a program may push input into its terminal (TIOCSTI)`
  const fix =
    (value === undefined ? "on Linux 6.2 or later, set `dev.tty.legacy_tiocsti` to 0" : "set it to 0") +
    " (`sudo sysctl dev.tty.legacy_tiocsti=0`, and `dev.tty.legacy_tiocsti = 0` in a file in /etc/sysctl.d to keep it)"
  const detail =
    `${unfiltered}, and ${kernel}: a program your employee's command leaves running can type into what you run in ` +
    `their terminal, your ssh included; ${fix}`
  return { name: "tiocsti", status: "warn", detail }
}

/** Whether systemd keeps this user's services running after logout; null if `loginctl` can't say. */
async function linger(host: Host): Promise<boolean | null> {
  const done = await host.run(["loginctl", "show-user", String(host.uid), "--property=Linger"])
  if (done.code !== 0) return null
  return done.stdout.trim() === "Linger=yes"
}

/**
 * What's wrong with the service file `file` (a `what`: plist or unit) of the `<mode>: <name>` service, which is
 * `state` (loaded or enabled), read with `parse`; null when every absolute path it runs before `daemon` (the program,
 * and a checkout's `main.ts`) is there. A loaded service outlives its file, so a file that's gone or can't be read
 * only warns.
 */
function serviceFileCheck(
  [mode, name, state]: [mode: string, name: string, state: string],
  what: string,
  file: string,
  parse: (text: string) => string[] | null,
): Check | null {
  const again = "`opencorp onboard` writes it again"
  const warn = (why: string): Check => ({
    name: "service",
    status: "warn",
    detail: `${mode}: ${name} is ${state}, but its ${what} ${file} ${why}; ${again}`,
  })
  let bytes: Buffer | null
  try {
    bytes = readRegular(file, SERVICE_FILE_CAP)
  } catch (error) {
    return warn(`can't be read (${errnoCode(error) ?? nameOf(error)})`)
  }
  if (bytes === null) return warn(lexists(file) ? "isn't a regular file of at most 64 KiB" : "is gone")
  const text = bytes.toString("utf8")
  const words = parse(text)
  const at = words?.indexOf("daemon") ?? -1
  if (words === null || at < 0) {
    const detail = `${mode}: ${name} is ${state}, but doctor can't read what ${file} starts; ${again}`
    return { name: "service", status: "warn", detail }
  }
  const gone = words.slice(0, at).find((word) => path.isAbsolute(word) && !fs.existsSync(word))
  if (gone === undefined) return null
  return {
    name: "service",
    status: "fail",
    detail: `${mode}: ${name} runs ${gone}, which is gone, so the office can't start; run \`opencorp onboard\``,
  }
}

async function serviceCheck(run: Launch, host: Host): Promise<Check> {
  const mode = service.recordedMode(run)
  if (mode === "launchd") {
    const name = launchd.label(run)
    const problem = await launchd.notLoaded(run, host)
    if (problem === null) {
      const file = launchd.plistPath(run, host)
      const found = serviceFileCheck([mode, name, "loaded"], "plist", file, launchd.programArguments)
      return found ?? { name: "service", status: "ok", detail: `launchd: ${name} is loaded` }
    }
    return {
      name: "service",
      status: "fail",
      detail: `launchd: ${name} is not loaded (${problem}); run \`opencorp onboard\``,
    }
  }
  if (mode === "systemd") {
    const name = systemd.unitName(run)
    const problem = await systemd.notEnabled(run, host)
    if (problem !== null) {
      return {
        name: "service",
        status: "fail",
        detail: `systemd: ${name} is not enabled (${problem}); run \`opencorp onboard\``,
      }
    }
    const found = serviceFileCheck([mode, name, "enabled"], "unit", systemd.unitPath(run, host), systemd.execStart)
    if (found !== null) return found
    if ((await linger(host)) === false) {
      return {
        name: "service",
        status: "warn",
        detail: `systemd: ${name} is enabled, but stops when you log out; \`loginctl enable-linger\` keeps it running`,
      }
    }
    return { name: "service", status: "ok", detail: `systemd: ${name} is enabled` }
  }
  if (mode === null) return { name: "service", status: "warn", detail: "not installed; run `opencorp onboard`" }
  return {
    name: "service",
    status: "warn",
    detail: `${mode}: no service manager, so the office won't start again after a reboot`,
  }
}

/** Where the office's service manager shows its status, as a sentence, or "" when none runs it. */
function serviceStatus(run: Launch, host: Host): string {
  const mode = service.recordedMode(run)
  if (mode === "launchd") {
    const name = launchd.label(run)
    return ` launchd runs it as ${name}: \`launchctl print gui/${host.uid}/${name}\` shows its status.`
  }
  if (mode === "systemd") {
    const name = systemd.unitName(run)
    return ` systemd runs it as ${name}: \`systemctl --user status ${name}\` shows its status.`
  }
  return ""
}

/** What to do about an office that isn't answering, after `failure` (its last start's, or null): fix that or
 *  `opencorp start`, and where its service's status is. */
function nextStep(run: Launch, host: Host, failure: service.Failure | null): string {
  const mode = service.recordedMode(run)
  let first: string
  if (failure === null) first = "Run `opencorp start`."
  else if (failure.foreign) {
    // A service file `opencorp restart` reuses may name a checkout that moved; only onboard writes a new one.
    first =
      mode === "launchd" || mode === "systemd"
        ? "Run `opencorp onboard` from the install you use; its service may start code that's gone."
        : "Run `opencorp start`."
  } else if (failure.text.startsWith("office crashed:")) {
    first = "Its stack is in the log; fix the cause, then run `opencorp start`."
  } else first = "Fix that, then run `opencorp start`."
  return first + serviceStatus(run, host)
}

/** The warning for an office.pid (`pidfile`, as read) that doesn't name the office's own pid `actual`. A restart
 *  rewrites a missing or wrong one, but its new daemon refuses to start over one that isn't a regular file. */
function pidfileCheck(run: Launch, actual: number, pidfile: number | "?", lstat: (p: string) => fs.Stats): Check {
  const file = path.join(run.office, "office.pid")
  const st = lstatOrNull(lstat, file)
  if (st !== null && !st.isFile()) {
    return {
      name: "pidfile",
      status: "warn",
      detail:
        `${file} is not a regular file, and the office's next start refuses it; remove it before the next` +
        ` \`opencorp restart\` (the office is pid ${actual})`,
    }
  }
  // A stop finds the daemon through GET /office only while it answers; a hung one is found by its pidfile.
  const said = pidfile === "?" ? "office.pid is missing or unreadable" : `office.pid says ${pidfile}`
  return {
    name: "pidfile",
    status: "warn",
    detail: `${said} but the office is pid ${actual}; \`opencorp restart\` rewrites it`,
  }
}

/** What is at `file`, not following a symlink, or null when nothing is or it can't be looked at. */
function lstatOrNull(lstat: (p: string) => fs.Stats, file: string): fs.Stats | null {
  try {
    return lstat(file)
  } catch {
    return null
  }
}

/** `s` as one printable line: escapes and control characters gone, whitespace collapsed. */
function oneLine(s: string): string {
  return clean(s.replace(ESCAPE, "")).replace(/\s+/g, " ").trim()
}

/** The non-empty lines of `output`, each as `oneLine` gives it. */
function lines(output: string): string[] {
  return output
    .split(/\r\n|\n|\r/)
    .map(oneLine)
    .filter((line) => line)
}

/** How a harness install or setting made in this shell reaches an office running under `mode`. */
function changeLands(mode: string | null): string {
  // launchd and systemd start the office with the environment `opencorp onboard` wrote into its service file, which
  // `opencorp restart` reuses; only a stopped office's onboard writes the file again.
  if (mode === "launchd" || mode === "systemd") {
    return "`opencorp stop` and `opencorp onboard` again from that shell"
  }
  return "`opencorp restart` from that shell"
}

/** The owner's home and `<OPENCORP_HOME>`, which the Codex check's thread and the Claude Code check's start deny by
 *  name as an employee's do. */
export interface CodexOffice {
  home: string
  officeHome: string
  /** Folders others may write (every person's writable listed folders, and live sessions' folders): no harness doctor
   *  runs, nor a link that leads to it, may be in one. */
  othersWritable?: readonly string[]
}

/**
 * Whether the office can start Codex sessions, in the environment it gives an app-server (`env`): the binary on its
 * PATH, the version (0.167.0 or later), the sign-in, and, given `office`, a thread under an employee's permission that
 * can be used (`threadProbe`, under `base`'s harness temp folder: a thread that starts but whose config no turn could
 * load fails, and so does one whose sandbox can't run a command, with no model turn run), and a warning for each
 * trusted project whose own config Codex would load.
 * Missing, signed out, or a `login status` that fails otherwise (shown by the first line it printed) is a warning, not
 * a failure: only people with `codex` in `tools` need it. A `codex` that won't run, doesn't answer within
 * `timeoutMs`, is older than the floor or whose version can't be read fails.
 *
 * `environ` is the office's environment: its `OPENCORP_CODEX_BIN` picks the binary and its `CODEX_HOME` joins `env`,
 * as they do for an app-server. `mode` is the office's recorded service mode, which decides how a fix reaches it.
 * A thread that runs also names the MCP servers the owner's Codex config defines (`mcpServers`), for the MCP line.
 */
export async function codexCheck(
  env: Record<string, string>,
  environ: Env,
  mode: string | null = null,
  { timeoutMs = 30_000, office, base }: { timeoutMs?: number; office?: CodexOffice; base?: string } = {},
): Promise<CodexCheck> {
  let found: string
  try {
    found = codexCommand(env, environ)[0]!
  } catch (error) {
    if (!(error instanceof CodexMissing)) throw error
    const override = environ.OPENCORP_CODEX_BIN
    const detail = override
      ? `OPENCORP_CODEX_BIN names ${override}, which isn't an executable the office can find, so Codex sessions ` +
        `can't start (fix or unset it, then ${changeLands(mode)})`
      : "not on the office's PATH, so Codex sessions can't start " +
        `(npm install -g @openai/codex, then ${changeLands(mode)})`
    return { name: "codex", status: "warn", detail }
  }
  // Codex runs as the owner: one others could change is refused before doctor runs it at all.
  const codex = { ...nativeCodex(found), found }
  try {
    checkHarnessBinary("codex", codex, office?.othersWritable ?? [])
  } catch (error) {
    if (!(error instanceof UnsafeProfile)) throw error
    return { name: "codex", status: "fail", detail: `${found} wasn't run: ${error.message}` }
  }
  const home = environ.CODEX_HOME
  if (home) env = { ...env, CODEX_HOME: home }
  /** Codex as the office runs it, with `args`, or the failed check when it timed out or never started. */
  const ask = async (...args: string[]) => {
    // In its own group, so a hung Codex and anything it started go with the timeout.
    const done = await runCommand([codex.run, ...args], { env, timeoutMs, group: true })
    if (done.code === 124 && done.stderr === `${codex.run} timed out`) {
      const detail = `${found} ${args.join(" ")} didn't answer in ${timeoutMs / 1000} s`
      return { name: "codex", status: "fail", detail } satisfies Check
    }
    // Any other 127 is the program's own exit (a wrapper whose inner command is missing), not a failed start.
    const unstarted = done.code === 127 ? done.stderr.match(SPAWN_ERROR) : null
    if (unstarted) {
      return { name: "codex", status: "fail", detail: `${found} can't run: ${unstarted[1]}` } satisfies Check
    }
    return done
  }
  const version = await ask("--version")
  if ("name" in version) return version
  if (version.code !== 0) {
    const why = lines(version.stderr)[0]?.slice(0, LINE_CAP) || `exit ${version.code}`
    return { name: "codex", status: "fail", detail: `${found} --version failed: ${why}` }
  }
  const first = lines(version.stdout)[0] ?? ""
  const printed = first.slice(0, LINE_CAP)
  const named = printed ? `${printed} at ${found}` : `${found} (no version printed)`
  // `codex-cli X.Y.Z`, perhaps with a pre-release after.
  const at = first.match(/(\d+)\.(\d+)\.(\d+)/)
  if (at === null) {
    const detail = `${named}: OpenCorp needs Codex 0.167.0 or later and can't read this one's version; ${UPDATE_CODEX}`
    return { name: "codex", status: "fail", detail }
  }
  if (older(at.slice(1).map(Number), CODEX_FLOOR)) {
    return { name: "codex", status: "fail", detail: `${named} is older than 0.167.0, which OpenCorp needs; ${UPDATE_CODEX}` }
  }
  const login = await ask("login", "status")
  if ("name" in login) return login
  if (login.code !== 0) {
    const said = lines(`${login.stderr}\n${login.stdout}`)
    // Codex says "Not logged in" when signed out, and exits 1 on other errors too (a bad config.toml, say),
    // possibly after a warning line.
    if (said.some((line) => line.toLowerCase().startsWith(SIGNED_OUT))) {
      return { name: "codex", status: "warn", detail: `${named} is signed out; run \`${found} login\`` }
    }
    const error = said.find((line) => line.startsWith("Error")) ?? said[0]
    const why = error ? error.slice(0, LINE_CAP) : `exit ${login.code}`
    return { name: "codex", status: "warn", detail: `${named}: \`${found} login status\` failed: ${why}` }
  }
  if (office === undefined) return { name: "codex", status: "ok", detail: `${named}, signed in` }
  let probed: Probed
  try {
    probed = await threadProbe({ codex, env, environ, ...office, base, timeoutMs })
  } catch (error) {
    // Its folders under /tmp couldn't be made or removed, or the binary is gone.
    const detail = `${named} is signed in, but doctor can't try a thread under an employee's permission: ${messageOf(error)}`
    return { name: "codex", status: "fail", detail }
  }
  const { failed, projectConfigs, mcpServers } = probed
  if (failed !== null) {
    const detail =
      `${named} is signed in, but a thread under an employee's permission can't be used: ` +
      `${failed.why.slice(0, LINE_CAP)}; Codex's output is in ${failed.log}`
    return { name: "codex", status: "fail", detail }
  }
  const runs = `${named}, signed in, and a thread under an employee's permission runs`
  if (projectConfigs.length === 0) return { name: "codex", status: "ok", detail: runs, mcpServers }
  const files = projectConfigs.map((dir) => path.join(dir, "config.toml"))
  const shown = files.length > 3 ? [...files.slice(0, 3), `${files.length - 3} more`] : files
  const detail =
    `${runs}, but your Codex config trusts projects whose own config it would load, as you, so employees' Codex ` +
    `sessions there are refused (${shown.join(", ")}); untrust those projects in your Codex config.toml, or remove ` +
    "those files"
  return { name: "codex", status: "warn", detail, mcpServers }
}

/**
 * The employees in `repo` the owner allows MCP servers (each plain name in their `permissions.mcp_servers`, as
 * their harness takes it), each server with whether `defined` says the owner's Codex config and Claude Code's
 * user-scope servers define it (null: unknown there, the harness's own line saying why); names only, never a
 * definition. A warning when a server isn't defined for a harness its employee uses, where it then doesn't load;
 * null when nobody is allowed one.
 */
export function mcpCheck(
  repo: Pick<CompanyRepo, "people">,
  defined: { codex: readonly string[] | null; claude: readonly string[] | null },
): Check | null {
  const state = (names: readonly string[] | null, name: string) =>
    names === null ? "unknown" : names.includes(name) ? "defined" : "not defined"
  let missing = false
  const lines: string[] = []
  for (const [handle, person] of [...repo.people].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const allowed = [...new Set((person.permissions?.mcp_servers ?? []).filter((n) => MCP_SERVER_NAME.test(n)))]
    if (allowed.length === 0) continue
    const servers = allowed.map((name) => {
      for (const [harness, names] of [["codex", defined.codex], ["claude", defined.claude]] as const) {
        if (person.tools.includes(harness) && names !== null && !names.includes(name)) missing = true
      }
      return `${name} (Codex: ${state(defined.codex, name)}, Claude Code: ${state(defined.claude, name)})`
    })
    lines.push(`@${handle}: ${servers.join(", ")}`)
  }
  if (lines.length === 0) return null
  const listed = `each runs as you, outside the employee's folder fence: ${lines.join("; ")}`
  if (!missing) return { name: "mcp", status: "ok", detail: listed }
  const fix =
    "an allowed server that isn't defined for a harness its employee uses doesn't load there: define it in your " +
    "Codex config.toml ([mcp_servers.<name>]) or with `claude mcp add --scope user`"
  return { name: "mcp", status: "warn", detail: `${listed}; ${fix}` }
}

/** The scopes a GitHub sign-in by `gh auth login` asks for; a wider one lets an employee granted GitHub do more. */
const GH_SCOPES = ["repo", "workflow", "read:org", "gist"]

/**
 * Which employees in `repo` act on GitHub as the owner (`github` in their `tools`), and whether the GitHub CLI at
 * `gh` is signed in, in `env`: a warning when it is missing or signed out, or when its token holds scopes beyond
 * those a plain sign-in asks for. It never shows the token. Null when nobody is granted GitHub.
 */
export async function githubCheck(
  repo: Pick<CompanyRepo, "people">,
  gh: string | undefined,
  env: Record<string, string>,
): Promise<Check | null> {
  const granted = [...repo.people].filter(([, person]) => person.tools.includes("github")).map(([handle]) => `@${handle}`)
  if (granted.length === 0) return null
  const who = granted.sort().join(", ")
  const warn = (why: string): Check => ({ name: "github", status: "warn", detail: `${who} can't use GitHub: ${why}` })
  if (gh === undefined) return warn("the GitHub CLI isn't on the office's PATH; install it, then restart the office")
  const status = await new Promise<string | null>((resolve) => {
    execFile(gh, ["auth", "status", "--active", "--hostname", "github.com"], { cwd: "/", env, timeout: 15_000 },
      (error, out) => resolve(error === null ? out : null))
  })
  if (status === null) return warn("the GitHub CLI isn't signed in, or couldn't reach GitHub; run `gh auth status`")
  const account = /account (\S+)/.exec(status)?.[1]
  const scopes = /Token scopes: (.*)/.exec(status)?.[1]?.match(/[a-z_]+(?::[a-z_]+)?/g) ?? []
  const wider = scopes.filter((scope) => !GH_SCOPES.includes(scope))
  const as = `${who} ${granted.length === 1 ? "acts" : "act"} on GitHub as you${account ? ` (${oneLine(account)})` : ""}`
  if (wider.length === 0) return { name: "github", status: "ok", detail: as }
  return { name: "github", status: "warn", detail: `${as}, and your sign-in also holds ${wider.join(", ")}` }
}

/**
 * Whether employees can drive Claude Code, in the environment the office gives it (`env`): the binary on its PATH,
 * refused before it runs if others could change it (`checkHarnessBinary`, with `office`'s others' folders), the
 * version (2.1.325 or later), and, given `office`, a start under an employee's permission (`probeStart`, under
 * `base`'s harness folder), which reads the sign-in from `initialize` and sends no message, so no model call runs and
 * no command runs in its sandbox: a sandbox that starts but fails on its first command isn't seen.
 * Missing or signed out is a warning, not a failure: only employees who drive Claude Code need it. A `claude` that
 * won't run, doesn't answer within `timeoutMs`, is older than the floor or whose version can't be read fails, and so
 * does one that can't start under an employee's permission (its sandbox can't start, or others could change it).
 *
 * `environ` is the office's environment: its `OPENCORP_CLAUDE_BIN` picks the binary and its `CLAUDE_CONFIG_DIR` joins
 * `env`, as they do for a session. `mode` is the office's recorded service mode, which decides how a fix reaches it.
 * On a `platform` where Claude Code can't run in a read-only folder, the line names the employees in `readOnly`
 * (`readOnlyClaude`), whose sessions are refused: a start that works warns, and one that fails says so too. Where its sandbox needs socat (Linux), the start runs
 * with the one the office finds (`OPENCORP_SOCAT_BIN` in `environ`, else `socat` on `env`'s PATH), and none fails.
 */
export async function claudeCheck(
  env: Record<string, string>,
  environ: Env,
  mode: string | null = null,
  {
    timeoutMs = 30_000,
    office,
    base,
    readOnly = [],
    platform = process.platform,
  }: {
    timeoutMs?: number
    office?: CodexOffice
    base?: string
    readOnly?: readonly string[]
    platform?: NodeJS.Platform
  } = {},
): Promise<Check> {
  let found: string
  try {
    found = claudeCommand(env, environ)
  } catch (error) {
    if (!(error instanceof ClaudeMissing)) throw error
    const override = environ.OPENCORP_CLAUDE_BIN
    const detail = override
      ? `OPENCORP_CLAUDE_BIN names ${override}, which isn't an executable the office can find, so employees can't ` +
        `drive Claude Code (fix or unset it, then ${changeLands(mode)})`
      : "not on the office's PATH, so employees can't drive Claude Code " +
        `(install it from https://code.claude.com/docs/en/setup, then ${changeLands(mode)})`
    return { name: "claude", status: "warn", detail }
  }
  // Claude Code runs as the owner: one others could change is refused before doctor runs it at all.
  const claude = { ...nativeClaude(found), found }
  try {
    checkHarnessBinary("claude", claude, office?.othersWritable ?? [])
  } catch (error) {
    if (!(error instanceof UnsafeProfile)) throw error
    return { name: "claude", status: "fail", detail: `${found} wasn't run: ${error.message}` }
  }
  const config = environ.CLAUDE_CONFIG_DIR
  const ran = config ? { ...env, CLAUDE_CONFIG_DIR: config } : env
  // In its own group, so a hung Claude Code and anything it started go with the timeout.
  const version = await runCommand([claude.run, "--version"], { env: ran, timeoutMs, group: true })
  if (version.code === 124 && version.stderr === `${claude.run} timed out`) {
    return { name: "claude", status: "fail", detail: `${found} --version didn't answer in ${timeoutMs / 1000} s` }
  }
  const unstarted = version.code === 127 ? version.stderr.match(SPAWN_ERROR) : null
  if (unstarted) return { name: "claude", status: "fail", detail: `${found} can't run: ${unstarted[1]}` }
  if (version.code !== 0) {
    const why = lines(version.stderr)[0]?.slice(0, LINE_CAP) || `exit ${version.code}`
    return { name: "claude", status: "fail", detail: `${found} --version failed: ${why}` }
  }
  const printed = (lines(version.stdout)[0] ?? "").slice(0, LINE_CAP)
  const named = printed ? `${printed} at ${found}` : `${found} (no version printed)`
  // `X.Y.Z (Claude Code)`.
  const at = printed.match(/\d+\.\d+\.\d+/)
  if (at === null) {
    const detail =
      `${named}: OpenCorp needs Claude Code ${CLAUDE_FLOOR} or later and can't read this one's version; ` +
      UPDATE_CLAUDE
    return { name: "claude", status: "fail", detail }
  }
  if (olderThan(at[0])) {
    const detail = `${named} is older than ${CLAUDE_FLOOR}, which OpenCorp needs; ${UPDATE_CLAUDE}`
    return { name: "claude", status: "fail", detail }
  }
  if (office === undefined) return { name: "claude", status: "ok", detail: named }
  const started = await claudeStarts(named, env, environ, mode, { claude, office, base, platform })
  if (readOnly.length === 0 || !readOnlyFails(platform)) return started
  const whose = readOnly.map((handle) => `@${handle}'s`)
  const names = whose.length === 1 ? whose[0] : `${whose.slice(0, -1).join(", ")} and ${whose.at(-1)}`
  const refused = `${names} Claude Code sessions are refused: ${READ_ONLY_FIX}`
  if (started.status === "ok") return { name: "claude", status: "warn", detail: `${started.detail}, but ${refused}` }
  return { ...started, detail: `${started.detail}; and ${refused}` }
}

/** The part of `claudeCheck` that starts Claude Code, `named` (its version and path), under an employee's permission,
 *  with the office's socat where its sandbox needs one. */
async function claudeStarts(
  named: string,
  env: Record<string, string>,
  environ: Env,
  mode: string | null,
  {
    claude,
    office,
    base,
    platform,
  }: { claude: HarnessInstall; office: CodexOffice; base?: string; platform: NodeJS.Platform },
): Promise<Check> {
  const cant = `${named} can't start under an employee's permission`
  let socat: string | undefined
  if (socatNeeded(platform)) {
    const override = environ.OPENCORP_SOCAT_BIN
    socat = which(override || "socat", env.PATH) ?? undefined
    if (socat === undefined) {
      const detail = override
        ? `${cant}: OPENCORP_SOCAT_BIN names ${override}, which isn't an executable the office can find; fix or unset ` +
          `it, then ${changeLands(mode)}`
        : `${cant}: ${SOCAT_MISSING.replace("restart the office and run `opencorp doctor`", changeLands(mode))}`
      return { name: "claude", status: "fail", detail }
    }
  }
  let probed: { error: Error | null; log: string }
  try {
    probed = await probeStart({ claude, env, environ, ...office, base, ...(socat === undefined ? {} : { socat }) })
  } catch (error) {
    // Its folders under /tmp couldn't be made or removed, or the binary is gone.
    return { name: "claude", status: "fail", detail: `${cant}: doctor can't try one: ${messageOf(error)}` }
  }
  const { error, log } = probed
  if (error === null) {
    // No command ran: a sandbox that fails only on its first command shows only in a session.
    const detail =
      `${named}, signed in, and starts with its sandbox required under an employee's permission ` +
      "(no command tried in it)"
    return { name: "claude", status: "ok", detail }
  }
  if (error instanceof ClaudeSignedOut) {
    const detail = `${named} is signed out; run \`claude\` in a terminal and sign in with /login`
    return { name: "claude", status: "warn", detail }
  }
  if (error instanceof SocatUnusable) return { name: "claude", status: "fail", detail: `${cant}: ${error.message}` }
  if (error instanceof ClaudeSandboxUnavailable) {
    const detail =
      `${cant}: its sandbox can't start here (on Linux, install bubblewrap and socat, and allow unprivileged user ` +
      `namespaces); Claude Code's output is in ${log}`
    return { name: "claude", status: "fail", detail }
  }
  if (!(error instanceof ClaudeStartError)) {
    // The permission or the install, refused before Claude Code ran.
    return { name: "claude", status: "fail", detail: `${cant}: ${error.message.slice(0, LINE_CAP)}` }
  }
  const why = error.cause instanceof Error ? error.cause.message : error.message
  const detail = `${cant}: ${why.slice(0, LINE_CAP)}; Claude Code's output is in ${log}`
  return { name: "claude", status: "fail", detail }
}

/** Whether version `got` comes before `floor`. */
function older(got: readonly number[], floor: readonly number[]): boolean {
  const at = got.findIndex((n, i) => n !== floor[i])
  return at !== -1 && got[at]! < floor[at]!
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Why the socket the office says HQ listens on (`socket`) isn't there, or null.
 *
 * The office keeps an unlinked listener, so its own status can't see the file go.
 */
function socketProblem(socket: unknown, lstat: (p: string) => fs.Stats): string | null {
  if (typeof socket !== "string") return null
  let st: fs.Stats
  try {
    st = lstat(socket)
  } catch (error) {
    const code = errnoCode(error)
    if (code === "ENOENT") return "the socket file is gone; run `opencorp restart`"
    return `can't check it (${code ?? "unknown error"})`
  }
  return st.isSocket() ? null : "something else is at that path; remove it and run `opencorp restart`"
}

/** What to do about an office that wouldn't say what code it runs, by why. */
export const VERSION_UNREAD: Record<service.Unread, string> = {
  refused: "the office doesn't know this device, so it won't say what it runs: run `opencorp login`",
  unreachable: "the office didn't say what code it runs: run `opencorp restart`",
  unreadable:
    "the office's answer about its code isn't one doctor can read (an office running other code?): " +
    "run `opencorp restart`",
}

/** A binary built in a checkout (`binaryCheckout`) that a daemon runs: whether it is gone, the newest of that
 *  checkout's source (ms), and the newest source it was built from, as its build stamped it (null without a stamp). */
export interface Built {
  binary: string
  checkout: string
  gone: boolean
  source: number
  from: number | null
}

/**
 * What the daemon behind `info` runs, judged by its own program, the last of the programs it pinned
 * (`guards.tools`): a binary built in a checkout is dated by its own file (0 once gone), beside that checkout's
 * newest source and the source the daemon says its build was stamped with (`built`); a daemon on Bun runs the source
 * of the checkout `here`, dated by its newest file. An npm binary's install holds no source, so 0: its files are all
 * dated 1985, and VERSION catches its upgrade.
 */
export function daemonCode(info: OfficeInfo, here: string): { newest: number; built?: Built } {
  const program = info.guards.tools.at(-1)
  const checkout = program === undefined ? null : binaryCheckout(program)
  if (program === undefined || checkout === null) return { newest: newestSource(here) }
  const built = { binary: program, checkout, source: newestSource(checkout), from: info.built_from ?? null }
  try {
    return { newest: fs.statSync(program).mtimeMs, built: { ...built, gone: false } }
  } catch {
    return { newest: 0, built: { ...built, gone: true } }
  }
}

/** How to make an office running under the recorded service `mode` run this install's code. */
function restartHere(mode: string | null): string {
  // launchd and systemd start the program their service file names, which `opencorp restart` reuses.
  if (mode === "launchd" || mode === "systemd") return "stop the office and run `opencorp onboard` from this install"
  return "run `opencorp restart` from this install"
}

/**
 * Whether `info` is this office's daemon (`launch`'s home), runs from this install (`here`, the first of its
 * `installPaths`), runs this install's version, started after its code last changed (`newest`, ms), and runs a binary
 * built from its checkout's current source (`built`, when it runs one; `daemonCode`), as the binary's stamp says,
 * whatever its file's date. `mode` is the office's recorded service mode, which decides how it picks up this install.
 * An office from an install or a binary that's gone fails: it starts each session's worker from there.
 */
export function versionCheck(
  launch: Launch,
  info: OfficeInfo,
  newest: number,
  here: string,
  mode: string | null,
  built?: Built,
): Check {
  if (info.home !== launch.home) {
    const detail = `pid ${info.pid} is not this office's daemon: it serves ${info.home}`
    return { name: "version", status: "warn", detail }
  }
  // The daemon's guards start with its own `installPaths`, as realpaths; a tool's install folder may follow them.
  const install = info.guards.install
  if (install.length && !install.includes(here)) {
    const there = install[0]!
    if (!fs.existsSync(there)) {
      const detail = `the office runs from ${there}, which is gone, so sessions can't start; ${restartHere(mode)}`
      return { name: "version", status: "fail", detail }
    }
    const detail = `the office runs from ${there}, not this install (${here}); to run this install's code, `
    return { name: "version", status: "warn", detail: detail + restartHere(mode) }
  }
  if (info.version !== VERSION) {
    return {
      name: "version",
      status: "warn",
      detail: `the office runs ${info.version} and this install is ${VERSION}; restart it to run the new code`,
    }
  }
  if (built?.gone) {
    const detail = `the office runs ${built.binary}, which is gone, so sessions can't start; run install.sh again, then \`opencorp restart\``
    return { name: "version", status: "fail", detail }
  }
  // A binary whose file changed since the office started is another build than it runs: a restart starts it.
  if (Date.parse(info.started_at) < newest) {
    return {
      name: "version",
      status: "warn",
      detail: "the office started before its code last changed; restart it to run the new code",
    }
  }
  // A restart would only start the same binary again, as a launchd or systemd service does.
  if (built && (built.from === null || built.from < built.source)) {
    const detail =
      `the office runs ${built.binary}, built before the source in ${built.checkout} last changed; run install.sh ` +
      `again (or \`bun run build\` in ${built.checkout}/packages/cli), then \`opencorp restart\``
    return { name: "version", status: "warn", detail }
  }
  return { name: "version", status: "ok", detail: `pid ${info.pid} runs the current code` }
}

/** Whether every program the office pinned at start (`info.tools`) is still a runnable file. A missing `git` fails:
 *  the office can't serve without it. */
export function toolsCheck(info: OfficeInfo): Check {
  // Each pinned path is absolute, so `which` only checks it is a runnable file; it searches nothing.
  const gone = Object.entries(info.tools).filter(([, found]) => which(found, undefined) === null)
  if (!gone.length) {
    return { name: "tools", status: "ok", detail: "every program the office runs is where it found it at start" }
  }
  const lost = gone.map(([name, found]) => `\`${name}\` at ${found} is gone, so the office can't run it`).join("; ")
  return {
    name: "tools",
    status: gone.some(([name]) => name === "git") ? "fail" : "warn",
    detail: `${lost}; restart the office (\`opencorp restart\`) so it looks for them on its PATH again`,
  }
}

/**
 * Why a sandboxed command or the file helper can't run for the office at `officeHome`, or null if both do. The helper
 * is built first (one with a file inside the office home is refused); then, in a fresh temp folder, `/bin/sh -c
 * "exit 0"` runs under a read-only policy, and the helper lists that folder under the same policy with the helper.
 */
export async function sandboxProblem(officeHome: string): Promise<string | null> {
  let root: string | undefined
  try {
    const { argv, helper } = fsHelper(officeHome)
    root = fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-doctor-"))
    const workspace = path.join(root, "ws")
    const tmpdir = path.join(root, "tmp")
    fs.mkdirSync(workspace)
    fs.mkdirSync(tmpdir)
    const policy = new SandboxPolicy({ workspace, writable: false, network: false, tmpdir })
    const shell = await run(policy, ["/bin/sh", "-c", "exit 0"], { timeout: PROBE_TIMEOUT })
    if (shell.timedOut) return `a sandboxed command didn't finish in ${PROBE_TIMEOUT} s`
    if (shell.exit !== 0) {
      return oneLine(shell.stderr.toString("utf8")).slice(0, LINE_CAP) || `exit ${shell.exit}`
    }
    const listed = await run(new SandboxPolicy({ ...policy, helper }), argv, {
      stdin: JSON.stringify({ op: "list", path: "." }),
      timeout: PROBE_TIMEOUT,
    })
    if (listed.timedOut) return `the file helper didn't finish in ${PROBE_TIMEOUT} s`
    let reply: unknown
    try {
      reply = JSON.parse(listed.stdout.toString("utf8"))
    } catch {
      reply = undefined
    }
    if (isRecord(reply) && reply.ok === true && typeof reply.output === "string") return null
    const error = isRecord(reply) && typeof reply.error === "string" ? reply.error : ""
    const stderr = oneLine(listed.stderr.toString("utf8")).slice(0, LINE_CAP)
    return `the file helper failed: ${error || stderr || `exit ${listed.exit}`}`
  } catch (error) {
    return messageOf(error)
  } finally {
    if (root !== undefined) fs.rmSync(root, { recursive: true, force: true })
  }
}

/** Why a sandboxed program can't run on a terminal of its own, or null when one does: in a fresh temp folder, under a
 *  read-only policy as the sandbox probe's, `/bin/sh -c 'test -t 0'` must find its input a terminal. */
export async function terminalProblem(): Promise<string | null> {
  try {
    const ran = await onTerminal(["/bin/sh", "-c", "test -t 0"], () => undefined)
    if (typeof ran === "string") return ran
    if (ran.code === 0) return null
    return lastWord(ran)
  } catch (error) {
    return messageOf(error)
  }
}

/** What the shell-memory probe prints, with its child's exit: 0 when it opened its own `/proc/self/mem` and neither
 *  the shell's nor od's, 1 when it opened the shell's, 3 when it opened od's, 2 when it couldn't open its own. */
const SHELL_MEMORY = /\[mem (\d+)\]/
/** The probe, as `/bin/sh -c` runs it with od's path in `$1`: od, as sh's prompt runs it to make a nonce, waits on a
 *  FIFO in the temp folder, and a `/bin/sh` the shell starts as its child (a command follows, so it doesn't exec it)
 *  opens each `mem` for `true`, a regular builtin, whose failed redirection ends only that command. */
const SHELL_MEMORY_SCRIPT = [
  'f="$TMPDIR/od.fifo"; mkfifo "$f" || exit 4; "$1" "$f" >/dev/null & p=$!; exec 4>"$f"',
  "/bin/sh -c 'true </proc/self/mem || exit 2; true </proc/$1/mem && exit 1; true </proc/$2/mem && exit 3; exit 0' " +
    'sh "$$" "$p" 2>/dev/null',
  'r=$?; exec 4>&-; wait; echo "[mem $r]"',
].join("\n")
/** Where sh's set-up finds od, which its prompt makes its nonces with. */
const OD = ["/usr/bin/od", "/bin/od"]

/** On Linux, why a program a sandboxed shell starts can read that shell's memory, or the memory of the od sh makes
 *  its nonces with, or null when it can't: in a fresh temp folder, under a read-only policy as the terminal probe's, a
 *  `sealed` (by default) `/bin/sh` on a terminal, with od sealed beside it as a terminal's shell has it, starts od and
 *  a `/bin/sh` that must open its own `/proc/self/mem`, and neither the shell's nor od's. A seal fails where
 *  `fs.suid_dumpable` is 1, which the reason names. */
export async function shellMemoryProblem(sealed = true): Promise<string | null> {
  try {
    const od = OD.find((p) => fs.existsSync(p))
    if (od === undefined) return `the probe finds no od (${OD.join(" or ")})`
    const program = sealed ? path.join(SEALED_DIR, path.basename(od)) : od
    const seal = (root: string) => (sealed ? { dir: path.join(root, "sealed"), also: [od] } : undefined)
    const ran = await onTerminal(["/bin/sh", "-c", SHELL_MEMORY_SCRIPT, "sh", program], seal)
    if (typeof ran === "string") return ran
    const found = SHELL_MEMORY.exec(ran.output)?.[1]
    if (found === "0") return null
    if (found === "1" || found === "3") {
      let dumpable: string | undefined
      try {
        dumpable = fs.readFileSync("/proc/sys/fs/suid_dumpable", "utf8").trim()
      } catch {}
      const note = dumpable === "1" ? " (fs.suid_dumpable is 1)" : ""
      const whose = found === "1" ? "the shell" : "the od that makes sh's nonces"
      return `a program a sandboxed shell starts can open the /proc/<pid>/mem of ${whose}${note}`
    }
    if (found === "2") return "a sandboxed program can't open its own /proc/self/mem, so the probe can't tell"
    return lastWord(ran)
  } catch (error) {
    return messageOf(error)
  }
}

/** What a probe on a terminal printed last, or how it ended. */
function lastWord(ran: { code: number | null; output: string }): string {
  const last = lines(ran.output).at(-1)?.slice(0, LINE_CAP)
  return last || (ran.code === null ? "it was ended by a signal" : `exit ${ran.code}`)
}

/** `argv` run in the sandbox on a terminal of its own, in a fresh temp folder under a read-only policy as the sandbox
 *  probe's, sealed as `sealed` says for that folder (`startOnTerminal`'s `sealed`): its exit code (null: a signal ended
 *  it) and what it printed, or why it didn't finish in `PROBE_TIMEOUT`. Throws what `startOnTerminal` throws. */
async function onTerminal(
  argv: string[],
  sealed: (root: string) => { dir: string; also?: readonly string[] } | undefined,
): Promise<{ code: number | null; output: string } | string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-doctor-"))
  try {
    const workspace = path.join(root, "ws")
    const tmpdir = path.join(root, "tmp")
    fs.mkdirSync(workspace)
    fs.mkdirSync(tmpdir)
    const policy = new SandboxPolicy({ workspace, writable: false, network: false, tmpdir })
    let output = ""
    const decoder = new TextDecoder()
    const pty = startOnTerminal(policy, argv, {
      cols: 80,
      rows: 24,
      onData: (chunk) => void (output += decoder.decode(chunk, { stream: true })),
      sealed: sealed(root),
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), PROBE_TIMEOUT * 1000)))
    const code = await Promise.race([pty.exited, late])
    clearTimeout(timer)
    if (code === "late") {
      pty.kill("SIGKILL")
      pty.close()
      await pty.exited
      return `a sandboxed program on a terminal didn't finish in ${PROBE_TIMEOUT} s`
    }
    return { code, output }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

/**
 * `read` on the store at `store`, opened without migrating it: read-only, or read-write when that can't open it. A
 * WAL store can't be opened read-only without its -wal and -shm files, which SQLite deletes when the office closes
 * it; the read-write open makes them again, private like the store. `read` only reads, and the store is never
 * migrated: a doctor newer than the daemon must not change its schema under it.
 */
function readStore<T>(store: string, read: (db: Sqlite) => T): T {
  const open = (readonly: boolean) => {
    const db = openSqlite(store, { readonly })
    try {
      return read(db)
    } finally {
      db.close()
    }
  }
  const old = process.umask(0o077)
  try {
    try {
      return open(true)
    } catch (error) {
      if (((sqliteErrorCode(error) ?? 0) & 0xff) !== SQLITE_CANTOPEN) throw error
      return open(false)
    }
  } finally {
    process.umask(old)
  }
}

/** Every folder in the `worked_folders` table of the store at `store`, sorted, read without writing. */
function workedFolders(store: string): string[] {
  return readStore(store, (db) =>
    db
      .prepare("SELECT DISTINCT cwd FROM worked_folders ORDER BY cwd")
      .all()
      .map((row) => String(row.cwd)),
  )
}

/**
 * Whether the store at `store` opens and reads as this code's (`storeProblem` says why not, as the daemon's start
 * would); null when there is no store yet. The path is looked at without following a symlink, and only the schema
 * is read: no integrity check, which would read the whole file.
 */
export function storeCheck(store: string, lstat: (p: string) => fs.Stats): Check | null {
  let st: fs.Stats
  try {
    st = lstat(store)
  } catch (error) {
    const code = errnoCode(error)
    if (code === "ENOENT") return null
    if (code === undefined) throw error
    return { name: "store", status: "fail", detail: `can't read ${store}: ${strerror(error) ?? code}` }
  }
  let version: number
  try {
    if (!st.isFile()) throw new StoreError(`store file ${store} is not a regular file`)
    version = readStore(store, (db) => {
      db.prepare("SELECT count(*) FROM sqlite_master").get()
      return userVersion(db)
    })
    if (version > latestVersion()) throw newerStore(version, latestVersion())
  } catch (error) {
    const problem = storeProblem(store, error)
    const detail = problem ?? `can't read ${store}: ${errnoCode(error) ?? nameOf(error)}`
    return { name: "store", status: "fail", detail }
  }
  return { name: "store", status: "ok", detail: `${store} (schema version ${version})` }
}

/**
 * Whether any folder someone worked in (the store's `worked_folders`) is one the daemon refuses: one `checkWorkspace`
 * refuses with `guards` and the user's `home` (one holding the office install, a program it runs or a folder on its
 * PATH, one holding the home directory, or one inside a sensitive home path), or one that overlaps `kept`, the
 * office's own files (its company repo and office folder). Sessions there are refused until the install, the program
 * or the folder moves. Null when the office has no store, or a store without the table; a folder that no longer
 * exists is skipped.
 */
export function foldersCheck(store: string, guards: Guards, home: string, kept: readonly string[]): Check | null {
  if (!fs.existsSync(store)) return null
  let cwds: string[]
  try {
    cwds = workedFolders(store)
  } catch (error) {
    // A store from before the table.
    if (messageOf(error).includes("no such table")) return null
    const why = errnoCode(error) ?? nameOf(error)
    return { name: "folders", status: "warn", detail: `can't read the worked folders in ${store}: ${why}` }
  }
  const refused: string[] = []
  for (const cwd of cwds) {
    if (!fs.existsSync(cwd)) continue
    try {
      checkWorkspace(cwd, { ...guards, home })
      checkClearOf(cwd, kept)
    } catch (error) {
      const why = errnoCode(error) ?? nameOf(error)
      refused.push(error instanceof UnsafeWorkspace ? error.message : `${cwd}: can't be checked (${why})`)
    }
  }
  if (refused.length) return { name: "folders", status: "fail", detail: refused.join("; ") }
  return {
    name: "folders",
    status: "ok",
    detail:
      "no worked folder holds the office install, a program it runs, a folder on its PATH, or the office's own files",
  }
}

// Logging in again wouldn't help: the identity line says what to fix.
const IDENTITY_UNREAD = "identity.json can't be read (see the identity line), so the office doesn't know this device"

/** What `checks` reads and runs; tests pass stand-ins. */
export interface CheckOptions {
  /** The machine (default `defaultHost()`). */
  host?: Host
  /** The argv prefix that runs the office's own code (default `selfCommand()`). */
  command?: readonly [string, ...string[]]
  /** The OpenCorp checkout the office runs from (default `CHECKOUT`). */
  repo?: string
  /** Why a sandboxed command can't run for the office at the given home, or null if one does (default
   *  `sandboxProblem`). */
  probe?: (officeHome: string) => Promise<string | null>
  /** Why a sandboxed program can't run on a terminal, or null if one does (default `terminalProblem`). */
  terminal?: () => Promise<string | null>
  /** On macOS, why the paths hidden from an employee who may read the machine aren't held, or null when they are
   *  (default `hiddenReadsProblem`); asked only for a company that uses `filesystem.read: system` or `deny_read`, and
   *  where the sandbox runs. */
  reads?: (from: HiddenFrom) => Promise<string | null>
  /** The Codex check, given the worker env, the office's env, its recorded service mode, and the owner's and the
   *  office's homes (default `codexCheck`); the MCP servers it names go to the MCP line, not its own. */
  codex?: (
    env: Record<string, string>,
    environ: Env,
    mode: string | null,
    options: { office: CodexOffice },
  ) => Promise<CodexCheck>
  /** The Claude Code check, given the same and the employees who use it with a read-only folder (default
   *  `claudeCheck`). */
  claude?: (
    env: Record<string, string>,
    environ: Env,
    mode: string | null,
    options: { office: CodexOffice; readOnly: readonly string[] },
  ) => Promise<Check>
  /** The shell's environment (default `process.env`). */
  environ?: Env
  /** `GET /hq` from the office on the socket, sent with the identity's token when there is one
   *  (`server/hq/checks.ts`'s `hqStatus`). */
  hq: (socket: string, identity: Identity | undefined) => Promise<HqStatus | service.Unread>
  /** HQ's lines for its status (`server/hq/checks.ts`'s `hqChecks`): `status`, the office dir, the checkout, and
   *  why the socket isn't at its path, if it isn't. */
  hqChecks: (status: HqStatus | service.Unread, officeDir: string, repo: string, socketMissing: string | null) => Check[]
  /** `GET /office` from the office on the socket, sent with the identity's token when there is one (default
   *  `service.officeInfo`). */
  office?: (socket: string, identity: Identity | undefined) => Promise<OfficeInfo | service.Unread>
  /** Looks at a path without following a symlink (default `fs.lstatSync`). */
  lstat?: (p: string) => fs.Stats
  /** Reads this device's identity, rejecting with `IdentityUnreadable` when it can't be used (default
   *  `loadIdentity`). */
  loadIdentity?: (file: string) => Promise<Identity | undefined>
  /** The binary's TUI assets folder, or null in a checkout (default `tuiAssetRoot()`). */
  assets?: string | null
  /** Linux's Yama ptrace scope, as `/proc/sys/kernel/yama/ptrace_scope` holds it, or null without Yama (default reads
   *  that file). */
  ptraceScope?: () => string | null
  /** Why the sandbox loads no seccomp filter here, or null when it does (default `hostFilter().problem`). */
  seccompProblem?: () => string | null
  /** On Linux, why a program a sandboxed shell starts can read the shell's memory, or null when it can't (default
   *  `shellMemoryProblem`); asked only where Yama doesn't stop it and the sandbox runs and loads its filter. */
  shellMemory?: () => Promise<string | null>
  /** Linux's `/proc/sys/dev/tty/legacy_tiocsti`, or null without it (default reads that file). */
  legacyTiocsti?: () => string | null
  /** The browser line for a company (default `browserCheck`, which starts the installed browser). */
  browser?: typeof browserCheck
}

/** Whether another process holds the office's lock (`host.locked`, else yian's `isLocked`); false when it can't be
 *  checked, which only changes the company check's advice. */
function lockHeld(paths: OfficePaths, host: Host): boolean {
  try {
    return (host.locked ?? isLocked)(paths.lock)
  } catch {
    return false
  }
}

/**
 * Every check for the office at `home`, in the order onboarding sets things up. A running office is asked what it
 * runs and where HQ listens with this device's identity, read once; that read can wait on a busy `<home>/.lock`. An
 * identity file that can't be used gets its own line, which the version and HQ lines point at when the office
 * refuses them.
 *
 * Worked folders are checked against the guards the running daemon pinned (`GET /office`); when the office wasn't
 * read, against the ones an office started from this shell with `command` would pin, which can differ from a running
 * daemon's.
 */
export async function checks(home: string, options: CheckOptions): Promise<Check[]> {
  const { host = defaultHost(), command = selfCommand(), repo = CHECKOUT, environ = process.env } = options
  const { codex = codexCheck, claude = claudeCheck, office = service.officeInfo, probe = sandboxProblem } = options
  const { terminal = terminalProblem } = options
  const { hq, hqChecks } = options
  const load = options.loadIdentity ?? loadIdentity
  const lstat = options.lstat ?? ((p: string) => fs.lstatSync(p))
  const run = launch(home, { command, environ, userHome: host.userHome })
  const paths = new OfficePaths(run.home)
  const running = await host.answers(run.socket)
  const found: Check[] = []
  let guards: Guards | undefined
  const homeLine = homeCheck(paths)
  found.push(homeLine)
  const assets = options.assets === undefined ? tuiAssetRoot() : options.assets
  if (assets !== null) found.push(assetsCheck(assets))
  // A daemon that holds the lock without answering (starting, stopping, hung) is running for the top-up advice; the
  // checks below ask the office, so they need it to answer.
  found.push(await companyCheck(paths, running || lockHeld(paths, host)))
  found.push(await providerCheck(paths))
  const logins = await savedConnectionsCheck(paths)
  if (logins !== null) found.push(logins)
  const old = oldFilesCheck(paths)
  if (old !== null) found.push(old)
  const unfinished = leftSignInsCheck(paths)
  if (unfinished !== null) found.push(unfinished)
  const added = connectionsCheck(paths, lstat)
  if (added !== null) found.push(added)
  const prices = await pricesCheck(paths)
  if (prices !== null) found.push(prices)
  for (const [name, folder] of [
    ["runs", paths.runs],
    ["sessions", paths.sessions],
  ] as const) {
    const writable = writableFolderCheck(name, folder, paths.home)
    if (writable !== null) found.push(writable)
  }
  const logs = runLogsCheck(paths.runs)
  if (logs !== null) found.push(logs)
  found.push(await serviceCheck(run, host))
  const sock = lstatOrNull(lstat, run.socket)
  if (sock !== null && !sock.isSocket()) {
    // Nothing is asked over it: a symlink could lead the device's token to another office.
    found.push({
      name: "office",
      status: "fail",
      detail: `${run.socket} is not a socket; remove it, then run \`opencorp start\``,
    })
  } else if (running) {
    const file = identityPath(run.home)
    let identity: Identity | undefined
    let bad: IdentityUnreadable | undefined
    try {
      identity = await load(file)
    } catch (error) {
      if (!(error instanceof IdentityUnreadable)) throw error
      bad = error
    }
    const info = await office(run.socket, identity)
    const ours = typeof info !== "string" && info.home === run.home ? info : null
    const pidfile = service.pid(run)
    found.push({ name: "office", status: "ok", detail: `answering on ${run.socket} (pid ${ours?.pid ?? pidfile})` })
    if (ours !== null && pidfile !== ours.pid) found.push(pidfileCheck(run, ours.pid, pidfile, lstat))
    if (bad) {
      // The home line already says how to make the home private.
      const detail =
        bad.reason === "folder" && homeLine.status !== "ok"
          ? `${file} can't be read while the home isn't private; see the home line`
          : bad.message
      found.push({ name: "identity", status: "warn", detail })
    }
    if (info === "refused" && bad) {
      found.push({ name: "version", status: "warn", detail: `${IDENTITY_UNREAD}, so it won't say what it runs` })
    } else if (typeof info === "string") found.push({ name: "version", status: "warn", detail: VERSION_UNREAD[info] })
    else {
      const here = installPaths(command)[0]!
      const { newest, built } = daemonCode(info, here)
      found.push(versionCheck(run, info, newest, here, service.recordedMode(run), built), toolsCheck(info))
      guards = info.guards
    }
    const hqAnswer = await hq(run.socket, identity)
    if (hqAnswer === "refused" && bad) {
      found.push({ name: "hq", status: "warn", detail: `${IDENTITY_UNREAD}, so it won't say where HQ listens` })
    } else {
      const missing =
        typeof hqAnswer === "string" || hqAnswer.socket_error ? null : socketProblem(hqAnswer.socket, lstat)
      found.push(...hqChecks(hqAnswer, paths.office, repo, missing))
    }
  } else {
    const hung = fallback.daemon(run, resolveTools(run.env).ps)
    if (hung !== null) {
      found.push({
        name: "office",
        status: "warn",
        detail:
          `pid ${hung.pid} is running but doesn't answer on ${run.socket} (still starting, or hung); if it stays` +
          ` that way, run \`opencorp restart\` (log: ${run.log}).${serviceStatus(run, host)}`,
      })
    } else {
      const error = service.lastFailure(service.readLog(run.log))
      // The log is read without following a link (the daemon never writes through one), so say why it wasn't read.
      const linked = lstatOrNull(lstat, run.log)?.isSymbolicLink()
        ? `; ${run.log} is a symlink, which doctor doesn't read`
        : ""
      const why = (error === null ? "" : `; its last start failed: ${error.text}`) + linked
      found.push({
        name: "office",
        status: error === null ? "warn" : "fail",
        detail: `not answering on ${run.socket}${why} (log: ${run.log}). ${nextStep(run, host, error)}`,
      })
    }
  }
  const store = storeCheck(paths.store, lstat)
  if (store !== null) found.push(store)
  const problem = await probe(paths.home)
  found.push({ name: "sandbox", status: problem ? "fail" : "ok", detail: problem || "sandboxed commands run" })
  const onTerminal = await terminal()
  found.push(
    onTerminal
      ? { name: "terminal", status: "fail", detail: `${onTerminal}; ${SANDBOX_FIX}` }
      : { name: "terminal", status: "ok", detail: "sandboxed programs run on a terminal" },
  )
  const scope = (options.ptraceScope ?? readPtraceScope)()
  const unfiltered = (options.seccompProblem ?? (() => hostFilter().problem))()
  const sealing = await unsealed(host.platform, scope, problem || null, unfiltered, options.shellMemory)
  const ptrace = ptraceCheck(host.platform, scope, sealing)
  if (ptrace !== null) found.push(ptrace)
  const legacy = (options.legacyTiocsti ?? readLegacyTiocsti)()
  const typing = tiocstiCheck(host.platform, unfiltered, legacy, problem || null)
  if (typing !== null) found.push(typing)
  // A store that failed its own check has no worked folders to read.
  const folders =
    store?.status === "fail"
      ? null
      : foldersCheck(
          paths.store,
          guards ?? workspaceGuards(resolveTools(run.env), run.env, command, [host.userHome, paths.home, os.tmpdir()]),
          host.userHome,
          [paths.company, paths.office],
        )
  if (folders !== null) found.push(folders)
  // run.env is the environment an office set up or started from this shell gets, which can differ from the running
  // daemon's (a launchd or systemd office keeps the one `opencorp onboard` wrote into its service file).
  // A store that failed its own check isn't opened again (it may be a FIFO).
  const others = othersWritable(paths, host.userHome, store?.status !== "fail")
  const homes = { home: host.userHome, officeHome: paths.home, othersWritable: others }
  const { mcpServers: codexMcp, ...codexLine } = await codex(workerEnv(run.env), run.env, service.recordedMode(run), {
    office: homes,
  })
  found.push(codexLine)
  let company: CompanyRepo | null = null
  try {
    if (fs.existsSync(paths.company)) company = loadRepo(paths.company)
  } catch {
    // The company check says why it doesn't load.
  }
  const readOnly = company === null ? [] : readOnlyClaude(company)
  found.push(await claude(workerEnv(run.env), run.env, service.recordedMode(run), { office: homes, readOnly }))
  if (company !== null) {
    // Claude Code's user-scope servers as a session reads them: in the owner's .claude.json, or CLAUDE_CONFIG_DIR's.
    const claudeMcp = ownerMcpServers(claudeJson(run.env, host.userHome))
    const claudeNames = claudeMcp === null ? null : Object.keys(claudeMcp)
    const line = mcpCheck(company, { codex: codexMcp ?? null, claude: claudeNames })
    if (line !== null) found.push(line)
    const github = await githubCheck(company, resolveTools(run.env).gh, workerEnv(run.env))
    if (github !== null) found.push(github)
    const listed = [...company.people.values()].some((p) => typeof personNetwork(p.permissions) === "object")
    const hostList = hostListCheck(host.platform, listed, resolveTools(run.env))
    if (hostList !== null) found.push(hostList)
    const browser = await (options.browser ?? browserCheck)(company, {
      platform: host.platform,
      arch: process.arch,
      root: paths.browser,
      runtime: bunRuntime(),
      tools: resolveTools(run.env),
    })
    if (browser !== null) found.push(browser)
    const settings = readSettings(company)
    const uses = settings.system.length > 0 || settings.denyRead.length > 0
    // Where the sandbox doesn't run, its own line says why, and no employee's command runs at all.
    if (uses && !holdsReads(host.platform)) found.push(readsCheck(host.platform, settings, null)!)
    else if (uses && !problem) {
      const from = {
        home: host.userHome,
        officeHome: paths.home,
        harnessHomes: harnessHomes(run.env),
        denyRead: settings.denyRead,
      }
      found.push(readsCheck(host.platform, settings, await (options.reads ?? hiddenReadsProblem)(from))!)
    }
  }
  return found
}

/** The employees in `repo` who use Claude Code with a folder they may only read (no `permissions`, or its
 *  `filesystem.write` not `workspace`), by handle. */
export function readOnlyClaude(repo: Pick<CompanyRepo, "people">): string[] {
  return [...repo.people]
    .filter(([, person]) => person.tools.includes("claude") && person.permissions?.filesystem.write !== "workspace")
    .map(([handle]) => handle)
    .sort()
}

/** Every person's writable listed folders in the company's working tree, and, when `storeReadable`, the folders of
 *  the office's live sessions: where no harness doctor runs may be. What can't be read adds nothing. */
function othersWritable(paths: OfficePaths, home: string, storeReadable: boolean): string[] {
  const found: string[] = []
  try {
    if (fs.existsSync(paths.company)) found.push(...writableFolders(loadRepo(paths.company), home))
  } catch {
    // The company check says why it doesn't load.
  }
  try {
    if (storeReadable && fs.lstatSync(paths.store, { throwIfNoEntry: false })?.isFile()) {
      const sql = `SELECT DISTINCT cwd FROM sessions WHERE status IN (${LIVE.map(() => "?").join(", ")})`
      found.push(...readStore(paths.store, (db) => db.prepare(sql).all(...LIVE).map((row) => String(row.cwd))))
    }
  } catch {
    // The store check says why it can't be read.
  }
  return [...new Set(found)]
}

/** 1 if any check failed, else 0. */
export function exitCode(found: Iterable<Check>): number {
  for (const c of found) if (c.status === "fail") return 1
  return 0
}

/** Each status's icon and its ANSI colour, as the installer prints them. */
const ICONS: Record<Check["status"], { icon: string; ansi: string }> = {
  ok: { icon: "✓", ansi: "\x1b[32m" },
  warn: { icon: "⚠", ansi: "\x1b[33m" },
  fail: { icon: "✗", ansi: "\x1b[31m" },
}

/** Whether the report's icons get colour, as the installer decides: on a terminal (`tty`), without `NO_COLOR`, and
 *  with a `TERM` that is set and isn't `dumb`. */
export function colour(tty: boolean, environ: Env): boolean {
  return tty && !environ.NO_COLOR && (environ.TERM || "dumb") !== "dumb"
}

/** The checks as aligned lines: the status's icon (coloured when `coloured`), name, detail. Each check stays one row,
 *  whatever its detail holds. */
export function report(found: Iterable<Check>, coloured = false): string {
  let out = ""
  for (const c of found) {
    const { icon, ansi } = ICONS[c.status]
    const mark = coloured ? `${ansi}${icon}\x1b[0m` : icon
    // Spaces are kept (a path may hold two in a row); only escapes and control characters go.
    out += `${mark} ${c.name.padEnd(11)}  ${clean(c.detail.replace(ESCAPE, ""))}\n`
  }
  return out
}
