/** The github tool's changes and pushes: what a card says of each, and that only what it said is done. The pushes go to
 *  git's own receive-pack on a repository in a temp folder. */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { expect, test } from "bun:test"
import { GithubDesk, type GithubTarget } from "../../src/tools/github.ts"
import { run as sandboxed } from "../../src/runtime/sandbox/run.ts"
import { branchName, packCommand, packed, packedCommits } from "../../src/tools/github_push.ts"
import { makePolicy, sandboxAvailable } from "../runtime/sandbox/helpers.ts"
import { which } from "../../src/util/env.ts"
import { tempDir } from "./helpers.ts"

const TOKEN = "gho_decoy-token"
const GIT = which("git", process.env.PATH)!
const signal = new AbortController().signal

/** Runs git in `folder` with no config of the machine's. */
function run(folder: string, args: string[], input?: Buffer | string) {
  const env = {
    PATH: "/usr/bin:/bin:/usr/local/bin", HOME: "/var/empty", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  }
  return spawnSync(GIT, args, { cwd: folder, env, input, maxBuffer: 1 << 28 })
}
function git(folder: string, ...args: string[]): string {
  const { status, stdout, stderr } = run(folder, args)
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`)
  return stdout.toString().trim()
}
function commit(folder: string, name: string): string {
  fs.writeFileSync(path.join(folder, name), name)
  git(folder, "add", name)
  git(folder, "commit", "-q", "-m", `Add ${name}`)
  return git(folder, "rev-parse", "HEAD")
}

/** acme/shop on a stand-in GitHub, a clone of it, and a desk that pushes from the clone. */
function setup() {
  const root = tempDir()
  const [remote, folder] = [path.join(root, "remote.git"), path.join(root, "work")]
  fs.mkdirSync(remote)
  git(remote, "init", "-q", "--bare", "-b", "main")
  git(root, "clone", "-q", remote, folder)
  git(folder, "checkout", "-q", "-B", "main")
  const base = commit(folder, "base.txt")
  git(folder, "push", "-q", "origin", "main")
  const sent: { url: string; init: RequestInit }[] = []
  const desk = new GithubDesk({
    repository: () => "acme/shop",
    token: async () => TOKEN,
    handle: "engineer",
    git: GIT,
    pack: async (id, have) => {
      const [sh, ...args] = packCommand(id)
      const made = spawnSync(sh!, args, {
        cwd: folder, input: have.map((each) => `${each}\n`).join(""), env: { PATH: "/usr/bin:/bin" }, maxBuffer: 1 << 28,
      })
      if (made.status !== 0) throw new Error(`pack exited ${made.status}`)
      return made.stdout
    },
    fetch: async (url, init) => {
      sent.push({ url, init })
      if (url === "https://api.github.com/repos/acme/shop") return Response.json({ default_branch: "main" })
      const [, from, to] = /\/compare\/(\w+)\.\.\.(\w+)/.exec(url) ?? []
      if (from !== undefined) {
        const ahead = run(remote, ["merge-base", "--is-ancestor", from, to!]).status === 0
        return Response.json({ status: ahead ? "ahead" : "diverged" })
      }
      if (url === "https://github.com/acme/shop.git/info/refs?service=git-receive-pack") {
        const refs = run(remote, ["receive-pack", "--stateless-rpc", "--advertise-refs", "."]).stdout
        return new Response(Buffer.concat([Buffer.from("001f# service=git-receive-pack\n0000"), refs]))
      }
      if (url === "https://github.com/acme/shop.git/git-receive-pack") {
        const body = Buffer.from(init.body as Uint8Array)
        return new Response(run(remote, ["receive-pack", "--stateless-rpc", "."], body).stdout)
      }
      return Response.json({ number: 9, html_url: "https://github.com/acme/shop/pull/9" }, { status: 201 })
    },
  })
  /** The call as a session makes it: its card is described, a person says Yes, and it runs. */
  const approve = async (args: Record<string, unknown>, target?: GithubTarget) => {
    const card = target ?? (await desk.describe(args, signal))
    const tools = desk.tools((id) => (id === "c1" ? card : null))
    return { card, done: JSON.parse((await tools.github!.call(args, { callId: "c1" })) as string) }
  }
  const at = (branch: string) => git(remote, "rev-parse", branch)
  return { remote, folder, base, desk, sent, approve, at }
}

test("a change is described on its card, then sent as the owner, its text saying who wrote it", async () => {
  const { approve, sent } = setup()
  const args = { method: "POST", path: "pulls", body: { title: "Fix", head: "fix", base: "main", body: "It crashed." } }
  const { card, done } = await approve(args)
  expect(card).toEqual({
    action: "Open a pull request", request: "POST acme/shop/pulls", signed: "By `engineer` through OpenCorp",
  })
  expect(sent.map(({ url, init }) => [init.method, url])).toEqual([["POST", "https://api.github.com/repos/acme/shop/pulls"]])
  const body = JSON.parse(sent[0]!.init.body as string)
  expect(body).toEqual({ ...args.body, body: "It crashed.\n\n---\nBy `engineer` through OpenCorp" })
  expect(done).toMatchObject({ done: "Open a pull request", data: { number: 9 } })
})

test("what a risky change does is named: a merge, a deleted branch, the settings, the repository itself", async () => {
  const { desk } = setup()
  const says = async (method: string, at: string) => (await desk.describe({ method, path: at }, signal)).action
  expect(await says("PUT", "pulls/7/merge")).toBe("Merge pull request #7")
  expect(await says("DELETE", "git/refs/heads/fix/login")).toBe("Delete branch fix/login")
  expect(await says("PATCH", "")).toBe("Change the repository's settings")
  expect(await says("DELETE", "")).toBe("Delete the whole repository")
  expect(await says("PUT", "branches/main/protection")).toBe("Change something on GitHub")
})

test("only a push that drops nothing off the default branch, a new pull request and a comment are everyday, here alone", async () => {
  const { desk, folder, base } = setup()
  const every = async (args: Record<string, unknown>) => desk.everyday(args, await desk.describe(args, signal))
  const write = (method: string, at: string, more = {}) => every({ method, path: at, ...more })
  const to = commit(folder, "a.txt")
  expect(await every({ push: { branch: "fix", commit: to } })).toBe(true)
  expect(await write("POST", "pulls")).toBe(true)
  expect(await write("POST", "issues/7/comments")).toBe(true)
  expect(await write("POST", "pulls/7/comments", { repository: "Acme/Shop" })).toBe(true)
  expect(await every({ push: { branch: "main", commit: to } })).toBe(false)
  expect(await write("POST", "pulls", { repository: "acme/other" })).toBe(false)
  for (const [method, at] of [
    ["PUT", "pulls/7/merge"], ["DELETE", "issues/comments/7"], ["PATCH", "issues/7"], ["POST", "issues"],
    ["POST", "pulls/7/reviews"], ["PATCH", ""], ["POST", "git/refs"], ["POST", "releases"], ["POST", "commits/x/comments"],
  ] as const) expect([at, await write(method, at)]).toEqual([at, false])
  git(folder, "push", "-q", "origin", `${to}:refs/heads/fix`)
  expect(await every({ push: { branch: "fix", commit: base, force: true } })).toBe(false)
})

test("a change or a push nobody approved, or one sent again, isn't done", async () => {
  const { desk, folder, sent } = setup()
  const push = { push: { branch: "fix", commit: commit(folder, "a.txt") } }
  for (const args of [{ method: "POST", path: "issues", body: { title: "x" } }, { method: "post", path: "issues" }, push]) {
    await expect(desk.tools(() => null).github!.call(args, { callId: "c1" }) as Promise<unknown>).rejects.toThrow("needs a person's Yes")
  }
  const card = await desk.describe(push, signal)
  sent.length = 0
  await expect(desk.tools(() => card).github!.call(push, { callId: "c1", attempt: 2 }) as Promise<unknown>).rejects.toThrow("not sent again")
  expect(sent).toEqual([])
})

test("a change out of the repository, or one GitHub answers with a credential, has no card", async () => {
  const { desk } = setup()
  for (const at of ["../../user", "issues//7", "actions/runners/registration-token"]) {
    await expect(desk.describe({ method: "POST", path: at }, signal)).rejects.toThrow(RangeError)
  }
  await expect(desk.describe({ method: "TRACE", path: "issues" }, signal)).rejects.toThrow("method")
  await expect(desk.describe({ method: "POST", path: "issues", push: {} }, signal)).rejects.toThrow("push alone")
})

test("a new branch is pushed, its card naming its commits, and the token is only in a header", async () => {
  const { folder, approve, at, sent } = setup()
  commit(folder, "a.txt")
  const to = commit(folder, "b.txt")
  const { card, done } = await approve({ push: { branch: "fix", commit: to } })
  expect(card).toMatchObject({ action: "Push a new branch", repository: "acme/shop", branch: "fix", from: null, to, adds: 2 })
  expect(card.commits).toEqual([`${to.slice(0, 7)} Add b.txt`, expect.stringMatching(/^\w{7} Add a.txt$/)])
  expect(at("fix")).toBe(to)
  expect(done).toMatchObject({ branch: "fix", to })
  expect(sent.map(({ url }) => url).join(" ")).not.toContain(TOKEN)
  expect(JSON.stringify([card, done])).not.toContain(TOKEN)
})

test("a push to the default branch says so, and one that adds nothing new GitHub lacks still makes its branch", async () => {
  const { folder, base, approve, at } = setup()
  const to = commit(folder, "a.txt")
  expect((await approve({ push: { branch: "main", commit: to } })).card).toMatchObject({ action: "Push", default_branch: true, from: base })
  expect(at("main")).toBe(to)
  expect((await approve({ push: { branch: "copy", commit: base } })).card).toMatchObject({ adds: 0, commits: [] })
  expect(at("copy")).toBe(base)
})

test("a push that drops commits is refused without force, and with it its card says so", async () => {
  const { folder, base, desk, approve, at } = setup()
  git(folder, "push", "-q", "origin", `${commit(folder, "theirs.txt")}:refs/heads/main`)
  git(folder, "reset", "-q", "--hard", base)
  const mine = commit(folder, "mine.txt")
  await expect(desk.describe({ push: { branch: "main", commit: mine } }, signal)).rejects.toThrow("would drop")
  const { card } = await approve({ push: { branch: "main", commit: mine, force: true } })
  expect(card.action).toBe("Force-push, dropping commits the branch has now")
  expect(at("main")).toBe(mine)
})

test("a branch already merged elsewhere takes a push that builds on the merge", async () => {
  const { folder, desk } = setup()
  const fix = commit(folder, "fix.txt")
  git(folder, "push", "-q", "origin", `${fix}:refs/heads/fix`)
  git(folder, "push", "-q", "origin", `${commit(folder, "later.txt")}:refs/heads/main`)
  const card = await desk.describe({ push: { branch: "fix", commit: commit(folder, "more.txt") } }, signal)
  expect(card).toMatchObject({ action: "Push", from: fix, adds: 1 })
})

test("a forged commit in the folder can't pass a force push off as a plain one", async () => {
  const { folder, base, desk } = setup()
  const theirs = commit(folder, "theirs.txt")
  git(folder, "push", "-q", "origin", `${theirs}:refs/heads/main`)
  git(folder, "reset", "-q", "--hard", base)
  const side = commit(folder, "side.txt")
  git(folder, "push", "-q", "origin", `${side}:refs/heads/side`)
  const mine = commit(folder, "mine.txt")
  // `side` again, under its own name, now claiming to build on what main holds.
  const lie = git(folder, "cat-file", "commit", side).replace(`parent ${base}`, `parent ${theirs}`)
  const forged = run(folder, ["hash-object", "-t", "commit", "-w", "--stdin"], `${lie}\n`).stdout.toString().trim()
  const file = (id: string) => path.join(folder, ".git/objects", id.slice(0, 2), id.slice(2))
  fs.chmodSync(file(side), 0o644)
  fs.copyFileSync(file(forged), file(side))
  expect(run(folder, ["merge-base", "--is-ancestor", theirs, mine]).status).toBe(0)
  await expect(desk.describe({ push: { branch: "main", commit: mine } }, signal)).rejects.toThrow("would drop")
})

test("a Yes covers only what its card said: a branch that moved since isn't overwritten", async () => {
  const { folder, base, desk, approve, at } = setup()
  const mine = commit(folder, "mine.txt")
  const args = { push: { branch: "main", commit: mine, force: true } }
  const card = await desk.describe(args, signal)
  git(folder, "checkout", "-q", "-b", "other", base)
  const theirs = commit(folder, "theirs.txt")
  git(folder, "push", "-q", "origin", "other:main")
  await expect(approve(args, card)).rejects.toThrow("changed since the Yes")
  expect(at("main")).toBe(theirs)
})

test("GitHub's refusal of a push is told in its words", async () => {
  const { remote, folder, approve, at, base } = setup()
  git(remote, "config", "receive.denyNonFastForwards", "true")
  git(folder, "commit", "-q", "--amend", "-m", "other")
  const args = { push: { branch: "main", commit: git(folder, "rev-parse", "HEAD"), force: true } }
  await expect(approve(args)).rejects.toThrow("GitHub refused the push: non-fast-forward")
  expect(at("main")).toBe(base)
})

test("a card's commits stay short enough to show whole, however they are written", async () => {
  const { folder, desk } = setup()
  for (let i = 0; i < 12; i++) git(folder, "commit", "-q", "--allow-empty", "-m", "sửa lỗi đăng nhập ".repeat(8))
  const card = await desk.describe({ push: { branch: "fix", commit: git(folder, "rev-parse", "HEAD") } }, signal)
  const shown = JSON.stringify(card).replace(/[^\x20-\x7e]/g, "      ").length
  expect(shown).toBeLessThan(4000)
  expect((card.commits as string[]).length + (card.not_shown as number)).toBe(12)
})

test("a branch is named as git names one", () => {
  for (const name of ["fix-login", "dev/github/publish", "v1.2"]) expect(branchName(name)).toBe(name)
  for (const name of ["", "-f", "a..b", "a b", "refs/heads/x", "a.lock", "/a", "a/", "a\0b", "a\nb", "@", "a:b", 7, null]) {
    expect(() => branchName(name)).toThrow(RangeError)
  }
})

test.skipIf(!sandboxAvailable())("the folder's commits are packed in the employee's sandbox", async () => {
  const policy = makePolicy().make({})
  const ws = policy.workspace
  git(ws, "init", "-q", "-b", "main")
  const base = commit(ws, "base.txt")
  const to = commit(ws, "a.txt")
  const pack = (id: string, have: string[]) => packed((argv, options) => sandboxed(policy, argv, options), id, have, signal)
  const own = await packedCommits(GIT, await pack(to, [base, "f".repeat(40)]), signal)
  expect([...own]).toEqual([[to, { parents: [base], subject: "Add a.txt" }]])
  expect((await packedCommits(GIT, await pack(to, [to]), signal)).size).toBe(0)
  await expect(pack("f".repeat(40), [])).rejects.toThrow("no such commit")
})
