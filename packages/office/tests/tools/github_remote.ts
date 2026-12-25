/** A stand-in for the git side of a repository on GitHub, served by git's own receive-pack from a bare repository in a
 *  temp folder. */
import { spawnSync } from "node:child_process"
import type { GithubHost } from "../../src/tools/github.ts"
import { packCommand } from "../../src/tools/github_push.ts"
import { which } from "../../src/util/env.ts"

export const GIT = which("git", process.env.PATH)!

/** Runs git in `folder` with no config of the machine's. */
export function run(folder: string, args: string[], input?: Buffer | string) {
  const env = {
    PATH: "/usr/bin:/bin:/usr/local/bin", HOME: "/var/empty", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  }
  return spawnSync(GIT, args, { cwd: folder, env, input, maxBuffer: 1 << 28 })
}
/** What git prints in `folder`; throws when it fails. */
export function git(folder: string, ...args: string[]): string {
  const { status, stdout, stderr } = run(folder, args)
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`)
  return stdout.toString().trim()
}

/** `GithubHost.pack` for the checkout `folder`, with no sandbox. */
export function packFrom(folder: string): NonNullable<GithubHost["pack"]> {
  return async (id, have) => {
    const [sh, ...args] = packCommand(id)
    const made = spawnSync(sh!, args, {
      cwd: folder, input: have.map((each) => `${each}\n`).join(""), env: { PATH: "/usr/bin:/bin" }, maxBuffer: 1 << 28,
    })
    if (made.status !== 0) throw new Error(`pack exited ${made.status}`)
    return made.stdout
  }
}

/** GitHub's reply to a request a push makes of `repository`, whose commits are in the bare repository `remote` and whose
 *  default branch is main; null for any other request. */
export function gitReply(remote: string, repository: string, url: string, init: RequestInit): Response | null {
  if (url === `https://api.github.com/repos/${repository}`) return Response.json({ default_branch: "main" })
  const [, from, to] = /\/compare\/(\w+)\.\.\.(\w+)/.exec(url) ?? []
  if (from !== undefined) {
    const ahead = run(remote, ["merge-base", "--is-ancestor", from, to!]).status === 0
    return Response.json({ status: ahead ? "ahead" : "diverged" })
  }
  if (url === `https://github.com/${repository}.git/info/refs?service=git-receive-pack`) {
    const refs = run(remote, ["receive-pack", "--stateless-rpc", "--advertise-refs", "."]).stdout
    return new Response(Buffer.concat([Buffer.from("001f# service=git-receive-pack\n0000"), refs]))
  }
  if (url === `https://github.com/${repository}.git/git-receive-pack`) {
    const body = Buffer.from(init.body as Uint8Array)
    return new Response(run(remote, ["receive-pack", "--stateless-rpc", "."], body).stdout)
  }
  return null
}
