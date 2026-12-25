/** A push to GitHub that never runs git in the folder it comes from. That folder is the employee's to write, so what
 *  its `.git` says isn't taken as true: the employee's own sandbox packs the commits, the office reads the pack in an
 *  empty repository of its own, where git names every object by its content again, and sends it over GitHub's git
 *  protocol itself, the token only in a header. */
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Result, RunOptions } from "../runtime/sandbox/run.ts"

/** Sends one request, as `fetch` does. */
export type Send = (url: string, init: RequestInit) => Promise<Response>

/** The most bytes of commits and files one push carries. */
export const MAX_PACK_BYTES = 100_000_000
const MAX_REFS_BYTES = 16_000_000
const NO_COMMIT = "0".repeat(40)
const SHA = /^[0-9a-f]{40}$/

/** `value` as a full commit id. Throws `RangeError` when it isn't. */
export function commitId(value: unknown): string {
  if (typeof value === "string" && SHA.test(value)) return value
  throw new RangeError("push.commit must be a full commit id, as `git rev-parse HEAD` prints it")
}

/** `value` as a branch name. Throws `RangeError` when git wouldn't take it as one. */
export function branchName(value: unknown): string {
  const bad = /[\x00-\x20\x7f~^:?*[\\]|\.\.|\/\/|@\{|^[-/.]|\/\.|[/.]$|\.lock(?:\/|$)|^refs\/|^@$/
  if (typeof value === "string" && value !== "" && value.length <= 200 && !bad.test(value)) return value
  throw new RangeError("push.branch must be a branch name, such as fix-login")
}

/** The text of `reply`, up to `limit` bytes, and whether it had more. */
export async function bounded(reply: Response, limit: number): Promise<{ text: string; more: boolean }> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of reply.body ?? []) {
    chunks.push(chunk)
    size += chunk.length
    if (size > limit) return { text: Buffer.concat(chunks).toString("utf8"), more: true }
  }
  return { text: Buffer.concat(chunks).toString("utf8"), more: false }
}

/** The lines of git's protocol in `text`, in order; null for a flush. Throws when it isn't that. */
function pktLines(text: string): (string | null)[] {
  const bytes = Buffer.from(text, "utf8")
  const lines: (string | null)[] = []
  for (let at = 0; at < bytes.length; ) {
    const head = bytes.toString("latin1", at, at + 4)
    const size = /^[0-9a-f]{4}$/.test(head) ? parseInt(head, 16) : -1
    if (size === 0) lines.push(null)
    else if (size < 4 || at + size > bytes.length) throw new Error("GitHub's answer to git couldn't be read")
    else lines.push(bytes.toString("utf8", at + 4, at + size).replace(/\n$/, ""))
    at += size === 0 ? 4 : size
  }
  return lines
}

function headers(token: string): Record<string, string> {
  return { authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, "user-agent": "git/opencorp" }
}

function gitUrl(repository: string): string {
  return `https://github.com/${repository}.git`
}

/** Throws unless `reply` is a git answer. */
function checkReply(reply: Response): void {
  if (reply.ok) return
  const why = reply.status === 401 || reply.status === 403 || reply.status === 404
    ? "the owner's sign-in may not push there, or there is no such repository"
    : reply.status < 400 ? "a redirect, which a push doesn't follow (a renamed repository)" : "try again"
  throw new Error(`GitHub answered the push with ${reply.status}: ${why}`)
}

/** The branches of `repository` on GitHub, by name, each with its commit. */
export async function remoteBranches(
  repository: string, token: string, send: Send, signal: AbortSignal,
): Promise<Map<string, string>> {
  const reply = await send(`${gitUrl(repository)}/info/refs?service=git-receive-pack`, {
    method: "GET", headers: headers(token), redirect: "manual", signal,
  })
  checkReply(reply)
  const { text, more } = await bounded(reply, MAX_REFS_BYTES)
  if (more) throw new Error("the repository has too many branches to push to from here")
  const [service, ...rest] = pktLines(text)
  if (service !== "# service=git-receive-pack") throw new Error("GitHub's answer to git couldn't be read")
  const branches = new Map<string, string>()
  for (const line of rest) {
    const [, sha, name] = /^([0-9a-f]{40}) refs\/heads\/([^\0]+)/.exec(line ?? "") ?? []
    if (sha !== undefined) branches.set(name!, sha)
  }
  return branches
}

/** Sets `branch` of `repository` from `from` (null: it is new) to `to`, sending `pack`. GitHub refuses it when the
 *  branch is no longer at `from`. Throws with GitHub's words when it refuses. */
export async function sendPack(
  push: { repository: string; branch: string; from: string | null; to: string },
  pack: Buffer, token: string, send: Send, signal: AbortSignal,
): Promise<void> {
  const ref = `refs/heads/${push.branch}`
  const command = Buffer.from(`${push.from ?? NO_COMMIT} ${push.to} ${ref}\0 report-status agent=opencorp`)
  const size = (command.length + 4).toString(16).padStart(4, "0")
  const reply = await send(`${gitUrl(push.repository)}/git-receive-pack`, {
    method: "POST",
    headers: {
      ...headers(token),
      "content-type": "application/x-git-receive-pack-request",
      accept: "application/x-git-receive-pack-result",
    },
    body: new Uint8Array(Buffer.concat([Buffer.from(size), command, Buffer.from("0000"), pack])),
    redirect: "manual",
    signal,
  })
  checkReply(reply)
  const lines = pktLines((await bounded(reply, MAX_REFS_BYTES)).text)
  if (lines.includes("unpack ok") && lines.includes(`ok ${ref}`)) return
  const refused = lines.find((line) => line?.startsWith("ng ") || (line?.startsWith("unpack ") && line !== "unpack ok"))
  const why = refused?.replace(`ng ${ref} `, "").replace(/\s+/g, " ").slice(0, 300) ?? "it didn't say that it took it"
  throw new Error(`GitHub refused the push: ${why}`)
}

/** What the employee's sandbox runs in the folder, `$1` the commit and its input the commits GitHub has: a pack of
 *  what GitHub lacks. What it prints is only ever read as a pack. */
const PACK = `git cat-file -e "$1^{commit}" 2>/dev/null || exit 3
{ printf '%s\\n--not\\n' "$1"; git cat-file --batch-check='%(objectname) %(objecttype)' | sed -n 's/ commit$//p'; } |
git pack-objects --revs --stdout -q --delta-base-offset`

/** The command that packs commit `commit` in the employee's sandbox; its input is one commit GitHub has per line. */
export function packCommand(commit: string): string[] {
  return ["/bin/sh", "-c", PACK, "sh", commit]
}

/** What `commit` in a session's folder needs that GitHub, which has the commits `have`, lacks, as a git pack. `run` runs
 *  a command of the employee's in their sandbox, so nothing in the folder runs or is read as the owner. */
export async function packed(
  run: (argv: readonly string[], options: RunOptions) => Promise<Result>,
  commit: string, have: readonly string[], signal: AbortSignal,
): Promise<Buffer> {
  const stdin = have.map((id) => `${id}\n`).join("")
  const result = await run(packCommand(commit), { stdin, maxOutput: MAX_PACK_BYTES, timeout: 120, signal })
  if (result.exit === 3) throw new RangeError("this folder has no such commit; commit first, and give its full id")
  if (result.truncated) throw new Error("the push is too large to send from here (over 100 MB)")
  if (result.exit !== 0) throw new Error("this folder's commits couldn't be packed: is it a complete git checkout?")
  return result.stdout
}

/** A commit as its own bytes say it. */
export interface Commit {
  readonly parents: readonly string[]
  readonly subject: string
}

/** The commits in `pack`, by id, read by the git at `git` in an empty repository of the office's own. */
export async function packedCommits(git: string, pack: Buffer, signal: AbortSignal): Promise<Map<string, Commit>> {
  const commits = new Map<string, Commit>()
  if (pack.length < 32 || pack.toString("latin1", 0, 4) !== "PACK") throw new Error("the folder's commits couldn't be packed")
  if (pack.readUInt32BE(8) === 0) return commits
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-push-"))
  try {
    const own = (args: string[], input?: Buffer) => ownGit(git, folder, args, signal, input)
    await own(["init", "-q", "--bare", "--template=", "."])
    await own(["index-pack", "--stdin"], pack)
    const all = await own(["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"])
    const ids = all.toString("latin1").split("\n").filter((line) => line.endsWith(" commit")).map((line) => line.slice(0, 40))
    if (ids.length === 0) return commits
    const text = await own(["cat-file", "--batch"], Buffer.from(ids.map((id) => `${id}\n`).join("")))
    for (let at = 0; at < text.length; ) {
      const end = text.indexOf(10, at)
      const [id, , size] = text.toString("latin1", at, end).split(" ")
      const body = text.toString("utf8", end + 1, end + 1 + Number(size))
      const split = body.indexOf("\n\n")
      const head = split < 0 ? body : body.slice(0, split)
      commits.set(id!, {
        parents: [...head.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((match) => match[1]!),
        subject: split < 0 ? "" : body.slice(split + 2).trimStart().split("\n", 1)[0]!,
      })
      at = end + 1 + Number(size) + 1
    }
    return commits
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
  }
}

/** Runs the git at `git` in `folder`, one the office just made, with no config but that folder's. */
function ownGit(git: string, folder: string, args: string[], signal: AbortSignal, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(git, ["--git-dir=.", ...args], {
      cwd: folder,
      env: {
        PATH: path.dirname(git) + ":/usr/bin:/bin", HOME: folder, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdio: ["pipe", "pipe", "ignore"],
      signal,
    })
    const out: Buffer[] = []
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk))
    child.stdin.on("error", () => {}) // git may exit before reading all of it
    child.stdin.end(input)
    child.on("error", reject)
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out))
      else reject(new Error("the folder's commits couldn't be read: they may be damaged"))
    })
  })
}

/** The commits a push to `to` adds, newest first as their parents lead to them, and the commits GitHub has that they
 *  build on. */
export function added(commits: ReadonlyMap<string, Commit>, to: string): { ids: string[]; onto: string[] } {
  const ids = new Set<string>()
  const onto = new Set<string>()
  const next = [to]
  for (let id = next.shift(); id !== undefined; id = next.shift()) {
    const commit = commits.get(id)
    if (commit === undefined) onto.add(id)
    else if (!ids.has(id)) {
      ids.add(id)
      next.push(...commit.parents)
    }
  }
  return { ids: [...ids], onto: [...onto] }
}
