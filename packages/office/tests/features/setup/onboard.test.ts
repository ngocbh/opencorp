/** Onboarding this machine: the home, the company clone and join, this device, the model check and the service
 *  start. */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Readable, Writable } from "node:stream"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { expect, setDefaultTimeout, test } from "bun:test"
import type { Device } from "@opencorp/protocol"
import { lockFile } from "@ngocbh/yian/platform"
import { stringify } from "yaml"
import { deviceName, Identity, readIdentity, writeIdentity } from "../../../src/runtime/auth/identity.ts"
import { hashPassword } from "../../../src/runtime/auth/passwords.ts"
import { newToken, tokenSha256 } from "../../../src/runtime/auth/tokens.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { writeCompany } from "../../../src/company/template.ts"
import { makeOfficeDir } from "../../../src/util/sockets.ts"
import { storePath } from "../../../src/models/connections.ts"
import {
  makeHome,
  officeRunning,
  type OnboardOptions,
  onboard,
  ownerDefaults,
  REPO_URL,
  repoUrlProblem,
  stopToTopUp,
  WHO,
} from "../../../src/features/setup/onboard.ts"
import { offboard } from "../../../src/features/setup/offboard.ts"
import * as fallback from "../../../src/runtime/service/fallback.ts"
import { launch } from "../../../src/runtime/service/launch.ts"
import { OnboardError, TRIES, TtyPrompter } from "../../../src/features/setup/prompts.ts"
import { git, gitEnv } from "../../company/helpers.ts"
import { request } from "../../server/helpers.ts"
import { shortDir, tempDir } from "../../helpers.ts"
import { daemonHost, killedAtEnd, makeHost, NO_LISTING, Runner, Script } from "./helpers.ts"
import { ownerEnv } from "../../../src/testing/office.ts"

// Most tests publish a company and clone it with git; under a busy machine's load that has taken over 5 s.
setDefaultTimeout(30_000)

const PROVIDER_JSON = '{"provider": "vllm", "model": "stub", "endpoint": "http://127.0.0.1:9/v1"}'
const PASSWORD = "pw-sentinel-77ab"

const OFFICE = fileURLToPath(new URL("../../..", import.meta.url))

test("the owner defaults come from the login", () => {
  expect(ownerDefaults("ngocbh", "Hong Ngoc Bui,,,")).toEqual(["Hong Ngoc Bui", "ngocbh"])
  expect(ownerDefaults("Ngoc_Bui", "")).toEqual(["Ngoc_Bui", "ngoc-bui"])
  // A login the office speaks as is no handle to suggest.
  expect(ownerDefaults("office", "")).toEqual(["office", "owner"])
})

/** A company at `home` made as `opencorp init` makes it, with `handle` as CEO and no device. */
async function company(home: string, handle = "me"): Promise<string> {
  const root = path.join(home, "company")
  await writeCompany(root, path.join(home, "office", "worktrees"), { company: "Acme", owner: { handle, name: "Me" } })
  return root
}

/** A fresh provider on stdin. */
function provider(): Readable {
  return Readable.from([PROVIDER_JSON])
}

/** The options every test passes: listers and a model check that reach no provider; git without the user's
 *  config; a stand-in host, so no test reaches the real service tools; and a login no company lists, so no test
 *  reads the account database. */
function base(dir: string): OnboardOptions {
  return {
    listers: NO_LISTING,
    checkModel: async () => null,
    environ: ownerEnv(tempDir()),
    host: makeHost(dir, new Runner()),
    loginDefaults: () => ["Someone", "someone-unlisted"],
  }
}

/** A writable that keeps what is written; not a terminal. */
function collector(): { stream: Writable; text: () => string } {
  let text = ""
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      text += chunk.toString()
      done()
    },
  })
  return { stream, text: () => text }
}

/** A terminal prompter with no one to ask, reading from an empty pipe; `preset` answers questions by their text. */
function nonInteractive(preset: Record<string, string> = {}): TtyPrompter {
  const output = collector().stream
  return new TtyPrompter({ interactive: false, preset, input: Readable.from([""]), output, env: {} })
}

/** What `promise` rejects with. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error("it resolved")
}

test("a file home is not a directory", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  fs.writeFileSync(home, "")
  const run = new Runner()
  const error = await rejection(onboard(home, new Script(), { ...base(dir), host: makeHost(dir, run) }))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toBe(`${fs.realpathSync(home)} is not a directory`)
  expect(run.calls).toEqual([])
  expect(fs.readFileSync(home, "utf8")).toBe("")
})

test("lint errors stop onboarding before anything runs", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const root = await company(home)
  fs.writeFileSync(path.join(root, "company.yaml"), "name: Acme\nceo: nobody\n")
  const run = new Runner()
  const error = await rejection(onboard(home, new Script(), { ...base(dir), host: makeHost(dir, run) }))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("company.unknown_ceo")
  expect(run.calls).toEqual([])
  expect(fs.existsSync(path.join(home, "office", "install.json"))).toBe(false)
  expect(fs.existsSync(storePath(path.join(home, "office")))).toBe(false)
})

test("a company with a person whose handle is reserved stops onboarding", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const root = await company(home)
  fs.mkdirSync(path.join(root, "people", "office"))
  const office = { handle: "office", name: "Office", kind: "human", title: "Desk", manager: "me" }
  fs.writeFileSync(path.join(root, "people", "office", "person.yaml"), stringify(office))
  const run = new Runner()
  const error = await rejection(onboard(home, new Script(), { ...base(dir), host: makeHost(dir, run) }))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("person.reserved_handle")
  expect(run.calls).toEqual([])
})

test("an existing company without an identity suggests login", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  await company(home)
  const ask = new Script()
  await onboard(home, ask, {
    ...base(dir),
    stdin: provider(),
    host: makeHost(dir, new Runner(), { answers: async () => true }),
  })
  expect(ask.seen).toContain("This device has no identity yet; run `opencorp login` to use opencorp from it.")
  expect(fs.existsSync(path.join(home, "identity.json"))).toBe(false)
  expect(ask.seen.filter((line) => line.startsWith("Step "))).toEqual([
    "Step 1 of 4: Company",
    "Step 2 of 4: This device",
    "Step 3 of 4: Model",
    "Step 4 of 4: Office",
  ])
})

test("onboard alone sets an office up again on a company offboard kept", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const root = await company(home)
  await onboardRunning(dir, home)
  // Nothing in it is pushed, so offboard removes the office only.
  await offboard(home, new Script(), { yes: true, host: makeHost(dir, new Runner()), environ: ownerEnv(tempDir()) })
  expect(fs.readdirSync(home)).toEqual(["company"])
  const said = await onboardRunning(dir, home)
  expect(said).toContain(`Company repo: up to date at ${fs.realpathSync(root)}`)
  expect(fs.existsSync(storePath(path.join(home, "office")))).toBe(true)
  expect(said.at(-1)).toBe("Done. Run `opencorp` in a project folder to talk to your team.")
})

test("onboard saves no provider whose model doesnt answer", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  await company(home)
  const error = await rejection(
    onboard(home, new Script(), {
      ...base(dir),
      checkModel: async () => "Connection error",
      stdin: provider(),
      host: makeHost(dir, new Runner(), { answers: async () => true }),
    }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toBe("the model didn't answer: Connection error")
  expect(fs.existsSync(storePath(path.join(home, "office")))).toBe(false)
})

test("an office started by hand is left alone", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  await company(home)
  const ask = new Script()
  await onboard(home, ask, {
    ...base(dir),
    stdin: provider(),
    host: makeHost(dir, new Runner(), { answers: async () => true }),
  })
  expect(ask.seen.some((line) => line.includes("not started by a service"))).toBe(true)
})

/** Onboards the company made at `home` to the end, beside a running office, with `more` over the base options;
 *  returns what it said. */
async function onboardRunning(dir: string, home: string, more: Partial<OnboardOptions> = {}): Promise<string[]> {
  const ask = new Script()
  await onboard(home, ask, {
    ...base(dir),
    stdin: provider(),
    host: makeHost(dir, new Runner(), { answers: async () => true }),
    ...more,
  })
  return ask.seen
}

/** The caller's env without OPENCORP_HOME, on a temp home. */
function noHomeEnv(): Record<string, string> {
  return ownerEnv(tempDir())
}

test("--from on a home that has a company says it was ignored", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  await company(home)
  const seen = await onboardRunning(dir, home, { source: "https://example.com/acme.git" })
  const repo = seen.filter((line) => line.startsWith("Company repo:"))
  expect(repo).toEqual([
    `Company repo: up to date at ${path.join(fs.realpathSync(home), "company")} ` +
      "(--from ignored: there's a company here already)",
  ])
  expect(seen.join("\n")).not.toContain("example.com")
  // Nor is a missing template file's line silent about it.
  const other = path.join(dir, "other")
  const root = await company(other)
  fs.unlinkSync(path.join(root, "shared/flows/issue_to_pr.yaml"))
  git(root, "commit", "-qam", "drop a flow")
  const running = await onboardRunning(dir, other, { source: "https://example.com/acme.git" })
  expect(running.filter((line) => line.startsWith("Company repo:"))[0]).toEndWith(
    "(--from ignored: there's a company here already)",
  )
})

test("an office a client here would not find ends with how to reach it", async () => {
  const dir = tempDir()
  for (const name of ["home", "my home"]) {
    const home = path.join(dir, name)
    await company(home)
    const seen = await onboardRunning(dir, home, { environ: noHomeEnv() })
    const quoted = fallback.shQuote(fs.realpathSync(home))
    expect(seen.slice(-2)).toEqual([
      "This shell's `opencorp` looks for its office elsewhere; to reach this one, first run " +
        `\`export OPENCORP_HOME=${quoted}\` (add it to your shell profile to keep it).`,
      "Done. Run `opencorp` in a project folder to talk to your team.",
    ])
  }
  expect(fallback.shQuote(fs.realpathSync(path.join(dir, "my home")))).toStartWith("'")
})

test("an office a client here finds ends with the plain line and no hint", async () => {
  const dir = tempDir()
  const plain = "Done. Run `opencorp` in a project folder to talk to your team."
  const home = path.join(dir, "home")
  await company(home)
  const named = await onboardRunning(dir, home, { environ: { ...noHomeEnv(), OPENCORP_HOME: home } })
  expect(named.at(-1)).toBe(plain)
  expect(named.join("\n")).not.toContain("export OPENCORP_HOME")
  // makeHost's user home is `dir`, so `dir/.opencorp` is the default home.
  const usual = path.join(dir, ".opencorp")
  await company(usual)
  expect((await onboardRunning(dir, usual, { environ: noHomeEnv() })).at(-1)).toBe(plain)
})

test("a running office is not topped up behind its back", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const root = await company(home)
  fs.unlinkSync(path.join(root, "shared/flows/issue_to_pr.yaml"))
  fs.unlinkSync(path.join(root, ".gitignore"))
  git(root, "commit", "-qam", "drop two template files")
  const head = git(root, "rev-parse", "HEAD")
  const ask = new Script()
  await onboard(home, ask, {
    ...base(dir),
    stdin: provider(),
    host: makeHost(dir, new Runner(), { answers: async () => true }),
  })
  expect(ask.seen.join("\n")).toContain(
    "The office is running; run `opencorp stop`, then `opencorp onboard` again to add 2 template files.",
  )
  expect(fs.existsSync(path.join(root, "shared/flows/issue_to_pr.yaml"))).toBe(false)
  expect(git(root, "rev-parse", "HEAD")).toBe(head)
})

test("a running office without a company is not written to", async () => {
  const dir = tempDir()
  const error = await rejection(
    onboard(path.join(dir, "home"), new Script(), {
      ...base(dir),
      host: makeHost(dir, new Runner(), { answers: async () => true }),
    }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toMatch(/running, but .* has no company yet/)
  expect(fs.existsSync(path.join(dir, "home", "company"))).toBe(false)
})

test("onboard over a locked office that doesnt answer writes nothing", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const root = await company(home)
  fs.unlinkSync(path.join(root, "shared/flows/drive_harness.yaml"))
  git(root, "commit", "-qam", "drop a flow")
  const head = git(root, "rev-parse", "HEAD")
  const ask = new Script()
  const seen: string[] = []
  const host = makeHost(dir, new Runner(), {
    locked: (lockPath) => {
      seen.push(lockPath)
      return true
    },
  })
  // The office never answers, so the service step fails after its wait; the company must be left alone first.
  await onboard(home, ask, { ...base(dir), stdin: provider(), host }).catch(() => {})
  expect(seen).toEqual([path.join(fs.realpathSync(home), "office", "office.lock")])
  expect(ask.seen.join("\n")).toContain(stopToTopUp(1))
  expect(fs.existsSync(path.join(root, "shared/flows/drive_harness.yaml"))).toBe(false)
  expect(git(root, "rev-parse", "HEAD")).toBe(head)

  const fresh = path.join(dir, "fresh")
  const error = await rejection(onboard(fresh, new Script(), { ...base(dir), host }))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toMatch(/running, but .* has no company yet/)
  expect(fs.existsSync(path.join(fresh, "company"))).toBe(false)
})

test("a lock that cant be checked stops onboard", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const root = await company(home)
  fs.unlinkSync(path.join(root, "shared/flows/drive_harness.yaml"))
  git(root, "commit", "-qam", "drop a flow")
  const head = git(root, "rev-parse", "HEAD")
  const host = makeHost(dir, new Runner(), {
    locked: () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
    },
  })
  const error = await rejection(onboard(home, new Script(), { ...base(dir), stdin: provider(), host }))
  expect(error).toBeInstanceOf(OnboardError)
  const lock = path.join(fs.realpathSync(home), "office", "office.lock")
  expect(error.message).toBe(`can't tell whether the office is running: can't check ${lock}: Permission denied`)
  expect(git(root, "rev-parse", "HEAD")).toBe(head)
})

test("the default lock check sees a lock held by another process", async () => {
  const dir = shortDir()
  const one = launch(path.join(dir, "home"), { environ: {}, userHome: dir })
  makeOfficeDir(one.office)
  const host = { ...makeHost(dir, new Runner()), locked: undefined }
  expect(await officeRunning(one, host)).toBe(false)
  const lock = path.join(one.office, "office.lock")
  const code = [
    'import { lockFile } from "@ngocbh/yian/platform"',
    `const held = lockFile(${JSON.stringify(lock)}, { private: true })`,
    'console.log("held")',
    "setInterval(() => {}, 60_000)",
  ].join("\n")
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", "-e", code], {
    cwd: OFFICE,
    env: { PATH: process.env.PATH },
    stdout: "pipe",
    stderr: "inherit",
  })
  try {
    const reader = child.stdout.getReader()
    const { value } = await reader.read()
    expect(new TextDecoder().decode(value)).toBe("held\n")
    expect(await officeRunning(one, host)).toBe(true)
  } finally {
    child.kill("SIGKILL")
    await child.exited
  }
  expect(child.killed || child.exitCode !== null).toBe(true)
  expect(await officeRunning(one, host)).toBe(false)
})

/** Onboards with auto, then again from a shell with another env; returns the second run's commands. */
async function onboardTwice(dir: string, platform: NodeJS.Platform, started: string[][]): Promise<string[][]> {
  const home = path.join(dir, "home")
  await company(home)
  const run = new Runner()
  const host = makeHost(dir, run, {
    platform,
    answers: async () => run.calls.some((call) => started.some((s) => isDeepStrictEqual(call.slice(0, 3), s))),
  })
  await onboard(home, new Script(), {
    ...base(dir),
    stdin: provider(),
    host,
    environ: { PATH: "/usr/bin", LC_TERMINAL_VERSION: "3.5.0" },
  })
  const first = run.calls.length
  await onboard(home, new Script(), {
    ...base(dir),
    stdin: provider(),
    host,
    environ: { PATH: "/opt/homebrew/bin:/usr/bin", LC_TERMINAL_VERSION: "3.6.0" },
  })
  return run.calls.slice(first)
}

test("a second onboard from another shell leaves a running launch agent alone", async () => {
  const again = await onboardTwice(tempDir(), "darwin", [["launchctl", "bootstrap", "gui/501"]])
  expect(again.map((call) => call[1])).toEqual(["print"])
})

test("a second onboard from another shell leaves a running systemd unit alone", async () => {
  const again = await onboardTwice(tempDir(), "linux", [["systemctl", "--user", "restart"]])
  expect(again.map((call) => call[2])).toEqual(["is-enabled"])
})

/** Options that stop onboarding once this device is done: the model check throws, before anything is saved. */
function stopAfterTheDevice(): Pick<OnboardOptions, "stdin" | "checkModel"> {
  return {
    stdin: provider(),
    checkModel: async () => {
      throw new OnboardError("stop")
    },
  }
}

/** A company whose humans are `humans` (the first is CEO), pushed to a bare repo; resolves the bare repo's path.
 *  `passwords` and `devices` give humans, by handle, a password's hash and a device list. */
async function published(
  dir: string,
  humans: string[] = ["ceo", "lan"],
  passwords: Record<string, string> = {},
  devices: Record<string, Device[]> = {},
): Promise<string> {
  const src = await company(path.join(dir, "src"), humans[0])
  for (const handle of humans.slice(1)) {
    fs.mkdirSync(path.join(src, "people", handle))
    const name = handle.slice(0, 1).toUpperCase() + handle.slice(1)
    fs.writeFileSync(
      path.join(src, "people", handle, "person.yaml"),
      `handle: ${handle}\nname: ${name}\nkind: human\ntitle: Engineer\nmanager: ${humans[0]}\n`,
    )
  }
  for (const [handle, password] of Object.entries(passwords)) {
    const line = `password_hash: ${JSON.stringify(await hashPassword(password))}\n`
    fs.appendFileSync(path.join(src, "people", handle, "person.yaml"), line)
  }
  for (const [handle, listed] of Object.entries(devices)) {
    fs.appendFileSync(path.join(src, "people", handle, "person.yaml"), stringify({ devices: listed }))
  }
  if (humans.length > 1 || Object.keys(passwords).length > 0 || Object.keys(devices).length > 0) {
    git(src, "add", "-A")
    git(src, "commit", "-qm", "hire the humans")
  }
  const remote = path.join(dir, "acme.git")
  cloneQuietly(["--bare", src, remote])
  return remote
}

/** `git clone -q <args>` without the user's git config; throws on a failure. */
function cloneQuietly(args: string[]): void {
  const done = spawnSync("git", ["clone", "-q", ...args], { env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] })
  if (done.status !== 0) throw new Error(`git clone failed: ${done.stderr?.toString() ?? done.error}`)
}

test("onboard clones the company and commits this device for the human you pick", async () => {
  const dir = tempDir()
  const remote = await published(dir)
  const home = path.join(dir, "home")
  const ask = new Script(["lan"])
  const error = await rejection(onboard(home, ask, { ...base(dir), ...stopAfterTheDevice(), source: remote }))
  expect(error.message).toBe("stop")
  const me = (await readIdentity(path.join(home, "identity.json")))!
  expect([me.handle, me.device]).toEqual(["lan", deviceName()])
  const root = path.join(home, "company")
  expect(loadRepo(root).people.get("lan")!.devices).toEqual([{ name: me.device, token_sha256: tokenSha256(me.token) }])
  expect(git(root, "log", "-1", "--format=%s")).toBe(`devices(@lan): add ${me.device}`)
  expect(git(root, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main")
  expect(git(root, "status", "--porcelain")).toBe("")
  expect(fs.readdirSync(home).sort()).toEqual([".lock", "company", "identity.json", "office"])
  expect(ask.offered).toEqual([["ceo", "lan"]])
  expect(ask.seen.filter((line) => line.startsWith("The company's"))).toEqual([])
  expect(ask.seen.filter((line) => line.includes(me.token))).toEqual([])
  expect(ask.seen.join("\n")).not.toContain("--from ignored")
})

test("a typed repo URL holding a password or token is refused, never echoed back, and the next answer is cloned", async () => {
  const dir = tempDir()
  const remote = await published(dir)
  const home = path.join(dir, "home")
  const token = "ghp_sentinel4242"
  const ask = new Script([
    `https://x-access-token:${token}@github.com/acme/company.git`,
    `https://${token}@github.com/acme/company.git`,
    `ssh://git:${token}@example.com/acme/company.git`,
    remote,
    "lan",
  ])
  const error = await rejection(onboard(home, ask, { ...base(dir), ...stopAfterTheDevice() }))
  expect(error.message).toBe("stop")
  expect(ask.seen.filter((line) => line === REPO_URL)).toHaveLength(4)
  const refused = "That doesn't work: keep the password or token out of the URL; git asks for it, or uses your" +
    " credential helper or ssh key"
  expect(ask.seen.filter((line) => line === refused)).toHaveLength(3)
  expect(ask.seen.filter((line) => line.includes(token))).toEqual([])
  expect(git(path.join(home, "company"), "remote", "get-url", "origin")).toBe(remote)
})

test("a repo URL with no password or token in it is taken as typed", () => {
  for (const url of [
    "",
    "git@github.com:acme/company.git",
    "ssh://git@example.com/acme/company.git",
    "https://github.com/acme/company.git",
    "/srv/git/acme.git",
    "file:///srv/git/acme.git",
  ])
    expect([url, repoUrlProblem(url)]).toEqual([url, null])
})

test("joining as a human with a password needs it", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const ask = new Script(["lan", "wrong-password", PASSWORD])
  const source = await published(dir, undefined, { lan: PASSWORD })
  const error = await rejection(onboard(home, ask, { ...base(dir), ...stopAfterTheDevice(), source }))
  expect(error.message).toBe("stop")
  const me = (await readIdentity(path.join(home, "identity.json")))!
  expect(me.handle).toBe("lan")
  expect(loadRepo(path.join(home, "company")).people.get("lan")!.devices.map((d) => d.name)).toEqual([me.device])
  expect(ask.seen.filter((line) => line === "@lan's password (not shown)")).toHaveLength(2)
  expect(ask.seen).toContain("That doesn't work: wrong password")
  expect(ask.seen.filter((line) => line.includes(PASSWORD))).toEqual([])
})

test("a password that never matches stops and leaves no company", async () => {
  const dir = tempDir()
  const source = await published(dir, undefined, { lan: PASSWORD })
  const ask = new Script(["lan", ...Array<string>(TRIES).fill("nope-nope")])
  const error = await rejection(onboard(path.join(dir, "home"), ask, { ...base(dir), source }))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("wrong password for @lan")
  expect(fs.readdirSync(path.join(dir, "home")).sort()).toEqual(["office"])
})

test("without a terminal for the password the company joins without this device", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const source = await published(dir, undefined, { lan: PASSWORD })
  const error = await rejection(
    onboard(home, nonInteractive({ [WHO]: "lan" }), { ...base(dir), ...stopAfterTheDevice(), source }),
  )
  expect(error.message).toBe("stop")
  expect(fs.existsSync(path.join(home, "identity.json"))).toBe(false)
  expect(loadRepo(path.join(home, "company")).people.get("lan")!.devices).toEqual([])
  expect(git(path.join(home, "company"), "log", "-1", "--format=%s")).toBe("hire the humans")
})

test("a human without a password joins and is told to set one", async () => {
  const dir = tempDir()
  const ask = new Script(["lan"])
  const source = await published(dir)
  const error = await rejection(onboard(path.join(dir, "home"), ask, { ...base(dir), ...stopAfterTheDevice(), source }))
  expect(error.message).toBe("stop")
  expect((await readIdentity(path.join(dir, "home", "identity.json")))!.handle).toBe("lan")
  expect(ask.seen).toContain(
    "@lan has no password yet; set one with `opencorp password` so a new device has to give it",
  )
})

/** Onboards the existing company at `home`, on a running office; resolves to what onboarding said. */
async function onboardExisting(dir: string, home: string): Promise<string[]> {
  const ask = new Script()
  await onboard(home, ask, {
    ...base(dir),
    stdin: provider(),
    host: makeHost(dir, new Runner(), { answers: async () => true }),
  })
  return ask.seen
}

test("an existing company with an unreadable identity says why", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  await company(home)
  fs.chmodSync(home, 0o700) // as onboarding leaves it; writeIdentity refuses a home that isn't private
  const file = path.join(home, "identity.json")
  await writeIdentity(file, new Identity("me", "mac", newToken()))
  fs.chmodSync(file, 0o644)
  const seen = await onboardExisting(dir, home)
  const said = seen.filter((line) => line.startsWith("This device's identity can't be used:"))
  expect(said).toHaveLength(1)
  expect(said[0]).toContain(`\`chmod 600 ${file}\``)
  expect(seen.some((line) => line.includes("no identity yet"))).toBe(false)
  expect(fs.statSync(file).mode & 0o777).toBe(0o644)
})

test("an existing company that doesn't list this device's token says so, not acting as", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  await company(home)
  fs.chmodSync(home, 0o700) // as onboarding leaves it; writeIdentity refuses a home that isn't private
  const file = path.join(home, "identity.json")
  await writeIdentity(file, new Identity("me", "mac", newToken()))
  const seen = await onboardExisting(dir, home)
  expect(seen).toContain(
    `This device's identity (${file}) is @me's mac, but the company doesn't list its token; \`opencorp login\` says how to get it listed.`,
  )
  expect(seen.some((line) => line.includes("acting as"))).toBe(false)
})

test("an identity the company already lists is kept and nothing is asked", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  fs.mkdirSync(home)
  // writeIdentity refuses an existing folder that isn't private.
  fs.chmodSync(home, 0o700)
  const me = new Identity("lan", "old-mac", newToken())
  await writeIdentity(path.join(home, "identity.json"), me)
  const source = await published(dir, undefined, { lan: PASSWORD }, {
    lan: [{ name: "old-mac", token_sha256: tokenSha256(me.token) }],
  })
  const ask = new Script() // no answers: nothing may be asked
  const error = await rejection(onboard(home, ask, { ...base(dir), ...stopAfterTheDevice(), source }))
  expect(error.message).toBe("stop")
  expect(await readIdentity(path.join(home, "identity.json"))).toEqual(me)
  expect(git(path.join(home, "company"), "log", "-1", "--format=%s")).toBe("hire the humans")
  expect(ask.seen).toContain(
    `This device: old-mac, acting as @lan (its token is in ${path.join(home, "identity.json")})`,
  )
})

test("onboard asks for the repo when not given one", async () => {
  const dir = tempDir()
  const remote = await published(dir, ["ceo"])
  const ask = new Script([remote, ""]) // the only human is the default
  const error = await rejection(onboard(path.join(dir, "home"), ask, { ...base(dir), ...stopAfterTheDevice() }))
  expect(error.message).toBe("stop")
  expect((await readIdentity(path.join(dir, "home", "identity.json")))!.handle).toBe("ceo")
})

test("the human named like this login is the default", async () => {
  const dir = tempDir()
  const source = await published(dir)
  const error = await rejection(
    onboard(path.join(dir, "home"), new Script([""]), {
      ...base(dir),
      ...stopAfterTheDevice(),
      source,
      loginDefaults: () => ["Lan", "lan"],
    }),
  )
  expect(error.message).toBe("stop")
  expect((await readIdentity(path.join(dir, "home", "identity.json")))!.handle).toBe("lan")
})

test("no human to default to and no answer stops without a company", async () => {
  const dir = tempDir()
  const source = await published(dir)
  const error = await rejection(
    onboard(path.join(dir, "home"), nonInteractive(), {
      ...base(dir),
      source,
      loginDefaults: () => ["X", "someone-else"],
    }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("no usable answer")
  expect(fs.readdirSync(path.join(dir, "home")).sort()).toEqual(["office"])
})

test("no pick with no default says who to pick and names the flag", async () => {
  const dir = tempDir()
  const ask = new Script(Array<string>(TRIES).fill(""))
  const source = await published(dir)
  const error = await rejection(
    onboard(path.join(dir, "home"), ask, { ...base(dir), source, loginDefaults: () => ["X", "someone-else"] }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("no usable answer")
  const pick = "That doesn't work: say which one you are (@ceo, @lan), or pass --handle"
  expect(ask.seen.filter((line) => line === pick)).toHaveLength(TRIES)
})

test("a device name the human already uses gets a suffix", async () => {
  const dir = tempDir()
  const source = await published(dir, ["ceo"])
  const work = path.join(dir, "work")
  cloneQuietly([source, work])
  const person = path.join(work, "people/ceo/person.yaml")
  fs.appendFileSync(person, `devices:\n- name: ${deviceName()}\n  token_sha256: ${"ab".repeat(32)}\n`)
  git(work, "commit", "-qam", "another office")
  git(work, "push", "-q", "origin", "main")
  const error = await rejection(
    onboard(path.join(dir, "home"), new Script([""]), { ...base(dir), ...stopAfterTheDevice(), source }),
  )
  expect(error.message).toBe("stop")
  const me = (await readIdentity(path.join(dir, "home", "identity.json")))!
  expect(me.device).toBe(`${deviceName().slice(0, 60)}-2`)
  const listed = loadRepo(path.join(dir, "home", "company")).people.get("ceo")!.devices.map((d) => d.name)
  expect(listed).toEqual([deviceName(), me.device])
})

test.each([
  ["empty", () => new Script([""])],
  ["non-interactive", nonInteractive],
] as const)("no company and no repo suggests init [%s]", async (_name, prompter) => {
  const dir = tempDir()
  const error = await rejection(onboard(path.join(dir, "home"), prompter(), base(dir)))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toMatch(
    /no company at .*; run `opencorp init` to create one, or `opencorp onboard --from URL`/,
  )
  expect(fs.existsSync(path.join(dir, "home", "company"))).toBe(false)
})

test("a home too long for the socket is refused before anything is written", async () => {
  const dir = tempDir()
  const home = path.join(dir, "h".repeat(120))
  const error = await rejection(onboard(home, new Script(), { ...base(dir), source: path.join(dir, "x.git") }))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("socket path too long")
  expect(error.message).toContain("--home")
  expect(error.message).not.toContain("can't clone")
  expect(fs.existsSync(home)).toBe(false)
})

test("onboard is refused while another setup holds the lock", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const remote = await published(dir)
  makeHome(home)
  const lock = lockFile(path.join(home, "office", "setup.lock"), { private: true })
  try {
    const error = await rejection(onboard(home, new Script(["lan"]), { ...base(dir), source: remote }))
    expect(error).toBeInstanceOf(OnboardError)
    expect(error.message).toContain("another `opencorp init` or `opencorp onboard` is running on")
    expect(fs.readdirSync(home)).toEqual(["office"])
  } finally {
    lock.release()
  }
})

test("a setup lock that isnt a lock file is an onboard error", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const file = path.join(home, "office", "setup.lock")
  makeHome(home)
  fs.symlinkSync("/nonexistent", file)
  let error = await rejection(onboard(home, new Script(), base(dir)))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain(file)
  fs.unlinkSync(file)
  fs.writeFileSync(file, "not a database, and long enough to be read as one's header\n".repeat(4), { mode: 0o600 })
  error = await rejection(onboard(home, new Script(), base(dir)))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain(file)
})

test("a repo that cant be cloned leaves nothing behind", async () => {
  const dir = tempDir()
  const error = await rejection(
    onboard(path.join(dir, "home"), new Script(), { ...base(dir), source: path.join(dir, "nowhere.git") }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toMatch(/can't clone .*; if git needs a login or a new host key, set that up in/s)
  expect(error.message).toMatch(/ a terminal first .*then run `opencorp onboard` again$/s)
  expect(fs.readdirSync(path.join(dir, "home")).sort()).toEqual(["office"])
})

test("a repo without a company is refused and removed", async () => {
  const dir = tempDir()
  const src = path.join(dir, "src")
  fs.mkdirSync(src)
  git(src, "init", "-q", "-b", "main")
  fs.writeFileSync(path.join(src, "README.md"), "hi\n")
  git(src, "add", "-A")
  git(src, "commit", "-qm", "readme")
  const error = await rejection(onboard(path.join(dir, "home"), new Script(), { ...base(dir), source: src }))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("isn't a company repo")
  expect(fs.readdirSync(path.join(dir, "home")).sort()).toEqual(["office"])
})

test("company files without a repo are not cloned over", async () => {
  const dir = tempDir()
  const root = path.join(dir, "home", "company")
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, "company.yaml"), 'name: "Acme"\nceo: "me"\n')
  const error = await rejection(
    onboard(path.join(dir, "home"), new Script(), { ...base(dir), source: path.join(dir, "x.git") }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("holds files but no git repo")
  expect(fs.readdirSync(root)).toEqual(["company.yaml"])
})

test("a company init left unfinished is not cloned over", async () => {
  const dir = tempDir()
  const root = path.join(dir, "home", "company")
  fs.mkdirSync(root, { recursive: true })
  git(root, "init", "-q", "-b", "main")
  fs.writeFileSync(path.join(root, "company.yaml"), 'name: "Acme"\nceo: "me"\n')
  const error = await rejection(
    onboard(path.join(dir, "home"), new Script(), { ...base(dir), source: path.join(dir, "x.git") }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("run `opencorp init` to finish it")
  expect(fs.readdirSync(root).sort()).toEqual([".git", "company.yaml"])
})

test("a company that is a file is refused before the clone", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const remote = await published(dir)
  fs.mkdirSync(home)
  fs.writeFileSync(path.join(home, "company"), "")
  const error = await rejection(onboard(home, new Script(["lan"]), { ...base(dir), source: remote }))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("is not a directory")
  expect(fs.readdirSync(home)).toEqual(["company"])
})

test("a damaged company is refused, not topped up", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const root = await company(home)
  fs.rmSync(path.join(home, "office"), { recursive: true, force: true })
  git(root, "rm", "-q", "company.yaml")
  git(root, "commit", "-qm", "drop company.yaml")
  const head = git(root, "rev-parse", "HEAD")
  const error = await rejection(onboard(home, new Script(), base(dir)))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("log -- company.yaml")
  expect(fs.readdirSync(home)).toEqual(["company"])
  expect(git(root, "rev-parse", "HEAD")).toBe(head)
  expect(git(root, "status", "--porcelain")).toBe("")
})

/** A prompter that puts a non-empty folder at `company` when it's asked which human you are. */
class CompanyAppears extends Script {
  constructor(private readonly company: string) {
    super(["lan"])
  }

  override async choose(question: string, options: readonly string[], defaultAnswer = "", typed = false) {
    fs.mkdirSync(this.company, { recursive: true })
    fs.writeFileSync(path.join(this.company, "x"), "")
    return super.choose(question, options, defaultAnswer, typed)
  }
}

test("a company that appears while you pick who you are is an onboard error", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  const remote = await published(dir)
  const error = await rejection(
    onboard(home, new CompanyAppears(path.join(home, "company")), { ...base(dir), source: remote }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain(`can't move the clone into ${path.join(home, "company")}`)
  expect(fs.existsSync(path.join(home, ".company-clone"))).toBe(false)
})

test("a second onboard of a cloned company changes nothing and asks nothing", async () => {
  const dir = tempDir()
  const remote = await published(dir)
  const home = path.join(dir, "home")
  const first = await rejection(
    onboard(home, new Script(["lan"]), { ...base(dir), ...stopAfterTheDevice(), source: remote }),
  )
  expect(first.message).toBe("stop")
  const head = git(path.join(home, "company"), "rev-parse", "HEAD")
  const identity = fs.readFileSync(path.join(home, "identity.json"), "utf8")
  const again = new Script()
  const error = await rejection(onboard(home, again, { ...base(dir), ...stopAfterTheDevice(), source: remote }))
  expect(error.message).toBe("stop")
  expect(git(path.join(home, "company"), "rev-parse", "HEAD")).toBe(head)
  expect(fs.readFileSync(path.join(home, "identity.json"), "utf8")).toBe(identity)
  expect(again.seen.some((line) => line.startsWith("This device: "))).toBe(true)
})

test(
  "a cloned office takes this devices token",
  async () => {
    const spawned = killedAtEnd()
    const dir = shortDir()
    const source = await published(tempDir())
    // Python's `no_web_port`: HQ stays off its TCP port, which the owner's own office holds.
    fs.mkdirSync(path.join(dir, "office"), { mode: 0o700 })
    fs.writeFileSync(path.join(dir, "office", "hq.json"), '{"tcp": false}')
    const environ = ownerEnv(tempDir())
    try {
      await onboard(dir, new Script(["lan", "openai", "2", "sk-test-onboard-0123456789", ""]), {
        source,
        mode: "background",
        host: daemonHost(dir, spawned),
        environ,
        listers: NO_LISTING,
        checkModel: async () => null,
        loginDefaults: () => ["Someone", "someone-unlisted"],
      })
      const me = (await readIdentity(path.join(dir, "identity.json")))!
      const sock = path.join(dir, "office", "office.sock")
      expect((await request(sock, "GET", "/people")).status).toBe(401)
      const whoami = await request(sock, "GET", "/whoami", { headers: me.headers() })
      // It names the cloned company's CEO at HEAD too.
      expect(whoami.json()).toEqual({ person: "lan", device: me.device, ceo: "ceo" })
    } finally {
      await fallback.stopProcess(launch(dir, { environ, userHome: dir }))
    }
  },
  120_000,
)

test("a repo url with credentials is never shown", async () => {
  const dir = tempDir()
  // A proxy would take the connection that port 9 refuses.
  const environ = ownerEnv(tempDir())
  const error = await rejection(
    onboard(path.join(dir, "home"), new Script(), {
      ...base(dir),
      environ,
      source: "https://user:tok-0000@127.0.0.1:9/x.git",
    }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("https://***@127.0.0.1:9/x.git")
  expect(error.message).not.toContain("tok-0000")
  expect(fs.readdirSync(path.join(dir, "home")).sort()).toEqual(["office"])
}, 30_000)

test("the users git runs in the callers env", async () => {
  const dir = tempDir()
  const empty = path.join(dir, "bin")
  fs.mkdirSync(empty)
  const error = await rejection(
    onboard(path.join(dir, "home"), new Script(), {
      ...base(dir),
      environ: { PATH: empty },
      source: path.join(dir, "x.git"),
    }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("can't run git")
})

test("an existing home is made private", async () => {
  const dir = tempDir()
  const home = path.join(dir, "home")
  fs.mkdirSync(home)
  fs.chmodSync(home, 0o755)
  const error = await rejection(onboard(home, new Script([""]), base(dir)))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain("no company at")
  expect(fs.statSync(home).mode & 0o777).toBe(0o700)
  expect(fs.statSync(path.join(home, "office")).mode & 0o777).toBe(0o700)
})
