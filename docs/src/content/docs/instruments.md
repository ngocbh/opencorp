---
title: "Instruments and permissions"
description: "The shell, Codex and Claude Code your employees work with: how you watch them, the mode that decides their tool calls, what they may touch, the MCP servers you allow them, and where that stops."
---

Your employees work with three instruments: a shell, Codex and Claude Code. This page says how you watch and steer
each one, how the mode decides each tool call, what an employee's permission lets it touch, and what that permission
doesn't cover.

## The pane

What you open from the picker (↓ at the end of the prompt) shows in one pane to the right of the chat: a shell, a
Codex or Claude Code session, or one of your employee's threads ([follow a thread](/team/#follow-a-thread)). It sits
in a box in the colour of whoever is at the controls, your employee's while they work and yours while you type, and
its header says so: `@thanh is driving`, with a spinner while the shell or the harness works, or `you are driving`.
The box is bright while the pane has your keys and dim while the chat has them.

| Key | What it does |
|---|---|
| ctrl+x ← and ctrl+x →, or a click | Move your keys between the chat and the pane, or show a pane that waits |
| ctrl+x ↑, or a click on the × at the box's top-left corner | Close the pane; Esc does too when it takes no typing |
| ctrl+x ↓ | Open the picker again |
| ctrl+x f | Show the pane full screen, or beside the chat again; the next pane opens the same way. On a card for a command in a shell, with no pane open, open that shell beside the card |

Drag the line between the chat and the pane to resize it, or double-click it to go back to half. One width, kept,
serves every pane. Under 108 columns the pane is full screen while it has your keys; without them it waits rather
than cover what you type, and a line in the chat says so (`shell 2 is open in the pane: ctrl+x → shows it`). A pane
never takes your keys while you type in the prompt or a card.

## The mode

Every tool call your employee's model makes goes through the chat's mode and rules before it runs. A chat starts in
`auto`; Shift+Tab switches it to `default`, `ask`, `dontAsk` and back.

| Call | `auto` | `default` | `ask` | `dontAsk` |
|---|---|---|---|---|
| A shell command or typed line | Runs if read-only or a file operation in the project folder; else Auto's check | Runs if read-only; else asks | Asks | As in `auto`, but refused where it would ask |
| File, company, asset and memory tools | Run | Run | Run | Run |
| Starting a Codex or Claude Code session, or an SOP thread | Runs | Runs | Asks | Runs |
| The [`github` tool](/github/#let-an-employee-use-your-account), on the folder's repository | Runs | Runs | Runs | Runs |
| The `github` tool, on a repository it names | Asks | Asks | Asks | Refused, unless an allow rule covers it |
| A change or a push with the `github` tool | Runs if [you asked for it](/github/#when-it-asks-you) in the chat, or an SOP's steps decide it; else asks, whatever an allow rule says | Asks, whatever an allow rule says | Asks, whatever an allow rule says | Refused |
| A tool module's or an MCP server's tool | Auto's check | Asks | Asks | Refused, unless an allow rule covers it |
| A flow granted to your employee | Runs | Runs | Runs | Runs if an allow rule covers each module and MCP tool it calls |

- **Rules.** The company's `rules.yaml` and your employee's `people/<handle>/rules.yaml` allow, ask or deny. A rule of
  kind `command` or `input` names shell commands or typed lines (`git status *`). One of kind `tool` names a call by
  where its tool comes from, such as `host codex start`, `mcp github create_issue`, `module crm *` or
  `flow drive_harness`; a last `*` stands for one or more words. Starting an SOP thread names the SOP
  (`host sop start fix-bugs`), and `host sop start` names every SOP's start. Deny rules refuse in every mode, then ask
  rules ask, then allow rules run, then the table decides. A rule applies from the next call once it is committed, in a
  reply or an SOP already at work too: each call is decided by the rules at your latest commit, and a held one again
  when its card is answered. A rule doesn't stop a call that already runs, nor one whose Yes you gave over the cost cap,
  which runs once the cap is raised. It reaches a flow's or an SOP's own steps the next time that flow is called or that
  SOP starts, and a [chat's own flow](#a-chats-own-flow) at the next message. While a rules file doesn't load or can't
  be read, every call asks, and `dontAsk` refuses it, except plain reads: of files, shells, Codex and Claude Code
  sessions and memories. Your employee needs those to repair the file, so a deny rule in it may not stop a read until it
  loads. A rule names a tool module by its `uses:` alias (`crm` in `module crm *`), so the company's lint refuses a
  module file given two aliases, and a `uses:` entry it can't read as a path. `/rules` lists the chat's rules, and `d`
  removes one; only your CEO and the people your employee reports to, directly or up the chain, remove one from
  `people/<handle>/rules.yaml`. Name a flow [by its file](#rules-on-a-flow) rather than by its name.
- **Auto's check** is a model call on the office's connection. It reads the command, or the tool and its arguments,
  never your employee's reason, with your secrets taken out. What it says run runs; the rest asks you, and `dontAsk`
  refuses it. A command over 1000 bytes asks without it. For a change on GitHub it reads the change and your own
  messages in the chat, and says whether [you asked for it](/github/#when-it-asks-you).
- **Cards.** A card shows the call and why it asks. When the call's tool says what the call acts on (derived from the
  validated call, not taken from your employee's reply text, though it may repeat the call's arguments), the card
  shows that first; a card that can't show it whole offers only No. Yes runs it once; "Don't ask again this session"
  also allows its exact words in this chat, and "Always allow for @<handle>" saves them to your employee's
  `people/<handle>/rules.yaml`. Only your CEO and the people your employee reports to, directly or up the chain, get
  "Always allow"; one no longer up the chain when they press it gets the chat-only rule, and the chat says why. No
  tells your employee what you wrote. While a card is open, the reply's later calls wait, and a No refuses those that
  would ask too. Esc closes the card and stops your employee, the call not run. Switching to `dontAsk` refuses the
  open cards. An open card survives an office restart, and is decided again by the rules then. A Yes doesn't outrank a
  deny rule: when one committed while the card was open matches, the call is refused, and the chat says which. Nor does
  it when a rules file stopped loading after the card was made, as its deny rules can't be known: the call is refused,
  and if your employee tries again, the card says so and your Yes runs it. A call a restart or crash cut off before it
  started is decided again when the work resumes; one cut off after your Yes doesn't run again, and your employee reads
  that its outcome is unknown. A call cut off while it ran, which the mode or your rules no longer let run, isn't sent
  again: your employee reads that its outcome is unknown, to check what it did first, and why it wasn't sent again.
- **Granted flows.** A flow you grant your employee runs with no card or check: granting it approves what its own
  steps do. Your rules still cover what those steps call (`call:`, `map`, `loop` or a `call(...)` in a binding, in the
  flow and the flows it calls): a deny rule on any tool or flow of them refuses the flow in every mode, while an ask
  rule doesn't ask. Where OpenCorp can't tell which tool or flow a step calls, a deny rule that could name it refuses:
  - For a step that calls a flow, any deny rule on a flow's name. One on [its file](#rules-on-a-flow) refuses that
    file alone. A step with `nodes:` of its own, or a `map` or `loop`, counts only as what it calls.
  - For a step that calls a memory's tool, any deny rule on a memory's tool.
  - For an SOP's step that names a tool without its group (`call: read_file`), any that could name a group's
    `read_file`, `host codex *` included. Write the group (`call: {workspace: read_file}`) to say which.

  The calls the flow's own agents make go through the mode as your employee's do.
- **The record.** Each run's log keeps why each call ran (the rule or form that let it, who said Yes, or Auto's check
  with its own run), what was refused and why, and what your employee read. Each shell's record keeps its commands,
  who ran them and their exits.

### Rules on a flow

Name a flow by its file, as its path in the company repo:

```yaml
rules:
  - effect: deny
    kind: tool
    pattern: flow shared/flows/deploy.yaml
```

This refuses that file and no other flow: each call that runs it by any name, through another flow, as one of its
`defs:`, or filled as a template, and the start of an SOP that is or calls it. A pattern with a `/`, or one that ends in
`.yaml` or `.yml`, is a file. Any other, such as `flow deploy`, is the name your employee calls a flow by; a step has its
own name for the flow it calls, so a deny rule on a name refuses every flow with such a step. Prefer the file.

- **A copy is another file**, and so is a flow that reads the file with `!include`. Add a rule for each.
- **Change the rule with the file.** When you rename or move the file, change the rule's path in the same commit. A chat
  that started before keeps its own files: when the file at the rule's path is new or has changed since, if only by an
  edit, the rule also refuses each of them that your latest commit no longer has at the same path, or has changed, as it
  may be the one.
- **A path that names no file** in your latest commit, or a link that leads nowhere or out of the repo, is an error in
  `opencorp doctor`. Until you fix it, a deny rule with such a path refuses every flow your employee calls and every SOP
  start, as any flow may be the one it means.

### A chat's own flow

The steps of a chat's own flow (`shared/flows/chat.yaml`) run with no mode, card or check. The one your company starts
with calls no tool itself. If a step of yours does (`call: {github: merge}`), a deny rule on that tool refuses the
chat: it doesn't start, and a message to an open one isn't sent. Rules on flows don't count.

- **What to do.** The refusal names the rule, the step and its tool, and what you typed stays in the prompt. Change the
  rule, and the next message goes through. Or change the flow and start a new chat: an open one keeps the flow it
  started with.
- **A reply at work finishes**, the flow's steps after it included, as does one that waits on your answer or that an
  office restart cut off. A message your employee's run took before the rule was committed may still be answered too.
- **What waits.** A background call's end, an SOP thread's end or question, or a message that waited for the cost cap
  starts no reply in a refused chat. It goes to your employee with the next message that goes through; raising the cap
  doesn't free it.
- **A rules file that doesn't load** refuses only a chat whose flow calls a tool itself, and the refusal names the file.
- **End** runs none of the flow's remaining steps, and marks each message your employee never read as not sent.

## The shell

Your employee runs their commands in a shell sandboxed to the project folder: a command reaches that folder and a
private temp folder, the [folders you list](#what-an-employee-may-touch) for them, and nothing else of your home or of
`~/.opencorp`, unless you give them [open reads](#open-reads). Each command starts afresh in the project
folder. A new hire may write the folder and has no network; `permissions` in their `people/<handle>/person.yaml`
says so, and can open the network to [a list of hosts](#the-shells-network). In a folder they may write, `.git`'s
hooks and config and the project config Codex and Claude Code read (`.codex/`, `.agents/`, `.claude/`, `.mcp.json`)
stay read-only, so a command can't plant something that later runs as you. In a folder with no repository, `.git`
stays read-only too: your employee can't start one there, so run `git init` yourself. On Linux the shell first makes
any of those four folders that is missing, empty (`.git` only while a command runs), and a missing `.mcp.json` can
still be created. On Linux, the sandbox's filter, which keeps a program from typing into the terminal, ends an x32
program, or a 32-bit one on arm64, at its first system call. It also refuses `ptrace`, `process_vm_readv` and `perf_event_open`, so `strace`, `gdb`, `perf` and other tracers don't
work in the shell.

- **The mode.** Each command and each line typed into a running command goes through [the mode](#the-mode), decided
  on the whole line: `sca` then `ncel 42` is decided as `scancel 42`. A command runs only as it was decided: if the
  shell moved to another folder, or the line changed, before it runs, your employee is told to run it again.
- **Deny rules.** A deny rule in the company's `rules.yaml` or your employee's `people/<handle>/rules.yaml` refuses
  the commands it matches in every mode, including a line your employee types into a running command. A
  command OpenCorp can't fully read (a `$(…)`, `eval "$CMD"`, `sh -c "$CMD"`, an unclosed quote) could hide one, so
  while any deny rule is in force it never goes to Auto's check: it asks you in every mode, and `dontAsk` refuses it.
  A literal string, as in `sh -c 'git status'`, is judged as the commands in it.
- **Credentials.** A command that names a file holding keys or logins (one in `~/.ssh` or `~/.aws`, say), or that
  reads a whole folder with some in it, such as a home, asks you in every mode, and `dontAsk` refuses it. Your home
  counts wherever it is, by its own path and by a link to it. So does each folder right in one named `home`, `homes` or
  `Users`, at any depth (`/export/home/you`). A project's own `src/home` doesn't: in the workspace or in a home, a
  folder of that name is an ordinary one. A command run over ssh is checked the same way, except that the workspace is
  only on this machine.
- **OpenCorp's own names.** OpenCorp keeps a few variables and functions in the shell, named `__oc_…`. A command that
  names one asks you in every mode, and `dontAsk` refuses it.
- **Watching.** The line under the prompt counts your employee's shells that run a command, after ↓. Press ↓ at the
  end of the prompt, or click the count, to open the picker in the prompt's place: its Shell tab lists the chat's
  shells, Enter opens one in [the pane](#the-pane), and ctrl+d sends it Ctrl-C. There the shell takes your keys,
  Esc and Ctrl-C included, so Ctrl-C stops its command; one that takes no typing shows your employee's commands as
  `$` lines in their colour. A shell waiting for your password opens itself, with your keys unless you are typing a
  draft or a card is open; then press ctrl+x → to type the password there. Esc in the chat stops your employee and
  the command they were waiting on. A command they were told is still running goes on. A message you send while they
  wait has a grey border until they read it before their next step; Esc stops them, and they read it next, unless ↑
  takes it back into your prompt. One you [queue](/team/#talk-to-your-team) waits for their next turn instead.
- **Typing in their shell.** A line you start in your employee's shell is yours until you finish it: their commands
  and keys wait, and they are told why. The pane's footer says how to give it back,
  `Enter or Ctrl-C (Ctrl-U at the prompt) gives it to @thanh`, and with your keys in the chat, a line there says the
  same. Enter or Ctrl-C works anywhere. For a line typed at the shell's own prompt, with no command running, Ctrl-U
  works too, and so does deleting all you typed, unless you used an arrow, Tab or another editing key on it. Keys you
  type while a command runs that it never reads are dropped when it ends, so none of them runs at the prompt. If a
  command keeps them from being dropped, and a line of yours runs once it ends, your employee's keys and interrupt
  wait until the shell's prompt is back.
- **The picker.** ← and → switch its tabs (Sessions, Shell), ↑ and ↓ move, Enter opens in the pane, and Esc or ↑ on
  the first row closes it. It opens on the first tab with something running. Sessions lists the live sessions,
  running or idle, and Shell the shells that run; ctrl+a shows the rest, and stays as you set it until you quit.
- **Closing a shell.** In the Shell tab, ctrl+d on an idle shell closes it, as your employee's own close does; on a
  running one it stops the command. If the idle shell has output you haven't seen in the pane, OpenCorp asks first.
  Only the chat's people, whoever opened it and your CEO, close its shells; only whoever opened it types into them.
  The shell's record says you closed it; your employee is told you closed it, as your own act, which starts no reply; a
  command of your employee's it stopped ends saying you closed its shell, and a later call on the shell is refused,
  saying who closed it.
  ctrl+d leaves an ended shell alone: it is the record of what ran. A prompt that isn't the shell's own (a
  sub-shell's, or one after `exec`) never ends a command, so the shell shows running. After a few seconds the pane
  says so: type `exit` until the shell's own prompt is back (after `exec`, that ends the shell), or have your
  employee close it, as they are told to. When even the shell's own prompts can't be told from forged ones (in `sh`,
  `set -a` does that), it says to close the shell.
- **Jobs.** Ctrl-Z stops the program in front, and the shell is back at its prompt; `fg` brings the program back.
  While a program you started in your employee's shell is stopped or in the background, they can't type into the
  shell or interrupt it: a key they typed could reach your program once `fg` brought it back. Programs their own
  commands started don't count.
- **Background commands.** A command runs as a [Yian background call](https://yian.readthedocs.io/agents/#background-calls):
  a quick one replies with its output; one still running after 5 seconds (or the wait your employee asks for, at most
  two minutes) moves to the background, and your employee does other work or ends their reply. A message for your
  employee, or Esc, moves it at once; nothing but its end, a cancel, the chat's end or a fresh run of the chat (which
  you and your employee are told of) stops it.
- **When a command ends.** A command in the background ends with a note signed by its label, `shell 1 cmd 1`, then
  `shell 1 cmd 2` for the shell's next one (never by a person): the command, its exit code and its last lines. While
  your employee works, they read it before their next step; while they rest, it starts a new turn, as a message does.
  The chat shows it as one line, ``↳ shell 1: `make test` ended, exit 2``; click it to read the whole note. After Esc,
  notes wait, over an office restart too, and go with your next message or answer. At the cost cap, a command already
  in the background finishes and its note waits for a raise; no new one starts until then. A switch to another
  connection meanwhile loses none of them. A note read by a reply that failed is read again with your next message.
  Ctrl+X Ctrl+K in the chat lists your employee's background commands and turns; pressed again within 3 seconds, it
  cancels those it listed: they stop, and your employee reads that each was cancelled with their next turn. That note
  starts no turn, and the chat doesn't show it.
- **A restart.** The office's stop lets a background call go without stopping it, and so does a worker that exits. The
  chat's run then takes it up again under its call id: a command still running is waited on, and one the stop ended
  (the office's shells end with it) reports how it ended, from its shell's record. No command runs twice.

### The shell's network

`network` in `permissions` is `false` (no network, the default), `true` (every host), or a list of hosts. A list
holds your employee's shell, [their Codex](#a-list-of-hosts-in-codex) and
[their Claude Code](#a-list-of-hosts-in-claude-code).

```yaml
permissions:
  filesystem:
    write: workspace
  network:
    hosts:
      - registry.npmjs.org     # this host, on any port
      - "*.github.com"         # every name under github.com, but not github.com itself
      - api.example.com:443    # one port only
      - "127.0.0.1:5432"       # a service on your machine
    localhost: true            # run dev servers and reach them
    ask: true                  # ask me about any other host
```

- **How it works.** A command reaches only OpenCorp's proxy, which connects it to a listed host and refuses any other
  with an HTTP 403. Programs that use a proxy from their environment (curl, npm, pnpm, pip, git over HTTPS) work as
  they are; a program that ignores it reaches nothing, such as `fetch` in Node 20 and older. Debian's own `npm` package
  fails with a 407, because it drops the proxy's password: install npm from Node.js instead. TLS stays end to end: the
  proxy doesn't read what it carries.
- **A refused host is named.** Few programs print the proxy's reason, so OpenCorp adds a line such as
  `[blocked while this command ran: registry.yarnpkg.com:443 is not in permissions.network.hosts for @engineer. ...]`
  after the command's output, for you and your employee. A host you add to the list opens in new chats only, unless
  [`ask`](#be-asked-about-other-hosts) is on.
- **Private addresses.** A name that resolves to a private or local address, or to your machine's own, is refused, so
  a DNS record can't open your network. An address you list yourself is allowed. An address on your machine needs a
  port, such as `127.0.0.1:5432` or `localhost:5432`, and any program, such as `psql`, can then connect to it.
- **`localhost: true`.** Your employee can start a server in one shell and reach it from another at `127.0.0.1`. On
  macOS this also reaches every service on your machine's loopback, other employees' servers included, because the
  sandbox can't tell whose port is whose. A command can also use other employees' host lists while their chats are
  open. On Linux each chat has a loopback of its own, where a port you list for your machine can't be used by your
  employee's server.
- **Listing a host lets your employee send to it too.** With `github.com` listed, a command can push there whatever
  it can read. List only hosts you would let them write to.
- **On Linux** a list needs `socat`, `unshare` and `nsenter` (util-linux), and `ip` (iproute2). `opencorp doctor`
  fails when one is missing, and the shell's commands then fail.

The company's lint refuses an entry with a scheme, a path, a space or a bad port, a `*` anywhere but a leading `*.`, a
wildcard over a whole top-level domain (`*.com`), and an entry listed twice. It warns about a listed address on your
machine or network, about `localhost: true`, about `ask: true` for an employee who also uses Codex, and about what a
list does differently in Codex and Claude Code.

#### Be asked about other hosts

With `ask: true`, a command that reaches a host the list doesn't open waits while the chat shows you a card, whether it
runs in your employee's shell or in their Claude Code. It works with no `hosts` too: every public host then asks. The
default is `false`, which refuses.

| Choice | What it does |
|---|---|
| **Allow this session** | Opens the host in this chat, on every port |
| **Always allow for @engineer** | Also adds the exact host to `hosts` in their `person.yaml` and commits it. The card offers it only to your CEO or someone up your employee's chain. If it can't be saved, the chat says why |
| **No** | Refuses the host in this chat. Your employee reads that you said no |

- **One card per host.** Every connection to a host shares its card, and the card names the other hosts that wait. At
  most five are open at once, and a host past that is refused. Your answer holds in the chat's shell and in all its
  Claude Code sessions.
- **If you're away.** A connection waits two minutes (90 seconds in Claude Code), or less if its program gives up first:
  pip does after 15 seconds.
  The command then fails, your employee reads that you haven't answered yet, and the card stays open. When you allow
  the host later, your employee is told to run the command again.
- **What never asks.** An IP address, a name on your machine or network (such as `localhost` or `db.internal`), and any
  host in `dontAsk` mode are refused as without `ask`. Switching the chat to `dontAsk`, or Esc, refuses what waits.
- **Private addresses.** In the shell, a host you allowed is still refused when its name resolves to a private address.
  Claude Code [connects to it](#a-list-of-hosts-in-claude-code), so the card warns you when your employee uses Claude
  Code.
- **Codex doesn't ask.** It refuses an unlisted host.

#### A list of hosts in Codex

Codex holds its commands to the list with its own proxy, and refuses an unlisted host without asking you. It differs
from the shell in two ways:

- **An entry with a port grants nothing.** Codex can't hold a host to one port, so `api.example.com:443` and
  `127.0.0.1:5432` are left out. List the host without its port to open it in Codex, on every port.
- **`localhost: true` drops the check on private addresses.** A listed name that resolves to a private or local address
  is then reached.

That proxy is Codex's `network_proxy` feature. A session starts only once Codex says the feature is on, since without
it commands would reach every host. Codex would also add your own `[features.network_proxy]` settings to the list, so
while your `~/.codex/config.toml` has any there but `enabled`, the session doesn't start or takes no message.

#### A list of hosts in Claude Code

Claude Code holds its commands to the list with its own proxy, and refuses an unlisted host unless
[`ask`](#be-asked-about-other-hosts) is on. It differs from the shell in these ways:

- **A listed or allowed name can reach your private network.** A name that resolves to a private address, such as
  `192.168.1.10`, is reached; one that resolves to your machine's loopback is refused. Open only names whose DNS you
  trust.
- **Most programs can't reach a listed local address.** Claude Code tells programs to skip its proxy for addresses such
  as `127.0.0.1:5432` or `10.0.0.7`, and its sandbox blocks them from connecting directly.
- **`localhost: true`** reaches every service on your machine's loopback on macOS, as in the shell. On Linux a command
  reaches only a server it started itself.
- **A refusal doesn't say why.** Claude Code reads `user denied` for your No, for a card you haven't answered and for a
  host you weren't asked about. With `ask` on, OpenCorp tells it so, and not to retry in a loop.

## Tool modules

A company flow may grant its agent a tool module's tools: `uses: {crm: ./crm.ts}`, then `tools: [crm]`. The file must
be inside the company repo. Each call your employee's model makes of them goes through [the mode](#the-mode). A module
runs with your full power ([Where the permission stops](#where-the-permission-stops)), so grant only code you would run
yourself.

- Its top-level code runs at every run start and resume. A tool's argument validator, if it has one, reads the
  model's arguments before the mode and rules decide the call.
- A module loads code only from inside the company repo. An import that resolves outside it, by a path that leaves
  the repo, an absolute path, a symlink out of it or a package from a `node_modules` above it, is refused, and the
  error names the import; one at the module's top keeps the run from starting. So a module can't load `@ngocbh/yian`
  itself: write `import type { ToolOptions } from "@ngocbh/yian/tools"`, which loads nothing. The company's lint
  reports such an import, in the module or a repo file it imports, before any run; it reads only imports written as
  literal paths.
- A module tool that returns `pending()` fails: nothing in the office answers it.

## Codex and Claude Code

An employee's `person.yaml` lists the harnesses they use in `tools`, such as `tools: [yian, codex, claude]`. `yian`
is the employee's own chat, on the Yian engine. They hand work to Codex if `tools` lists codex, and to Claude Code if
it lists claude. They can send a session the images you sent them in the chat, up to 20 with a message: their model
reads each image's id in a label beside it, such as `[image 4f2a9c01be7d: shot.png]`.

- **Sessions.** The line under the prompt counts their live Codex and Claude Code sessions, running or idle. The
  picker's Sessions tab (↓, or "Open an instrument…" in the command list, ctrl+p) lists them, each marked Running,
  Idle or Ended; Enter opens one in [the pane](#the-pane), where you watch the harness work and write to it too, and
  ctrl+d interrupts its turn. A click on your employee's call to a session in the chat, such as
  `Codex: codex 1 — Fix the parser`, opens that session in the pane too. ↑ past the oldest entry of the session's
  prompt history, or "Go back to the chat" in the command list, gives the chat the keys. An ended session opens
  read-only: the picker takes its prompt's place, and Esc closes it. The session list still opens a session as a chat
  of its own. Only the chat's opener (its company's CEO for a chat nobody opened) writes there besides your employee.
  A chat has at most four live sessions of each harness.
- **Drafts.** Each chat and session keeps its own unsent text, so what you type in one never shows in another.
- **Codex's cards.** What Codex asks you shows as a card in its session and in your employee's chat, above the prompt
  and after the chat's own cards; in the chat it says which session asks (`codex 1 asks`). The card or the prompt has
  your keys, and ctrl+t moves them, to the chat's own card when one waits behind it; a card that opens while you
  answer another waits its turn. If a card closes unanswered while you type into it (Codex stopped waiting, say), the
  rest of your line is dropped until Enter. Esc on the card stops the session's turn.
- **Background turns.** Starting a session or sending it a message is a background call, as a command is: a turn that
  ends within 5 seconds (or the wait your employee asks for) replies with it; a longer one moves to the background,
  and the harness works on. Its end comes as a note signed `codex 1 turn 1` (`claude 1 turn 1`, numbered per session):
  whether the turn completed, was interrupted or failed, and the end of the harness's last message. It reaches your
  employee, shows in the chat and waits after Esc as a command's note does. A restart lets the call go and the run
  takes it up again; a turn the office's stop cut off says so, and a message never goes twice. An SOP thread that
  drives a harness waits for its turns in the foreground.
- **A turn that needs you.** When a background turn stops on a card, the chat shows a note, once for each card, such as
  `claude 1 needs approval from Olivia (owner): host example.org`. Your employee reads it at their next turn: it
  doesn't wake them, and they can't answer for you. If they are waiting on the session, the wait ends instead, and its
  reply names the card.
- **Two speakers.** The session shows who sent each message, its border in the sender's colour, and the pane's header
  says `you are driving` while a turn you started runs. As in the chat, the line under the prompt names who answers:
  the session, its harness and its model, then `as @you`, since you write there as yourself
  (`claude 1 Claude Code · claude-opus-5-5 · as @you`). The harness reads each message with its author and is
  told your word wins: your employee reads what you told it with its next answer, and can't interrupt or stop a turn
  you started. A message you or your employee send while Claude Code works joins its turn once its running tool calls
  finish. An image you paste there goes with your message, as in the chat, and the session shows its name, kind and
  size.
- **Esc.** Esc in your employee's chat stops your employee, never the harness turn they started: it moves to the
  background and goes on. At the cost cap a turn already running finishes, and no new one starts until the cap
  is raised. Ctrl+X Ctrl+K, twice, cancels it: the office interrupts the turn
  your employee started (never one you started). Esc in the session stops the harness's turn. There, Esc on a Codex
  turn also stops the commands that turn started and hadn't finished, which would otherwise go on after it; one an
  earlier turn left running goes on until the session ends. Esc on a Claude Code turn stops the command it runs (Claude
  Code runs none in the background there) and cancels every message it hasn't started, so none of them runs after.
- **Idle and the end.** A Claude Code session left idle for five minutes stops Claude Code, and the next message
  resumes the same conversation; so does the next message after Claude Code exits on its own, whose turn is marked
  interrupted. Ending the chat ends its shells, their commands and its harness sessions.
- **Restarting the office.** Restarting the office stops its harness sessions but keeps them, each listed as it was:
  your employee still reads each one's record by its name, and the next message to it, theirs or yours in the
  session, continues the same Codex thread or Claude Code conversation, through every check a new session's start
  makes. Until then it shows idle and doesn't count toward the four. A turn the restart cut off is marked interrupted, naming who started it, and nothing reruns
  it. A new session never takes an old one's name. A Codex session the restart caught before its first turn ran can't
  be continued, so your employee starts another.

### The SOP that drives a harness

Every new company has an SOP for handing a task to a harness, `shared/flows/drive_harness.yaml`. List it in an
employee's [`sops:`](/team/#sops), or call it from another flow with `uses:`. It takes the task, which says where in
the chat's folder to work, and the harness (`codex` or `claude`). Your employee starts one session of that harness,
follows it, checks its work, sends it what is missing, then stops the session and reports. Messages sent to its run
steer them, and an interrupt stops them and the harness turn they wait on.

A resumed run never repeats a start or a message: a call a crash cut off comes back as one whose outcome is unknown,
and your employee reads the session's record before acting again. After the office restarts, a resumed run finds its
session by name and its next message continues it, so the work goes on where it stopped.
`opencorp doctor` warns about an employee who lists the SOP in `sops:` but uses neither harness.

## What an employee may touch

`permissions` in your employee's `people/<handle>/person.yaml` sets what their commands may touch:

```yaml
permissions:
  filesystem:
    write: workspace
    allow_read: [~/.cargo]
    allow_write: [~/miniconda3/envs/ml, /data/shared]
  network: false             # or true (every host), or a list of hosts
```

| Key in `filesystem` | What it does |
|---|---|
| `write` | `workspace`: they may write the project folder. `none` (the default): they may only read it. |
| `allow_read` | Extra folders they may read. None by default. |
| `allow_write` | Extra folders they may read and write. None by default. |
| `read` | `workspace` (the default): beyond the folders above, only system folders. `system`: your whole machine, except what's hidden ([Open reads](#open-reads)). |
| `deny_read` | Paths to hide from them, whatever else they may read. None by default. |

The shell's sandbox, and Codex's and Claude Code's own when your employee works in one, hold their commands to the
project folder, a private temp folder and the listed folders, each with the access its list gives.

**In the shell**, a listed folder also works like this:

- **`~/.opencorp` never opens**, even if you list it or your whole home.
- **Some things stay read-only in a folder they may write**, because they run or load as you, outside the sandbox:
  Codex's and Claude Code's config, the programs OpenCorp runs, every folder on the office's `PATH`, and the `.git` hooks
  and config and project config at the top of the listed folder. On Linux, a missing one of those last can still be
  created.
- **A read-only folder's `bin`** goes on the shell's `PATH`, unless someone else may write it.
- **The office's own file tools** stay on the project folder, and so do side chats and ask threads.
- **A list the sandbox refuses** (a folder listed twice, or one inside another they may write) opens none of its folders.
  The chat still starts, and the office log says why. Codex and Claude Code refuse to start on such a list.

**Codex** asks you nothing: every command and file edit runs at once inside that permission, and one it refuses goes
back to Codex. In your employee's Codex threads your hooks, `notify`, apps and plugins are off, and so are your MCP
servers but those you [allow them](#mcp-servers), and so is web search unless `network` is `true`. Your
`~/.codex/config.toml` is left as it is. An MCP server you add while a session runs would start at its next turn, so
the session takes no message until you remove it or start a new session, which turns it off; one you allow them that
Codex reaches by URL is fine.

Codex runs each command in its sandbox through its own program. Codex's own installer (`codex update`, or its
`install.sh`) puts that program in `~/.codex`, which your employee's commands can't read. So the office runs such a
Codex from its own private copy of the install, in `~/.cache/opencorp/codex/` (or `$XDG_CACHE_HOME/opencorp/codex/`):
a few hundred MB, made the first time a session starts on that Codex version, shared by every session after, and put
right by the next session's start if a file of it goes missing. Once you update Codex, a session removes each copy of
an earlier version that no session has started from for a day and none still runs. A Codex installed elsewhere (with
npm or Homebrew, say) runs where it is. Your employee's Codex sessions are refused if that cache folder lies in their
project folder or a folder they list.

**Claude Code** asks you only about [hosts](#be-asked-about-other-hosts), and only with `ask` on: anything else its
permission doesn't allow is refused. Its only tools are its file tools, Bash and ToolSearch: none that acts on your
claude.ai account (routines, Claude Design, push notifications), reaches outside its sandbox or runs on after the
turn. A Claude Code that offers more is stopped before it uses them. Neither your Claude Code settings nor the
project's load: your hooks, plugins, skills, permission rules and default model don't apply there, nor any MCP server
but those you [allow them](#mcp-servers), and auto memory, background sessions and agent view are off. Only a `/login`
sign-in reaches it: an API key in your shell or your settings doesn't. OpenCorp passes it your `~/.claude/CLAUDE.md`
and the project's `CLAUDE.md` (at the folder and at its repository's root, or its `AGENTS.md` when there's none) as
text; an `@` import in them isn't followed. It doesn't take messages from your other Claude Code sessions, and can't
message or list them. On Linux its sandbox fails every command in a folder your employee may only read, so an employee
whose `permissions` keeps the folder read-only can't start it: set `filesystem.write` to `workspace`, or have them
use Codex. `opencorp doctor` names them.

Claude Code also refuses a command it can't check before it runs, such as one with a `( )` group or a `$(…)`
substitution, or, without [open reads](#open-reads), one naming a path outside its working folders: the project folder, the listed folders and the
session's own temp folder (`$TMPDIR`: empty at each start, since OpenCorp keeps nothing of its own there, and gone
with the session). Nobody can approve such a command there. OpenCorp tells Claude Code so, and asks it for plain
commands, scratch files in the project folder or `$TMPDIR`, and plain steps in place of a command it refused. Your
employee and the session's pane see a refusal as one line after the command, in Claude Code's words:
``Claude Code refused `( time make eval )`: A group in parentheses in this command can't be checked before it runs``.

A project you've trusted in Codex (Codex asks the first time you run it there) loads its own `.codex/config.toml`,
whose MCP servers and hooks would run as you, outside your employee's permission. So your employee's Codex session
won't start in such a project, nor take a message once you trust the project while it runs, and says which file it
is: untrust the project in `~/.codex/config.toml` (its `[projects]` entry), or remove that file. `opencorp doctor`
lists the trusted projects this applies to.

- A path is absolute or starts with `~/`, your home. `opencorp doctor` fails on any other, and on `/`, a folder
  listed twice, a path holding `*`, `?`, `[`, `]`, `{` or `}`, a read-only one holding `:`, and one that holds or
  lies in `/tmp/opencorp-<uid>`, where the harnesses keep every session's temp folder (so `/tmp` itself too). The
  harness won't start with such a folder either.
- A folder that doesn't exist mounts nothing.
- The harness won't start with a folder whose path goes through a folder your employee can write (the project
  folder, or another writable listed folder), since a link there could repoint it. The same goes for a project
  folder reached through a link in a writable listed folder, and for a writable project folder inside a read-only
  listed folder.
- A project folder may lie inside a writable listed folder. `.git` stays read-only in each folder above it there, and
  the project config at its repository's root too, so a command can't plant a repository config that git later runs
  as you.
- Your employee's commands can't write the harnesses' own config (`~/.codex`, `~/.claude`, `~/.claude.json`, or
  where `CODEX_HOME` and `CLAUDE_CONFIG_DIR` point) or `~/.opencorp`, whatever you list.
- A read-only folder's `bin` is on the harness's `PATH`, unless someone else may write it: another user, another
  employee's writable listed folder, or the project folder of a session that is running. A writable folder's
  programs aren't on your employee's harness `PATH`: they run by full path. A program the harness runs for itself
  (`git`, `rg`) comes only from the system and read-only folders. Nothing checks for a program planted earlier, by
  someone who may no longer write there.
- An employee with a writable folder can change git settings in any project inside it, and those run as you the
  next time you, Codex, Claude Code or another employee use git in that project. So don't list a folder writable if
  it holds git projects.

Beyond that, nothing guards a listed folder: OpenCorp mounts it as listed, whatever it holds, and `opencorp doctor`
counts each one as a lint warning.

- Your employee's commands can read everything in a listed folder, and change anything in a writable one, programs
  included.
- If you later run one of those programs yourself, outside the sandbox, a change your employee planted runs as you,
  with full access.

So list no folder that holds secrets, make a folder writable only where your employee must write there, and keep the
folders of tools you run yourself read-only: `~/.cargo` read-only, `~/miniconda3/envs/ml` writable.

### Open reads

With `read: system`, your employee's commands can read your machine and use your tools as you have them set up, in the
shell, Codex and Claude Code:

```yaml
permissions:
  filesystem:
    read: system
    write: workspace
    deny_read: [~/Documents/private]
```

`opencorp doctor` checks that the hidden paths stay closed.

- **What stays hidden:** credentials such as `~/.ssh`, shell histories, most of `~/Library`, `~/.opencorp`, Codex's and
  Claude Code's config, and other programs' temp files. Some credentials stay readable, such as `~/.npmrc` and
  `~/.config/gh`, because `npm` and `gh` need them. In the shell, a command that names one asks you first, but a script that
  reads one doesn't. Codex and Claude Code never ask.
- **`~` is your real home**, and they can't write to it. Tool caches go to the session's temp folder instead.
- **Your `PATH`** comes first, less any folder your employee or someone else may write.
- **The office's file tools**, side chats and ask threads don't get open reads. Claude Code's own file tools don't
  either: it reads other files with `cat`.
- **Codex, Claude Code and your MCP servers** don't get this `PATH` or these caches themselves, only the commands they
  run, because they run as you, outside the sandbox.

On Linux, a few things differ:

- **Unix sockets.** In the shell, commands can't make a Unix socket with `read: system`, so they can't reach yours
  (Docker's, a password manager's). Programs that need one of their own fail. Codex allows Unix sockets, so the office
  hides those open when the session starts. One a program opens later in your home, outside a hidden folder, can be
  reached.
- **Files saved while a command runs.** If you save a new copy of a hidden file, a Codex or Claude Code command that is
  already running may read it, and so may the shell when the file is a `deny_read` path in the project or in a listed
  folder. The next command can't.
- **Settings at the top of your home**, such as `~/.gitconfig`: when you save a new copy, a shell that is already open
  no longer sees the file until it restarts.
- **Around a `deny_read` path in the project**, the folders that hold it can't be renamed.

`deny_read` works with either `read`, in the shell, Codex and Claude Code, and also hides its paths from the office's
file tools, side chats and ask threads.
It wins over `allow_read` and `allow_write`. To hide a path from every employee, list it under `sandbox` in
`company.yaml`:

```yaml
sandbox:
  deny_read: [~/Documents/private]
```

A chat won't start in a hidden folder, or while a `deny_read` path isn't valid. `opencorp doctor` says what is wrong.

## MCP servers

Your employees' Codex and Claude Code load none of your MCP servers unless you allow them, by name, in
`permissions`:

```yaml
permissions:
  filesystem:
    write: workspace
  mcp_servers: [github]      # your servers they may use; none by default
```

**An allowed server runs as you, outside your employee's folder fence.** The harness starts it with your
credentials, and nothing holds it to their permission: allowing `github` lets your employee do whatever your GitHub
token can.

- **Where it starts.** A server the harness starts as a program starts in an empty folder of the office's, in
  `~/.opencorp`, never in your employee's project folder, where a launcher such as `npx`, `uvx` or `python` would load
  files they wrote. Your employee's commands can't read that folder.
- **Codex** keeps each allowed server as your `~/.codex/config.toml` (or `CODEX_HOME`'s) defines it, but where it
  starts, and turns every other one off. A project's own `.codex/config.toml` never loads, so allowing a name never
  runs a project's server of that name.
- **Claude Code** gets each allowed server's definition from your user-scope servers (`claude mcp add --scope user`,
  kept in `~/.claude.json`, or in `CLAUDE_CONFIG_DIR`). OpenCorp hands Claude Code only those, in a file in that
  office folder, removed when Claude Code stops; nothing else loads, a project's `.mcp.json` and your local-scope
  servers included. It starts each program through `sh`, which moves to the office's folder first and keeps from it
  the socket and token of the session's inbox, and runs a `headersHelper` the same way. Their tools run without
  asking, as Claude Code asks nobody there.
- **Names.** A name is letters, digits, `-` and `_`, with no `__`, as your harness config names the server. A server
  only one harness defines loads only there.
- **Revoking.** Remove the name and commit: your employee's sessions started earlier drop the server the next time
  their harness starts or resumes, as a server must be allowed both where the session started and now.
- **Your environment.** The harnesses run with few of your shell's variables, so a server that reads a token from
  one (`${GITHUB_TOKEN}`, say) doesn't get it there.

`opencorp doctor` lists each employee's allowed servers and whether Codex and Claude Code define each, and warns when
a harness they use doesn't. Its lint warns about each allowed server. [Give an employee GitHub](/github/) sets up
GitHub's server.

## The browser

An employee's Codex and Claude Code can drive a browser of the office's: open a page, click, type, read it, and take
a screenshot. Use it to let them test a web app they run in their shell, or read a site you list. Nobody has it until
you install it once and grant it:

```sh
opencorp browser install
```

```yaml
# people/<handle>/person.yaml
tools: [yian, claude, browser]
permissions:
  filesystem:
    write: workspace
  network:
    hosts: [docs.example.com]
    localhost: true
```

Commit, and start a new chat. The install puts Chromium (200 to 350 MB) in `~/.opencorp/office/browser`. It works on
macOS and Linux; on Linux, Chromium also needs its system libraries, and the install names the ones the machine lacks.

- **What it reaches.** What the employee's commands reach under [`permissions.network`](#the-shells-network), and
  no more: the hosts you list; with `localhost: true`, apps on the machine's localhost; with `network: true`, every
  host. It never reaches the office's own ports. A page on another host fails with a connection error, and the
  employee is told at the session's start that this is the office refusing the host and that you add hosts in their
  `person.yaml`. The browser never asks you about a host, whatever `network.ask` says.
- **What it can't open.** No `file://` address, so no file on your disk. It runs in a sandbox of its own that reads
  none of your home.
- **Signed in nowhere.** Each session gets its own browser with an empty profile, gone when the session
  ends. It has none of your cookies, passwords or extensions.
- **Screenshots** and saved pages land in the session's temp folder, where the employee's commands read them.
- **No asking.** Its tools run without an approval card. Two are off: the one that runs code the model writes in the
  browser server's own process, and file upload.
- **In Codex,** the browser is a server named `browser`. If your `~/.codex/config.toml` defines a server of that
  name, the employee's Codex sessions get no browser, and the office's log says so.

A session that can't have its browser still starts, without the tools, and the office's log says why. `opencorp
doctor` warns when someone is granted `browser` and it isn't installed or doesn't start, and the company's lint
reports a grant that does nothing: an employee who uses neither Codex nor Claude Code, or whose network reaches
nothing.

## Where the permission stops

- **A flow's own steps.** Only the calls your employee's model makes go through the mode. A granted flow's own steps
  run without it: your deny rules see the tools and flows they call, but not what a CODE step does in its own code,
  which runs on a worker thread with no sandbox, as you, its imports held to the repo as a module's are. Grant only
  flows you trust. A step can't run a shell command: the terminal refuses one the mode didn't decide. An SOP's steps
  and a [chat's own](#a-chats-own-flow) run the same way.
- **Rules name a module by its alias, not its code.** A module is its file in the company repo. A module file that
  re-exports another (`export * from "./crm.ts"`), or a copy of one, is a module of its own: a rule on `module crm *`
  doesn't name it. Rule on the alias each module file has.
- **Tool modules run as you.** A module gets nothing from the office through `ctx` (`ctx.context` is `undefined`), but
  it runs on a worker thread with no sandbox, as you: it can read the model connection's environment, the worker's
  channel to the office and everything in `~/.opencorp`. Yian holds what its imports load to the company repo, but
  that guard fixes which files load; it isn't a sandbox. A module can still read a file and `eval` it, start a
  process or a `Worker` whose imports aren't held to the repo, or open a native library (see
  [Imports under a code root](https://yian.readthedocs.io/code-and-tools/#imports-under-a-code-root)). What protects
  you is that only you write the company repo.
- **The harnesses run as you.** Only their commands, and Codex's file edits, are held to your employee's
  permission; those commands can't read the harnesses' own folders. Codex keeps its sign-in, sessions, logs and
  caches in your `~/.codex`. Claude Code keeps its sign-in in `~/.claude` (or the Keychain on macOS), and each
  session's transcript in your `~/.claude/projects`, so `/resume` in your own Claude Code lists your employees'
  sessions in that folder.
- **The mode and your rules don't apply inside a harness.** The commands, file edits and MCP tools that Codex and Claude
  Code run themselves never reach them: a deny rule on `rm *` doesn't stop Codex's `rm`. The harness runs every command
  inside your employee's permission without asking. Your rules cover only your employee's own calls to a harness, such
  as `host codex start` and `host claude send`, and a deny rule on `host codex *` keeps your employee from starting a
  Codex session or writing to one. With no such rule, only starting a session asks, and only in `ask` mode.
- **Claude Code's reads are a deny list.** Its commands can't read your home, `~/.opencorp` or the folders where your
  sockets live, but they can read the rest of the disk, such as `/opt` or another drive. Its own file tools are held
  by Claude Code's permission rules, not by the operating system.
- **Claude Code still loads** managed settings (an administrator's), `~/.claude.json` and its built-in mods, so what
  they turn on applies to your employees' sessions too.
- **Allowed MCP servers** run as you, outside the fence ([MCP servers](#mcp-servers)).
- **What your employee leaves in their shell.** OpenCorp takes your employee's shell as back at its prompt only when
  the operating system says the shell itself holds its terminal, and a mark the shell prints with a secret says so.
  So nothing a program prints, a remote host's output included, makes OpenCorp type your employee's command into a
  program you run there, such as your `ssh`. When another program shares the shell's process group, or job control
  is off (`set +m`), the shell isn't taken as at its prompt either: the pane says so when you start typing, or when
  your command ends then, as what you type may go to that program. End that program, or close the shell. What the operating system can't tell apart is the shell at its prompt
  from the shell running itself: a `read` you run, or the moment between two programs of your line (`ssh a; ssh b`).
  Shell code a command leaves behind (a function named `builtin`, or a trap) runs inside the shell and can fake the
  mark at such a moment, so your employee's next command becomes your `read`'s input, or waits for your next
  program. A program a command leaves running can also take the terminal from the program you run there, so your next
  keys go to it: the shell needs that call for its jobs, so the sandbox can't refuse it to other programs. It does
  refuse the call that types into the terminal itself (`TIOCSTI`), so nothing types into your `ssh`; doctor warns
  where a Linux kernel can't load that filter ([Check and run](/check-and-run/)). The sandbox still holds every
  command to your employee's permission.
- **Unix sockets.** Claude Code's commands can't see `/tmp`, `/run` or `/dev/shm` (nor `/var/folders` on macOS),
  where the sockets of your tmux, ssh-agent and desktop session live. On Linux its sandbox also stops a command from
  making a Unix socket at all, where it can load its filter. Codex's doesn't ([Open reads](#open-reads)).
- **The network.** On, Codex's commands get your machine's network: services on localhost and abstract Unix sockets,
  which can act as you, your LAN, and a cloud machine's metadata endpoint. Claude Code's reach every host through its
  proxy, your LAN included, and on macOS every service on localhost. With a [list of hosts](#the-shells-network) both
  reach those hosts, and Claude Code's also a listed name
  [on your private network](#a-list-of-hosts-in-claude-code). Commands can send any host they reach anything they can
  read. Off, commands get none, and the harness still reaches its own model.
- **No `/tmp`.** Commands get only their own temp folder, so a tool that writes to `/tmp` fails unless a listed
  folder covers where it writes. You can't list `/tmp` itself ([What an employee may touch](#what-an-employee-may-touch)).
- **Project config.** Only the `.codex/`, `.agents/` and `.claude/` at the top of the project folder and its
  repository's root are read-only; ones in folders below aren't.
- **Placeholders on Linux.** Codex's sandbox holds a missing `.claude` or `.mcp.json` read-only by mounting an empty
  file there (a missing `.codex`, `.agents` or `.git`, an empty folder). So `git status` in your employee's Codex
  session lists `.claude` and `.mcp.json` as untracked though they aren't in your project; `.git` is read-only there,
  so nothing can commit them. On your side the empty files exist only while one of their commands runs, and go when
  it ends: don't `git add -A` in the project then.
- **The sandbox must run.** Each harness holds the permission with its own sandbox: bubblewrap in a user namespace on
  Linux, Seatbelt on macOS. Claude Code doesn't start without it ([Check and run](/check-and-run/)). On Linux its
  sandbox also needs `socat`, which it runs inside: the office gives it the one it found when it started, as it is in a
  system folder, or else through a link in a folder of the session's own that its commands can't change, first on their
  `PATH`, with that socat's folder and the folders its libraries load from readable to them. A socat that doesn't run,
  or that loads from a folder your employee or anyone else could change, isn't used. On macOS, how either sandbox holds
  an employee's permission is unchecked.
