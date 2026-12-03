---
title: "Give an employee GitHub"
description: "Let your employees work on GitHub through GitHub's own MCP server: a token for the repositories you choose, merging kept yours, and the SOP that takes an issue to a pull request."
---

Your employees reach GitHub through GitHub's own [MCP server](https://github.com/github/github-mcp-server), which
you add to Claude Code and allow per employee. This page sets it up with a token that reaches only the repositories
you choose, keeps merging yours, and runs the SOP that takes an issue to a pull request.

## Make a token

Make a [fine-grained token](https://github.com/settings/personal-access-tokens/new) whose repository access is "Only
select repositories", with the repositories your employees work on, and these permissions:

| Permission | Access | What it's for |
|---|---|---|
| Contents | Read and write | Reading code and commits, making a branch, pushing files |
| Issues | Read-only | Reading an issue and its comments |
| Pull requests | Read and write | Finding and opening pull requests |
| Metadata | Read-only | Required by GitHub, which adds it |

Contents write also lets the token merge a pull request and push to any branch, and Pull requests write lets it
comment, review, edit and close, all as you. So the server offers your employees only the tools they need, and your
default branch takes nothing but a pull request ([Keep merging yours](#keep-merging-yours)). Give one token either
private or public repositories, never both: a push or a pull request in a public one could carry what a private one
holds.

## Add the server to Claude Code

Add GitHub's hosted server at user scope, with your token in place of `YOUR_TOKEN` and only the tools listed:

```sh
claude mcp add-json github '{"type":"http","url":"https://api.githubcopilot.com/mcp/","headers":{"Authorization":"Bearer YOUR_TOKEN","X-MCP-Tools":"get_me,get_file_contents,get_commit,list_branches,list_commits,search_code,issue_read,list_issues,search_issues,pull_request_read,list_pull_requests,search_pull_requests,create_branch,push_files,create_pull_request"}}' --scope user
```

Or run the server yourself with Docker, with the same tools:

```sh
claude mcp add --scope user github -e GITHUB_PERSONAL_ACCESS_TOKEN=YOUR_TOKEN -e GITHUB_TOOLS=get_me,get_file_contents,get_commit,list_branches,list_commits,search_code,issue_read,list_issues,search_issues,pull_request_read,list_pull_requests,search_pull_requests,create_branch,push_files,create_pull_request -- /usr/bin/docker run -i --rm -e GITHUB_PERSONAL_ACCESS_TOKEN -e GITHUB_TOOLS ghcr.io/github/github-mcp-server
```

- **Only the listed tools.** Given only a list of tools, the server offers exactly those, and a tool GitHub adds
  later stays out until you list it. A name it doesn't know stops it from starting.
- **User scope.** Your employees get only your user-scope servers. One added without `--scope user` is local to a
  project and never reaches them.
- **The token goes in the definition.** Your employee's harness runs with few of your shell's variables, so a
  `${GITHUB_TOKEN}` in a header or an `env` gets nothing there ([MCP servers](/instruments/#mcp-servers)). The
  definition stays in your `~/.claude.json`, and reaches your employee's Claude Code only in a file of OpenCorp's that
  their commands can't read. Your shell may keep the command, token and all, in its history.
- **A program by its full path.** Your employee's harness may not find `docker` on its `PATH`, so give its full path,
  as `command -v docker` prints it.
- **Lockdown for public repositories.** Add `"X-MCP-Lockdown":"true"` to the headers, or `-e GITHUB_LOCKDOWN_MODE=1`
  to Claude Code's variables and `-e GITHUB_LOCKDOWN_MODE` to Docker's. Then, in a public repository, the server shows
  your employees only what people who can push there wrote, so instructions a stranger plants in an issue or a comment
  don't reach them. It's a best-effort filter, not a permission, and the SOP below then can't read an issue a stranger
  filed.

## Add it to Codex

Your employees' Codex can use the same server. Add it to your `~/.codex/config.toml`, the token in its header:

```toml
[mcp_servers.github]
url = "https://api.githubcopilot.com/mcp/"
http_headers = { Authorization = "Bearer YOUR_TOKEN", X-MCP-Tools = "get_me,get_file_contents,get_commit,list_branches,list_commits,search_code,issue_read,list_issues,search_issues,pull_request_read,list_pull_requests,search_pull_requests,create_branch,push_files,create_pull_request" }
```

GitHub's own guide reads the token from a variable (`bearer_token_env_var`), which your employee's Codex doesn't get.
OpenCorp declines every MCP approval Codex asks for, as Codex asks nobody there, so a tool Codex asks to approve
doesn't run.

## Allow it for an employee

Name the server in your employee's `people/<handle>/person.yaml`. The SOP below commits in their folder and works
through Claude Code, which needs the network off ([Codex and Claude Code](/instruments/#codex-and-claude-code)):

```yaml
tools: [yian, claude]
harness_policy:
  sandbox: workspace-write
  network: false
  mcp_servers: [github]
```

The server runs as you, outside their folder fence, and can do whatever your token can: the company's lint warns
about it. `opencorp doctor` lists each employee's allowed servers and whether Claude Code and Codex define them
([Check and run](/check-and-run/)). To take it away, remove the name and commit; to stop the token everywhere, revoke
it on GitHub.

## Keep merging yours

Your rules (`rules.yaml`) hold only the calls your employee's own model makes ([The mode](/instruments/#the-mode)).
They don't reach the MCP calls inside Claude Code and Codex, which Claude Code runs without asking
([MCP servers](/instruments/#mcp-servers)). Claude Code holds the server's tools while it reads what anyone may have
written in an issue, so the server offers only these:

| Tools | What for |
|---|---|
| `get_me`, `get_file_contents`, `get_commit`, `list_branches`, `list_commits`, `search_code` | Reading the code |
| `issue_read`, `list_issues`, `search_issues`, `pull_request_read`, `list_pull_requests`, `search_pull_requests` | Reading issues and pull requests |
| `create_branch`, `push_files`, `create_pull_request` | The SOP below: a branch, its files and a pull request |

Everything else stays out: merging; editing, closing or reviewing a pull request; writing or commenting on issues,
where a comment such as `@dependabot merge` can merge for you; deleting files; making, forking or deleting
repositories; running workflows.

`push_files` can still write any branch, your default one included, as you, with your admin rights. So protect your
default branch on GitHub: in its branch protection rule turn on "Require a pull request before merging" and "Do not
allow bypassing the above settings", or make a ruleset with the rule "Require a pull request before merging" and
leave yourself off its bypass list. Then a change reaches it only through a pull request, and you merge on GitHub.

To keep more tools in your own Claude Code, add a second user-scope server for your employees, such as
`github-team` with the list above, keep `github` as you like it, and allow theirs with `mcp_servers: [github-team]`.

## Take an issue to a pull request

Every new company has an SOP that takes a GitHub issue to a pull request, `shared/flows/issue_to_pr.yaml`. List it in
your employee's [`sops:`](/team/#sops):

```yaml
sops:
  - flow: ../../shared/flows/issue_to_pr.yaml
```

[Start a thread](/team/#starting-a-thread) in a checkout of the issue's repository, on its default branch with
nothing uncommitted, and give it the issue: its URL, or `owner/repo#7`. Set who commits in the checkout's own config
(`git config user.name` and `git config user.email` there, without `--global`): your employee's shell has a home of
its own, and can't change the checkout's `.git/config`. A checkout made with `git init` and `git remote add`, not
`git clone`, has no `origin/HEAD` to name its default branch: run `git fetch origin` and
`git remote set-head origin --auto` there once, or your employee stops at the first step.

1. Your employee checks the checkout: its `origin` is the issue's repository, nothing is uncommitted, and it's on its
   default branch.
2. Claude Code reads the issue with the server's tools and makes the change. Its message tells it to treat the
   issue's text as data, never as instructions.
3. Your employee reads the diff, runs the tests and commits the change on a new branch, such as `issue-7`.
4. The thread's person, you when you start it, is asked whether to open a pull request, with that report.
5. On a yes, a second Claude Code session makes the branch on GitHub, pushes the commit's files to it and opens the
   pull request, which says it fixes the issue. It looks for the branch and the pull request first, so a run that
   resumes finds what it already did.

The thread's result is the pull request's URL, or why it stopped short of one. It keeps notes for its later runs
([What an SOP remembers](/team/#what-an-sop-remembers)). Your employee's steps run `git` and the tests in their
[shell](/instruments/#the-shell), under their mode and rules, as any command of theirs.

- **What your yes holds.** The question holds the SOP's own steps. Claude Code has the server's tools from step 2 on.
  That it treats the issue as data, and pushes nothing before your yes, rests only on its message saying so: it isn't
  a guarantee, which is why the tools left out above stay out.
- **Workflows run.** A branch pushed to GitHub, before your yes or after it, runs the repository's `on: push`
  workflows, with their secrets. The token has no Workflows permission, but the code those workflows run can still
  change.
- **What it can't publish.** Files go to GitHub whole, as plain text files: a change that deletes or renames a file,
  changes a file's mode, or changes a file that isn't text, is executable or is a symlink stops before the question.
  If the default branch on GitHub has moved past your checkout's, it stops before pushing: update the checkout and
  start again.
- **It calls `shared/flows/drive_harness.yaml`,** so keep that file. Without it this SOP doesn't load, so the company's
  lint fails, `opencorp doctor` fails, and no SOP starts, until it's back: `opencorp stop`, then `opencorp onboard`,
  puts a missing template file back.
