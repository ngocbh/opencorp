---
title: "Check and run"
description: "Check the office with opencorp doctor, and start or restart it."
---

`opencorp doctor` checks the office, its service, the provider, the sandbox, Codex, Claude Code, HQ
and the web app, and says how to fix what it finds. `opencorp start` starts the office if it isn't running;
`opencorp restart` restarts it.

Doctor prints one line per check: ✓ when it passes, ⚠ for a warning and ✗ for a failure. It exits 1
when any check fails. On a terminal the marks are coloured, unless `NO_COLOR` is set or `TERM` is
`dumb`. With an office home but no company yet, its report starts like this:

```plaintext
✓ home         /home/you/.opencorp
✗ company      no company repo at /home/you/.opencorp/company; run `opencorp init` to create one, or `opencorp onboard --from URL` to join one
⚠ provider     no model connection; `opencorp onboard` asks for one
```

Yian reads only the run-log schema it writes, 48 in this OpenCorp, so an update can leave run logs the
office can't read, and doctor warns how many there are. The office still starts: Run Logs names such a
log's schema but can't show it, and its session starts over at its next message, without that history.
There's no migration, so a company whose logs are of schema 47 or earlier starts clean. Run
`opencorp offboard`, then:

- `opencorp onboard` for a company offboard kept, because some of its work isn't pushed;
- `opencorp onboard --from URL` for a company you pushed;
- `opencorp init` for a new company.

Going back to an older OpenCorp leaves logs of a later schema, which doctor counts too: update OpenCorp
(run the installer again), then `opencorp restart`, and the office reads them again.

The office keeps every model connection, with its key or ChatGPT sign-in, in one file,
`office/connections/auth.json`, and `opencorp hq` keeps the learning model's in
`hq/connections/auth.json`. An older OpenCorp kept them in other files, which this one doesn't
read; doctor names any left behind. To move on, start clean as above, then add your keys again
(`opencorp init` and `opencorp onboard` ask for the office's, `/connect` adds the others) and sign in to ChatGPT again.
Delete the old files: they may still hold a key.

A sign-in is checked in a `.pending-` folder beside the store before it's saved. One that a crash
cut off leaves its folder, with the key or tokens in it. The office removes these when it starts,
and `opencorp hq` removes hq's; doctor names any it finds, and they're safe to delete.

Your company repo keeps its own copy of the flows your employees' chats run, in `shared/flows/`, as `opencorp init`
wrote them; an update doesn't change them. To take an update's flows, start a new company as above, or copy
`packages/office/src/company/template/shared/flows/` from OpenCorp's repo into your company repo and commit them. A
chat on flows whose `model` input takes no connection keeps the model it started on, and `/model` is refused. "Chat
about this", the profile manager and an employee's answer to another employee run OpenCorp's own flows, which an update
brings and your company repo never holds: a copy there, edited or not, never runs.

OpenCorp needs Codex 0.167.0 or later. For an older one doctor fails and says to update Codex:
`npm install -g @openai/codex@latest` (or `brew upgrade codex`), then `opencorp doctor`. With Codex
signed in, doctor also starts a thread under an employee's permission, checks that Codex can use
it, and runs one command in Codex's sandbox under that permission, without running a model turn. So
a Codex whose sandbox can't run its commands fails here, saying what Codex said, and not at your
employee's first command. A Codex from Codex's own installer works too (see
[What an employee may touch](/instruments/#what-an-employee-may-touch)). Doctor warns about each
project you trust in Codex whose own `.codex/config.toml` Codex would load: your employees' Codex
sessions won't start there.

OpenCorp needs Claude Code 2.1.325 or later. For an older one doctor fails and says to update it:
`claude update` (or `brew upgrade claude-code`, or
`npm install -g @anthropic-ai/claude-code@latest`), then `opencorp doctor`. Doctor also starts
Claude Code as an employee's session starts it, under their permission, and reads its sign-in,
without sending it a message. Signed out is a warning: run `claude` and sign in with `/login`.
Claude Code runs only inside its own sandbox, so doctor fails when that sandbox can't start; on
Linux, install `bubblewrap` and `socat`. The office finds `socat` on its `PATH` when it starts, or
where `OPENCORP_SOCAT_BIN` points, and doctor fails when it finds none. Doctor runs no command in
that sandbox, so one that starts but fails on a command shows only when your employee runs one.

For each employee you allow MCP servers, doctor lists those servers and whether Codex and Claude Code define each,
by name only, and warns when a harness the employee uses doesn't ([MCP servers](/instruments/#mcp-servers),
[Give an employee GitHub](/github/)).

When an employee is granted [the browser](/instruments/#the-browser), doctor starts it in its sandbox and opens a
blank page. It warns when the browser isn't installed (run `opencorp browser install`), when Linux lacks a program
its route needs or a system library Chromium needs, naming each, or when it doesn't start, with what it said.

For employees who [use your GitHub account](/github/#let-an-employee-use-your-account), doctor names them
and the account, and warns when the GitHub CLI is missing or signed out, or when your sign-in holds more than a plain
`gh auth login` asks for.

On Linux, when `kernel.yama.ptrace_scope` is 0, or the kernel has no Yama, any program of yours can
read the memory of another. A program your employee's command starts could then read the shell it runs
in, including the values OpenCorp uses to tell when a command there ends, and fake them: while the
shell itself holds its terminal, OpenCorp would take a command as ended while it still runs. The
sandbox stops that: its seccomp filter refuses `ptrace` and `process_vm_readv`, and the shell, the
`od` that makes its values in `sh`, and `ssh` run from copies no one can read, so no other program in
the sandbox can open their memory. A program of yours outside the sandbox still can. Doctor says so,
and warns when the sandbox doesn't run, can't load its filter, or its probe finds that memory open (as
where `fs.suid_dumpable` is 1). Then set the scope to 1 with `sudo sysctl kernel.yama.ptrace_scope=1`,
and add `kernel.yama.ptrace_scope = 1` to a file in `/etc/sysctl.d/` to keep it. Set it anyway to keep
the memory of the other programs you run in the shell, which may read a password, from what your
employee's command leaves running: the sandbox can't seal them.

On Linux, the sandbox stops a program from typing into its terminal (the `TIOCSTI` call) with a seccomp
filter. Doctor warns when the sandbox doesn't run or can't load that filter (a kernel without seccomp)
and the kernel allows the call: then a program your employee's command leaves running
can type into what you run in their terminal, your `ssh` included. On Linux 6.2 or later, turn the call
off with `sudo sysctl dev.tty.legacy_tiocsti=0`, and add `dev.tty.legacy_tiocsti = 0` to a file in
`/etc/sysctl.d/` to keep it.

When an employee has `read: system`, or anyone has a `deny_read` path
([What an employee may touch](/instruments/#what-an-employee-may-touch)), doctor checks that the hidden
paths stay closed. It runs a command as that employee's shell would and tries each hidden path
that exists on your machine: the built-in credential list, the office's own files, and your `deny_read`
paths. It fails when one opens, and names it.

Codex and Claude Code run as you. Doctor fails, without running it, a Codex or Claude Code that
someone else could change: one the group or others may write, or one in a folder an employee may
write.
