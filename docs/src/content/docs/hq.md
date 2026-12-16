---
title: "HQ"
description: "Open HQ, the office's web view, here or on other machines over SSH."
---

HQ is the office's web view. `opencorp hq` opens HQ in your browser, signed in by a one-time link.
On Linux HQ's web port is off by default, so it prints how to reach HQ instead. Over SSH it prints
the forwarding commands. `opencorp hq NAME` opens the HQ of an office on another machine, which you
save as a destination (see [Several offices](#several-offices)).

## Run Logs

Run Logs lists the runs of your employees' flows. A run's page shows what ran and who drove it, and three views of
its log; **Download** saves the log. Every signed-in person can read every run log.

- **Overview**, the default: the node attempts newest first, each loop turn under its header, without the trivial
  ones: a flow's `__start__` and `__end__` nodes and expansion rows. A turn's header shows how it went, and so does
  a flow call's row, such as `context succeeded · 1 step`: **▸** opens the call's own nodes under it, by the same
  rules. A folded turn or call counts the rows it holds.
- **Timeline**: every node attempt as it is.
- **Raw**: the log's records as stored.

The arrow keys move over the rows on show: Right opens a turn or a call, Left folds it, and Enter opens a node.

### Node view

Click a node in Overview or the Timeline to see what happened in it. The page's address names the node
(`?node=<seq>`), so a link opens it; a link to a node Overview hides opens in the Timeline. The node view has
these sections:

- **Metadata**: its kind (agent, code, case, loop, call, start, end, …), its status, the model an agent's attempt
  ran on, and when it started and how long it took. A flow call or a loop shows what it came to, as its row in
  Overview does.
- **Inputs**: each input the node declares, as it was bound when the node started: a memory as the run recorded
  it, and an optional input the run wasn't given as `not given`.
- **Model calls** for an agent, or **Route** for a case: the case it took.
- **Outputs**: what the node produced: its `output`, and an agent's `new_messages`. A flow call's or a loop's
  are what its end returned.
- **Error**: a failed node's error, with its traceback folded.

A row shows the value's name, its type and a preview; **›** opens the whole value. A value that isn't shown
says why, such as too large to show (download the log).

Metadata, Outputs and Error show at once. Inputs, and the types and rebuilt values of Outputs, come from
replaying the log up to the node, which can take half a minute late in a long chat: the node view says
`reading the log…` until they come, and a node opened again shows them at once. When the office is still
reading after three minutes, or is reading too many logs at once, it says so, with **Retry**. When the run's
flow no longer loads (its files are gone), Inputs says why, and Outputs show what the log holds. The office reads
these for logs up to 16 MiB.

### Model calls

Click an agent node: its detail lists the node's model calls, numbered from 1, each with its model, the connection
it ran on (hover for its provider, sign-in and endpoint; a call the log names no connection for shows only its model)
and how it finished (replied, asked for tools, cut off at
the token limit, refused by the provider, interrupted or failed; hover for the finish reason Yian recorded). Under
each call are the tools its reply asked for, each with how it stands: `ok`, `error`, `held` (waiting for approval),
`pending` (it started and has no result yet, so it may have run), `not_started` (being checked, or waiting for a
call before it), or why Yian closed it (`refused`, `skipped`, `interrupted`, `timed out`, `crashed`, `failed`).
Click a call to see it rebuilt from the run log, or a tool to see the call open at that tool's result:

- **Request**: the system prompt, the messages the model read (the history, your messages and tool results,
  each with who said it), the tools it could call, and the model and its settings. Above it is the connection the
  call ran on, as the run log recorded it, whatever the office's connections hold now: its name, provider, sign-in,
  endpoint and organization, never the model's key or the values of the headers sent with it.
- **Reply**: the model's thought, folded, and its text. OpenAI's thought is the reasoning summary the office asks
  for (see [Models](/models/#reasoning-summaries)). A thought the provider didn't share says so, with the reasoning
  tokens it cost when the provider reported them.
- **Tool calls**: each call's arguments and result, and what the office decided for it: why it let the call
  run, a call it held for approval and who approved it, or a call it refused.
- **Attempts**: each try, with the connection it ran on, its error and the wait before a retry, and its token usage.
  A reply an interrupt cut says so.

Rebuilding a call replays the log, as a node's inputs do: late in a long chat the call view says
`rebuilding the call from the log…` for up to half a minute, and a call opened again shows at once. A long text
shows its first lines until you click **Show all**. **Back**, or Escape, returns to the node, from a model call or
a whole value. The model calls of a run whose log is over 16 MiB can't be opened here: download the log.

## Threads

An employee's [SOP threads](/team/#how-an-sop-runs), and the ask threads in which they answer another thread's
question, show in HQ.

- **A person's panel** on the Org page lists their threads: the live ones, and the SOP threads that ended with a result
  nobody has dismissed. Each says how it stands: `queued` (waiting for one of the employee's slots), `running`,
  `waiting on you` (or on whoever must act), or how its run ended: `done`, `failed` or `stopped`. A thread paused
  because its run's connection changed is waiting on you, with the office's note. A running thread makes its employee
  busy on the Org page, and one waiting on someone makes them waiting.
- **A thread's page** (`/threads/<id>`) shows what it is and how it stands, the run it was started from, its SOP and the
  inputs it was started with, its open questions, its result once it ends, and its run as Run Logs shows it. An ask
  thread's page shows the question it answers.
- **While a thread runs**, its page sends to its inboxes: anyone signed in types text to an inbox of messages, and
  the thread's person fills in a form for each typed inbox, such as a verdict, built from the inbox's type. A thread
  whose flow has no inbox shows none.
- **Start an SOP**, on an employee's panel, starts one of the SOPs they list: pick it, give the folder it works in
  (their newest session's, to begin with) and its mode (`auto`, to begin with), and fill in its inputs. You are the
  new thread's person, as when you start one from the TUI's home screen, and its page opens. Only your CEO and those
  the employee reports to, directly or up the chain, have it; anyone else sees who may instead (see
  [Starting a thread](/team/#starting-a-thread)). If the office refuses the start, such as for an input that doesn't
  fit, the form says why. HQ sends a start, its inputs with it, or a value to an inbox, of at
  most 16 KiB; start a larger one from the TUI.
- **A question's addressee** answers it on the page: pick an option, or type an answer. Approval cards, Codex's cards
  and cards of several pages or picks are answered in the TUI, which shows them whole. Anyone else sees who the
  question waits on, and the thread's person can take it with **Answer it myself**, then answer it.
- **The thread's person** (see [Starting a thread](/team/#starting-a-thread)) and the CEO see **Stop**, which asks once
  more and then ends the thread, and **Dismiss** on its result, which takes it out of the panel's list; so does whoever
  opened the chat it was started from. The page keeps showing a dismissed result, and says who stopped the thread, who
  last pressed Esc on it and who dismissed its result. A person's panel says who last pressed Esc on each chat.
- **Run Logs** lists a thread's run under the run that started it (an ask thread's under the run that asked), with a
  link to the thread's page.

## HQ from another machine

`opencorp hq NAME` runs destination NAME's `~/.opencorp/hq/NAME/reach.sh` (under `$OPENCORP_HOME` when
set), logs in to HQ's machine over SSH, forwards HQ's socket to a local port (`http://127.0.0.1:49381/` for
your first destination) and opens it. It holds the connection until Ctrl-C; after a drop it tries once
quietly, then reconnects each time you press Enter (SSH may ask for Duo again). The first visit and
`--sign-in` sign the browser in, for 30 days; `--port N` picks another local port, which means signing in
again. `--no-open` prints the link instead. Run it on your own machine, not on one others share such as a
cluster login node: anything there that can reach the local port reaches HQ's sign-in page.

A visit's SSH reads your own SSH config (`~/.ssh/config`, then the system's) before OpenCorp's, so your
settings win wherever you set them. If you share connections there (`ControlMaster`, `ControlPath` and
`ControlPersist`), a visit rides a connection your terminal has open and asks for nothing, or leaves one your
terminals reuse for as long as your `ControlPersist` says. Where you set none, OpenCorp shares its own in a
folder per destination, `~/.opencorp/hq/cm-<id>`: you log in once per visit, and those connections close when it
ends. OpenCorp closes only the connections it keeps there.

When NAME isn't saved yet, `opencorp hq NAME` in a terminal offers to learn the way there in a chat with
OpenCorp, which opens in the TUI; so does plain `opencorp hq` on a machine with no office and no destination,
and names the path after the first host it reaches. It needs a terminal the TUI can draw on; elsewhere,
`TERM=dumb` included, it says so and asks nothing. Before the chat it says what the model will see: what the
agent's shell shows (hostnames, your username, paths, job lists).

- **The mode.** The chat starts in `auto`: read-only commands and short answers to a prompt (a host key's
  `yes`, Duo's `1`) run at once, and the rest goes to Auto's check, a model call on your connection, or asks
  you. Press Shift+Tab for `default` or `ask` to approve more of it yourself, as for a careful relearn. While a
  command waits for your answer, the agent's next commands wait behind it; a No also refuses those that would ask.
- **The agent's shell** runs in a sandbox that reaches your SSH files (`~/.ssh`, your SSH config, your agent)
  and nothing else of your home or of `~/.opencorp`: not the model's key, nor another destination's files.
  Where this machine can't sandbox it (no bubblewrap, say), `opencorp hq` says why and asks first whether to
  run it with none; the default is to stop.
- **Passwords.** When ssh asks for a password or a code, the shell opens itself in the chat and you type it
  there. The agent sees the prompt as the screen shows it, never what you type at it.
- **One login.** The agent's ssh uses a connection you have open to the cluster, with no password prompt.
  Without one, each separate ssh may ask you to log in. Connect from your own terminal first, or let the agent
  log in once and type its commands into that shell. The agent's commands could end a connection of yours; that
  asks you first, in every mode.
- **The agent's ssh** goes through OpenCorp's ssh wrapper, which reads OpenCorp's config for the agent: it rides a
  connection you have open and never keeps one of its own (`ControlMaster no`).
  - **On Linux** the sandbox puts the wrapper in place of every system ssh, so ssh goes through it however it is run:
    by its path, through `command -p`, with another `PATH`, from a program such as `python`, and from `scp` and
    `sftp`, which run ssh themselves. The wrapper passes that config and `ControlMaster=no` ahead of the agent's own
    options, so theirs can't override it. The real ssh stays at `/run/opencorp/ssh` for the wrapper, and a command
    could run it directly: a line naming that folder asks you first, in every mode, and running it gains nothing but
    a login of its own, which asks you for any password or code as usual.
  - **On macOS** the sandbox can't put one program in place of another, so only an ssh found on the shell's `PATH`
    goes through the wrapper. OpenCorp's command check asks you first, in every mode, before ssh run by its path,
    through `command -p` or an `env` that clears or sets `PATH`, and before a line that changes `PATH` or runs
    `hash -p` (on Linux too). A program that runs ssh itself, `scp` and `sftp` included, isn't caught, and uses your
    config as it is.
- **Saving.** The agent shows you `reach.sh` and `notes.md` (how your cluster is reached, in plain words)
  with the risks of your setup on a card, which you read to the end before you choose. It asks in every
  mode. "Test it, then save it" runs the whole connection in OpenCorp's own connection shell, which the chat
  shows: the script, the login, the check on HQ's machine, the forward and HQ's health through it. SSH asks
  you there for any password or Duo. Only when it all works are the files saved; the chat then closes, and the
  visit holds that connection. Type what should change instead, and the agent tries again.

The first learning run asks for a model with `opencorp init`'s picker, before the chat, and keeps it, key
and all, in `~/.opencorp/hq/connections/auth.json`, readable only by you, which every destination's learning
uses. For OpenAI you can sign in to your ChatGPT subscription instead of giving an API key: it shows a link
and a code to enter in a browser on any device. To forget the model, delete `~/.opencorp/hq/connections`.
An older OpenCorp kept the model in `hq/provider.json` and `hq/auth.json`, which this one doesn't read:
delete them, and the next learning run asks again. Later visits replay `reach.sh` and use no model. `opencorp hq NAME --relearn` learns NAME again,
starting from its old notes and script, and a saved path that breaks offers to; the old path stays until a new
one works. Press Ctrl-C twice in the chat to stop learning: the visit lists the commands the agent ran.

You can also write `~/.opencorp/hq/NAME/reach.sh` yourself, then run `opencorp hq NAME`: a `sh` script that
finds HQ's machine (a Slurm job's node, say) and prints, as its last line of output, how to reach it:

```sh frame="code"
set -eu
ssh me@login.example.edu true
printf '%s\n' '{"jump": ["me@login.example.edu"], "host": "me@node12", "opencorp": "/home/me/opencorp/packages/cli/bin/opencorp", "env": {"OPENCORP_BUN": "/home/me/.bun/bin/bun"}}'
```

- `host`: `[user@]host` of HQ's machine. `port`: its SSH port, if not 22.
- `jump`: up to 3 jump hosts, `[user@]host[:port]`, in order.
- `opencorp`: the absolute path of `opencorp` there (a checkout's `packages/cli/bin/opencorp`).
- `env`: `PATH`, `OPENCORP_BUN` or `OPENCORP_HOME` to set there, as absolute paths, when a
  non-interactive shell there lacks them.

Only these keys pass, each checked against a strict pattern, so nothing in the spec can become an SSH
option or a shell word. The script runs with only `PATH` (opencorp's ssh wrapper first,
which uses the visit's SSH config and records each ssh's exit), `HOME`, `SSH_AUTH_SOCK`, `OPENCORP_SSH_CONFIG`
and `OPENCORP_SSH_STATUS`, and stdin from `/dev/null`; its stderr goes to you. It exits 0 with the spec, 3
when HQ's office isn't there (no job, say; the reason on stderr), or 255 when it couldn't connect (`set -eu`
passes ssh's 255 through). Any ssh in it that exits 255, even one whose failure the script handles, means
"couldn't connect", so failover such as `ssh a true || ssh b true` isn't supported. Control commands don't
count: `ssh -O check login || ssh -fN login` works. A `reach.sh` you wrote or changed is shown, whole or as a
diff, and runs only once you approve it. `opencorp hq` exits 3 when no office answers there.

Each visit runs `opencorp hq --check` on HQ's machine, so that checkout needs this version of OpenCorp.

## Several offices

Each office you reach from this machine is a destination with a name you choose. `opencorp hq misha` learns
the way to it the first time, then reaches it, even while an office runs on this machine. Each destination
keeps its own path, local port and browser sign-in, so several can be open at once.

| Command | What it does |
|---|---|
| `opencorp hq` | This machine's office, when one answers. Otherwise your one destination, or a question listing them, the last used first; without a terminal it prints their names and exits 2. |
| `opencorp hq NAME` | Destination NAME. When it isn't saved, it offers to learn it under that name; without a terminal it lists the saved ones and exits 2. |
| `opencorp hq NAME --relearn` | Learns NAME's path again; the old one stays until the new one works. |
| `opencorp hq --list` | Each destination's name, host, local port and last use. |
| `opencorp hq --rename OLD NEW` | Renames a destination. |
| `opencorp hq --forget NAME` | Deletes a destination's folder, after asking; it needs a terminal to ask on. |

- **Names** are 1 to 32 lowercase letters, digits and dashes, starting with a letter or a digit. A few words
  `opencorp hq` uses itself, such as `list` and `ssh`, aren't names. A path learned with plain `opencorp hq`
  is named after the first host it reaches, such as `login1`, or `login1-2` when that name is taken.
- **Ports.** Your first destination gets 49381, and each later one the next port no other destination uses.
  `--port N` moves a destination to N, unless another destination has it.
- **Flags.** `--port`, `--sign-in`, `--no-open` and `--relearn` apply to the destination named. `--handle` and
  `--json` are for this machine's office.
- **Open destinations.** `--rename` and `--forget` refuse a destination another `opencorp hq` has open, and
  `--rename` refuses a name that is taken.
- **Files.** Each destination's files are in `~/.opencorp/hq/NAME/`. A destination whose `access.json` is
  broken names the file and says to relearn it; the others still work.

## Troubleshooting

A visit can't work with some SSH settings for the hosts it reaches. When a visit fails, `opencorp hq` reads
your config for each host that `reach.sh` and its spec name, and for their jump hosts, with `ssh -G` (which
connects nowhere), and names any of these you set:

- `RemoteCommand`: SSH refuses to run a command of its own beside it, such as the one in `reach.sh`.
- `RequestTTY force`.
- `SessionType none` or `subsystem`, `StdinNull yes` or `ForkAfterAuthentication yes` (OpenSSH 8.7 and
  later).
- A `ControlPath` in a folder that doesn't exist or that you can't write to: SSH logs in, then can't share
  the connection, and exits.

Keep such settings under a name you use by hand, not under the hosts in `reach.sh`, and create your
`ControlPath`'s folder (for example `mkdir -p ~/.ssh/tmp`):

```ssh-config frame="code"
Host login-tmux
  HostName login.example.edu
  RemoteCommand tmux new -A -s main
  RequestTTY force
```

If a visit can't reconnect after your machine sleeps, a connection your own SSH config shares may be stale: end
it with `ssh -O exit <login host>`, or set `ServerAliveInterval` in your SSH config so SSH notices a dead
connection.
