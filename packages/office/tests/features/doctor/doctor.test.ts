/** Python's `tests/install/test_doctor.py`. */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { type HqStatus, OFFICE, type OfficeInfo } from "@opencorp/protocol"
import { VERSION } from "@opencorp/protocol/version"
import { ApiKeyCredentials, ConnectionStore, OAuthCredentials } from "@ngocbh/yian/llm_clients"
import { openSqlite } from "@ngocbh/yian/platform"
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { Identity, IdentityUnreadable, identityPath, readIdentity, writeIdentity } from "../../../src/runtime/auth/identity.ts"
import { newToken } from "../../../src/runtime/auth/tokens.ts"
import { writeCompany } from "../../../src/company/template.ts"
import { logLine } from "../../../src/server/http.ts"
import type { BrowserCheckOptions, browserCheck } from "../../../src/features/doctor/browser.ts"
import * as doctor from "../../../src/features/doctor/doctor.ts"
import type { Check } from "../../../src/features/doctor/doctor.ts"
import { Launch, launch } from "../../../src/runtime/service/launch.ts"
import * as launchd from "../../../src/runtime/service/launchd.ts"
import { sameProcess, startTime } from "../../../src/util/proc.ts"
import { SET_UP } from "../../../src/features/setup/onboard.ts"
import { PENDING_PREFIX, PendingLogin, PRICES_FILE, STORE_FILE } from "../../../src/models/connections.ts"
import type { ConnectionInput } from "../../../src/testing/fake_llm.ts"
import * as service from "../../../src/runtime/service/service.ts"
import { installPaths } from "../../../src/runtime/service/programs.ts"
import * as systemd from "../../../src/runtime/service/systemd.ts"
import { helperCommand } from "../../../src/platform.ts"
import { hqChecks } from "../../../src/server/hq/checks.ts"
import { SCHEMA } from "../../../src/runtime/runs/reader.ts"
import { latestVersion } from "../../../src/runtime/store/migrate.ts"
import { Store } from "../../../src/runtime/store/store.ts"
import { INHERITED_ENV } from "../../../src/util/env.ts"
import { OfficePaths } from "../../../src/util/home.ts"
import { writePrivate } from "../../../src/util/private_files.ts"
import { writeYaml } from "../../../src/company/flow_yaml.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { git, makeCompany, person } from "../../company/helpers.ts"
import { CEO, giveDevice, makeOffice, served } from "../../server/helpers.ts"
import { fifo, isGone, ps, shortDir, tempDir, waitFor } from "../../helpers.ts"
import { runStarted } from "../../runtime/runs/helpers.ts"
import { ptraceOpen, sandboxAvailable } from "../../runtime/sandbox/helpers.ts"
import { type HiddenFrom, hiddenPaths } from "../../../src/runtime/sandbox/hidden.ts"
import { SandboxPolicy } from "../../../src/runtime/sandbox/policy.ts"
import { openReads } from "../../../src/runtime/sandbox/shell_reads.ts"
import { makeHost, Runner, standIn } from "../setup/helpers.ts"
import { harnessTemp } from "../../../src/features/codex/thread.ts"
import { harnessRoot } from "../../../src/runtime/sandbox/harness_temp.ts"
import { type FakeClaudeScript, installFakeClaude } from "../../../src/testing/fake_claude.ts"

// Most tests run doctor several times, and each run exports the company's last commit with git.
setDefaultTimeout(30_000)

const KEY = "sk-ant-test-0123456789"
/** The office connection most tests save: anthropic's claude-haiku-4-5, which models.dev prices, keyed `KEY`. */
const PROVIDER: ConnectionInput = {
  provider: "anthropic",
  credentials: new ApiKeyCredentials(KEY),
  model: "claude-haiku-4-5",
}

/** The office's store of connections. */
const storeFile = (paths: OfficePaths) => path.join(paths.office, "connections", STORE_FILE)

/** Saves `login` as the office's connection `name` (`office`), making `connections/` private first; its id. */
async function saveProvider(paths: OfficePaths, login: ConnectionInput, name: string = OFFICE): Promise<string> {
  const folder = path.join(paths.office, "connections")
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  fs.chmodSync(folder, 0o700)
  return (await new ConnectionStore(storeFile(paths)).add(name, login)).connection.id
}

/** An onboarded home under `dir`: private home and office, the Acme company, `provider` if given, and
 *  `install.json` naming `mode`. */
async function onboarded(dir: string, provider?: ConnectionInput, mode = "launchd"): Promise<OfficePaths> {
  const paths = new OfficePaths(path.join(dir, "home"))
  fs.mkdirSync(paths.office, { recursive: true, mode: 0o700 })
  fs.chmodSync(paths.home, 0o700)
  fs.chmodSync(paths.office, 0o700)
  await writeCompany(paths.company, paths.worktrees, { company: "Acme", owner: { handle: "ngocbh", name: "Ngoc" } })
  if (provider !== undefined) await saveProvider(paths, provider)
  fs.writeFileSync(path.join(paths.office, "install.json"), JSON.stringify({ mode, name: "x" }))
  return paths
}

function byName(found: Check[]): Record<string, Check> {
  return Object.fromEntries(found.map((c) => [c.name, c]))
}

const COMMAND = ["/opt/opencorp/bin/opencorp"] as const

/** The launch `checks` makes for the office at `paths`. */
function launchFor(dir: string, paths: OfficePaths) {
  return launch(paths.home, { command: COMMAND, environ: {}, userHome: dir })
}

/** Writes the service file `mode` (launchd or systemd) installs for the office at `paths`, starting `argv`; returns
 *  its path. */
function writeService(dir: string, paths: OfficePaths, argv: readonly [string, ...string[]], mode = "launchd"): string {
  const run = launchFor(dir, paths)
  const service = new Launch(argv, run.env, run.cwd, run.home, run.name)
  const host = makeHost(dir, new Runner())
  const file = mode === "launchd" ? launchd.plistPath(service, host) : systemd.unitPath(service, host)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, mode === "launchd" ? launchd.plist(service) : systemd.unit(service))
  return file
}

/** The argv of a service that starts a program that exists for the office at `paths`. */
function present(paths: OfficePaths): [string, ...string[]] {
  return [process.execPath, "daemon", "--home", paths.home]
}

function runChecks(
  dir: string,
  paths: OfficePaths,
  {
    runner = new Runner(),
    answers = false,
    locked = () => false,
    probe = async () => null,
    terminal = async () => null,
    platform = "darwin",
    lstat,
    command = COMMAND,
    environ = {},
    assets,
    ptraceScope,
    seccompProblem,
    legacyTiocsti,
    shellMemory,
    reads = async () => null,
    browser,
  }: {
    runner?: Runner
    answers?: boolean
    locked?: (lockPath: string) => boolean
    probe?: (officeHome: string) => Promise<string | null>
    terminal?: () => Promise<string | null>
    platform?: NodeJS.Platform
    lstat?: (p: string) => fs.Stats
    command?: readonly [string, ...string[]]
    environ?: Record<string, string>
    assets?: string | null
    ptraceScope?: () => string | null
    seccompProblem?: () => string | null
    legacyTiocsti?: () => string | null
    shellMemory?: () => Promise<string | null>
    reads?: (from: HiddenFrom) => Promise<string | null>
    browser?: typeof browserCheck
  } = {},
): Promise<Check[]> {
  const host = makeHost(dir, runner, { answers: async () => answers, locked, platform })
  return doctor.checks(paths.home, {
    host,
    command,
    repo: path.join(dir, "repo"),
    probe,
    terminal,
    reads,
    codex: async () => ({ name: "codex", status: "ok", detail: "stand-in" }),
    claude: async () => ({ name: "claude", status: "ok", detail: "stand-in" }),
    environ,
    hq: async () => "unreachable",
    hqChecks,
    office: async () => "unreachable",
    ...(lstat ? { lstat } : {}),
    ...(assets !== undefined ? { assets } : {}),
    ...(ptraceScope ? { ptraceScope } : {}),
    ...(seccompProblem ? { seccompProblem } : {}),
    ...(legacyTiocsti ? { legacyTiocsti } : {}),
    ...(shellMemory ? { shellMemory } : {}),
    ...(browser ? { browser } : {}),
  })
}

function keyShown(found: Record<string, Check>): boolean {
  return Object.values(found).some((c) => c.detail.includes(KEY))
}

test("the report marks each check with the installer's icon and keeps the names aligned", () => {
  expect(doctor.report([{ name: "hq", status: "ok", detail: "web app at http://127.0.0.1:1/, and on /s" }])).toBe(
    "✓ hq           web app at http://127.0.0.1:1/, and on /s\n",
  )
  expect(
    doctor.report([
      { name: "provider", status: "warn", detail: "no model" },
      { name: "connections", status: "fail", detail: "loose" },
    ]),
  ).toBe("⚠ provider     no model\n✗ connections  loose\n")
})

test("in colour each icon takes the installer's colour and only the icon is coloured", () => {
  const found: Check[] = [
    { name: "home", status: "ok", detail: "/h" },
    { name: "company", status: "warn", detail: "1 lint warnings" },
    { name: "codex", status: "fail", detail: "missing" },
  ]
  expect(doctor.report(found, true)).toBe(
    "\x1b[32m✓\x1b[0m home         /h\n" +
      "\x1b[33m⚠\x1b[0m company      1 lint warnings\n" +
      "\x1b[31m✗\x1b[0m codex        missing\n",
  )
})

test("the icons are coloured only on a terminal, without NO_COLOR, and with a TERM that isn't dumb", () => {
  expect(doctor.colour(true, { TERM: "xterm-256color" })).toBe(true)
  expect(doctor.colour(true, { TERM: "xterm-256color", NO_COLOR: "" })).toBe(true)
  expect(doctor.colour(false, { TERM: "xterm-256color" })).toBe(false)
  expect(doctor.colour(true, { TERM: "xterm-256color", NO_COLOR: "1" })).toBe(false)
  expect(doctor.colour(true, { TERM: "dumb" })).toBe(false)
  expect(doctor.colour(true, { TERM: "" })).toBe(false)
  expect(doctor.colour(true, {})).toBe(false)
})

test("each check stays one row in the report, whatever its detail holds", () => {
  const out = doctor.report([{ name: "codex", status: "fail", detail: "a\nb\rc\x1b]0;t\x07d\x1b[31me\x07\x9b2J" }])
  expect(out).toBe("✗ codex        a b cde2J\n")
  // In colour a detail's own escapes still go: the icon's are the only ones.
  expect(doctor.report([{ name: "codex", status: "fail", detail: "d\x1b[31me" }], true)).toBe(
    "\x1b[31m✗\x1b[0m codex        de\n",
  )
})

test("a company without a first commit is told to onboard", async () => {
  const dir = tempDir()
  const paths = new OfficePaths(path.join(dir, "home"))
  fs.mkdirSync(paths.company, { recursive: true })
  git(paths.company, "init", "-q", "-b", "main")
  fs.writeFileSync(path.join(paths.company, "company.yaml"), 'name: "Acme"\nceo: "me"\n')
  const got = byName(await runChecks(dir, paths))
  expect(got.company).toEqual({
    name: "company",
    status: "fail",
    detail:
      `${paths.company} has no company yet (no first commit);` + " run `opencorp init` to finish it",
  })
})

test("a home too long for the socket fails the home check, even before it exists", async () => {
  const dir = tempDir()
  const got = byName(await runChecks(dir, new OfficePaths(path.join(dir, "h".repeat(120)))))
  expect(got.home!.status).toBe("fail")
  expect(got.home!.detail).toContain("socket path too long")
  expect(got.home!.detail).toContain("--home")
})

test("a damaged company is named, with how to fix it", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  git(paths.company, "rm", "-q", "company.yaml")
  git(paths.company, "commit", "-qm", "drop company.yaml")
  let got = byName(await runChecks(dir, paths))
  expect(got.company!.status).toBe("fail")
  expect(got.company!.detail).toContain("has no company.yaml")
  expect(got.company!.detail).toContain("log -- company.yaml")
  fs.rmSync(path.join(paths.company, ".git"), { recursive: true })
  got = byName(await runChecks(dir, paths))
  expect(got.company!.status).toBe("fail")
  expect(got.company!.detail).toContain("holds files but no git repo")
  expect(got.company!.detail).toContain("restore its .git")
})

test("a fresh machine is told to onboard", async () => {
  const dir = tempDir()
  const found = await runChecks(dir, new OfficePaths(path.join(dir, "home")))
  const got = byName(found)
  expect(got.home).toEqual({
    name: "home",
    status: "fail",
    detail: `no office home at ${path.join(dir, "home")}; ${SET_UP}`,
  })
  expect(got.company).toEqual({
    name: "company",
    status: "fail",
    detail: `no company repo at ${path.join(dir, "home", "company")}; ${SET_UP}`,
  })
  expect(doctor.exitCode(found)).toBe(1)
})

test("the assets folder of the binary is checked beside the home, only when there is a binary", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const missing = await runChecks(dir, paths, { assets: "/nowhere/assets" })
  expect(missing.map((c) => c.name).slice(0, 2)).toEqual(["home", "tui assets"])
  expect(byName(missing)["tui assets"]).toEqual({
    name: "tui assets",
    status: "fail",
    detail:
      "no readable folder at /nowhere/assets: `opencorp` can't start its TUI; reinstall opencorp, or keep bin/ and " +
      "assets/ together",
  })
  const loop = path.join(dir, "loop")
  fs.symlinkSync(loop, loop)
  const closed = path.join(dir, "closed")
  fs.mkdirSync(closed, { mode: 0o000 })
  for (const unusable of [loop, closed])
    expect(byName(await runChecks(dir, paths, { assets: unusable }))["tui assets"]?.status).toBe("fail")
  // So the cleanup can list it.
  fs.chmodSync(closed, 0o700)
  expect(doctor.exitCode(missing)).toBe(1)
  const there = byName(await runChecks(dir, paths, { assets: dir }))
  expect(there["tui assets"]).toEqual({ name: "tui assets", status: "ok", detail: `found at ${dir}` })
  // A checkout loads OpenTUI's files from node_modules: there is no folder to check.
  expect(byName(await runChecks(dir, paths, { assets: null }))["tui assets"]).toBeUndefined()
  expect(byName(await runChecks(dir, paths))["tui assets"]).toBeUndefined()
})

test("an onboarded office that isnt running is only a warning", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  writeService(dir, paths, present(paths))
  const found = await runChecks(dir, paths)
  const got = byName(found)
  expect(got.company!.status).toBe("ok")
  expect(got.provider).toEqual({ name: "provider", status: "ok", detail: "anthropic, key saved" })
  const label = launchd.label(launchFor(dir, paths))
  expect(got.service).toEqual({ name: "service", status: "ok", detail: `launchd: ${label} is loaded` })
  expect(got.home).toEqual({ name: "home", status: "ok", detail: paths.home })
  expect(got.office!.status).toBe("warn")
  expect(got.office!.detail).toContain("not answering")
  expect(got.office!.detail).toContain("Run `opencorp start`.")
  expect(got.office!.detail).toContain(`\`launchctl print gui/501/${label}\` shows its status`)
  expect(got.sandbox).toEqual({ name: "sandbox", status: "ok", detail: "sandboxed commands run" })
  expect(doctor.exitCode(found)).toBe(0)
})

test("a key whose model has no price warns that its chats count nothing toward a cost cap", async () => {
  const dir = tempDir()
  const house = { ...PROVIDER, model: "house-model" }
  const paths = await onboarded(dir, house)
  expect(byName(await runChecks(dir, paths)).prices).toEqual({
    name: "prices",
    status: "warn",
    detail:
      `no price for office's house-model in office/connections/${PRICES_FILE} or models.dev, so its chats count ` +
      "nothing toward a cost cap and show no cost; add its price there, by the connection's id",
  })
  // Its own prices, kept by its id.
  const id = new ConnectionStore(storeFile(paths)).require(OFFICE).id
  const prices = path.join(paths.office, "connections", PRICES_FILE)
  await writePrivate(prices, JSON.stringify({ [id]: { "house-model": { input: 1, output: 2 } } }))
  expect(byName(await runChecks(dir, paths)).prices).toBeUndefined()
  fs.rmSync(prices)
  await saveProvider(paths, { ...house, model: "claude-haiku-4-5" })
  expect(byName(await runChecks(dir, paths)).prices).toBeUndefined()
})

/** A sign-in a crash left unfinished in the connections folder `dir`: a folder of its own holding a store with a key,
 *  whose lock no one holds. Its folder. */
async function crashedSignIn(dir: string): Promise<string> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const folder = fs.mkdtempSync(path.join(dir, PENDING_PREFIX))
  await new ConnectionStore(path.join(folder, STORE_FILE)).add("lan", PROVIDER)
  return folder
}

test("sign-ins a crash left unfinished, the office's and hq's, are named as safe to delete; one in progress isn't", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const office = path.join(paths.office, "connections")
  expect(byName(await runChecks(dir, paths))["unfinished sign-ins"]).toBeUndefined()
  const left = [await crashedSignIn(office), await crashedSignIn(path.join(paths.home, "hq", "connections"))]
  const live = await PendingLogin.create(PROVIDER, "kai", office)
  onTestFinished(() => live.remove())
  const got = byName(await runChecks(dir, paths))
  expect(got["unfinished sign-ins"]).toEqual({
    name: "unfinished sign-ins",
    status: "warn",
    detail:
      `${left.join(", ")} hold sign-ins that never finished, each with its key or tokens; they're safe to delete, and ` +
      "the office, or `opencorp hq` for hq's, removes them when it starts",
  })
  expect(got.connections!.status).toBe("ok")
})

test("a subscription whose model has no price doesn't warn: it pays nothing and only loses its estimate", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  await saveProvider(paths, { provider: "openai", credentials: tokens(3600), model: "gpt-sub" }, "chatgpt")
  const got = byName(await runChecks(dir, paths))
  expect(got.connections?.status).toBe("ok")
  expect(got.prices).toBeUndefined()
})

test("a home others can read warns", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.chmodSync(paths.home, 0o755)
  const got = byName(await runChecks(dir, paths))
  expect(got.home!.status).toBe("warn")
  expect(got.home!.detail).toContain("0755, not 0700")
})

test("a stopped systemd office names the next step and the unit", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "systemd")
  const unit = systemd.unitName(launchFor(dir, paths))
  const runner = new Runner([[["loginctl"], 0, "", "Linger=yes\n"]])
  const got = byName(await runChecks(dir, paths, { runner, platform: "linux" }))
  expect(got.office!.detail).toContain("Run `opencorp start`.")
  expect(got.office!.detail).toContain(`\`systemctl --user status ${unit}\` shows its status`)
})

test("a disabled systemd unit shows what systemctl said", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "systemd")
  const runner = new Runner([[["systemctl", "--user", "is-enabled"], 1, "Failed to connect to bus: No medium found"]])
  const got = byName(await runChecks(dir, paths, { runner, platform: "linux" }))
  expect(got.service!.status).toBe("fail")
  expect(got.service!.detail).toContain("Failed to connect to bus: No medium found")
})

test("lint errors fail", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.writeFileSync(path.join(paths.company, "company.yaml"), "name: Acme\nceo: nobody\n")
  git(paths.company, "commit", "-qam", "break")
  const got = byName(await runChecks(dir, paths))
  expect(got.company!.status).toBe("fail")
  expect(got.company!.detail).toContain("company.unknown_ceo")
  expect(got.company!.detail).not.toContain("uncommitted")
})

/** What the company line says about one uncommitted change, `rel`. */
function unsaved(rel: string): string {
  return `1 uncommitted change (${rel}) isn't in the last commit, which sessions run: commit it to use it`
}

test("the company check lints the last commit, which sessions run, not the working tree", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const file = path.join(paths.company, "company.yaml")
  const good = fs.readFileSync(file)
  fs.writeFileSync(file, "name: Acme\nceo: nobody\n")
  git(paths.company, "commit", "-qam", "break")
  fs.writeFileSync(file, good)
  const broken = byName(await runChecks(dir, paths)).company!
  expect(broken.status).toBe("fail")
  expect(broken.detail).toContain("company.unknown_ceo")
  expect(broken.detail).toContain(unsaved("company.yaml"))

  git(paths.company, "commit", "-qam", "fix")
  fs.writeFileSync(file, "name: Acme\nceo: nobody\n")
  expect(byName(await runChecks(dir, paths)).company).toEqual({
    name: "company",
    status: "warn",
    detail: `${paths.company} (${unsaved("company.yaml")})`,
  })
})

test("the company check names a few uncommitted changes and counts the rest", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  for (const name of ["a", "b", "c", "d"]) fs.writeFileSync(path.join(paths.company, `${name}.txt`), "x\n")
  expect(byName(await runChecks(dir, paths)).company!.detail).toBe(
    `${paths.company} (4 uncommitted changes (a.txt, b.txt, c.txt, …) aren't in the last commit, which sessions ` +
      "run: commit them to use them)",
  )
})

/** Commits an agent `bot` to the company at `paths`, with a profile, whose main flow is `main` (a repo path). */
function commitAgent(paths: OfficePaths, main = "shared/flows/chat.yaml"): void {
  const person = `handle: bot\nname: Bot\nkind: agent\ntitle: Helper\nmanager: ngocbh\nmain: ../../${main}\n`
  fs.mkdirSync(path.join(paths.company, "people/bot/memory"), { recursive: true })
  fs.writeFileSync(path.join(paths.company, "people/bot/person.yaml"), person)
  fs.writeFileSync(path.join(paths.company, "people/bot/memory/profile.md"), "# Bot\n")
  git(paths.company, "add", "people/bot")
  git(paths.company, "commit", "-qm", "bot")
}

test("the company check lays profile hand edits over the last commit, as a new session commits them", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  commitAgent(paths)
  expect(byName(await runChecks(dir, paths)).company).toEqual({ name: "company", status: "ok", detail: paths.company })
  // A changed or new profile is no uncommitted change: the next session commits it.
  fs.writeFileSync(path.join(paths.company, "people/bot/memory/profile.md"), "# Bot\nedited\n")
  fs.mkdirSync(path.join(paths.company, "people/ngocbh/memory"))
  fs.writeFileSync(path.join(paths.company, "people/ngocbh/memory/profile.md"), "# Ngoc\n")
  expect(byName(await runChecks(dir, paths)).company).toEqual({ name: "company", status: "ok", detail: paths.company })
  // A deleted one is linted as gone.
  fs.unlinkSync(path.join(paths.company, "people/bot/memory/profile.md"))
  expect(byName(await runChecks(dir, paths)).company).toEqual({
    name: "company",
    status: "warn",
    detail: `${paths.company} (1 lint warnings)`,
  })
})

test("the company check shows the company path, never the copy it lints", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  // A skill that won't load is reported by its absolute path.
  const skill = path.join(paths.company, "shared/skills/broken/SKILL.md")
  fs.mkdirSync(path.dirname(skill), { recursive: true })
  fs.writeFileSync(skill, "---\nname: [\n---\n")
  git(paths.company, "add", "shared/skills")
  git(paths.company, "commit", "-qm", "skill")
  const got = byName(await runChecks(dir, paths)).company!
  expect(got.status).toBe("fail")
  expect(got.detail).toContain(`skill.invalid: ${skill}: frontmatter is not valid YAML`)
  expect(got.detail).not.toContain("opencorp-doctor-")
})

test("a company whose last commit git cant read fails without throwing", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const blob = git(paths.company, "rev-parse", "HEAD:company.yaml")
  fs.rmSync(path.join(paths.company, ".git/objects", blob.slice(0, 2), blob.slice(2)), { force: true })
  const got = byName(await runChecks(dir, paths)).company!
  expect(got.status).toBe("fail")
  expect(got.detail).toStartWith(`can't read the last commit of ${paths.company}: `)
})

test("a multi-line lint message stays on the company row", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.mkdirSync(path.join(paths.company, "people", "minh"), { recursive: true })
  fs.writeFileSync(
    path.join(paths.company, "people", "minh", "person.yaml"),
    'handle: minh\nname: Minh\nkind: agent\ntitle: Engineer\nmanager: ngocbh\nmain: ../../shared/flows/spin.yaml\n',
  )
  fs.writeFileSync(
    path.join(paths.company, "shared", "flows", "spin.yaml"),
    "id: spin\nname: spin\ninput:\n  messages: !Inbox(Message)\n  person: !str\n  talking_to: !str\n  summary: !str\n" +
      "  history: !list(list(Message))\n  turns: !int\n  max_turns: !int\nnodes:\n  reply:\n    kind: agent\n" +
      "    input:\n      who: ${input.talking_to}\n    output: !str\n    prompt: |-\n      Say hi to ${who}.\n" +
      "output: ${reply.output}\n",
  )
  git(paths.company, "add", "-A")
  git(paths.company, "commit", "-qm", "spin")
  const got = byName(await runChecks(dir, paths))
  expect(got.company!.status).toBe("fail")
  expect(got.company!.detail).toContain("flow has unread inbox inputs: inbox input `messages`")
  expect(got.company!.detail).not.toContain("\n")
})

test.skipIf(process.getuid?.() === 0)("a people folder that cant be listed says so on the company row", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const people = path.join(paths.company, "people")
  fs.chmodSync(people, 0o000)
  let got: Record<string, Check>
  try {
    got = byName(await runChecks(dir, paths))
  } finally {
    fs.chmodSync(people, 0o755)
  }
  expect(got.company!.status).toBe("fail")
  expect(got.company!.detail).toContain("people: repo.unreadable: can't be listed (EACCES)")
})

test("a working tree file the daemon reads that wont load fails the company check, shown once", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const rel = "people/ngocbh/person.yaml"
  fs.writeFileSync(path.join(paths.company, rel), "handle: [\n")
  // Logins and device changes read it from the working tree, and say to run doctor.
  const got = byName(await runChecks(dir, paths)).company!
  expect(got.status).toBe("fail")
  expect(got.detail).toContain(`${rel}: repo.unreadable: `)
  expect(got.detail).toContain(unsaved(rel))
  git(paths.company, "commit", "-qam", "break")
  const committed = byName(await runChecks(dir, paths)).company!
  expect(committed.status).toBe("fail")
  expect(committed.detail.split(`${rel}: repo.unreadable: `)).toHaveLength(2)
})

const SIDE_CHAT = "shared/flows/drive_harness.yaml"

test("a company missing template files is told to onboard again", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.unlinkSync(path.join(paths.company, SIDE_CHAT))
  const got = byName(await runChecks(dir, paths))
  expect(got.company!.status).toBe("warn")
  expect(got.company!.detail).toContain(SIDE_CHAT)
  expect(got.company!.detail).toContain("`opencorp onboard` adds")
})

test("a running office missing template files is told to stop first", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.unlinkSync(path.join(paths.company, SIDE_CHAT))
  const got = byName(await runChecks(dir, paths, { answers: true }))
  expect(got.company!.status).toBe("warn")
  expect(got.company!.detail).toContain(SIDE_CHAT)
  expect(got.company!.detail).toContain(
    "The office is running; run `opencorp stop`, then `opencorp onboard` again to add 1 template file.",
  )
})

test("a locked office that doesnt answer gets the stop to top up advice", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.unlinkSync(path.join(paths.company, SIDE_CHAT))
  const got = byName(await runChecks(dir, paths, { locked: () => true }))
  expect(got.company!.detail).toContain(
    "The office is running; run `opencorp stop`, then `opencorp onboard` again to add 1 template file.",
  )
  // Everything that asks the office still needs it to answer.
  expect(got.office!.detail).toStartWith("not answering on ")
  const unchecked = byName(
    await runChecks(dir, paths, {
      locked: () => {
        throw new Error("can't open")
      },
    }),
  )
  expect(unchecked.company!.detail).toContain("`opencorp onboard` adds")
})

test("a store others can read fails without showing it", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  fs.chmodSync(storeFile(paths), 0o644)
  const got = byName(await runChecks(dir, paths))
  expect(got.provider!.status).toBe("fail")
  expect(got.provider!.detail).toContain("chmod 600")
  expect(got.provider!.detail).toEndWith("then add your keys again and sign in to ChatGPT again")
  expect(got.logins).toBeUndefined()
  expect(keyShown(got)).toBe(false)
})

test("connections others can read fail without showing them", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  expect(byName(await runChecks(dir, paths)).connections).toBeUndefined() // none saved
  await saveProvider(paths, PROVIDER)
  const folder = path.join(paths.office, "connections")
  expect(byName(await runChecks(dir, paths)).connections).toEqual({
    name: "connections",
    status: "ok",
    detail: `${folder} is private`,
  })
  fs.chmodSync(storeFile(paths), 0o640)
  let got = byName(await runChecks(dir, paths))
  expect(got.connections).toEqual({
    name: "connections",
    status: "fail",
    detail: `${STORE_FILE} in ${folder} must be private to its owner (mode 0600)`,
  })
  fs.chmodSync(folder, 0o750)
  got = byName(await runChecks(dir, paths))
  expect(got.connections).toEqual({ name: "connections", status: "fail", detail: `${folder} is mode 0750, not 0700` })
  expect(keyShown(got)).toBe(false)
})

test("a symlinked connection is called a symlink, not a loose mode or an errno", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const folder = path.join(paths.office, "connections")
  const file = storeFile(paths)
  const target = path.join(dir, "elsewhere.json")
  fs.copyFileSync(file, target)
  fs.rmSync(file)
  fs.symlinkSync(target, file)
  const found = await runChecks(dir, paths)
  const got = byName(found)
  expect(got.provider!.status).toBe("fail")
  expect(got.provider!.detail).toContain("not a symbolic link")
  expect(got.connections).toEqual({
    name: "connections",
    status: "fail",
    detail: `${STORE_FILE} in ${folder} must be a regular file, not a symlink`,
  })
  for (const c of [got.provider!, got.connections!]) expect(c.detail).not.toContain("ELOOP")
  expect(doctor.report(found)).not.toContain(KEY)
})

test("a FIFO in connections must be a regular file, and loose modes are named apart from symlinks", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const folder = path.join(paths.office, "connections")
  fifo(path.join(folder, "pipe.json"))
  let got = byName(await runChecks(dir, paths))
  expect(got.connections).toEqual({
    name: "connections",
    status: "fail",
    detail: `pipe.json in ${folder} must be a regular file`,
  })
  fs.rmSync(path.join(folder, "pipe.json"))
  fs.symlinkSync(storeFile(paths), path.join(folder, "link.json"))
  fs.writeFileSync(path.join(folder, "open.json"), "{}", { mode: 0o644 })
  got = byName(await runChecks(dir, paths))
  expect(got.connections!.detail).toBe(
    `link.json in ${folder} must be a regular file, not a symlink; ` +
      `open.json in ${folder} must be private to its owner (mode 0600)`,
  )
})

test("connections that is not a directory fails with what it is", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const folder = path.join(paths.office, "connections")
  fs.writeFileSync(folder, "")
  expect(byName(await runChecks(dir, paths)).connections).toEqual({
    name: "connections",
    status: "fail",
    detail: `${folder} is not a directory`,
  })
  fs.unlinkSync(folder)
  fs.mkdirSync(path.join(dir, "elsewhere"), { mode: 0o700 })
  fs.symlinkSync(path.join(dir, "elsewhere"), folder)
  expect(byName(await runChecks(dir, paths)).connections).toEqual({
    name: "connections",
    status: "fail",
    detail: `${folder} must be a directory, not a symlink`,
  })
})

test("a home or office that is a regular file is reported not thrown", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  fs.writeFileSync(home, "")
  let got = byName(await runChecks(dir, new OfficePaths(home)))
  expect(got.home).toEqual({ name: "home", status: "fail", detail: `${home} is not a directory` })
  expect(got.connections!.status).toBe("fail")
  const paths = await onboarded(path.join(dir, "second"))
  fs.rmSync(paths.office, { recursive: true })
  fs.writeFileSync(paths.office, "")
  got = byName(await runChecks(dir, paths))
  expect(got.home).toEqual({ name: "home", status: "ok", detail: paths.home })
  const folder = path.join(paths.office, "connections")
  expect(got.connections).toEqual({
    name: "connections",
    status: "fail",
    detail: `can't read ${folder}: Not a directory`,
  })
})

test("runs and sessions folders that dont exist yet are ok", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const found = await runChecks(dir, paths)
  const got = byName(found)
  expect(got.runs).toEqual({ name: "runs", status: "ok", detail: `${paths.runs} doesn't exist yet; the office makes it` })
  expect(got.sessions!.status).toBe("ok")
  const names = found.map((c) => c.name)
  expect(names.slice(2, 8)).toEqual(["provider", "logins", "connections", "runs", "sessions", "service"])
  expect(doctor.exitCode(found)).toBe(0)
  fs.mkdirSync(paths.runs, { mode: 0o700 })
  expect(byName(await runChecks(dir, paths)).runs).toEqual({ name: "runs", status: "ok", detail: paths.runs })
})

for (const name of ["runs", "sessions"] as const) {
  test(`a ${name} path that is a file fails`, async () => {
    const dir = tempDir()
    const paths = await onboarded(dir)
    fs.writeFileSync(paths[name], "")
    expect(byName(await runChecks(dir, paths))[name]).toEqual({
      name,
      status: "fail",
      detail: `${paths[name]} is not a directory`,
    })
  })

  test.skipIf(process.getuid?.() === 0)(`a ${name} folder the office can't write fails`, async () => {
    const dir = tempDir()
    const paths = await onboarded(dir)
    fs.mkdirSync(paths[name], { mode: 0o500 })
    try {
      expect(byName(await runChecks(dir, paths))[name]).toEqual({
        name,
        status: "fail",
        detail: `can't write ${paths[name]}: Permission denied`,
      })
    } finally {
      fs.chmodSync(paths[name], 0o700)
    }
  })

  test.skipIf(process.getuid?.() === 0)(`an office folder the office can't write fails a missing ${name} folder`, async () => {
    const dir = tempDir()
    const paths = await onboarded(dir)
    fs.chmodSync(paths.office, 0o500)
    try {
      expect(byName(await runChecks(dir, paths))[name]).toEqual({
        name,
        status: "fail",
        detail: `can't make ${paths[name]}: Permission denied`,
      })
    } finally {
      fs.chmodSync(paths.office, 0o700)
    }
  })
}

test("run logs of an older schema warn, saying how many and how to start clean; readable ones add no row", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  /** Run `id`'s log, its first record of run-log schema `schema`. */
  const log = (id: string, schema: number) => {
    fs.mkdirSync(path.join(paths.runs, id), { recursive: true })
    const first = runStarted(0).toString().replace(`"schema":${SCHEMA},`, `"schema":${schema},`)
    fs.writeFileSync(path.join(paths.runs, id, "log.jsonl"), first)
  }
  log("r1", SCHEMA)
  // Neither a damaged log nor a FIFO is this check's: the FIFO is never opened, so nothing hangs.
  fs.mkdirSync(path.join(paths.runs, "r2"))
  fs.writeFileSync(path.join(paths.runs, "r2", "log.jsonl"), "not a record\n")
  fs.mkdirSync(path.join(paths.runs, "r3"))
  fifo(path.join(paths.runs, "r3", "log.jsonl"))
  expect(byName(await runChecks(dir, paths))["run logs"]).toBeUndefined()
  log("r4", SCHEMA - 1)
  log("r5", SCHEMA - 1)
  log("r6", SCHEMA - 3)
  const found = await runChecks(dir, paths)
  expect(byName(found)["run logs"]).toEqual({
    name: "run logs",
    status: "warn",
    detail:
      `3 run logs in ${paths.runs} use run-log schema ${SCHEMA - 3} or ${SCHEMA - 1}, older than the ${SCHEMA} this` +
      " office reads, so Run Logs can't show them and their sessions start over without that history. There's no" +
      " migration while OpenCorp isn't deployed: to start clean, re-initialise the office (`opencorp offboard`, then" +
      " `opencorp onboard` for a company it kept, `opencorp onboard --from URL` for one you pushed, or" +
      " `opencorp init` for a new one)",
  })
  const names = found.map((c) => c.name)
  expect(names.slice(names.indexOf("runs"), names.indexOf("runs") + 4)).toEqual(["runs", "sessions", "run logs", "service"])
  expect(doctor.exitCode(found)).toBe(0)
})

test("a schema 39 log, whose run start names a parent, is older and says to start clean", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  // As a side chat's run wrote it before run logs left out the parent.
  const parent = { runId: "run-card", node: "chat#0/ask", inbox: null, label: null }
  const first = JSON.parse(runStarted(0).toString())
  const record = { ...first, schema: 39, payload: { ...first.payload, parent } }
  fs.mkdirSync(path.join(paths.runs, "r1"), { recursive: true })
  fs.writeFileSync(path.join(paths.runs, "r1", "log.jsonl"), JSON.stringify(record) + "\n")
  const check = byName(await runChecks(dir, paths))["run logs"]!
  expect(check.status).toBe("warn")
  expect(check.detail).toStartWith(`1 run log in ${paths.runs} uses run-log schema 39, older than the ${SCHEMA} this`)
  expect(check.detail).toContain("to start clean, re-initialise the office (`opencorp offboard`, then `opencorp onboard`")
})

test("run logs of a later schema than this office reads warn, saying how many and to update OpenCorp", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  /** Run `id`'s log, its first record of run-log schema `schema`. */
  const log = (id: string, schema: number) => {
    fs.mkdirSync(path.join(paths.runs, id), { recursive: true })
    const first = runStarted(0).toString().replace(`"schema":${SCHEMA},`, `"schema":${schema},`)
    fs.writeFileSync(path.join(paths.runs, id, "log.jsonl"), first)
  }
  log("r1", SCHEMA)
  // A downgrade leaves the logs a later OpenCorp wrote.
  log("r2", SCHEMA + 1)
  const newer =
    `1 run log in ${paths.runs} uses run-log schema ${SCHEMA + 1}, newer than the ${SCHEMA} this office reads, as a` +
    " later OpenCorp writes them, so Run Logs can't show it and its session starts over without that history. To" +
    " read it, update OpenCorp: run install.sh again, then `opencorp restart`"
  expect(byName(await runChecks(dir, paths))["run logs"]).toEqual({ name: "run logs", status: "warn", detail: newer })
  log("r3", SCHEMA + 2)
  expect(byName(await runChecks(dir, paths))["run logs"]!.detail).toStartWith(
    `2 run logs in ${paths.runs} use run-log schema ${SCHEMA + 1} or ${SCHEMA + 2}, newer than the ${SCHEMA} this` +
      " office reads, as a later OpenCorp writes them, so Run Logs can't show them and their sessions start over" +
      " without that history. To read them, update OpenCorp",
  )
  // Older logs too: one line says both, the older first.
  log("r4", SCHEMA - 1)
  const both = byName(await runChecks(dir, paths))["run logs"]!
  expect(both.status).toBe("warn")
  expect(both.detail).toStartWith(`1 run log in ${paths.runs} uses run-log schema ${SCHEMA - 1}, older than`)
  expect(both.detail).toContain(
    `opencorp init\` for a new one). 2 run logs in ${paths.runs} use run-log schema`,
  )
  expect(both.detail).toEndWith("update OpenCorp: run install.sh again, then `opencorp restart`")
})

test("a fresh machine has no runs or sessions row", async () => {
  const dir = tempDir()
  const got = byName(await runChecks(dir, new OfficePaths(path.join(dir, "home"))))
  expect(got.runs).toBeUndefined()
  expect(got.sessions).toBeUndefined()
})

test("a connection removed during the check is skipped", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const folder = path.join(paths.office, "connections")
  await writePrivate(path.join(folder, "second.json"), "{}")
  // Loose, so only skipping it keeps the line ok.
  fs.chmodSync(path.join(folder, "second.json"), 0o640)
  const vanished = (p: string): fs.Stats => {
    if (p.endsWith("second.json")) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${p}'`), { code: "ENOENT" })
    }
    return fs.lstatSync(p)
  }
  expect(byName(await runChecks(dir, paths, { lstat: vanished })).connections).toEqual({
    name: "connections",
    status: "ok",
    detail: `${folder} is private`,
  })
})

test("the store's lock file holds nothing, and is never flagged", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const folder = path.join(paths.office, "connections")
  const lock = `${storeFile(paths)}.lock`
  expect(fs.lstatSync(lock).isFile()).toBe(true)
  fs.chmodSync(lock, 0o644)
  const got = byName(await runChecks(dir, paths))
  expect(got.provider!.status).toBe("ok")
  expect(got.connections).toEqual({ name: "connections", status: "ok", detail: `${folder} is private` })
})

test("a store yian wont read fails without showing the key", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const file = storeFile(paths)
  await writePrivate(file, fs.readFileSync(file, "utf8").replace("{", `{"${KEY}": 1,`))
  const got = byName(await runChecks(dir, paths))
  expect(got.provider!.status).toBe("fail")
  expect(got.provider!.detail).toContain("is malformed")
  expect(keyShown(got)).toBe(false)
})

test("a saved key is reported but not shown", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const got = byName(await runChecks(dir, paths))
  expect(got.provider).toEqual({ name: "provider", status: "ok", detail: "anthropic, key saved" })
  expect(keyShown(got)).toBe(false)
})

test("no office connection warns that onboard asks for one", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const got = byName(await runChecks(dir, paths))
  expect(got.provider).toEqual({
    name: "provider",
    status: "warn",
    detail: "no model connection; `opencorp onboard` asks for one",
  })
  expect(got.logins).toBeUndefined()
})

test("each connection is listed with its id, and one on yian's azure provider is named", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const office = new ConnectionStore(storeFile(paths)).require(OFFICE).id
  let got = byName(await runChecks(dir, paths))
  expect(got.logins).toEqual({ name: "logins", status: "ok", detail: `office (anthropic, key saved, ${office})` })
  const endpoint = "https://acme.openai.azure.com"
  const azure = await saveProvider(paths, { ...PROVIDER, provider: "azure", endpoint, model: "gpt-5.4" }, "acme")
  got = byName(await runChecks(dir, paths))
  expect(got.logins).toEqual({
    name: "logins",
    status: "warn",
    detail:
      `acme (azure, key saved, ${azure}): Yian's azure provider needs OPENAI_API_VERSION, which the office's runs ` +
      `aren't given; add it again; office (anthropic, key saved, ${office})`,
  })
  expect(keyShown(got)).toBe(false)
})

test("a connection on yian's azure provider saved with its API version is listed without a warning", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  const office = new ConnectionStore(storeFile(paths)).require(OFFICE).id
  const endpoint = "https://acme.openai.azure.com"
  const login = { ...PROVIDER, provider: "azure", endpoint, model: "gpt-5.4", apiVersion: "2025-04-01-preview" }
  const azure = await saveProvider(paths, login, "acme")
  const got = byName(await runChecks(dir, paths))
  expect(got.logins).toEqual({
    name: "logins",
    status: "ok",
    detail: `acme (azure, key saved, ${azure}); office (anthropic, key saved, ${office})`,
  })
})

test("files an older opencorp left are named, with how to start clean", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  expect(byName(await runChecks(dir, paths))["old files"]).toBeUndefined()
  const folder = path.join(paths.office, "connections")
  for (const name of ["office.json", "office.auth.json", "_default.json"]) await writePrivate(path.join(folder, name), "{}")
  fs.mkdirSync(path.join(paths.home, "hq"), { mode: 0o700 })
  await writePrivate(path.join(paths.home, "hq", "auth.json"), "{}")
  const got = byName(await runChecks(dir, paths))
  const old = ["_default.json", "office.auth.json", "office.json"].map((name) => path.join(folder, name))
  expect(got["old files"]).toEqual({
    name: "old files",
    status: "warn",
    detail:
      `an older OpenCorp left ${[...old, path.join(paths.home, "hq", "auth.json")].join(", ")}, which this one ` +
      "doesn't read and which may hold keys; re-initialise the office (`opencorp offboard`, then `opencorp onboard` " +
      "for a company it kept, `opencorp onboard --from URL` for one you pushed, or `opencorp init` for a new one), " +
      "then add your keys again and sign in to ChatGPT again",
  })
  // What it reads is fine.
  expect(got.provider!.status).toBe("ok")
})

const OFFICE_TOKENS = ["office-access-0123456789", "office-refresh-0123456789", "office-account-0123456789"]

/** ChatGPT sign-in tokens expiring `inSeconds` from now. */
function tokens(inSeconds: number): OAuthCredentials {
  const [accessToken, refreshToken, accountId] = OFFICE_TOKENS
  return new OAuthCredentials({ accessToken, refreshToken, accountId, expiresAt: Date.now() / 1000 + inSeconds })
}

/** Saves the office's connection as a ChatGPT sign-in, its token expiring `inSeconds` from now. */
async function signIn(paths: OfficePaths, inSeconds = 3600): Promise<void> {
  await saveProvider(paths, { provider: "openai", credentials: tokens(inSeconds), model: "gpt-5.5" })
}

test("an office connection on a ChatGPT subscription reports its sign-in, never its tokens", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  await signIn(paths)
  const shown = (got: Record<string, Check>) => OFFICE_TOKENS.some((t) => JSON.stringify(got).includes(t))
  let got = byName(await runChecks(dir, paths))
  expect(got.provider).toEqual({ name: "provider", status: "ok", detail: "chatgpt, ChatGPT subscription signed in" })
  expect(got.connections!.status).toBe("ok")
  expect(shown(got)).toBe(false)
  // Expired: the next run refreshes it.
  await signIn(paths, -60)
  got = byName(await runChecks(dir, paths))
  expect(got.provider).toEqual({
    name: "provider",
    status: "warn",
    detail:
      "chatgpt, ChatGPT subscription signed in, but its token has expired; the office's next run refreshes it, and" +
      " `opencorp onboard` signs in again if OpenAI refuses",
  })
  expect(got.logins!.status).toBe("warn")
  expect(shown(got)).toBe(false)
})

test("an unloaded launch agent fails", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const got = byName(await runChecks(dir, paths, { runner: new Runner([[["launchctl", "print"], 113, ""]]) }))
  expect(got.service!.status).toBe("fail")
  expect(got.service!.detail).toContain("run `opencorp onboard`")
})

test("a systemd service without linger warns that it stops at logout", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "systemd")
  const unit = systemd.unitName(launchFor(dir, paths))
  const runner = new Runner([[["loginctl"], 0, "", "Linger=no\n"]])
  writeService(dir, paths, present(paths), "systemd")
  const got = byName(await runChecks(dir, paths, { runner, platform: "linux" }))
  expect(got.service!.status).toBe("warn")
  expect(got.service!.detail).toContain("loginctl enable-linger")
  expect(got.service!.detail).toContain(unit)
  expect(runner.calls).toContainEqual(["loginctl", "show-user", "501", "--property=Linger"])
})

test("a systemd service with linger is ok", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "systemd")
  const unit = systemd.unitName(launchFor(dir, paths))
  const runner = new Runner([[["loginctl"], 0, "", "Linger=yes\n"]])
  writeService(dir, paths, present(paths), "systemd")
  const got = byName(await runChecks(dir, paths, { runner, platform: "linux" }))
  expect(got.service).toEqual({ name: "service", status: "ok", detail: `systemd: ${unit} is enabled` })
})

test("a service that starts a program that is gone fails and says to onboard", async () => {
  for (const mode of ["launchd", "systemd"]) {
    const dir = tempDir()
    const paths = await onboarded(dir, undefined, mode)
    const run = launchFor(dir, paths)
    const name = mode === "launchd" ? launchd.label(run) : systemd.unitName(run)
    const runner = new Runner([[["loginctl"], 0, "", "Linger=yes\n"]])
    const platform = mode === "launchd" ? "darwin" : "linux"
    const gone = path.join(dir, "moved/packages/cli/src/main.ts")
    const services: [[string, ...string[]], string][] = [
      [["/gone/bin/opencorp", "daemon", "--home", paths.home], "/gone/bin/opencorp"],
      [[process.execPath, "--no-install", gone, "daemon", "--home", path.join(dir, "no-such-home")], gone],
    ]
    for (const [argv, missing] of services) {
      writeService(dir, paths, argv, mode)
      expect(byName(await runChecks(dir, paths, { runner, platform })).service).toEqual({
        name: "service",
        status: "fail",
        detail: `${mode}: ${name} runs ${missing}, which is gone, so the office can't start; run \`opencorp onboard\``,
      })
    }
  }
})

test("a loaded service whose file is gone or unreadable warns", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const label = launchd.label(launchFor(dir, paths))
  const file = launchd.plistPath(launchFor(dir, paths), makeHost(dir, new Runner()))
  expect(byName(await runChecks(dir, paths)).service).toEqual({
    name: "service",
    status: "warn",
    detail: `launchd: ${label} is loaded, but its plist ${file} is gone; \`opencorp onboard\` writes it again`,
  })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (const text of ["not a plist", launchd.plist(launchFor(dir, paths)).toString().replace("daemon", "serve")]) {
    fs.writeFileSync(file, text)
    expect(byName(await runChecks(dir, paths)).service).toEqual({
      name: "service",
      status: "warn",
      detail:
        `launchd: ${label} is loaded, but doctor can't read what ${file} starts; ` +
        "`opencorp onboard` writes it again",
    })
  }
})

test("an office that keeps failing to start is a crash loop", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.writeFileSync(path.join(paths.office, "office.log"), "starting\nopencorp office: the company repo has no .git\n\n")
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.status).toBe("fail")
  expect(got.office!.detail).toContain("opencorp office: the company repo has no .git")
  expect(got.office!.detail).toContain("Fix that, then run `opencorp start`.")
})

test("a failed office start names the type the log above it holds", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const log = [
    logLine("ERROR", "opencorp.daemon.main", "the office failed to start: TypeError"),
    "    at start (office.ts:1:1)",
    "opencorp office: the office failed to start (see the log above)",
  ].join("\n")
  fs.writeFileSync(path.join(paths.office, "office.log"), `${log}\n`)
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.detail).toContain("its last start failed: opencorp office: the office failed to start: TypeError")
  expect(got.office!.detail).not.toContain("see the log above")
})

test.each(["file", "directory", "symlink"])("something other than a socket at the socket path fails [%s]", async (
  kind,
) => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const sock = path.join(paths.office, "office.sock")
  if (kind === "file") fs.writeFileSync(sock, "")
  else if (kind === "directory") fs.mkdirSync(sock)
  else fs.symlinkSync(path.join(dir, "elsewhere.sock"), sock)
  const got = byName(await runChecks(dir, paths))
  expect(got.office).toEqual({
    name: "office",
    status: "fail",
    detail: `${sock} is not a socket; remove it, then run \`opencorp start\``,
  })
})

test("a symlink at the socket path is never asked anything even when something answers", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.symlinkSync(path.join(dir, "other.sock"), path.join(paths.office, "office.sock"))
  const asked: string[] = []
  const host = makeHost(dir, new Runner(), { answers: async () => true })
  const found = await doctor.checks(paths.home, {
    host,
    command: COMMAND,
    repo: path.join(dir, "repo"),
    probe: async () => null,
    terminal: async () => null,
    codex: async () => ({ name: "codex", status: "ok", detail: "stand-in" }),
    claude: async () => ({ name: "claude", status: "ok", detail: "stand-in" }),
    environ: {},
    hq: async () => (asked.push("hq"), "unreachable"),
    hqChecks,
    office: async () => (asked.push("office"), "unreachable"),
  })
  expect(byName(found).office!.status).toBe("fail")
  expect(asked).toEqual([])
})

test("a daemon that holds the home but doesnt answer is named with the restart", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const real = launchFor(dir, paths).home
  const live = await standIn(`daemon --home ${real}`)
  fs.writeFileSync(path.join(paths.office, "office.pid"), `${live.pid}\n`)
  const got = byName(await runChecks(dir, paths, { environ: { PATH: path.dirname(ps()) } }))
  expect(got.office!.status).toBe("warn")
  expect(got.office!.detail).toContain(
    `pid ${live.pid} is running but doesn't answer on ${path.join(paths.office, "office.sock")} (still starting,` +
      " or hung); if it stays that way, run `opencorp restart`",
  )
})

/** A log of a start, then the crash marker with two frames. */
function crashedLog(): string {
  return (
    `${logLine("INFO", "opencorp.daemon.main", "office listening")}\n` +
    `${logLine("ERROR", "opencorp.daemon.main", "office crashed: TypeError")}\n` +
    "    at f (x.ts:1:1)\n    at g (y.ts:2:2)\n"
  )
}

test("an office that crashed with the crash marker fails", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.writeFileSync(path.join(paths.office, "office.log"), crashedLog())
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.status).toBe("fail")
  expect(got.office!.detail).toContain("its last start failed: office crashed: TypeError")
  expect(got.office!.detail).toContain("Its stack is in the log; fix the cause, then run `opencorp start`.")
  expect(got.office!.detail).not.toContain("x.ts")
  expect(got.office!.detail).not.toContain("y.ts")
})

test("a crash marker never shows more than the error type", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const log = `${logLine("ERROR", "opencorp.daemon.main", "office crashed: TypeError token=abc")}\n    at f (x.ts:1:1)\n`
  fs.writeFileSync(path.join(paths.office, "office.log"), log)
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.status).toBe("warn")
  expect(got.office!.detail).not.toContain("token=abc")
})

test("a symlinked office log is named, not read", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const target = path.join(dir, "elsewhere.log")
  fs.writeFileSync(target, "opencorp office: the company repo has no .git\n")
  fs.symlinkSync(target, path.join(paths.office, "office.log"))
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.status).toBe("warn")
  const log = launchFor(dir, paths).log
  expect(got.office!.detail).toContain(`${log} is a symlink, which doctor doesn't read`)
  expect(got.office!.detail).not.toContain("no .git")
})

test("an office log that isnt a regular file is no crash", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.mkdirSync(path.join(paths.office, "office.log"))
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.status).toBe("warn")
})

test("a stopped offices record that is a FIFO reads as not installed without blocking", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const record = path.join(paths.office, "install.json")
  fs.rmSync(record)
  fifo(record)
  const began = performance.now()
  const got = byName(await runChecks(dir, paths))
  expect(performance.now() - began).toBeLessThan(2000)
  expect(got.service!.detail).toContain("not installed")
})

test("an office log that is a symlink is no crash and shows nothing of its target", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const target = path.join(dir, "elsewhere.log")
  fs.writeFileSync(target, "opencorp office: SENTINEL\n")
  fs.symlinkSync(target, path.join(paths.office, "office.log"))
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.status).toBe("warn")
  expect(got.office!.detail).not.toContain("SENTINEL")
})

test("an office log that is a FIFO is no crash, without blocking", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fifo(path.join(paths.office, "office.log"))
  const began = performance.now()
  const got = byName(await runChecks(dir, paths))
  expect(performance.now() - began).toBeLessThan(2000)
  expect(got.office!.status).toBe("warn")
})

test("the crash marker is found at the end of a long log", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const info = `${logLine("INFO", "opencorp.daemon.main", "office listening")}\n`
  fs.writeFileSync(path.join(paths.office, "office.log"), info.repeat(Math.ceil((100 * 1024) / info.length)) + crashedLog())
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.status).toBe("fail")
  expect(got.office!.detail).toContain("its last start failed: office crashed: TypeError")
})

test("a crash marker followed by a later start is not a crash", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const later = `${logLine("INFO", "opencorp.daemon.main", "office listening")}\n`
  fs.writeFileSync(path.join(paths.office, "office.log"), crashedLog() + later)
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.status).toBe("warn")
  expect(got.office!.detail).not.toContain("office crashed")
})

test("a duplicate start is not a failed start", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.writeFileSync(path.join(paths.office, "office.log"), "starting\nopencorp office: office already running (pid 7)\n")
  const got = byName(await runChecks(dir, paths))
  expect(got.office!.status).toBe("warn")
  expect(got.office!.detail).not.toContain("already running")
})

/** A log of a start that stopped cleanly, then `tail`. */
function stoppedLog(tail: string): string {
  return (
    `${logLine("INFO", "opencorp.daemon.main", "office serving on /s")}\n` +
    `${logLine("INFO", "opencorp.daemon.main", "office stopped")}\n${tail}`
  )
}

test("a log ending in the bun missing module line fails, quoting it", async () => {
  for (const [mode, advice] of [
    ["launchd", "Run `opencorp onboard` from the install you use; its service may start code that's gone."],
    ["systemd", "Run `opencorp onboard` from the install you use; its service may start code that's gone."],
    ["background", "Run `opencorp start`."],
  ]) {
    const dir = tempDir()
    const paths = await onboarded(dir, undefined, mode)
    const runner = new Runner([[["loginctl"], 0, "", "Linger=yes\n"]])
    const platform = mode === "systemd" ? "linux" : "darwin"
    const missing = '\x1b[31merror\x1b[0m: Module not found "/old/packages/cli/src/main.ts"'
    fs.writeFileSync(path.join(paths.office, "office.log"), stoppedLog(`${missing}\n`))
    const got = byName(await runChecks(dir, paths, { runner, platform })).office!
    expect(got.status).toBe("fail")
    expect(got.detail).toContain('its last start failed: error: Module not found "/old/packages/cli/src/main.ts" (log:')
    expect(got.detail).toContain(`(log: ${path.join(paths.office, "office.log")}). ${advice}`)
  }
})

test("bun missing module lines are quoted cut short", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "background")
  const from = `error: Cannot find module './x.ts' from '/old/${"a".repeat(300)}/main.ts'`
  fs.writeFileSync(path.join(paths.office, "office.log"), stoppedLog(`${from}\n\nBun v1.4.2 (macOS arm64)\n`))
  const got = byName(await runChecks(dir, paths)).office!
  expect(got.status).toBe("fail")
  expect(got.detail).toContain(`its last start failed: ${from.slice(0, 200)} (log:`)
})

test("a log ending in an error bun printed shows only its errno code", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "background")
  const block = [
    '1 | import fs from "node:fs"',
    '2 | fs.realpathSync("/old/secret/fs_helper.ts")',
    "       ^",
    "ENOENT: no such file or directory, lstat '/old/secret/fs_helper.ts'",
    '    path: "/old/secret/fs_helper.ts",',
    ' syscall: "lstat",',
    "   errno: -2,",
    '    code: "ENOENT"',
    "",
    "      at /old/secret/x.ts:2:4",
    "",
    "Bun v1.4.2 (macOS arm64)",
  ].join("\n")
  fs.writeFileSync(path.join(paths.office, "office.log"), stoppedLog(`${block}\n`))
  const got = byName(await runChecks(dir, paths)).office!
  expect(got.status).toBe("fail")
  expect(got.detail).toContain("its last start failed: the log ends with an ENOENT error the office didn't write (log:")
  expect(got.detail).not.toContain("secret")
})

test("other output at the end of the log fails with fixed text", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "background")
  fs.writeFileSync(path.join(paths.office, "office.log"), stoppedLog("(node:1) Warning: x token=abc\n"))
  const got = byName(await runChecks(dir, paths)).office!
  expect(got.status).toBe("fail")
  expect(got.detail).toContain("its last start failed: the log ends with output the office didn't write (log:")
  expect(got.detail).not.toContain("token=abc")
})

test("output before a clean stop is no failed start", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "background")
  const log = `${logLine("INFO", "opencorp.daemon.main", "office serving on /s")}\n(node:1) Warning: x\n`
  const stop = logLine("INFO", "opencorp.daemon.main", "office stopped")
  fs.writeFileSync(path.join(paths.office, "office.log"), `${log}${stop}\n`)
  const got = byName(await runChecks(dir, paths)).office!
  expect(got.status).toBe("warn")
  expect(got.detail).not.toContain("last start failed")
})

test("a crash marker followed by other output is the failed start of that output", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "background")
  const log = `${crashedLog()}error: Module not found "/old/main.ts"\n`
  fs.writeFileSync(path.join(paths.office, "office.log"), log)
  const got = byName(await runChecks(dir, paths)).office!
  expect(got.status).toBe("fail")
  expect(got.detail).toContain('its last start failed: error: Module not found "/old/main.ts" (log:')
})

test("doctor's terminal line says a sandboxed program runs on a terminal", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const found = await runChecks(dir, paths)
  expect(byName(found).terminal).toEqual({ name: "terminal", status: "ok", detail: "sandboxed programs run on a terminal" })
  // Beside the sandbox line.
  const names = found.map((c) => c.name)
  expect(names[names.indexOf("sandbox") + 1]).toBe("terminal")
})

test("on Linux, doctor warns when a program can read its shell's memory: ptrace_scope 0 or no Yama, unsealed", () => {
  const reads =
    "a program your employee's command starts can read its shell's memory, and with it the nonces that say where " +
    "a command ends and that the prompt is back, so it can fake them while the shell itself holds its terminal"
  const why = "the sandbox loads no seccomp filter (no filter here)"
  expect(doctor.ptraceCheck("linux", "0\n", why)).toEqual({
    name: "ptrace",
    status: "warn",
    detail:
      `kernel.yama.ptrace_scope is 0 and ${why}: ${reads}; set it to 1 (\`sudo sysctl kernel.yama.ptrace_scope=1\`, ` +
      "and `kernel.yama.ptrace_scope = 1` in a file in /etc/sysctl.d to keep it)",
  })
  // A kernel without Yama limits ptrace no more than 0 does.
  expect(doctor.ptraceCheck("linux", null, why)).toEqual({
    name: "ptrace",
    status: "warn",
    detail:
      `this kernel has no Yama (no /proc/sys/kernel/yama/ptrace_scope) and ${why}: ${reads}; a kernel with Yama, at ` +
      "ptrace_scope 1, stops it",
  })
  // The sandbox keeps the shell's memory from them.
  const kept =
    "the sandbox keeps a shell's memory from the programs your employee's command starts: it refuses ptrace and " +
    "process_vm_readv, and runs the shell, and the od sh makes its nonces with, sealed, so no other process in the " +
    "sandbox may open their /proc/<pid>/mem; a program of yours outside the sandbox still can"
  expect(doctor.ptraceCheck("linux", "0\n", null)).toEqual({
    name: "ptrace",
    status: "ok",
    detail: `kernel.yama.ptrace_scope is 0, but ${kept}`,
  })
  expect(doctor.ptraceCheck("linux", null, null)).toEqual({
    name: "ptrace",
    status: "ok",
    detail: `this kernel has no Yama (no /proc/sys/kernel/yama/ptrace_scope), but ${kept}`,
  })
  for (const scope of ["1\n", "2\n", "3\n"]) {
    for (const sandbox of [why, null]) {
      expect(doctor.ptraceCheck("linux", scope, sandbox)).toEqual({
        name: "ptrace",
        status: "ok",
        detail: `kernel.yama.ptrace_scope is ${scope.trim()}: no program can read the memory of the shell that runs it`,
      })
    }
  }
  // macOS lets no program read another's memory without the system's leave.
  expect(doctor.ptraceCheck("darwin", "0", why)).toBeNull()
})

test("doctor's ptrace line follows the terminal's, on Linux only", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const readable = async () => "a program a sandboxed shell starts can open the /proc/<pid>/mem of the shell"
  const linux = await runChecks(dir, paths, { platform: "linux", ptraceScope: () => "0\n", shellMemory: readable })
  const names = linux.map((c) => c.name)
  expect(names[names.indexOf("terminal") + 1]).toBe("ptrace")
  expect(byName(linux).ptrace!.status).toBe("warn")
  expect(doctor.exitCode(linux.filter((c) => c.name === "ptrace"))).toBe(0)
  expect(byName(await runChecks(dir, paths, { ptraceScope: () => "0\n" })).ptrace).toBeUndefined()
})

test("at ptrace_scope 0, the ptrace line takes the sandbox line's word, then its filter's, then a probe's", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  let probes = 0
  const probed = (answer: string | null) => async () => {
    probes++
    return answer
  }
  const linux = { platform: "linux" as const, ptraceScope: () => "0\n", seccompProblem: () => null }
  const line = async (options: Parameters<typeof runChecks>[2]) =>
    byName(await runChecks(dir, paths, { ...linux, ...options })).ptrace!
  // The filter loads and the probe finds the shell's memory closed: ok.
  expect(await line({ shellMemory: probed(null) })).toMatchObject({
    status: "ok",
    detail: expect.stringContaining(", but the sandbox keeps a shell's memory"),
  })
  expect(probes).toBe(1)
  const readable =
    "a program a sandboxed shell starts can open the /proc/<pid>/mem of the shell (fs.suid_dumpable is 1)"
  expect((await line({ shellMemory: probed(readable) })).detail).toStartWith(
    `kernel.yama.ptrace_scope is 0 and ${readable}: `,
  )
  expect(probes).toBe(2)
  // No filter, or no sandbox: no probe runs.
  expect((await line({ seccompProblem: () => "no filter here", shellMemory: probed(null) })).detail).toStartWith(
    "kernel.yama.ptrace_scope is 0 and the sandbox loads no seccomp filter (no filter here): ",
  )
  const broken = { probe: async () => "bwrap: setting up uid map: Permission denied", shellMemory: probed(null) }
  expect((await line(broken)).detail).toStartWith(
    "kernel.yama.ptrace_scope is 0 and the sandbox doesn't run (see the sandbox line): ",
  )
  // Yama at 1 needs no probe either.
  expect((await line({ ptraceScope: () => "1\n", shellMemory: probed("unused") })).status).toBe("ok")
  expect(probes).toBe(2)
})

test("on Linux, doctor warns when the sandbox loads no seccomp filter and the kernel lets a program type into its terminal", () => {
  const types =
    "a program your employee's command leaves running can type into what you run in their terminal, your ssh included"
  const keep = "(`sudo sysctl dev.tty.legacy_tiocsti=0`, and `dev.tty.legacy_tiocsti = 0` in a file in /etc/sysctl.d to keep it)"
  const problem = "this kernel's seccomp filters can't return errno"
  expect(doctor.tiocstiCheck("linux", problem, null, null)).toEqual({
    name: "tiocsti",
    status: "warn",
    detail:
      `the sandbox loads no seccomp filter (${problem}), and this kernel lets a program push input into its terminal ` +
      `(TIOCSTI): ${types}; on Linux 6.2 or later, set \`dev.tty.legacy_tiocsti\` to 0 ${keep}`,
  })
  expect(doctor.tiocstiCheck("linux", problem, "1\n", null)).toEqual({
    name: "tiocsti",
    status: "warn",
    detail:
      `the sandbox loads no seccomp filter (${problem}), and dev.tty.legacy_tiocsti is 1: a program may push input ` +
      `into its terminal (TIOCSTI): ${types}; set it to 0 ${keep}`,
  })
  // A kernel that refuses TIOCSTI needs no filter for it.
  expect(doctor.tiocstiCheck("linux", problem, "0\n", null)).toEqual({
    name: "tiocsti",
    status: "ok",
    detail: `dev.tty.legacy_tiocsti is 0: no program can type into its terminal, though the sandbox loads no seccomp filter (${problem})`,
  })
  for (const legacy of [null, "1\n", "0\n"]) {
    expect(doctor.tiocstiCheck("linux", null, legacy, null)).toEqual({
      name: "tiocsti",
      status: "ok",
      detail: "the sandbox refuses TIOCSTI and TIOCLINUX: no program your employee's command starts can type into its terminal",
    })
  }
  // Seatbelt's terminal profiles refuse it.
  expect(doctor.tiocstiCheck("darwin", problem, null, null)).toBeNull()
})

test("on Linux, doctor's TIOCSTI line isn't ok while the sandbox doesn't run, filter or not, unless the kernel refuses it", () => {
  const sandbox = "bwrap: setting up uid map: Permission denied"
  for (const problem of [null, "this kernel's seccomp filters can't return errno"]) {
    expect(doctor.tiocstiCheck("linux", problem, null, sandbox)).toEqual({
      name: "tiocsti",
      status: "warn",
      detail:
        "the sandbox doesn't run (see the sandbox line), so its seccomp filter refuses nothing, and this kernel lets a " +
        "program push input into its terminal (TIOCSTI): a program your employee's command leaves running can type " +
        "into what you run in their terminal, your ssh included; on Linux 6.2 or later, set `dev.tty.legacy_tiocsti` " +
        "to 0 (`sudo sysctl dev.tty.legacy_tiocsti=0`, and `dev.tty.legacy_tiocsti = 0` in a file in /etc/sysctl.d to " +
        "keep it)",
    })
    expect(doctor.tiocstiCheck("linux", problem, "0\n", sandbox)).toMatchObject({ name: "tiocsti", status: "ok" })
  }
})

test("doctor's TIOCSTI line follows the ptrace line, on Linux only, takes the sandbox line's word, and only warns", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const unfiltered = { seccompProblem: () => "no filter here", legacyTiocsti: () => null }
  const linux = await runChecks(dir, paths, { platform: "linux", ptraceScope: () => "1\n", ...unfiltered })
  const names = linux.map((c) => c.name)
  expect(names[names.indexOf("ptrace") + 1]).toBe("tiocsti")
  expect(byName(linux).tiocsti!.status).toBe("warn")
  expect(doctor.exitCode(linux.filter((c) => c.name === "tiocsti"))).toBe(0)
  expect(byName(await runChecks(dir, paths, unfiltered)).tiocsti).toBeUndefined()
  // A filter, but a sandbox that doesn't run.
  const filtered = { seccompProblem: () => null, legacyTiocsti: () => null }
  const down = await runChecks(dir, paths, { platform: "linux", probe: async () => "bwrap: no", ...filtered })
  expect(byName(down).sandbox!.status).toBe("fail")
  expect(byName(down).tiocsti!.status).toBe("warn")
  expect(byName(await runChecks(dir, paths, { platform: "linux", ...filtered })).tiocsti!.status).toBe("ok")
})

test("doctor's terminal line fails with the fix when a sandboxed program can't run on a terminal", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const found = await runChecks(dir, paths, { terminal: async () => "bwrap: setting up uid map: Permission denied" })
  expect(byName(found).terminal).toEqual({
    name: "terminal",
    status: "fail",
    detail:
      "bwrap: setting up uid map: Permission denied; the shell needs a sandbox: on Linux, install bubblewrap (bwrap) " +
      "and allow unprivileged user namespaces; on macOS, sandbox-exec comes with the system",
  })
  expect(doctor.exitCode(found)).toBe(1)
})

test("a sandbox that cant start fails", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const got = byName(await runChecks(dir, paths, { probe: async () => "sandbox-exec: Operation not permitted" }))
  expect(got.sandbox).toEqual({ name: "sandbox", status: "fail", detail: "sandbox-exec: Operation not permitted" })
})

/** A fake codex on a PATH under `dir`; `login status` prints what real Codex does (on stderr) unless told
 *  otherwise. Returns the env to run it with. */
function fakeCodex(dir: string, loginExit: number, loginErr?: string, loginOut = ""): Record<string, string> {
  const bin = path.join(dir, "bin")
  // Only the user may change the Codex doctor runs, whatever the umask: it refuses to run one others could.
  fs.mkdirSync(bin, { mode: 0o755 })
  fs.chmodSync(bin, 0o755)
  const err = loginErr ?? (loginExit === 0 ? "Logged in using ChatGPT\n" : "Not logged in\n")
  fs.writeFileSync(path.join(dir, "login.err"), err)
  fs.writeFileSync(path.join(dir, "login.out"), loginOut)
  fs.writeFileSync(
    path.join(bin, "codex"),
    `#!/bin/sh\ncase "$1" in --version) echo "codex-cli 0.167.0";;\n` +
      `login) cat "${dir}/login.out"; cat "${dir}/login.err" >&2; exit ${loginExit};; esac\n`,
    { mode: 0o755 },
  )
  return { PATH: `${bin}:/usr/bin:/bin`, HOME: dir }
}

/** A `checks` run on a fresh machine whose stand-in codex check records what it was given. */
async function checksSeeingCodex(
  dir: string,
  environ: Record<string, string>,
  {
    paths = new OfficePaths(path.join(dir, "home")),
    runner = new Runner(),
    platform = "darwin" as NodeJS.Platform,
  } = {},
) {
  const seen: {
    env: Record<string, string>
    environ: Record<string, string | undefined>
    mode: string | null
    office: unknown
  }[] = []
  const seenClaude: typeof seen = []
  const found = await doctor.checks(paths.home, {
    host: makeHost(dir, runner, { platform }),
    command: COMMAND,
    repo: path.join(dir, "repo"),
    probe: async () => null,
    terminal: async () => null,
    codex: async (env, environ, mode, options) => {
      seen.push({ env, environ, mode, office: options?.office })
      return { name: "codex", status: "ok", detail: "stand-in" }
    },
    claude: async (env, environ, mode, options) => {
      seenClaude.push({ env, environ, mode, office: options?.office })
      return { name: "claude", status: "ok", detail: "stand-in" }
    },
    environ,
    hq: async () => "unreachable",
    hqChecks,
    office: async () => "unreachable",
  })
  return { found, seen, seenClaude }
}

test("codex on the office path and signed in is ok", async () => {
  const check = await doctor.codexCheck(fakeCodex(tempDir(), 0), {})
  expect(check.status).toBe("ok")
  expect(check.detail).toContain("codex-cli 0.167.0")
})

test("codex signed out or missing is a warning", async () => {
  const dir = tempDir()
  const codex = path.join(dir, "bin", "codex")
  expect(await doctor.codexCheck(fakeCodex(dir, 1), {})).toEqual({
    name: "codex",
    status: "warn",
    detail: `codex-cli 0.167.0 at ${codex} is signed out; run \`${codex} login\``,
  })
  const missing = await doctor.codexCheck({ PATH: path.join(dir, "nowhere") }, {})
  expect(missing.status).toBe("warn")
  expect(missing.detail).toContain("not on the office's PATH")
})

test("a codex login status that fails otherwise shows its first line", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 1, "\nError loading configuration: unknown field `modle` in config.toml\nat line 3\n")
  const codex = path.join(dir, "bin", "codex")
  expect(await doctor.codexCheck(env, {})).toEqual({
    name: "codex",
    status: "warn",
    detail:
      `codex-cli 0.167.0 at ${codex}: \`${codex} login status\`` +
      " failed: Error loading configuration: unknown field `modle` in config.toml",
  })
})

test("codex is signed out when any line says so", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 1, "WARNING: proceeding, even though we could not update PATH\nNot logged in\n")
  const codex = path.join(dir, "bin", "codex")
  expect(await doctor.codexCheck(env, {})).toEqual({
    name: "codex",
    status: "warn",
    detail: `codex-cli 0.167.0 at ${codex} is signed out; run \`${codex} login\``,
  })
})

test("a failed codex login status shows its error line over a warning", async () => {
  const env = fakeCodex(
    tempDir(),
    1,
    "WARNING: proceeding, even though we could not update PATH\nError loading configuration: unknown field `modle`\n",
  )
  expect((await doctor.codexCheck(env, {})).detail).toEndWith(
    "login status` failed: Error loading configuration: unknown field `modle`",
  )
})

test("codex color codes are dropped before matching and showing", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 1, "\x1b[33mWARNING: odd\x1b[0m\n\x1b[1;31mError\x1b[0m checking login status: denied\n")
  expect((await doctor.codexCheck(env, {})).detail).toEndWith(
    "login status` failed: Error checking login status: denied",
  )
  fs.writeFileSync(path.join(dir, "login.err"), "\x1b[2mNot logged in\x1b[0m\n")
  expect((await doctor.codexCheck(env, {})).detail).toEndWith(
    `is signed out; run \`${path.join(dir, "bin", "codex")} login\``,
  )
})

test("a failed codex version line is cut short and uncolored", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  const codex = path.join(dir, "bin", "codex")
  fs.writeFileSync(
    codex,
    '#!/bin/sh\nprintf "\\033[31mboom %s\\033[0m\\n" "$(printf "y%.0s" $(seq 1 300))" >&2\nexit 3\n',
  )
  expect(await doctor.codexCheck(env, {})).toEqual({
    name: "codex",
    status: "fail",
    detail: `${codex} --version failed: ` + `boom ${"y".repeat(300)}`.slice(0, 200),
  })
})

test("a failed codex version shows only its first printable line", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  const codex = path.join(dir, "bin", "codex")
  fs.writeFileSync(codex, "#!/bin/sh\nprintf '\\033]0;pwned\\007\\none\\ntwo\\n\\033]0;pwned\\007three' >&2\nexit 3\n")
  expect(await doctor.codexCheck(env, {})).toEqual({
    name: "codex",
    status: "fail",
    detail: `${codex} --version failed: one`,
  })
})

test("a codex login status line loses its escapes and control characters", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 1, "\x1b]0;x\x07Error: bad\x07 config\r\nmore\n")
  const check = await doctor.codexCheck(env, {})
  expect(check.detail).toEndWith("login status` failed: Error: bad config")
  fs.writeFileSync(path.join(dir, "login.err"), "\x1b]0;x\x07Not logged in\r\n")
  const out = await doctor.codexCheck(env, {})
  expect(out.detail).toContain("is signed out")
  for (const c of ["\x1b", "\x07", "\r"]) {
    expect(check.detail).not.toContain(c)
    expect(out.detail).not.toContain(c)
  }
})

test("a codex version is shown uncolored and cut short", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  const codex = path.join(dir, "bin", "codex")
  fs.writeFileSync(
    codex,
    '#!/bin/sh\ncase "$1" in --version) printf "\\n\\033[32mcodex-cli 1.2.3\\033[0m\\nsecond line\\n";; login) exit 0;; esac\n',
  )
  expect((await doctor.codexCheck(env, {})).detail).toBe(`codex-cli 1.2.3 at ${codex}, signed in`)
  fs.writeFileSync(
    codex,
    '#!/bin/sh\ncase "$1" in --version) printf "v%s.1.2\\n" "$(printf "9%.0s" $(seq 1 300))";; login) exit 0;; esac\n',
  )
  expect((await doctor.codexCheck(env, {})).detail).toBe(`v${"9".repeat(199)} at ${codex}, signed in`)
})

const FAKE_CODEX = fileURLToPath(new URL("../../../src/testing/fake_codex.ts", import.meta.url))

/** How doctor says to update Codex. */
const UPDATE = "update Codex: `npm install -g @openai/codex@latest` (or `brew upgrade codex`), then `opencorp doctor`"

test("a codex older than 0.167.0, or whose version can't be read, fails with how to update it", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  const codex = path.join(dir, "bin", "codex")
  for (const old of ["0.162.1", "0.150.0", "0.9.999"]) {
    fs.writeFileSync(codex, `#!/bin/sh\ncase "$1" in --version) echo "codex-cli ${old}";; login) exit 0;; esac\n`)
    expect(await doctor.codexCheck(env, {})).toEqual({
      name: "codex",
      status: "fail",
      detail: `codex-cli ${old} at ${codex} is older than 0.167.0, which OpenCorp needs; ${UPDATE}`,
    })
  }
  for (const odd of ["codex-cli dev", ""]) {
    fs.writeFileSync(codex, `#!/bin/sh\ncase "$1" in --version) echo "${odd}";; login) exit 0;; esac\n`)
    const named = odd ? `${odd} at ${codex}` : `${codex} (no version printed)`
    expect(await doctor.codexCheck(env, {})).toEqual({
      name: "codex",
      status: "fail",
      detail: `${named}: OpenCorp needs Codex 0.167.0 or later and can't read this one's version; ${UPDATE}`,
    })
  }
  for (const fine of ["0.167.0", "0.167.0-alpha.2", "0.171.0", "1.0.0"]) {
    fs.writeFileSync(codex, `#!/bin/sh\ncase "$1" in --version) echo "codex-cli ${fine}";; login) exit 0;; esac\n`)
    expect((await doctor.codexCheck(env, {})).status).toBe("ok")
  }
})

/** The fake app-server as `codex` in `<dir>/bin`, on `script`: it answers `--version` with 0.167.0, `login status` as
 *  signed in, and `app-server` as Codex does. Returns the env to run it with and its log. */
function fakeAppServer(dir: string, script: object): { env: Record<string, string>; log: string } {
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin, { recursive: true })
  const file = path.join(dir, "s.json")
  const log = path.join(dir, "rpc.jsonl")
  fs.writeFileSync(file, JSON.stringify(script))
  const bun = `${process.execPath} --no-install --no-env-file --config=/dev/null`
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nexec ${bun} ${FAKE_CODEX} --script ${file} --log ${log} "$@"\n`)
  // Only the user may change the Codex doctor runs, whatever the umask.
  for (const p of [bin, path.join(bin, "codex")]) fs.chmodSync(p, 0o755)
  return { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir }, log }
}

/** A temp owner's home with an office home in it, and a harness temp folder's base of its own. */
function probeHomes() {
  const dir = fs.realpathSync(tempDir())
  const home = path.join(dir, "home")
  fs.mkdirSync(path.join(home, ".opencorp"), { recursive: true })
  return { dir, office: { home, officeHome: path.join(home, ".opencorp") }, base: fs.realpathSync(tempDir()) }
}

test("given the office, the check loads a thread under an employee's permission, with no model turn", async () => {
  const { dir, office, base } = probeHomes()
  const { env, log } = fakeAppServer(dir, { mcp_servers: { docs: { env: { TOKEN: "decoy-token" } } } })
  const codex = path.join(dir, "bin", "codex")
  // With the names of the MCP servers the owner's Codex config defines, for the MCP line.
  expect(await doctor.codexCheck(env, {}, null, { office, base })).toEqual({
    name: "codex",
    status: "ok",
    detail: `codex-cli 0.167.0-fake at ${codex}, signed in, and a thread under an employee's permission runs`,
    mcpServers: ["docs"],
  })
  const sent = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const methods = sent.filter((e) => e.dir === "in" && "method" in e.msg).map((e) => e.msg.method)
  expect(methods).toContain("mcpServerStatus/list")
  expect(methods).not.toContain("turn/start")
})

/** A company of minh (Codex and Claude Code, allowed github and linear), ann (Claude Code, allowed docs) and bob
 *  (allowed none). */
function mcpCompany() {
  const minh = person("minh", {
    tools: ["yian", "codex", "claude"],
    permissions: { filesystem: { write: "workspace" }, mcp_servers: ["github", "linear", "not plain"] },
  })
  const ann = person("minh", { handle: "ann", name: "Ann", tools: ["claude"], permissions: { mcp_servers: ["docs"] } })
  const bob = person("minh", { handle: "bob", name: "Bob", tools: ["codex"] })
  return loadRepo(
    makeCompany({ "people/minh/person.yaml": minh, "people/ann/person.yaml": ann, "people/bob/person.yaml": bob }),
  )
}

test("the MCP line lists each employee's allowed servers and whether each is defined for Codex and for Claude Code, and warns when one their harness needs isn't", () => {
  const repo = mcpCompany()
  const minh = "@minh: github (Codex: defined, Claude Code: defined), linear (Codex: not defined, Claude Code: not defined)"
  expect(doctor.mcpCheck(repo, { codex: ["github", "web"], claude: ["github", "docs"] })).toEqual({
    name: "mcp",
    status: "warn",
    detail:
      `each runs as you, outside the employee's folder fence: @ann: docs (Codex: not defined, Claude Code: defined); ` +
      `${minh}; an allowed server that isn't defined for a harness its employee uses doesn't load there: define it in ` +
      "your Codex config.toml ([mcp_servers.<name>]) or with `claude mcp add --scope user`",
  })
  // Defined wherever each employee needs it: ann doesn't use Codex.
  const all = doctor.mcpCheck(repo, { codex: ["github", "linear"], claude: ["github", "linear", "docs"] })!
  expect(all.status).toBe("ok")
  expect(all.detail).toContain("@ann: docs (Codex: not defined, Claude Code: defined)")
  // A harness whose servers doctor couldn't read is unknown, and warns about nothing: its own line says why.
  const unknown = doctor.mcpCheck(repo, { codex: null, claude: ["github", "linear", "docs"] })!
  expect([unknown.status, unknown.detail]).toEqual([
    "ok",
    "each runs as you, outside the employee's folder fence: @ann: docs (Codex: unknown, Claude Code: defined); " +
      "@minh: github (Codex: unknown, Claude Code: defined), linear (Codex: unknown, Claude Code: defined)",
  ])
  // Nobody allowed any: no line.
  expect(doctor.mcpCheck(loadRepo(makeCompany()), { codex: [], claude: [] })).toBeNull()
})

test("doctor says who acts on GitHub as the owner, and warns of a missing sign-in and wider scopes", async () => {
  const dir = tempDir()
  const gh = path.join(dir, "gh")
  const env = { PATH: "/usr/bin:/bin" }
  const script = (body: string) => fs.writeFileSync(gh, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  const signedIn = (scopes: string) =>
    script(`cat <<'EOF'\ngithub.com\n  ✓ Logged in to github.com account acme-owner (keyring)\n  - Token: gho_decoy\n`
      + `  - Token scopes: ${scopes}\nEOF`)
  const granted = loadRepo(makeCompany({ "people/minh/person.yaml": person("minh", { tools: ["yian", "github"] }) }))
  signedIn("'gist', 'read:org', 'repo'")
  expect(await doctor.githubCheck(granted, gh, env)).toEqual({
    name: "github", status: "ok", detail: "@minh acts on GitHub as you (acme-owner)",
  })
  signedIn("'admin:public_key', 'repo'")
  expect(await doctor.githubCheck(granted, gh, env)).toEqual({
    name: "github", status: "warn",
    detail: "@minh acts on GitHub as you (acme-owner), and your sign-in also holds admin:public_key",
  })
  script("exit 1")
  expect((await doctor.githubCheck(granted, gh, env))!.detail).toContain("isn't signed in")
  expect((await doctor.githubCheck(granted, undefined, env))!.detail).toContain("isn't on the office's PATH")
  expect(await doctor.githubCheck(loadRepo(makeCompany()), gh, env)).toBeNull()
})

test("on Linux, a host list whose programs the office lacks fails doctor, naming each and its package", () => {
  const all = { socat: "/usr/bin/socat", unshare: "/usr/bin/unshare", nsenter: "/usr/bin/nsenter", ip: "/usr/sbin/ip" }
  expect(doctor.hostListCheck("linux", true, all)).toBeNull()
  expect(doctor.hostListCheck("linux", true, { unshare: "/usr/bin/unshare" })).toEqual({
    name: "host list",
    status: "fail",
    detail:
      "an employee's terminal has a host list, which on Linux needs socat, nsenter, ip, not found on the office's " +
      "PATH, so their commands can't run; install socat and util-linux and iproute2",
  })
  expect(doctor.hostListCheck("linux", false, {})).toBeNull()
  expect(doctor.hostListCheck("darwin", true, {})).toBeNull()
})

test("doctor on Linux reads the employees' host lists and the office's PATH for their programs", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  for (const name of ["socat", "unshare", "nsenter"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 })
  fs.mkdirSync(path.join(paths.company, "people/minh"), { recursive: true })
  const write = (network: unknown) =>
    fs.writeFileSync(
      path.join(paths.company, "people/minh/person.yaml"),
      writeYaml(person("minh", { permissions: { network } })),
    )
  const line = async () =>
    byName(await runChecks(dir, paths, { platform: "linux", environ: { PATH: bin }, ptraceScope: () => "1\n" }))["host list"]
  write({ hosts: ["registry.npmjs.org"] })
  expect(await line()).toMatchObject({ status: "fail", detail: expect.stringContaining("needs ip,") })
  write(true)
  expect(await line()).toBeUndefined()
})

test("doctor's browser line is the browser check's, asked about the company with the office's browser folder and PATH", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, "socat"), "#!/bin/sh\n", { mode: 0o755 })
  fs.mkdirSync(path.join(paths.company, "people/minh"), { recursive: true })
  const granted = person("minh", { tools: ["yian", "claude", "browser"], permissions: { network: true } })
  fs.writeFileSync(path.join(paths.company, "people/minh/person.yaml"), writeYaml(granted))
  const asked: [string[], BrowserCheckOptions][] = []
  const browser: typeof browserCheck = async (repo, options) => {
    asked.push([[...repo.people].filter(([, p]) => p.tools.includes("browser")).map(([handle]) => handle), options])
    return { name: "browser", status: "warn", detail: "the stand-in's line" }
  }
  const found = byName(await runChecks(dir, paths, { platform: "linux", environ: { PATH: bin }, ptraceScope: () => "1\n", browser }))
  expect(found.browser).toEqual({ name: "browser", status: "warn", detail: "the stand-in's line" })
  expect(asked).toHaveLength(1)
  expect(asked[0]![0]).toEqual(["minh"])
  expect(asked[0]![1]).toMatchObject({ platform: "linux", arch: process.arch, root: paths.browser })
  expect(asked[0]![1].tools.socat).toBe(path.join(bin, "socat"))
  // A check that has nothing to say adds no line.
  const none = byName(await runChecks(dir, paths, { browser: async () => null }))
  expect(none.browser).toBeUndefined()
})

test("doctor's reads line reports the probe on macOS and Linux, and elsewhere says which settings do nothing", () => {
  const none = { system: [], denyRead: [] }
  const both = { system: ["ann", "minh"], denyRead: ["~/notes"] }
  expect(doctor.readsCheck("darwin", none, null)).toBeNull()
  expect(doctor.readsCheck("freebsd", none, null)).toBeNull()
  expect(doctor.readsCheck("darwin", both, null)).toEqual({
    name: "reads",
    status: "ok",
    detail: "an employee's commands can't read the hidden paths, or what deny_read hides",
  })
  expect(doctor.readsCheck("darwin", { system: ["minh"], denyRead: [] }, null)?.detail).toBe(
    "an employee's commands can't read the hidden paths",
  )
  expect(doctor.readsCheck("linux", both, null)?.status).toBe("ok")
  expect(doctor.readsCheck("darwin", both, "a command read ~/.ssh")).toEqual({
    name: "reads",
    status: "fail",
    detail: "a command read ~/.ssh",
  })
  expect(doctor.readsCheck("freebsd", both, null)).toEqual({
    name: "reads",
    status: "warn",
    detail:
      "filesystem.read: system and deny_read work only on macOS and Linux: here @ann and @minh still read what workspace " +
      "allows, and deny_read hides nothing",
  })
  expect(doctor.readsCheck("freebsd", { system: ["minh"], denyRead: [] }, null)?.detail).toBe(
    "filesystem.read: system works only on macOS and Linux: here @minh still reads what workspace allows",
  )
  expect(doctor.readsCheck("freebsd", { system: [], denyRead: ["~/notes"] }, null)?.detail).toBe(
    "deny_read works only on macOS and Linux: here it hides nothing",
  )
})

test("doctor reads who has read: system and every deny_read, the company's first", () => {
  const files = { write: "workspace", read: "system", deny_read: ["~/notes"] }
  const repo = loadRepo(
    makeCompany({
      "company.yaml": { name: "test-corp", ceo: "ngocbh", sandbox: { deny_read: ["~/Documents/private"] } },
      "people/minh/person.yaml": person("minh", { permissions: { filesystem: files } }),
    }),
  )
  expect(doctor.readSettings(repo)).toEqual({ system: ["minh"], denyRead: ["~/Documents/private", "~/notes"] })
  expect(doctor.readSettings(loadRepo(makeCompany()))).toEqual({ system: [], denyRead: [] })
})

test("doctor probes the hidden paths only with a running sandbox, for a company that uses the settings", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const asked: HiddenFrom[] = []
  const reads = (problem: string | null) => async (from: HiddenFrom) => {
    asked.push(from)
    return problem
  }
  const line = async (options: Parameters<typeof runChecks>[2]) => byName(await runChecks(dir, paths, options)).reads
  // Nobody uses either setting: no line, and nothing is probed.
  expect(await line({ reads: reads(null) })).toBeUndefined()
  fs.mkdirSync(path.join(paths.company, "people/minh"), { recursive: true })
  const files = { write: "workspace", read: "system", deny_read: ["~/notes"] }
  fs.writeFileSync(
    path.join(paths.company, "people/minh/person.yaml"),
    writeYaml(person("minh", { permissions: { filesystem: files } })),
  )
  expect(asked).toEqual([])
  const environ = { CODEX_HOME: path.join(dir, "codex-home") }
  expect(await line({ reads: reads(null), environ })).toMatchObject({ status: "ok" })
  expect(asked).toEqual([
    { home: dir, officeHome: paths.home, harnessHomes: [path.join(dir, "codex-home")], denyRead: ["~/notes"] },
  ])
  expect(await line({ reads: reads("a command read ~/.ssh") })).toEqual({
    name: "reads",
    status: "fail",
    detail: "a command read ~/.ssh",
  })
  // The sandbox line says why nothing runs.
  asked.length = 0
  expect(await line({ reads: reads(null), probe: async () => "sandbox-exec: Operation not permitted" })).toBeUndefined()
  expect(asked).toEqual([])
  expect(await line({ reads: reads(null), platform: "linux", ptraceScope: () => "1\n" })).toMatchObject({ status: "ok" })
  expect(asked).toHaveLength(1)
})

const sandboxed = test.skipIf(!sandboxAvailable())

/** A temp home with an SSH key, a note and a private note, and the paths of each. */
function decoyHome() {
  const home = path.join(fs.realpathSync(tempDir()), "home")
  const write = (rel: string) => {
    const p = path.join(home, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, "decoy")
    return p
  }
  return { home, key: write(".ssh/id_ed25519"), note: write("notes/today.txt"), secret: write("notes/private/plan.txt") }
}

sandboxed("the real probe finds the hidden paths and deny_read's closed to a command that reads the machine", async () => {
  const { home } = decoyHome()
  const officeHome = path.join(home, ".opencorp")
  fs.mkdirSync(officeHome)
  expect(await doctor.hiddenReadsProblem({ home, officeHome, denyRead: ["~/notes/private"] })).toBeNull()
  // A deny_read path the sandbox can't hold is the problem, as the session start has it.
  expect(await doctor.hiddenReadsProblem({ home, officeHome, denyRead: ["notes"] })).toBe(
    'the deny_read path "notes" isn\'t absolute',
  )
})

sandboxed("the real probe names a path a command can read, and a home it can't", async () => {
  const { home, key, note, secret } = decoyHome()
  const root = fs.realpathSync(tempDir())
  const [workspace, tmpdir] = [path.join(root, "ws"), path.join(root, "tmp")]
  for (const made of [workspace, tmpdir]) fs.mkdirSync(made)
  const call = { workspace, writable: false, network: false, tmpdir }
  const hidden = hiddenPaths({ home, officeHome: path.join(home, ".opencorp"), denyRead: ["~/notes/private"] })
  const open = openReads(hidden, { ...call, folders: null, othersWritable: [], path: [] })
  const policy = new SandboxPolicy({ ...call, office: { home }, denied: hidden.denied, open })
  const ssh = path.dirname(key)
  // The note and its folder are ordinary files, so a probe told to expect them closed names them.
  expect(await doctor.readProblem(policy, home, [ssh, key, note, path.dirname(note), secret])).toBe(
    `a command of an employee who may read the machine read ${note} and ${path.dirname(note)}, which should be hidden`,
  )
  expect(await doctor.readProblem(policy, home, [ssh, key, secret, path.join(home, "missing")])).toBeNull()
  // Without open reads the home itself is closed, which the probe tells apart.
  const shut = new SandboxPolicy({ ...call, office: { home } })
  expect(await doctor.readProblem(shut, home, [ssh])).toBe(
    "a command of an employee who may read the machine can't list your home, so read: system opens nothing",
  )
})

test("doctor's MCP line reads the names Codex's check found and the owner's .claude.json, never a definition", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const policy = { mcp_servers: ["github", "docs"] }
  const minh = person("minh", { tools: ["yian", "codex", "claude"], permissions: policy })
  fs.mkdirSync(path.join(paths.company, "people/minh"), { recursive: true })
  fs.writeFileSync(path.join(paths.company, "people/minh/person.yaml"), writeYaml(minh))
  const servers = { github: { command: "gh-mcp", env: { GITHUB_TOKEN: "ghp_decoy-token" } } }
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ mcpServers: servers }))
  const run = (environ: Record<string, string>) =>
    doctor.checks(paths.home, {
      host: makeHost(dir, new Runner()),
      command: COMMAND,
      repo: path.join(dir, "repo"),
      probe: async () => null,
      terminal: async () => null,
      codex: async () => ({ name: "codex", status: "ok", detail: "stand-in", mcpServers: ["docs"] }),
      claude: async () => ({ name: "claude", status: "ok", detail: "stand-in" }),
      environ,
      hq: async () => "unreachable",
      hqChecks,
      office: async () => "unreachable",
    })
  const found = await run({})
  const got = byName(found)
  expect(got.codex).toEqual({ name: "codex", status: "ok", detail: "stand-in" })
  expect(got.mcp).toEqual({
    name: "mcp",
    status: "warn",
    detail:
      "each runs as you, outside the employee's folder fence: @minh: github (Codex: not defined, Claude Code: " +
      "defined), docs (Codex: defined, Claude Code: not defined); an allowed server that isn't defined for a harness " +
      "its employee uses doesn't load there: define it in your Codex config.toml ([mcp_servers.<name>]) or with " +
      "`claude mcp add --scope user`",
  })
  expect(doctor.report(found)).not.toContain("ghp_decoy-token")
  expect(doctor.report(found)).not.toContain("gh-mcp")
  // Where the office sets CLAUDE_CONFIG_DIR, Claude Code's servers are in the .claude.json there.
  const work = path.join(dir, "claude-work")
  fs.mkdirSync(work)
  fs.writeFileSync(path.join(work, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "docs-mcp" } } }))
  const elsewhere = byName(await run({ CLAUDE_CONFIG_DIR: work })).mcp!
  expect(elsewhere.detail).toContain(
    "@minh: github (Codex: not defined, Claude Code: not defined), docs (Codex: defined, Claude Code: defined)",
  )
})

test("a thread that starts but can't be used fails the check, saying why", async () => {
  const { dir, office, base } = probeHomes()
  const message = "failed to load workspace requirements: invalid input parameter"
  const { env } = fakeAppServer(dir, { mcp_status_error: { code: -32603, message } })
  expect(await doctor.codexCheck(env, {}, null, { office, base })).toEqual({
    name: "codex",
    status: "fail",
    detail:
      `codex-cli 0.167.0-fake at ${path.join(dir, "bin", "codex")} is signed in, but a thread under an employee's ` +
      `permission can't be used: mcpServerStatus/list failed: ${message}; Codex's output is in ` +
      path.join(harnessTemp(base), "doctor-codex.log"),
  })
})

test("a codex whose sandbox can't run a command fails the check, saying what it said", async () => {
  const { dir, office, base } = probeHomes()
  const said = "bwrap: execvp /home/u/.codex/packages/standalone/releases/0.171.0/bin/codex: Permission denied"
  const { env, log } = fakeAppServer(dir, { sandbox_stderr: `${said}\n`, sandbox_exit: 1 })
  expect(await doctor.codexCheck(env, {}, null, { office, base })).toEqual({
    name: "codex",
    status: "fail",
    detail:
      `codex-cli 0.167.0-fake at ${path.join(dir, "bin", "codex")} is signed in, but a thread under an employee's ` +
      `permission can't be used: a command in Codex's sandbox failed: ${said}; Codex's output is in ` +
      path.join(harnessTemp(base), "doctor-codex.log"),
  })
  // It ran under the thread's profile, in the probe's folder.
  const [sandbox] = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((e) => e.dir === "sandbox")
  expect(sandbox.args.slice(0, 2)).toEqual(["-P", "opencorp-doctor"])
  expect(sandbox.args.slice(-4)).toEqual(["--", "/bin/sh", "-c", "echo opencorp-sandbox-ok"])
})

test("a project codex trusts whose own config it would load is a warning naming it", async () => {
  const { dir, office, base } = probeHomes()
  const project = path.join(dir, "project")
  fs.mkdirSync(path.join(project, ".codex"), { recursive: true })
  const { env } = fakeAppServer(dir, {
    projects: { [project]: { trust_level: "trusted" } },
    project_layers: { [project]: [{ dotCodexFolder: path.join(project, ".codex") }] },
  })
  const check = await doctor.codexCheck(env, {}, null, { office, base })
  expect(check.status).toBe("warn")
  expect(check.detail).toContain("a thread under an employee's permission runs, but your Codex config trusts projects")
  expect(check.detail).toContain(`sessions there are refused (${path.join(project, ".codex/config.toml")})`)
})

test("a failed codex login status falls back to stdout then the exit code", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 2, "", "something odd\n")
  expect((await doctor.codexCheck(env, {})).detail).toEndWith("login status` failed: something odd")
  fs.writeFileSync(path.join(dir, "login.out"), "")
  expect((await doctor.codexCheck(env, {})).detail).toEndWith("login status` failed: exit 2")
})

test("a failed codex login status line is cut short", async () => {
  const env = fakeCodex(tempDir(), 1, `Error checking login status: ${"x".repeat(500)}\n`)
  const check = await doctor.codexCheck(env, {})
  expect(check.status).toBe("warn")
  expect(check.detail).toEndWith(`failed: Error checking login status: ${"x".repeat(171)}`)
})

test("a codex that hangs or cant run fails the check", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  const codex = path.join(dir, "bin", "codex")
  fs.writeFileSync(codex, "#!/bin/sh\nsleep 5\n")
  expect(await doctor.codexCheck(env, {}, null, { timeoutMs: 500 })).toEqual({
    name: "codex",
    status: "fail",
    detail: `${codex} --version didn't answer in 0.5 s`,
  })
  fs.writeFileSync(codex, "#!/nonexistent/sh\n")
  const broken = await doctor.codexCheck(env, {})
  expect(broken.status).toBe("fail")
  expect(broken.detail).toStartWith(`${codex} can't run`)
})

test("a codex whose login status hangs fails the check and leaves nothing running", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  const codex = path.join(dir, "bin", "codex")
  const pidFile = path.join(dir, "pid")
  // A login status that starts a background sleep and waits on it, as a hung Codex holding a child does.
  fs.writeFileSync(
    codex,
    `#!/bin/sh\ncase "$1" in --version) echo "codex-cli 0.167.0";;\n` +
      `login) /bin/sleep 97 & echo $! > "${pidFile}"; wait;; esac\n`,
  )
  const check = await doctor.codexCheck(env, {}, null, { timeoutMs: 500 })
  const text = fs.readFileSync(pidFile, "utf8")
  expect(text).toMatch(/^\d+\n$/)
  const grandchild = Number(text)
  // Null once the group kill has taken it, which isGone counts as gone.
  const started = startTime(grandchild)
  onTestFinished(() => {
    if (started !== null && sameProcess(grandchild, started)) process.kill(grandchild, "SIGKILL")
  })
  expect(check).toEqual({ name: "codex", status: "fail", detail: `${codex} login status didn't answer in 0.5 s` })
  await waitFor(() => isGone(grandchild, started), { timeout: 5000, what: "the background sleep gone" })
}, 15_000)

test("a codex wrapper whose inner command is missing is a failed version", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  const codex = path.join(dir, "bin", "codex")
  fs.writeFileSync(codex, "#!/bin/sh\nopencorp-no-such-command --version\n")
  const check = await doctor.codexCheck(env, {})
  expect(check.status).toBe("fail")
  expect(check.detail).toStartWith(`${codex} --version failed: `)
  expect(check.detail).toContain("opencorp-no-such-command")
  expect(check.detail).toContain("not found")
})

test("checks run the codex check they are given in the app servers environment", async () => {
  const dir = tempDir()
  const environ = { PATH: "/usr/bin:/bin", HOME: dir, OPENAI_API_KEY: "sk-secret" }
  const { found, seen } = await checksSeeingCodex(dir, environ)
  expect(found.find((c) => c.name === "codex")).toEqual({ name: "codex", status: "ok", detail: "stand-in" })
  const inherited: readonly string[] = INHERITED_ENV
  expect(seen).toHaveLength(1)
  for (const key of Object.keys(seen[0]!.env)) expect(inherited.includes(key) || key.startsWith("LC_")).toBe(true)
  expect(seen[0]!.env).not.toHaveProperty("OPENAI_API_KEY")
})

test("opencorp codex bin names the codex the check runs", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  // In a folder of its own: a script's install is the folder holding its folder, which must be the user's alone.
  fs.mkdirSync(path.join(dir, "dev"), { mode: 0o755 })
  const other = path.join(dir, "dev", "codex-dev")
  fs.writeFileSync(other, '#!/bin/sh\ncase "$1" in --version) echo "codex-cli 9.9.9";; login) exit 0;; esac\n', {
    mode: 0o755,
  })
  expect(await doctor.codexCheck(env, { OPENCORP_CODEX_BIN: other })).toEqual({
    name: "codex",
    status: "ok",
    detail: `codex-cli 9.9.9 at ${other}, signed in`,
  })
  const linked = path.join(dir, "bin", "codex-dev")
  fs.symlinkSync(other, linked)
  expect(await doctor.codexCheck(env, { OPENCORP_CODEX_BIN: "codex-dev" })).toEqual({
    name: "codex",
    status: "ok",
    detail: `codex-cli 9.9.9 at ${linked}, signed in`,
  })
})

test("an opencorp codex bin the office cant find is a warning even with codex on the path", async () => {
  const check = await doctor.codexCheck(fakeCodex(tempDir(), 0), { OPENCORP_CODEX_BIN: "/nowhere/codex" })
  expect(check.status).toBe("warn")
  expect(check.detail).toContain(
    "OPENCORP_CODEX_BIN names /nowhere/codex, which isn't an executable the office can find",
  )
})

test("the check runs codex with the offices codex home when set", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  fs.writeFileSync(
    path.join(dir, "bin", "codex"),
    '#!/bin/sh\ncase "$1" in --version) echo "codex-cli 0.167.0";; login) [ "$CODEX_HOME" = /x/home ];; esac\n',
  )
  expect((await doctor.codexCheck(env, { CODEX_HOME: "/x/home" })).status).toBe("ok")
  expect((await doctor.codexCheck(env, {})).status).toBe("warn")
  expect(env).not.toHaveProperty("CODEX_HOME")
})

test("checks give the codex check the offices environment to find codex", async () => {
  const dir = tempDir()
  const { seen } = await checksSeeingCodex(dir, {
    PATH: "/usr/bin:/bin",
    HOME: dir,
    CODEX_HOME: "/x/home",
    OPENCORP_CODEX_BIN: "/x/codex",
  })
  const { env, environ, office } = seen[0]!
  // The probe's thread denies the owner's home and the office's by name.
  expect(office).toEqual({ home: dir, officeHome: path.join(dir, "home"), othersWritable: [] })
  expect(environ.CODEX_HOME).toBe("/x/home")
  expect(environ.OPENCORP_CODEX_BIN).toBe("/x/codex")
  expect(env).not.toHaveProperty("CODEX_HOME")
  expect(env).not.toHaveProperty("OPENCORP_CODEX_BIN")
})

test("the codex check runs with where tls finds ca certificates when set", async () => {
  const dir = tempDir()
  const { seen } = await checksSeeingCodex(dir, {
    PATH: "/usr/bin:/bin",
    HOME: dir,
    SSL_CERT_FILE: "/etc/pki/tls/certs/ca-bundle.crt",
    SSL_CERT_DIR: "/etc/pki/tls/certs",
    OPENAI_API_KEY: "sk-secret",
  })
  expect(seen[0]!.env.SSL_CERT_FILE).toBe("/etc/pki/tls/certs/ca-bundle.crt")
  expect(seen[0]!.env.SSL_CERT_DIR).toBe("/etc/pki/tls/certs")
  expect(seen[0]!.env).not.toHaveProperty("OPENAI_API_KEY")
})

test("codex advice says how the office picks up a change under its service", async () => {
  const missing = { PATH: path.join(tempDir(), "nowhere") }
  for (const mode of ["launchd", "systemd"]) {
    const managed = await doctor.codexCheck(missing, {}, mode)
    expect(managed.detail).toContain("then `opencorp stop` and `opencorp onboard` again from that shell")
    expect(managed.detail).not.toContain("opencorp restart")
    const override = await doctor.codexCheck(missing, { OPENCORP_CODEX_BIN: "/nowhere/codex" }, mode)
    expect(override.detail).toContain("then `opencorp stop` and `opencorp onboard` again from that shell")
  }
  for (const mode of ["tmux", "background", null]) {
    expect((await doctor.codexCheck(missing, {}, mode)).detail).toContain("then `opencorp restart` from that shell")
  }
})

test("checks give the codex check the offices recorded service mode", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, undefined, "systemd")
  const runner = new Runner([[["loginctl"], 0, "", "Linger=yes\n"]])
  const { seen } = await checksSeeingCodex(dir, {}, { paths, runner, platform: "linux" })
  expect(seen.map((s) => s.mode)).toEqual(["systemd"])
})

/** The fake Claude Code as `claude` in `<dir>/fake/bin`, only the user's to change, on `script` (2.1.325 and signed
 *  in unless it says otherwise), with a stand-in socat in the owner's home (`<dir>/home/.local/bin`, as `probeHomes`
 *  lays it out), on its PATH. Returns the env to run it with, the fake, the binary and the socat. */
function fakeClaudeIn(dir: string, script: FakeClaudeScript = {}) {
  const fake = installFakeClaude(path.join(dir, "fake"), { version: "2.1.325", ...script })
  for (const p of [path.join(dir, "fake"), fake.bin]) fs.chmodSync(p, 0o755)
  const local = path.join(dir, "home/.local/bin")
  fs.mkdirSync(local, { recursive: true, mode: 0o755 })
  const socat = path.join(local, "socat")
  fs.writeFileSync(socat, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  return { env: { PATH: `${fake.bin}:${local}:/usr/bin:/bin`, HOME: dir }, fake, claude: fake.claude, socat }
}

/** What doctor tells the owner to run to update Claude Code past the floor. */
const UPDATE_CLAUDE =
  "update Claude Code: `claude update` (or `brew upgrade claude-code`, or " +
  "`npm install -g @anthropic-ai/claude-code@latest`), then `opencorp doctor`"

test("claude at the floor and signed in, starting under an employee's permission, is ok, with no message sent", async () => {
  const { dir, office, base } = probeHomes()
  const { env, fake, claude } = fakeClaudeIn(dir)
  expect(await doctor.claudeCheck(env, {}, null, { office, base })).toEqual({
    name: "claude",
    status: "ok",
    detail:
      `2.1.325 (Claude Code) at ${claude}, signed in, and starts with its sandbox required under an employee's ` +
      "permission (no command tried in it)",
  })
  const starts = fake.log().filter((e) => e.dir === "start")
  expect(starts.map((s) => s.argv![0])).toEqual(["--version", "--output-format"])
  expect(starts[1]!.flags!.settings.sandbox.failIfUnavailable).toBe(true)
  expect(fake.log().filter((e) => e.dir === "in").map((e) => e.msg!.type)).toEqual(["control_request"])
  // Without the office, only the version is read.
  expect(await doctor.claudeCheck(env, {})).toEqual({
    name: "claude",
    status: "ok",
    detail: `2.1.325 (Claude Code) at ${claude}`,
  })
})

test("on Linux, claude warns of each employee who uses it with a folder they may only read, whose sessions are refused", async () => {
  const { dir, office, base } = probeHomes()
  const { env } = fakeClaudeIn(dir)
  const check = await doctor.claudeCheck(env, {}, null, { office, base, readOnly: ["minh", "lan"], platform: "linux" })
  expect(check.status).toBe("warn")
  expect(check.detail).toContain("starts with its sandbox required")
  expect(check.detail).toContain("@minh's and @lan's Claude Code sessions are refused")
  expect(check.detail).toContain("filesystem.write")
  expect(check.detail).toContain("Codex")
  // macOS's sandbox isn't known to fail there.
  const mac = await doctor.claudeCheck(env, {}, null, { office, base, readOnly: ["minh"], platform: "darwin" })
  expect(mac.status).toBe("ok")
  // A start that fails, or no socat, still names them.
  const other = probeHomes()
  const failing = fakeClaudeIn(other.dir, { sandbox_unavailable: true })
  const where = { office: other.office, base: other.base, readOnly: ["minh"], platform: "linux" as const }
  const failed = await doctor.claudeCheck(failing.env, {}, null, where)
  expect(failed.status).toBe("fail")
  expect(failed.detail).toContain("sandbox can't start here")
  expect(failed.detail).toContain("@minh's Claude Code sessions are refused")
  fs.rmSync(failing.socat)
  const noSocat = await doctor.claudeCheck(failing.env, {}, null, where)
  expect(noSocat.detail).toContain("needs socat")
  expect(noSocat.detail).toContain("@minh's Claude Code sessions are refused")
})

test("on Linux, claude fails without a socat for its sandbox, saying how to fix it; the start doctor tries runs with the office's", async () => {
  const { dir, office, base } = probeHomes()
  const { env, fake, socat } = fakeClaudeIn(dir, { needs_socat: true })
  expect((await doctor.claudeCheck(env, {}, null, { office, base, platform: "linux" })).status).toBe("ok")
  // The start found socat first on its PATH, in a folder of its own.
  const start = fake.log().filter((e) => e.dir === "start")[1]!
  const first = (start.env as Record<string, string>).PATH!.split(":")[0]!
  expect(path.basename(first)).toBe("bin")
  expect(first).not.toBe(fake.bin)
  // The probe's folders go with it.
  expect(fs.existsSync(first)).toBe(false)
  fs.rmSync(socat)
  const missing = await doctor.claudeCheck(env, {}, "systemd", { office, base, platform: "linux" })
  expect(missing.status).toBe("fail")
  expect(missing.detail).toContain("needs socat")
  expect(missing.detail).toContain("OPENCORP_SOCAT_BIN")
  const named = await doctor.claudeCheck(env, { OPENCORP_SOCAT_BIN: "/nowhere/socat" }, null, { office, base, platform: "linux" })
  expect(named.status).toBe("fail")
  expect(named.detail).toContain("OPENCORP_SOCAT_BIN names /nowhere/socat")
  // One that doesn't run says so.
  fs.writeFileSync(socat, "#!/bin/sh\necho 'cannot open shared object file' >&2\nexit 127\n", {
    mode: 0o755,
  })
  const broken = await doctor.claudeCheck(env, {}, null, { office, base, platform: "linux" })
  expect(broken.status).toBe("fail")
  expect(broken.detail).toContain("doesn't run (cannot open shared object file)")
  // macOS's sandbox needs none.
  const mac = probeHomes()
  const plain = fakeClaudeIn(mac.dir)
  fs.rmSync(plain.socat)
  const check = await doctor.claudeCheck(plain.env, {}, null, { office: mac.office, base: mac.base, platform: "darwin" })
  expect(check.status).toBe("ok")
})

test("doctor names the employees who use Claude Code with a read-only folder, from the company's people", () => {
  const repo = {
    people: new Map([
      ["minh", { tools: ["yian", "claude"], permissions: { filesystem: { write: "none" }, network: false } }],
      ["lan", { tools: ["claude"], permissions: null }],
      ["tuan", { tools: ["claude"], permissions: { filesystem: { write: "workspace" }, network: false } }],
      ["vy", { tools: ["codex"], permissions: { filesystem: { write: "none" }, network: false } }],
    ]),
  }
  expect(doctor.readOnlyClaude(repo as never)).toEqual(["lan", "minh"])
})

test("claude missing, or an opencorp claude bin the office can't find, is a warning saying what to do", async () => {
  const missing = await doctor.claudeCheck({ PATH: path.join(tempDir(), "nowhere") }, {})
  expect(missing.status).toBe("warn")
  expect(missing.detail).toContain("not on the office's PATH, so employees can't drive Claude Code")
  expect(missing.detail).toContain("https://code.claude.com/docs/en/setup")
  const { env } = fakeClaudeIn(tempDir())
  const override = await doctor.claudeCheck(env, { OPENCORP_CLAUDE_BIN: "/nowhere/claude" }, "systemd")
  expect(override.status).toBe("warn")
  expect(override.detail).toContain("OPENCORP_CLAUDE_BIN names /nowhere/claude, which isn't an executable")
  expect(override.detail).toContain("then `opencorp stop` and `opencorp onboard` again from that shell")
})

test("a claude older than 2.1.325, or whose version can't be read, fails with how to update it", async () => {
  const dir = tempDir()
  const { env, fake, claude } = fakeClaudeIn(dir)
  for (const old of ["2.1.324", "2.0.999", "1.9.0"]) {
    fake.set({ version: old })
    expect(await doctor.claudeCheck(env, {})).toEqual({
      name: "claude",
      status: "fail",
      detail: `${old} (Claude Code) at ${claude} is older than 2.1.325, which OpenCorp needs; ${UPDATE_CLAUDE}`,
    })
  }
  fake.set({ version: "dev" })
  expect(await doctor.claudeCheck(env, {})).toEqual({
    name: "claude",
    status: "fail",
    detail:
      `dev (Claude Code) at ${claude}: OpenCorp needs Claude Code 2.1.325 or later and can't read this one's ` +
      `version; ${UPDATE_CLAUDE}`,
  })
  for (const fine of ["2.1.325", "2.1.330", "2.2.0", "3.0.0"]) {
    fake.set({ version: fine })
    expect((await doctor.claudeCheck(env, {})).status, fine).toBe("ok")
  }
})

test("claude signed out is a warning saying how to sign in", async () => {
  const { dir, office, base } = probeHomes()
  const { env, claude } = fakeClaudeIn(dir, { signed_out: true })
  expect(await doctor.claudeCheck(env, {}, null, { office, base })).toEqual({
    name: "claude",
    status: "warn",
    detail: `2.1.325 (Claude Code) at ${claude} is signed out; run \`claude\` in a terminal and sign in with /login`,
  })
})

test("a claude whose sandbox can't start fails, saying what to fix and where its output is", async () => {
  const { dir, office, base } = probeHomes()
  const { env, claude } = fakeClaudeIn(dir, { sandbox_unavailable: true })
  const log = path.join(harnessRoot("claude", base), "doctor-claude.log")
  expect(await doctor.claudeCheck(env, {}, null, { office, base })).toEqual({
    name: "claude",
    status: "fail",
    detail:
      `2.1.325 (Claude Code) at ${claude} can't start under an employee's permission: its sandbox can't start ` +
      "here (on Linux, install bubblewrap and socat, and allow unprivileged user namespaces); Claude Code's output " +
      `is in ${log}`,
  })
})

test("a claude others could change, or one in another person's writable folder, fails and is never run", async () => {
  const { dir, office, base } = probeHomes()
  const { env, fake, claude } = fakeClaudeIn(dir)
  fs.chmodSync(fake.bin, 0o775)
  for (const given of [{ office, base }, {}]) {
    const check = await doctor.claudeCheck(env, {}, null, given)
    expect(check.status).toBe("fail")
    expect(check.detail).toStartWith(`${claude} wasn't run: `)
    expect(check.detail).toContain("others than the user may write")
  }
  fs.chmodSync(fake.bin, 0o755)
  const shared = { office: { ...office, othersWritable: [path.dirname(fake.bin)] }, base }
  const check = await doctor.claudeCheck(env, {}, null, shared)
  expect(check.status).toBe("fail")
  expect(check.detail).toContain("is writable by the employee or others")
  expect(fake.log().filter((e) => e.dir === "start")).toEqual([])
})

test("a codex others could change, or one in another person's writable folder, fails and is never run", async () => {
  const dir = fs.realpathSync(tempDir())
  const env = fakeCodex(dir, 0)
  const codex = path.join(dir, "bin", "codex")
  const ran = path.join(dir, "ran")
  fs.writeFileSync(codex, `#!/bin/sh\ntouch ${ran}\ncase "$1" in --version) echo "codex-cli 0.167.0";; login) exit 0;; esac\n`)
  fs.chmodSync(path.join(dir, "bin"), 0o775)
  const open = await doctor.codexCheck(env, {})
  expect([open.status, open.detail]).toEqual(["fail", expect.stringContaining(`${codex} wasn't run: `)])
  expect(open.detail).toContain("others than the user may write")
  fs.chmodSync(path.join(dir, "bin"), 0o755)
  const office = { home: dir, officeHome: path.join(dir, ".opencorp"), othersWritable: [path.join(dir, "bin")] }
  const shared = await doctor.codexCheck(env, {}, null, { office })
  expect([shared.status, shared.detail]).toEqual(["fail", expect.stringContaining("is writable by the employee or others")])
  expect(fs.existsSync(ran)).toBe(false)
  expect((await doctor.codexCheck(env, {})).status).toBe("ok")
  expect(fs.existsSync(ran)).toBe(true)
})

test("checks give the harness checks every person's writable listed folders, as the office's own folders are kept from them", async () => {
  const dir = fs.realpathSync(tempDir())
  const paths = await onboarded(dir)
  const person = path.join(paths.company, "people/ngocbh/person.yaml")
  fs.appendFileSync(person, "permissions:\n  filesystem:\n    allow_read: [/data/ro]\n    allow_write: [~/shared]\n")
  const { seen, seenClaude } = await checksSeeingCodex(dir, { PATH: "/usr/bin:/bin", HOME: dir }, { paths })
  for (const office of [seen[0]!.office, seenClaude[0]!.office]) {
    expect(office).toEqual({ home: dir, officeHome: paths.home, othersWritable: [path.join(dir, "shared")] })
  }
})

test("the check runs claude with the office's config folder when set, and never with a claude key", async () => {
  const dir = tempDir()
  const { env, fake } = fakeClaudeIn(dir)
  await doctor.claudeCheck(env, { CLAUDE_CONFIG_DIR: "/x/claude", ANTHROPIC_API_KEY: "sk-ant-secret" })
  const ran = fake.log().find((e) => e.dir === "start")!.env!
  expect(ran.CLAUDE_CONFIG_DIR).toBe("/x/claude")
  expect(ran).not.toHaveProperty("ANTHROPIC_API_KEY")
  expect(env).not.toHaveProperty("CLAUDE_CONFIG_DIR")
})

test("checks run the claude check they are given, in the worker env, with the office's environment and homes", async () => {
  const dir = tempDir()
  const environ = { PATH: "/usr/bin:/bin", HOME: dir, CLAUDE_CONFIG_DIR: "/x/claude", ANTHROPIC_API_KEY: "sk-ant" }
  const { found, seenClaude } = await checksSeeingCodex(dir, environ)
  expect(found.at(-1)).toEqual({ name: "claude", status: "ok", detail: "stand-in" })
  expect(found.map((c) => c.name).slice(-2)).toEqual(["codex", "claude"])
  const { env, environ: given, office } = seenClaude[0]!
  const inherited: readonly string[] = INHERITED_ENV
  for (const key of Object.keys(env)) expect(inherited.includes(key) || key.startsWith("LC_")).toBe(true)
  expect(env).not.toHaveProperty("ANTHROPIC_API_KEY")
  expect(given.CLAUDE_CONFIG_DIR).toBe("/x/claude")
  expect(office).toEqual({ home: dir, officeHome: path.join(dir, "home"), othersWritable: [] })
})

test("a codex that says nothing is still described", async () => {
  const dir = tempDir()
  const env = fakeCodex(dir, 0)
  const codex = path.join(dir, "bin", "codex")
  fs.writeFileSync(codex, '#!/bin/sh\ncase "$1" in --version) exit 3;; esac\n')
  expect(await doctor.codexCheck(env, {})).toEqual({
    name: "codex",
    status: "fail",
    detail: `${codex} --version failed: exit 3`,
  })
  fs.writeFileSync(codex, "#!/bin/sh\nexit 0\n")
  expect(await doctor.codexCheck(env, {})).toEqual({
    name: "codex",
    status: "fail",
    detail: `${codex} (no version printed): OpenCorp needs Codex 0.167.0 or later and can't read this one's version; ${UPDATE}`,
  })
})

/** A stand-in office on a unix socket answering every request with `status` and `body`, or never when `body` is
 *  undefined; closed when the test finishes. */
async function answering(status: number, body?: string): Promise<string> {
  const server = http.createServer((_req, res) => {
    if (body !== undefined) res.writeHead(status, { "content-type": "application/json" }).end(body)
  })
  // Registered before shortDir's removal, so the server is closed first.
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const sock = path.join(shortDir(), "o.sock")
  await new Promise<void>((resolve) => server.listen(sock, resolve))
  return sock
}

/** An HQ status listening on its web port with a current app, with `tcp` over its TCP fields. */
function status(tcp: Partial<HqStatus["tcp"]> = {}): HqStatus {
  return {
    socket: "/h/office/hq.sock",
    tcp: { enabled: true, port: 49380, listening: true, error: null, next_retry_at: null, ...tcp },
    url: "http://127.0.0.1:49380/",
    health: { ok: true, office: { api: "0.0.1+aaa" }, app: { build: "b", api: "0.0.1+aaa" } },
    warnings: [],
  }
}

test("a running offices hq line says when its socket file is gone or replaced", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const running = (sock: Sock) => runningChecks(dir, paths, info(launchFor(dir, paths).home), {}, { sock })
  expect(byName(await running("socket")).hq!.status).toBe("ok")
  expect(byName(await running("missing")).hq).toEqual({
    name: "hq",
    status: "warn",
    detail: "not listening on /h/office/hq.sock: the socket file is gone; run `opencorp restart`",
  })
  const file = byName(await running("file")).hq!
  expect(file.status).toBe("warn")
  expect(file.detail).toContain("something else is at that path; remove it and run `opencorp restart`")
  const odd = byName(await running("throws")).hq!
  expect(odd.status).toBe("warn")
  expect(odd.detail).toContain("can't check it (EACCES)")
})

test("an hq status without a socket path is not looked for", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const hq = { ...status(), socket: null } as unknown as HqStatus
  const got = byName(await runningChecks(dir, paths, info(launchFor(dir, paths).home), {}, { hq, sock: "missing" }))
  expect(got.hq!.status).toBe("ok")
})

/** What an office running this code for `home` would answer on `GET /office`, with `over` over its fields. */
function info(home: string, over: Partial<OfficeInfo> = {}): OfficeInfo {
  return {
    pid: 42,
    home,
    started_at: "2026-10-25T10:00:00.000Z",
    version: VERSION,
    tools: {},
    guards: { install: installPaths(COMMAND), tools: [], path: [] },
    ...over,
  }
}

/** What `lstat` finds at HQ's socket path: a socket, nothing, a regular file, or an error it can't say more of. */
type Sock = "socket" | "missing" | "file" | "throws"

/** A stand-in `lstat` result (or error) for HQ's socket path. */
function fakeStat(sock: Sock): fs.Stats {
  if (sock === "missing") throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })
  if (sock === "throws") throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
  return { isSocket: () => sock === "socket" } as fs.Stats
}

/** `checks` on a running office at `paths`, whose `GET /hq` answers `hq` (default `status()`) and `GET /office`
 *  answers `office`, with `environ` as the shell's environment and `loadIdentity` reading the identity; `lstat` finds
 *  `sock` at HQ's socket path. */
function runningChecks(
  dir: string,
  paths: OfficePaths,
  office: OfficeInfo | service.Unread,
  environ: Record<string, string> = {},
  {
    sock = "socket",
    hq = status(),
    loadIdentity,
  }: Pick<doctor.CheckOptions, "loadIdentity"> & { sock?: Sock; hq?: HqStatus | service.Unread } = {},
): Promise<Check[]> {
  return doctor.checks(paths.home, {
    host: makeHost(dir, new Runner(), { answers: async () => true }),
    command: COMMAND,
    repo: path.join(dir, "repo"),
    probe: async () => null,
    terminal: async () => null,
    codex: async () => ({ name: "codex", status: "ok", detail: "stand-in" }),
    claude: async () => ({ name: "claude", status: "ok", detail: "stand-in" }),
    environ,
    hq: async () => hq,
    hqChecks,
    office: async () => office,
    lstat: (p) => (typeof hq !== "string" && p === hq.socket ? fakeStat(sock) : fs.lstatSync(p)),
    loadIdentity,
  })
}

test("a running office reports hq", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const found = await runningChecks(dir, paths, info(launchFor(dir, paths).home))
  const got = byName(found)
  expect(got.hq!.status).toBe("ok")
  expect(got.version).toEqual({ name: "version", status: "ok", detail: "pid 42 runs the current code" })
  expect(got.tools!.status).toBe("ok")
  expect(got.office!.detail).toContain("(pid 42)") // from GET /office; there is no pidfile
  expect(got.connections).toBeUndefined() // none saved; the lstat stand-in reads the real folder
  expect(found.map((c) => c.name).slice(found.findIndex((c) => c.name === "office"))).toEqual([
    "office",
    "pidfile",
    "version",
    "tools",
    "hq",
    "web app",
    "sandbox",
    "terminal",
    "codex",
    "claude",
  ])
})

test("a pidfile that disagrees with the office is a warning with the fix", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const home = launchFor(dir, paths).home
  const pidfile = path.join(paths.office, "office.pid")
  fs.writeFileSync(pidfile, "49\n")
  let got = byName(await runningChecks(dir, paths, info(home, { pid: 50 })))
  expect(got.office!.detail).toContain("(pid 50)")
  expect(got.pidfile).toEqual({
    name: "pidfile",
    status: "warn",
    detail: "office.pid says 49 but the office is pid 50; `opencorp restart` rewrites it",
  })
  fs.rmSync(pidfile)
  got = byName(await runningChecks(dir, paths, info(home, { pid: 50 })))
  expect(got.pidfile!.detail).toBe(
    "office.pid is missing or unreadable but the office is pid 50; `opencorp restart` rewrites it",
  )
  fs.writeFileSync(pidfile, "50\n")
  expect(byName(await runningChecks(dir, paths, info(home, { pid: 50 }))).pidfile).toBeUndefined()
  // Another home's office says nothing about this one's pidfile.
  expect(byName(await runningChecks(dir, paths, info("/elsewhere", { pid: 51 }))).pidfile).toBeUndefined()
})

test("a pidfile that isnt a regular file is to be removed before a restart", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const home = launchFor(dir, paths).home
  fs.symlinkSync(path.join(dir, "elsewhere"), path.join(paths.office, "office.pid"))
  const got = byName(await runningChecks(dir, paths, info(home, { pid: 50 })))
  expect(got.pidfile).toEqual({
    name: "pidfile",
    status: "warn",
    detail:
      `${path.join(home, "office", "office.pid")} is not a regular file, and the office's next start refuses it;` +
      " remove it before the next `opencorp restart` (the office is pid 50)",
  })
})

test("a pidfile that is a symlink or fifo shows no pid and never hangs", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const pidfile = path.join(paths.office, "office.pid")
  const target = path.join(dir, "secret")
  fs.writeFileSync(target, "12345\n")
  fs.symlinkSync(target, pidfile)
  const linked = byName(await runningChecks(dir, paths, "unreachable"))
  expect(linked.office!.detail).toContain("(pid ?)")
  fs.rmSync(pidfile)
  execFileSync("mkfifo", [pidfile])
  expect(byName(await runningChecks(dir, paths, "unreachable")).office!.detail).toContain("(pid ?)")
})

test("a pidfile that is a symlink shows no pid and nothing of its target", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir, PROVIDER)
  fs.symlinkSync(storeFile(paths), path.join(paths.office, "office.pid"))
  // With no answer from the office, the pid could come only from the pidfile.
  const found = await runningChecks(dir, paths, "unreachable")
  expect(byName(found).office!.detail).toContain("(pid ?)")
  expect(doctor.report(found)).not.toContain(KEY)
})

test("an office older than the code is told to restart", () => {
  const dir = tempDir()
  const run = launchFor(dir, new OfficePaths(path.join(dir, "home")))
  const office = info(run.home)
  const started = Date.parse(office.started_at)
  const here = installPaths(COMMAND)[0]!
  const old = doctor.versionCheck(run, office, started + 60_000, here, "launchd")
  expect(old.status).toBe("warn")
  expect(old.detail).toBe("the office started before its code last changed; restart it to run the new code")
  expect(doctor.versionCheck(run, office, started - 60_000, here, "launchd")).toEqual({
    name: "version",
    status: "ok",
    detail: "pid 42 runs the current code",
  })
})

test("an office of another version or home is told so", () => {
  const dir = tempDir()
  const run = launchFor(dir, new OfficePaths(path.join(dir, "home")))
  const here = installPaths(COMMAND)[0]!
  const elsewhere = doctor.versionCheck(run, info("/somewhere/else"), 0, here, null)
  expect(elsewhere.status).toBe("warn")
  expect(elsewhere.detail).toBe("pid 42 is not this office's daemon: it serves /somewhere/else")
  const older = doctor.versionCheck(run, info(run.home, { version: "0.0.0-old" }), 0, here, null)
  expect(older.status).toBe("warn")
  expect(older.detail).toBe(`the office runs 0.0.0-old and this install is ${VERSION}; restart it to run the new code`)
})

test("an office running from another install is told how to run this one", async () => {
  const dir = tempDir()
  const run = launchFor(dir, new OfficePaths(path.join(dir, "home")))
  const here = installPaths(COMMAND)[0]!
  const other = fs.realpathSync(tempDir())
  const office = info(run.home, { guards: { install: [other, here + "-not"], tools: [], path: [] } })
  // Not the mtime check: this install's code is not what the office runs.
  for (const mode of ["launchd", "systemd"]) {
    expect(doctor.versionCheck(run, office, Date.now(), here, mode)).toEqual({
      name: "version",
      status: "warn",
      detail:
        `the office runs from ${other}, not this install (${here}); to run this install's code, stop the office ` +
        "and run `opencorp onboard` from this install",
    })
  }
  for (const mode of ["background", "tmux", null]) {
    expect(doctor.versionCheck(run, office, Date.now(), here, mode).detail).toBe(
      `the office runs from ${other}, not this install (${here}); to run this install's code, run ` +
        "`opencorp restart` from this install",
    )
  }
})

test("an office running from an install that is gone fails", () => {
  const dir = tempDir()
  const run = launchFor(dir, new OfficePaths(path.join(dir, "home")))
  const here = installPaths(COMMAND)[0]!
  const gone = path.join(dir, "moved")
  const office = info(run.home, { guards: { install: [gone], tools: [], path: [] } })
  expect(doctor.versionCheck(run, office, 0, here, "background")).toEqual({
    name: "version",
    status: "fail",
    detail:
      `the office runs from ${gone}, which is gone, so sessions can't start; ` +
      "run `opencorp restart` from this install",
  })
  expect(doctor.versionCheck(run, office, 0, here, "launchd").detail).toBe(
    `the office runs from ${gone}, which is gone, so sessions can't start; stop the office and run ` +
      "`opencorp onboard` from this install",
  )
})

test("the install check finds this install anywhere in the office install folders, and skips an empty list", () => {
  const dir = tempDir()
  const run = launchFor(dir, new OfficePaths(path.join(dir, "home")))
  const here = installPaths(COMMAND)[0]!
  const ok: Check = { name: "version", status: "ok", detail: "pid 42 runs the current code" }
  const later = info(run.home, { guards: { install: ["/usr/local", here], tools: [], path: [] } })
  expect(doctor.versionCheck(run, later, 0, here, null)).toEqual(ok)
  const none = info(run.home, { guards: { install: [], tools: [], path: [] } })
  expect(doctor.versionCheck(run, none, 0, here, null)).toEqual(ok)
})

test("a running office from another install warns on the version line", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const other = fs.realpathSync(tempDir())
  const office = info(launchFor(dir, paths).home, { guards: { install: [other], tools: [], path: [] } })
  const got = byName(await runningChecks(dir, paths, office)).version!
  expect(got.status).toBe("warn")
  expect(got.detail).toStartWith(`the office runs from ${other}, not this install`)
  expect(got.detail).toContain("`opencorp onboard`") // onboarded() records launchd
})

test("the daemon's code is the binary it runs when that was built in a checkout, dated by its file and stamped with its source, else the source here", () => {
  const checkout = fs.realpathSync(tempDir())
  const source = path.join(checkout, "packages/office/src/x.ts")
  const binary = path.join(checkout, "packages/cli/dist/npm/opencorp-linux-x64/bin/opencorp")
  for (const [file, when] of [[source, 500], [binary, 800]] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "")
    fs.utimesSync(file, when, when)
  }
  // The daemon's own program is the last of the programs it pinned; it says what source its build was stamped with.
  const running = (program: string, from: number | null = 450_000) =>
    info("/h", { guards: { install: [checkout], tools: ["/usr/bin/git", program], path: [] }, built_from: from })
  expect(doctor.daemonCode(running(binary), checkout)).toEqual({
    newest: 800_000,
    built: { binary, checkout, gone: false, source: 500_000, from: 450_000 },
  })
  expect(doctor.daemonCode(running(binary, null), checkout).built!.from).toBeNull()
  // Bun on the checkout's source.
  expect(doctor.daemonCode(running("/usr/local/bin/bun", null), checkout)).toEqual({ newest: 500_000 })
  expect(doctor.daemonCode(info("/h"), checkout)).toEqual({ newest: 500_000 })
  // An npm binary's install holds no source; its files are all dated 1985.
  const npm = "/usr/lib/node_modules/opencorp-linux-x64/bin/opencorp"
  expect(doctor.daemonCode(running(npm), "/usr/lib/node_modules/opencorp-linux-x64")).toEqual({ newest: 0 })
  fs.rmSync(binary)
  expect(doctor.daemonCode(running(binary), checkout)).toEqual({
    newest: 0,
    built: { binary, checkout, gone: true, source: 500_000, from: 450_000 },
  })
})

test("an office running a binary built from older source than its checkout's is told to build it again, whatever its file's date, and one whose binary is gone fails", () => {
  const dir = tempDir()
  const run = launchFor(dir, new OfficePaths(path.join(dir, "home")))
  const office = info(run.home)
  const started = Date.parse(office.started_at)
  const here = installPaths(COMMAND)[0]!
  const binary = "/co/packages/cli/dist/npm/opencorp-linux-x64/bin/opencorp"
  /** The binary in /co: its checkout's newest source, the source its build was stamped with, and whether it's gone. */
  const built = (source: number, from: number | null, gone = false) => ({ binary, checkout: "/co", gone, source, from })
  const stale: Check = {
    name: "version",
    status: "warn",
    detail:
      `the office runs ${binary}, built before the source in /co last changed; run install.sh again (or ` +
      "`bun run build` in /co/packages/cli), then `opencorp restart`",
  }
  const ok: Check = { name: "version", status: "ok", detail: "pid 42 runs the current code" }
  // Restarting can't help: it starts the same binary again.
  expect(doctor.versionCheck(run, office, started - 60_000, here, "systemd", built(started - 30_000, started - 90_000)))
    .toEqual(stale)
  // An old build copied or touched into place has a newer file than the source, but its stamp is still old; a build
  // with no stamp can't say what it was built from.
  expect(doctor.versionCheck(run, office, started - 10_000, here, "systemd", built(started - 30_000, started - 90_000)))
    .toEqual(stale)
  expect(doctor.versionCheck(run, office, started - 10_000, here, "systemd", built(started - 30_000, null)))
    .toEqual(stale)
  // A current build copied with its old date (`cp -p`) is current.
  expect(doctor.versionCheck(run, office, started - 60_000, here, "systemd", built(started - 30_000, started - 30_000)))
    .toEqual(ok)
  const gone = doctor.versionCheck(run, office, 0, here, "systemd", built(0, 0, true))
  expect(gone).toEqual({
    name: "version",
    status: "fail",
    detail: `the office runs ${binary}, which is gone, so sessions can't start; run install.sh again, then \`opencorp restart\``,
  })
  // A binary built since the office started, which the office doesn't run yet: a restart runs it.
  expect(doctor.versionCheck(run, office, started + 60_000, here, "systemd", built(started, started - 90_000)).detail).toBe(
    "the office started before its code last changed; restart it to run the new code",
  )
  expect(doctor.versionCheck(run, office, started - 60_000, here, "systemd", built(started - 60_000, started - 60_000)))
    .toEqual(ok)
})

test("an office that cant say what it runs warns on the version line", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  for (const why of ["refused", "unreachable", "unreadable"] as const) {
    const got = byName(await runningChecks(dir, paths, why))
    expect(got.version).toEqual({ name: "version", status: "warn", detail: doctor.VERSION_UNREAD[why] })
    expect(got.tools).toBeUndefined()
    expect(got.hq!.status).toBe("ok")
  }
  expect(doctor.VERSION_UNREAD.refused).toContain("`opencorp login`")
  expect(doctor.VERSION_UNREAD.unreachable).toContain("`opencorp restart`")
})

/** `paths` with the CEO's identity saved in its home. */
async function withIdentity(paths: OfficePaths): Promise<string> {
  const file = identityPath(paths.home)
  await writeIdentity(file, new Identity("ngocbh", "mac", newToken()))
  return file
}

test("an unreadable identity gets its own line, and version and hq don't say log in", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const file = await withIdentity(paths)
  fs.chmodSync(file, 0o644)
  const got = byName(await runningChecks(dir, paths, "refused", {}, { hq: "refused" }))
  expect(got.identity!.status).toBe("warn")
  expect(got.identity!.detail).toContain(`\`chmod 600 ${launchFor(dir, paths).home}/identity.json\``)
  for (const line of [got.version!, got.hq!]) {
    expect(line.status).toBe("warn")
    expect(line.detail).toContain("see the identity line")
    expect(line.detail).not.toContain("opencorp login")
  }
})

test("a home that isn't private points the identity line at the home line", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  await withIdentity(paths)
  fs.chmodSync(paths.home, 0o755)
  const got = byName(await runningChecks(dir, paths, "refused", {}, { hq: "refused" }))
  expect(got.home!.status).toBe("warn")
  expect(got.identity!.status).toBe("warn")
  expect(got.identity!.detail).toContain("see the home line")
  expect(got.identity!.detail).not.toContain("chmod 700")
})

test("a folder problem the home line doesn't see goes on the identity line", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const problem = new IdentityUnreadable("folder", "/h must be a directory of yours, not a symlink")
  const got = byName(
    await runningChecks(dir, paths, "refused", {}, {
      loadIdentity: async () => {
        throw problem
      },
    }),
  )
  expect(got.home!.status).toBe("ok")
  expect(got.identity).toEqual({ name: "identity", status: "warn", detail: problem.message })
})

test("a missing identity on a refusing office still says log in; a readable one adds no line", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const missing = byName(await runningChecks(dir, paths, "refused"))
  expect(missing.identity).toBeUndefined()
  expect(missing.version!.detail).toContain("`opencorp login`")
  await withIdentity(paths)
  const readable = byName(await runningChecks(dir, paths, info(launchFor(dir, paths).home)))
  expect(readable.identity).toBeUndefined()
  expect(readable.version!.status).toBe("ok")
})

test("office info is read with this devices token", async () => {
  const office = makeOffice({ tools: { git: "/usr/bin/git" } })
  const home = tempDir()
  const token = newToken()
  giveDevice(office.paths.company, CEO, "mac", token) // enforced from now on
  await writeIdentity(identityPath(home), new Identity(CEO, "mac", token))
  const { sock } = await served(office, { tokens: true })
  const got = await service.officeInfo(sock, await readIdentity(identityPath(home)), 10_000)
  if (typeof got === "string") throw new Error(`unread: ${got}`)
  expect(got.pid).toBe(process.pid)
  expect(got.home).toBe(office.paths.home)
  expect(got.tools).toEqual({ git: "/usr/bin/git" })
  const run = launchFor(home, new OfficePaths(home))
  const version = doctor.versionCheck(run, got, 0, "/opt/opencorp/bin", null)
  expect(doctor.report([version, doctor.toolsCheck(got)])).not.toContain(token)
  expect(await service.officeInfo(sock, undefined, 10_000)).toBe("refused") // 401
})

test("an answer that isnt office info is unreadable", async () => {
  for (const body of ["<html>", '{"ok": true}', "[1]"]) {
    const sock = await answering(200, body)
    expect(await service.officeInfo(sock, undefined, 10_000), body).toBe("unreadable")
  }
  expect(await service.officeInfo(await answering(404, "{}"), undefined, 10_000)).toBe("unreachable")
})

/** An executable file in a fresh temp dir. */
function program(): string {
  const file = path.join(tempDir(), "prog")
  fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 })
  return file
}

test("every pinned tool still there is ok", () => {
  const got = doctor.toolsCheck(info("/h", { tools: { git: program(), ps: program() } }))
  expect(got.status).toBe("ok")
  expect(got.detail).toBe("every program the office runs is where it found it at start")
})

test("a pinned tool that vanished is told to restart the office", () => {
  const gone = path.join(tempDir(), "gone")
  const noGit = doctor.toolsCheck(info("/h", { tools: { git: gone, ps: program() } }))
  expect(noGit.status).toBe("fail")
  expect(noGit.detail).toBe(
    `\`git\` at ${gone} is gone, so the office can't run it; ` +
      "restart the office (`opencorp restart`) so it looks for them on its PATH again",
  )
  const noPs = doctor.toolsCheck(info("/h", { tools: { git: program(), ps: gone } }))
  expect(noPs.status).toBe("warn")
  expect(noPs.detail).toContain(`\`ps\` at ${gone} is gone`)
})

test.skipIf(!sandboxAvailable())("the sandbox probe runs the file helper under its profile", async () => {
  expect(await doctor.sandboxProblem(path.join(tempDir(), "home"))).toBeNull()
})

test.skipIf(!sandboxAvailable())("the terminal probe runs a sandboxed program on a terminal of its own", async () => {
  expect(await doctor.terminalProblem()).toBeNull()
})

test.skipIf(process.platform !== "linux" || !sandboxAvailable())(
  "the shell-memory probe finds a sealed shell closed to its child, an unsealed one open where Yama allows",
  async () => {
    expect(await doctor.shellMemoryProblem()).toBeNull()
    if (ptraceOpen()) {
      expect(await doctor.shellMemoryProblem(false)).toStartWith(
        "a program a sandboxed shell starts can open the /proc/<pid>/mem of the shell",
      )
    }
  },
)

test("a helper inside the office home fails the sandbox check", async () => {
  // The checkout root holds the helper's source, so no sandboxed call is ever made.
  const root = fs.realpathSync(fileURLToPath(new URL("../../../../..", import.meta.url)))
  const { helper } = helperCommand()
  const file = "entry" in helper ? helper.entry : helper.binary
  const found = await doctor.checks(root, {
    host: makeHost(tempDir(), new Runner()),
    command: COMMAND,
    repo: root,
    terminal: async () => null,
    codex: async () => ({ name: "codex", status: "ok", detail: "stand-in" }),
    claude: async () => ({ name: "claude", status: "ok", detail: "stand-in" }),
    environ: {},
    hq: async () => "unreachable",
    hqChecks,
    office: async () => "unreachable",
  })
  expect(byName(found).sandbox).toEqual({
    name: "sandbox",
    status: "fail",
    detail: `the file helper ${file} lies inside the office home ${root}`,
  })
})

/** The office's store at `paths` made by the daemon's own code, holding a worked folder for each of `cwds`. */
function storeWith(paths: OfficePaths, ...cwds: string[]): void {
  const store = new Store(paths.store)
  try {
    for (const cwd of cwds) store.touchWorkedFolder(CEO, cwd)
  } finally {
    store.close()
  }
}

/** `dir`'s folders `names` made, each as its realpath. */
function folders(dir: string, ...names: string[]): string[] {
  return names.map((name) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true })
    return fs.realpathSync(path.join(dir, name))
  })
}

test("a worked folder holding the install fails the folders check", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const [work] = folders(dir, "work")
  const entry = path.join(dir, "work/checkout/packages/cli/src/main.ts")
  fs.mkdirSync(path.dirname(entry), { recursive: true })
  fs.writeFileSync(entry, "")
  storeWith(paths, path.join(dir, "work"))
  const found = await runChecks(dir, paths, { command: [process.execPath, entry] })
  expect(byName(found).folders).toEqual({
    name: "folders",
    status: "fail",
    detail: `workspace ${work} contains ${work}/checkout, where the office or a program it runs is installed; use a project folder`,
  })
  expect(found.map((c) => c.name).slice(-5)).toEqual(["sandbox", "terminal", "folders", "codex", "claude"])
  expect(doctor.exitCode(found)).toBe(1)
})

/** The folders line when no worked folder is refused. */
const OK_FOLDERS =
  "no worked folder holds the office install, a program it runs, a folder on its PATH, or the office's own files"

test("a worked folder overlapping the office files fails the folders check", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const sub = path.join(paths.office, "sub")
  fs.mkdirSync(sub)
  const [home, company, office] = [paths.home, paths.company, paths.office].map((p) => fs.realpathSync(p))
  const cases: [string, string][] = [
    [paths.home, `workspace ${home} overlaps the office's files at ${company}`],
    [paths.company, `workspace ${company} overlaps the office's files at ${company}`],
    [sub, `workspace ${office}/sub overlaps the office's files at ${office}`],
  ]
  for (const [cwd, detail] of cases) {
    fs.rmSync(paths.store, { force: true })
    for (const sidecar of ["-wal", "-shm"]) fs.rmSync(paths.store + sidecar, { force: true })
    storeWith(paths, cwd)
    expect(byName(await runChecks(dir, paths)).folders).toEqual({ name: "folders", status: "fail", detail })
  }
})

test("a worked folder holding a pinned tool or a path entry fails the folders check", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const [work, other] = folders(dir, "work/bin", "other/bin").map((bin) => path.dirname(bin))
  fs.writeFileSync(path.join(dir, "work/bin/git"), "#!/bin/sh\n", { mode: 0o755 })
  storeWith(paths, path.join(dir, "other"), path.join(dir, "work"), path.join(dir, "gone"))
  const environ = { PATH: `${dir}/work/bin:${dir}/other/bin` }
  expect(byName(await runChecks(dir, paths, { environ })).folders).toEqual({
    name: "folders",
    status: "fail",
    detail:
      `workspace ${other} contains ${other}/bin, a folder on the office's PATH; use a project folder; ` +
      `workspace ${work} contains ${work}/bin/git, a program the office runs; use a project folder`,
  })
})

test("the folders check finds tool install folders against the host's home", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.mkdirSync(path.join(dir, "bin"))
  fs.writeFileSync(path.join(dir, "bin/git"), "#!/bin/sh\n", { mode: 0o755 })
  folders(dir, "work")
  storeWith(paths, path.join(dir, "work"))
  // The host's home is `dir`, so `dir/bin/git` must not make `dir` itself an install folder.
  expect(byName(await runChecks(dir, paths, { environ: { PATH: `${dir}/bin` } })).folders).toEqual({
    name: "folders",
    status: "ok",
    detail: OK_FOLDERS,
  })
})

test("the folders check keeps tool install folders clear of the office home", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.mkdirSync(path.join(paths.home, "bin"))
  fs.writeFileSync(path.join(paths.home, "bin/git"), "#!/bin/sh\n", { mode: 0o755 })
  fs.mkdirSync(path.join(paths.home, "w"))
  storeWith(paths, path.join(paths.home, "w"))
  // `<office home>/bin/git` must not make the office home, which holds the run worktrees, an install folder.
  expect(byName(await runChecks(dir, paths, { environ: { PATH: `${paths.home}/bin` } })).folders).toEqual({
    name: "folders",
    status: "ok",
    detail: OK_FOLDERS,
  })
})

test("the folders check uses the tools the daemon pinned", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const [work] = folders(dir, "work/bin").map((bin) => path.dirname(bin))
  fs.writeFileSync(path.join(dir, "work/bin/git"), "#!/bin/sh\n", { mode: 0o755 })
  storeWith(paths, path.join(dir, "work"))
  const environ = { PATH: "/usr/bin:/bin" }
  const office = info(launchFor(dir, paths).home, {
    guards: { install: [], tools: [path.join(dir, "work/bin/git")], path: [] },
  })
  expect(byName(await runningChecks(dir, paths, office, environ)).folders).toEqual({
    name: "folders",
    status: "fail",
    detail: `workspace ${work} contains ${work}/bin/git, a program the office runs; use a project folder`,
  })
  // The caller's view finds nothing wrong there.
  expect(byName(await runChecks(dir, paths, { environ })).folders).toEqual({
    name: "folders",
    status: "ok",
    detail: OK_FOLDERS,
  })
})

test("an office without a store has no folders line", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  expect(byName(await runChecks(dir, paths)).folders).toBeUndefined()
})

test("a stopped offices store is read without its wal files", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const [work] = folders(dir, "work")
  storeWith(paths, path.join(dir, "work"))
  const environ = { PATH: `${dir}/work` }
  const expected: Check = {
    name: "folders",
    status: "fail",
    detail: `workspace ${work} contains ${work}, a folder on the office's PATH; use a project folder`,
  }
  expect(byName(await runChecks(dir, paths, { environ })).folders).toEqual(expected)
  for (const sidecar of ["-wal", "-shm"]) fs.rmSync(paths.store + sidecar, { force: true })
  expect(byName(await runChecks(dir, paths, { environ })).folders).toEqual(expected)
})

const MOVE_ASIDE =
  "move it aside (the office then starts with an empty store and its records are lost) or restore it from a backup"

test("a store that isnt a database fails its own line and has no folders line", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  fs.writeFileSync(paths.store, "not a database ".repeat(100))
  const store = new OfficePaths(launchFor(dir, paths).home).store
  const found = await runChecks(dir, paths)
  expect(byName(found).store).toEqual({
    name: "store",
    status: "fail",
    detail: `the store ${store} isn't a SQLite database (SQLITE_NOTADB); ${MOVE_ASIDE}`,
  })
  expect(byName(found).folders).toBeUndefined()
  expect(doctor.exitCode(found)).toBe(1)
})

test("an office without a store has no store line", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  expect(byName(await runChecks(dir, paths)).store).toBeUndefined()
})

test("a store that is a symlink fails and its target is never opened", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  const fifo = path.join(dir, "fifo")
  execFileSync("mkfifo", [fifo])
  fs.symlinkSync(fifo, paths.store)
  const store = new OfficePaths(launchFor(dir, paths).home).store
  expect(byName(await runChecks(dir, paths)).store).toEqual({
    name: "store",
    status: "fail",
    detail: `store file ${store} is not a regular file; ${MOVE_ASIDE}`,
  })
})

test("a store newer than the code fails with both versions and a good one is ok", async () => {
  const dir = tempDir()
  const paths = await onboarded(dir)
  storeWith(paths)
  const store = new OfficePaths(launchFor(dir, paths).home).store
  expect(byName(await runChecks(dir, paths)).store).toEqual({
    name: "store",
    status: "ok",
    detail: `${store} (schema version ${latestVersion()})`,
  })
  const db = openSqlite(paths.store)
  db.exec(`PRAGMA user_version = ${latestVersion() + 1}`)
  db.close()
  const got = byName(await runChecks(dir, paths)).store!
  expect(got.status).toBe("fail")
  expect(got.detail).toContain(`store is at version ${latestVersion() + 1}, newer than this code (${latestVersion()})`)
})

