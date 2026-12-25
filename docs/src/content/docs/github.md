---
title: "Give an employee GitHub"
description: "Let an employee work on GitHub with your account, asking you before a change you didn't ask for, or let each employee work on GitHub as itself, through its own GitHub MCP server, merging only the pull requests you approve, and run the SOP that takes an issue to a pull request."
---

An employee can work on GitHub with your account, through OpenCorp's own tool, which asks you before a change you
didn't ask for. Or give it an account of its own:

## Let an employee use your account

Add `github` to the employee's `tools` in `people/<handle>/person.yaml`, and commit. Nobody has it until you do:

```yaml
tools: [yian, github]
```

Your employee then has a `github` tool in their chats that start after the commit. It reads issues, pull requests,
comments, code, commits and check results. It also pushes commits and changes whatever your account can change in a
repository, from a comment to a merge, a force push or the settings, when you ask for it or say Yes to its card.

- **Sign in once.** The office uses the sign-in of the [GitHub CLI](https://cli.github.com/) on its machine: install
  `gh`, run `gh auth login`, then `opencorp restart`. `opencorp doctor` says who acts as you and whether it works.
- **Your token stays with the office.** The office sends each request itself, and never passes the token to your
  employee, their terminal, Codex or Claude Code.
- **The folder's repository.** Your employee reads the repository that the folder's `origin` names on github.com. When
  they name a repository, a card asks you first.
- **Its card.** It names the action and the repository, such as `Merge pull request #7`, and what is sent.
  For a push it names the branch, whether it's the default one, the commits, and whether the push drops commits the
  branch has now. Your Yes covers that one change: if the branch moves meanwhile, nothing is pushed. An allow rule
  doesn't skip the card, and in `dontAsk` changes are refused.
- **Pushing.** Your employee commits in the folder and pushes with this tool. `git push` in their shell isn't signed
  in. A push sends commits only: no tags, and no files kept in Git LFS.
- **Who wrote it.** A pull request, an issue, a comment or a review ends with "By `<handle>` through OpenCorp", as GitHub
  shows it as yours.
- **What it can't do.** Anything outside a repository, such as making one, and anything GitHub answers with a
  credential, such as adding a runner. An SOP's own steps can't make a change either, only its agents, with a card.
- **Main flow.** The tool shows only if the employee's main flow grants it. If your company's `shared/flows/chat.yaml`
  has no `github` in its agent's `tools`, add it; the company's lint warns when it's missing.

### When it asks you

In a chat in `auto`, asking for a change is your Yes to it. [Auto's check](/instruments/#the-mode) reads your own
messages and the exact change, and a card asks you unless you asked for it:

| Change | Runs with no card when |
|---|---|
| A push to a branch other than the default one, a new pull request, or a comment, on the folder's repository | You asked for it: "fix this and open a pull request" covers the push too |
| Anything else: a push to the default branch, a force push, a delete, a merge, a review, a setting, another repository | You named the action and what it acts on: "merge #7", "force-push `fix-login`" |

- **What doesn't count.** "Fix this bug" asks for no pull request, and "clean up the repo" names nothing. Nor does what
  your employee, another person or an issue says, or a "yes" to your employee's question: only what you write as a
  message.
- **Once each.** "Merge #7" covers one merge. What you said before you pressed Esc, or said No to a change, no longer
  counts.
- **When it's unsure, it asks.** The check is a model's judgment, so it can be wrong. To see every change first, use
  `default` or `ask`, or add an ask rule for `host github`, which asks before reads too.
- **Side chats and SOPs** ask before every change.

## Give an employee its own account

Each of your employees works on GitHub as itself, through its own copy of GitHub's
[MCP server](https://github.com/github/github-mcp-server), which you add to Claude Code or Codex and allow for that
employee alone. Your employee opens and merges pull requests, and GitHub merges none until you approve it. The rest of
this page sets that up and runs the SOP that takes an issue to a pull request.

## Give each employee an account and a token

Each employee needs a GitHub account of its own, a machine user such as `acme-thanh`. GitHub never lets a pull
request's author approve it, so with a token of yours your employee's pull requests would be yours, and you couldn't
approve them.

1. Make the account, and give it the Write role on the repositories it works on, as a collaborator or through a team
   in your organization. Never give it Admin, which can change the rules in
   [Merging needs your approval](#merging-needs-your-approval).
2. Signed in as that account, make a [fine-grained token](https://github.com/settings/personal-access-tokens/new)
   whose repository access is "Only select repositories", with those repositories, and these permissions:

| Permission | Access | What it's for |
|---|---|---|
| Contents | Read and write | Reading code and commits, making a branch, pushing files, merging |
| Pull requests | Read and write | Finding and opening pull requests |
| Issues | Read-only, or Read and write for comments | Reading an issue and its comments |
| Metadata | Read-only | Required by GitHub, which adds it |

If the token's page doesn't offer a repository, as for one of your personal account's where the employee is a
collaborator, make a classic token with the `repo` scope instead: it reaches only what the account can.

Contents write lets the token push to any branch and merge, and Pull requests write lets it comment, review, edit and
close. So the server offers your employee only the tools it needs, and your default branch takes nothing but a pull
request you approved. Give one token either private or public repositories, never both: a push or a pull request in a
public one could carry what a private one holds.

## Add each employee's server

Add one server per employee, named `github-<handle>`, such as `github-thanh` for `@thanh`: letters, digits, `-` and
`_`, with no `__`. Add GitHub's hosted server to Claude Code at user scope, with that employee's token in place of
`THANH_TOKEN` and only the tools listed:

```sh
claude mcp add-json github-thanh '{"type":"http","url":"https://api.githubcopilot.com/mcp/","headers":{"Authorization":"Bearer THANH_TOKEN","X-MCP-Tools":"get_me,get_file_contents,get_commit,list_branches,list_commits,search_code,issue_read,list_issues,search_issues,pull_request_read,list_pull_requests,search_pull_requests,create_branch,push_files,create_pull_request,merge_pull_request"}}' --scope user
```

Or run the server yourself with Docker, with the same tools:

```sh
claude mcp add --scope user github-thanh -e GITHUB_PERSONAL_ACCESS_TOKEN=THANH_TOKEN -e GITHUB_TOOLS=get_me,get_file_contents,get_commit,list_branches,list_commits,search_code,issue_read,list_issues,search_issues,pull_request_read,list_pull_requests,search_pull_requests,create_branch,push_files,create_pull_request,merge_pull_request -- /usr/bin/docker run -i --rm -e GITHUB_PERSONAL_ACCESS_TOKEN -e GITHUB_TOOLS ghcr.io/github/github-mcp-server
```

| Tools | What for |
|---|---|
| `get_me`, `get_file_contents`, `get_commit`, `list_branches`, `list_commits`, `search_code` | Reading the code |
| `issue_read`, `list_issues`, `search_issues`, `pull_request_read`, `list_pull_requests`, `search_pull_requests` | Reading issues and pull requests |
| `create_branch`, `push_files`, `create_pull_request`, `merge_pull_request` | A branch, its files, a pull request, and merging it once you approve |

Claude Code holds these tools while it reads what anyone may have written in an issue, so everything else stays out:
editing, closing or reviewing a pull request; writing or commenting on issues; deleting files; making, forking or
deleting repositories; changing rulesets; running workflows. To let your employee comment, add `add_issue_comment` to
the list and give its token Issues read and write.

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
  your employee only what people who can push there wrote, so instructions a stranger plants in an issue or a comment
  don't reach it. It's a best-effort filter, not a permission, and the SOP below then can't read an issue a stranger
  filed.

## Add it to Codex

Your employee's Codex can use the same server. Add it to your `~/.codex/config.toml`, the token in its header:

```toml
[mcp_servers.github-thanh]
url = "https://api.githubcopilot.com/mcp/"
http_headers = { Authorization = "Bearer THANH_TOKEN", X-MCP-Tools = "get_me,get_file_contents,get_commit,list_branches,list_commits,search_code,issue_read,list_issues,search_issues,pull_request_read,list_pull_requests,search_pull_requests,create_branch,push_files,create_pull_request,merge_pull_request" }
```

GitHub's own guide reads the token from a variable (`bearer_token_env_var`), which your employee's Codex doesn't get.
OpenCorp declines every MCP approval Codex asks for, as Codex asks nobody there, so a tool Codex asks to approve
doesn't run.

## Allow it for its employee only

Name the server in its employee's `people/<handle>/person.yaml`, and in no one else's, so each employee acts as itself
on GitHub. OpenCorp doesn't check this: a server two people list works for both, as one account. The SOP below
commits in their folder and works through [Claude Code](/instruments/#codex-and-claude-code):

```yaml
tools: [yian, claude]
permissions:
  filesystem:
    write: workspace
  network: false
  mcp_servers: [github-thanh]
```

The server runs outside their folder fence and can do whatever its token can: the company's lint warns about it.
`opencorp doctor` lists each employee's allowed servers and whether Claude Code and Codex define them
([Check and run](/check-and-run/)). To take it away, remove the name and commit; to stop the token everywhere, revoke
it on GitHub.

## Merging needs your approval

Your employee may call `merge_pull_request` whenever it likes, and GitHub refuses it until you approve. GitHub enforces
this, not OpenCorp: your rules (`rules.yaml`) don't see the MCP calls inside Codex and Claude Code, only the calls
your employee's own model makes ([The mode](/instruments/#the-mode)), and Claude Code runs those MCP calls without
asking ([MCP servers](/instruments/#mcp-servers)). So set this up on GitHub, for each repository's default branch:

1. Add a `.github/CODEOWNERS` file to it that makes you the owner of every file: `* @your-username`.
2. In the repository's settings, add a ruleset (Rules, then Rulesets) that targets the default branch, with:
   - **Restrict deletions** and **Block force pushes**;
   - **Require a pull request before merging**, with at least one required approval, **Require review from Code
     Owners** and **Dismiss stale pull request approvals when new commits are pushed**;
   - a bypass list that holds only you: the Repository admin role, set to "For pull requests only", while you are
     the only admin. Never add your employees' accounts, or a role or team they hold.

Then your employee's change reaches the default branch only through a pull request you approved after its last commit.
Its push or force push to the branch is refused, an approval from another employee doesn't count, and a commit pushed
after your approval needs a new one. You merge your own pull requests without an approval, as GitHub never lets you
approve your own; to have them reviewed too, leave the bypass list empty and make a second person a code owner.
Rulesets on a private repository need a paid GitHub plan.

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

The thread's result is the pull request's URL, or why it stopped short of one. The pull request then waits for your
approval: review and approve it on GitHub, then ask your employee to merge it, which their Claude Code does with
`merge_pull_request`. The SOP itself merges nothing. It keeps notes for its later runs
([What an SOP remembers](/team/#what-an-sop-remembers)). Your employee's steps run `git` and the tests in their
[shell](/instruments/#the-shell), under their mode and rules, as any command of theirs.

- **What your yes holds.** Your yes opens the pull request; it approves nothing. The question holds the SOP's own
  steps. Claude Code has the server's tools from step 2 on. That it treats the issue as data, and pushes nothing
  before your yes, rests only on its message saying so: it isn't a guarantee, which is why the server offers no tool
  that deletes, and GitHub merges nothing you haven't approved.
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
