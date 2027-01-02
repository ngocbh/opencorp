---
title: "Talk to your team and hire"
description: "Open the TUI in a project folder to talk to your employees, and hire new ones."
---

`opencorp` opens the TUI, where you talk to your employees and hire new ones.

## Talk to your team

Run `opencorp` in a project folder. In a folder nobody has worked in yet, it first asks "Who do you
want to talk to?". `opencorp -c` continues the newest session in that folder. On an empty prompt, with your employee
not working, Ctrl+C twice leaves the chat; if the office can't be reached, `Connection lost…` covers the screen until
it is back, and one Ctrl+C leaves.

In the chat, each run of your employee's tool calls shows as one line, such as `+ 3 commands, 1 edit, 4 reads`:
click it to see the calls. "Verbosity" in the command list (ctrl+p) switches between Low (the default), Medium, which
folds only reads and searches, and High, which shows every call. Scrolled up in a long chat, click
`Jump to latest ↓` under it to go back to the newest message.

Enter sends a message. While your employee works, they read it before their next step; until then it has a grey
border, and a click on it moves it to the queue or deletes it. ctrl+x Enter queues a message instead: it waits for
their next turn, in a line above the prompt such as `2 queued · Then book the hotel.`. Click the line to see what is
queued: Enter steers with one now, ctrl+d deletes it, and ctrl+u puts it back in the prompt. Enter on an empty prompt
steers with the first. Anyone who may write in the chat may queue; only whoever opened it moves, deletes or takes back
a message, and only their own, so the line above the prompt lists only yours, and someone else's queued message has a
grey border in the chat. If a move can't finish, a toast says why, and the message goes back where it was, or into
your prompt. A message they read just before you take it back or delete it stays in the chat, and a toast says so. So
does one a reply that failed left unread, which can't be moved either: their next reply reads it, so send another
message to correct it.

| Key | What it does |
|---|---|
| Esc | While your employee works, stops them and keeps what you typed; if they were summarizing older messages, those stay as they were. What you sent that they hadn't read, queued or not, is their next turn. Esc stops the turn you see: if it ended just before, the next one goes on, unless your own message started it. Otherwise Esc twice clears what you typed |
| Ctrl+C | While your employee works, stops them and keeps what you typed. Otherwise it clears what you typed |
| Ctrl+X Ctrl+K | Twice within 3 seconds, cancels your employee's background calls: the [commands](/instruments/#the-shell) and Codex or Claude Code turns that moved to the background. The first press only says how many run, and which; the second cancels those it listed, not one that started since. They stop, and your employee reads that each was cancelled with their next turn; that note starts no turn, and the chat doesn't show it. Esc stops only the turn |
| ↑ at the top of the prompt | Takes back your newest message they haven't read, then the one before it, each on its own line ahead of what you typed. With none, brings back what you sent or cleared |

To add an image to a message, press ctrl+v with an image on the clipboard, or paste or drop the path of a PNG, JPEG,
GIF or WebP file. It shows in the prompt as `[Image 1]`, and goes with the message. A message takes up to 20 images,
20 MiB together, each up to 50 megapixels. The office shrinks an image over 2000 pixels on a side or 5 MiB as base64
(about 3.7 MiB of file) to fit both, often as a JPEG; an animated GIF it shrinks becomes a still of its first frame.
Your employee's model sees each image, in a prompt, a steer or a queued message alike, if it reads images, and can pass
it on to a Codex or Claude Code session it drives. A Codex or Claude Code session takes them too, and its harness reads
each with your message. If the model doesn't read images,
or the chat is a side chat or an SOP thread, the office refuses the message, a toast says why, and the message stays
in your prompt. In the chat, each image shows after the message's text with
its name, kind and size, and as missing once its file is gone. When ↑, ctrl+u or a move that can't finish puts a
message back in your prompt, its images come back too, each as an `[Image N]`. An image whose file is gone stays out,
and a toast says so. The history and the stash keep only a message's text, and ↑ says so when it brings back one
that had an image.

A chat's people are whoever opened it and your CEO, who answers for your employees. Only they stop your employee
with Esc, cancel their background calls, end the chat (`/end`, `/exit` or `opencorp end`), start SOP threads from it, and dismiss the results of the
threads started there; anyone else who writes in the chat is told whose chat it is. The office keeps who did each: a
toast says when someone else pressed Esc, an ended chat says who ended it, and so do the lines the TUI prints as you
leave and `opencorp end`.

Your employee reads each message with who sent it, so they can tell a colleague's approval from yours. That holds in
"Chat about this", in the answers to their questions, and for what is read to summarize a long chat's older messages.

The template chat summarizes older turns once the history exceeds 32,000 characters. Tool arguments,
results and reasoning count toward that limit. The summarizer sees short excerpts of tool calls and
results. The last four turns stay in full, even if they alone exceed the limit.

`/model` picks the model of your employee's next replies, from any of the office's connections; only the chat's people
may switch it (in a side chat, the question's addressee). The switch takes over
at the next reply, in the same chat run: a reply under way finishes on its model, a question your employee asked stays
open, and the commands and Codex or Claude Code turns your employee started keep running. The summary of a long chat's
older messages runs on the new model too. Your employee reads the switch as something you did, and doesn't answer it.
The first pick of an OpenAI model waits a moment while the office checks it. A chat whose flow's `model` input takes
no connection keeps the model it started on: the office refuses `/model`, and lint warns about the flow.

When you copy a flow from a newer template, copy the files it uses with it, such as `compact_history.yaml` with
`chat.yaml`: a flow may not load with an older one. A chat whose flow doesn't load fails and names the flow;
`opencorp doctor` says why.

A chat whose connection is removed moves to the default connection at its next message, with a note; your employee reads
the move as the office's. One whose connection was saved again under its name, with a new key, endpoint or sign-in, goes
on in the same run on the new login, with a note saying so. So does one whose connection is another provider's now,
unless a message was already waiting for its reply on the old provider, or the chat's flow doesn't name a pick's
provider, as one that takes no `/model` pick or a copy of an older template doesn't. The chat then goes on in a fresh
run, which keeps the conversation and answers what waits, with a note saying why. A chat whose flow writes `provider:`
itself runs on no other: it waits, with a note saying so, and goes on in the same run once the connection is that
provider's. A `/model` pick of another of that provider's, if the flow takes one, ends the reply, as in any pause, and
your next message runs on the pick.

When a reply fails because of the connection (its login, a limit, or a provider that is down), the chat says why and
keeps your message and the steps the reply had finished. Nothing tries it again by itself, since each try costs: your
employee reads both with whatever you send next, such as `go on`, so they needn't repeat those steps. A command or tool
cut off as it ran may still have done its work, so they're told to check first. After any other failure, such as a
message too long for the model, what you sent since the last reply still shows but is left out of the conversation, with
those steps: change it, or send it again. The third failed reply in a row leaves it out too, whatever failed; one that
was only cut off, as by Esc, doesn't count. When nothing failed and only the chat's run can't go on, as after some
updates of the office, a fresh run goes on from those steps and answers your message by itself, once. Only when the
run's log can't be read is the message lost; the chat then asks you to send it again. If that log can't be read only
after the fresh run took some of what waited, the chat says so, and your next message tries the rest again.

If the office crashes while picking up your message or replying to it, it tries again once at startup.
If it crashes again at the same point without finishing a call, the chat rests and tells you why.
Your next message starts a fresh run that reads your message and the steps the reply finished.
An ordinary restart, update or shutdown doesn't count as a crash.

A chat pauses when a reply can't go on without a login: its connection was removed meanwhile, or holds a new login the
reply can't move to once it is at work (another provider's, or another way to sign in), the office's connections can't
be read, or a memory has no login to embed with. It shows `waiting`, with a note saying why, and finishes the reply by
itself, on the same connection, once that is put right; the reply also reads what you sent meanwhile. Esc ends the
reply instead, and the next one runs on the default connection if the chat's own is gone; a pick with `/model` ends it
too, and the next one runs on the pick. The message it was answering stays in the conversation. Some pauses only wait:

- While the connections can't be read, the office refuses messages, Esc and `/model`, and End closes the chat as failed.
  If you pressed Esc on a question before a restart, an answer can't reopen the stopped reply while it waits for a connection.
- A chat whose flow takes no `/model` pick runs only on its own connection, so it waits until that is added again.
- A chat whose flow writes an agent's `provider:`, or takes a pick and names an agent's `connection:`, waits until the
  office has a login for it. What you send meanwhile waits too: the chat says why again, and answers it then. You can
  take back what waits. After Esc it's answered only with your next message, or when you raise the cost cap it's over.
  When no login can help, as with another connection than the chat's own in a flow that takes no pick, the chat fails
  and says what to change in the flow.
- When a memory is read before the reply starts, there is no reply to end: the office's owner must restore its login.

A chat has no cost cap unless one is set: its own, set with `/cost-cap`, or the company's (`defaults.cost_cap_usd` in
`company.yaml`; a side chat's is `defaults.side_chat_cost_cap_usd`). A chat stops at its cap and waits on your
employee's manager, who gets a work item to raise it. The reply at work is cut (it shows interrupted), and the messages
it hadn't read yet wait with any sent since, as do your employee's background notes, through an office restart too; a
side chat opened again at its cap holds them too. Messages that wait show unread, and you can still move, delete or
take back yours. The commands and Codex or Claude Code turns already in the background
finish, and the work item names them; no new one starts until the cap is raised.
Each model call counts at the price of the connection it ran on ([Models](/models/#prices)), and only spend on a key
counts toward the cap, never a subscription's. `/cost-cap` sets a new cap, above that spend so far:
one turn then answers what waited, and a cut reply with nothing waiting stays cut. If that turn can't start, the chat
says so; send a message to try again. Only whoever opened the chat, or
your employee's manager, may set it. A chat that ends at its cap keeps each message your employee never read, marked
"not sent: the chat ended over its cost cap".

A session's id in your employee's reply shows as a link named after that session, such as `@minh · codex 1` or
`@minh · chat`; one of the chat's Codex or Claude Code sessions opens in [the pane](/instruments/#the-pane).

## When your employee asks

Your employee asks people with `ask_question`. A question to you, the chat's person, takes the prompt's place as a
card: pick an answer or type one, or talk it through first with "Chat about this" (ctrl+o). In a chat, a message you
send while it is open answers it; if the chat can't take it now, say over its cost cap, the answer is kept and your
employee reads it when the chat goes on, so don't send it again. An SOP thread's questions are answered only on their
card. They may also ask their manager, who gets a work item for it, anyone in the company by handle, such as `@kai`,
or, from an SOP thread, the chat it was started from (`starter`).

- **Another employee** answers in an ask thread of their own, on their own model. It reads the asking session's
  folder and the work items, and nothing else: whatever their `permissions` says, it can't change files, run
  commands, reach the network, ask anyone or start anything. It runs OpenCorp's own ask flow, never a file in your
  company repo, and its mode stays `dontAsk`. Its reply is the answer. It takes no message; you may stop
  it. It counts toward that employee's `max_sop_threads`, and spends from the same cost cap as the chat or thread
  that asked.
- **The starter chat** gets the question as a message, once, and your employee answers it there with
  `answer_question`. A thread started from another SOP thread, or from a chat that has ended, asks you instead.

A question asked of someone else comes to you, the asking chat's or thread's person, as a card with a note saying
why, when:

- the ask thread ends without an answer: it failed, or you stopped it;
- the starter chat's turn that read the question ends without an answer, or the chat ends;
- the person asked leaves the company.

Only the person asked answers a card, chats about it, sends it back or stops it. Anyone else sees one line above the
prompt, such as `@minh asks: Which database? · waiting on @kai`, and what they type is a message to the chat. In your
own chat, `/take` answers a question waiting on someone else yourself: its card comes to you, with a note that you
took it, and an ask thread working on it stops.

## Hire

In that picker, or after opening it with `/people` or ctrl+x p, pick "Hire new…". Fill in Name,
Handle, Title and Manager (you, by default). The first Enter shows the change to the company repo;
the second hires. `office`, `opencorp` and `yian` can't be anyone's handle: OpenCorp and Yian speak as
them.

Two people may share a name: your employees, the TUI and HQ tell people apart by handle, as in
`Minh Nguyen (@minh)`. No two handles may read alike. OpenCorp checks for differences in case, hyphens
and Unicode lookalikes. For example, `li-ming` reads as `liming` and `kirn` reads as `kim`.
The preview names the person a handle reads as. A name can't hold an invisible or control character,
a space at an end or doubled, other whitespace, or a mark that doesn't show. The joiners inside an emoji drawn as one picture, such as a
technologist or a rainbow flag, are fine. `opencorp init` and doctor check names and handles the
same way.

## What your employee works with

Your employee runs their commands in a sandboxed shell, and hands work to Codex or Claude Code when `tools` in their
`person.yaml` lists that harness. [Instruments and permissions](/instruments/) says how you watch and steer each one,
what `permissions` lets it touch, and where that permission stops.

To let your employee's Codex and Claude Code use one of your MCP servers, name it in their `permissions`
(`mcp_servers: [github]`). An allowed server runs as you, outside their folder fence: allowing `github` lets them do
whatever your GitHub token can. See [MCP servers](/instruments/#mcp-servers), and
[Give an employee GitHub](/github/) to set up GitHub's server.

To let their Codex and Claude Code drive a browser, run `opencorp browser install` once and add `browser` to their
`tools`. It reaches only what their network setting does, and is signed in nowhere. See
[The browser](/instruments/#the-browser).

## SOPs

An SOP is work your employee does again and again, written as a flow, such as handing a task to a harness. List your
employee's SOPs under `sops:` in their `person.yaml`:

```yaml
sops:
  - flow: ../../shared/flows/drive_harness.yaml   # relative to people/<handle>/
  - flow: ../../shared/flows/Fix Bugs.yaml
    name: fix-bugs
  - flow: sops/triage.yaml                         # a filling, named by its id
```

```yaml
# people/<handle>/sops/triage.yaml
id: acme_triage
template: ../../../shared/flows/triage@1
fill:
  company: Acme
```

- `flow` is the SOP's flow file, relative to the person's folder.
- `name` names the SOP, and defaults to the flow file's name without its extension. A name is lowercase letters and
  digits, with single `-` or `_` between them. One name names one flow across the company, and a person lists it once.
  Each name keeps its own notes, so list a flow under one name.
- `flow` may name a [filling](https://yian.readthedocs.io/flows/#fillings), which fills the `{{holes}}` of a flow
  template. Its `id` is the SOP's name, so leave out `name`, or give the same one; two fillings of one template are
  two SOPs, each with its own notes. A filling may fill another that leaves holes open, as your employee's fills the
  company's, but the SOP must fill every hole: lint names each one left open. The template's `uses:` paths stay
  relative to the template, wherever the filling is.
- An SOP isn't a chat: a flow that takes `summary`, `history` and `turns`, the inputs a chat binds, can't be one.
- Each input of an SOP's flow needs a type JSON describes (no `None`), since its start's form and your employee's
  `sop_start` are built from them.
- An SOP's start may give it messages, in any input whose type can hold one. A user message in your employee's start
  is signed as your employee's; one in yours reaches the SOP's agents as yours. A start is refused when a message in it
  names an author, or is one only a run makes: an assistant, tool or system turn, or a tool call or its result. Your
  employee's is refused too when an input would take a user message but can't hold who sent it, as a `dict(str, str)`
  would take `{role: user, text}`. While it runs, an SOP takes messages through an `Inbox(Message)`, which signs each
  with who sent it.
- A `file` input, at any depth, names a file in the folder the thread works in, by a path there or a `file:` URL; a
  start that gives one elsewhere, or a URL of another kind, is refused, and so is a default that does. The thread
  keeps each file's real path. The office checks it once, at the start: an SOP's code that opens a file later must
  check the real path itself. A file inside a dict, such as a `dict(str, file)`, is a file input too, and the start's
  form marks it.
- Any value with exactly a file's keys, `uri` (text), `mime` and `name` (each text or null), counts as a file,
  whatever its type, since a flow may read it as one. So a record of your own with those three keys is refused when its
  `uri` is a web address: give a link other keys, such as `{uri, name}`.

`opencorp doctor` checks the SOPs listed. See [Starting a thread](#starting-a-thread) for how one starts.

### How an SOP runs

Each run of an SOP is a thread: a session of your employee's beside their chats, named for its SOP and numbered per
employee, such as `fix-bugs r1`.

- A thread runs its SOP's flow once, from the inputs it was started with. It has no transcript: you follow its run
  node by node, as [Run Logs](/hq/#run-logs) shows it, and "Chat about this" on one of its questions starts from that
  run.
- What you send goes to an inbox its flow declares: text to an inbox of messages (`messages` unless you name
  another), and a value to any other, which only the thread's person may send. A value is refused as a start is, for a
  message that names an author or that only a run makes, and for a file outside the thread's folder. A thread whose
  flow has no inbox can only be watched and stopped.
- Its questions, and its flow's, come to its person as cards, and are answered only there: text you type goes to its
  inbox of messages, and the question stays open.
- Stop ends a thread, and only its person or your CEO stops it: its run is cancelled, and its commands and Codex or
  Claude Code turns are stopped. Only they interrupt or end the thread's Codex and Claude Code sessions, too. A stopped
  thread says who stopped it: `stopped by @ngoc`.
- A thread runs under the chat or thread it was started from in [Run Logs](/hq/#run-logs), named by its SOP. The
  same start made again, after a crash say, gives the same thread.
- A thread you start has its own cost cap, as a chat has. A thread your employee starts spends from the cap of the
  chat or thread at the root of its chain of starts: every live thread of that chain stops once their costs together
  reach it, and a raise on any of them, by the root's person or your employee's manager, wakes them all.
- At most 8 of your employee's threads run at once (`defaults.max_sop_threads` in `company.yaml`; a change applies to
  every thread from its next start or wake). A thread runs while its run works, not while it waits on you or on its
  inboxes. Past the limit a thread is `queued`: one you start waits
  to start, and takes no message until it runs; one already running gets what you send, and works on it once a slot
  frees. A free slot goes to a running thread before one waiting to start, each oldest first. Chats never wait for a
  slot.
- A thread never moves to a fresh run. A run that fails fails its thread, and so does a run whose log is lost. A run
  that never started is queued again, to start as before.
- Its run keeps the connection it started on, and `/model` picks only among that connection's models. A new key, new
  header values, another model of the connection or a [reasoning summaries](/models/#reasoning-summaries) setting
  doesn't matter. When its connection can't be used, or a memory has no login to embed with (its provider's default
  connection), a thread pauses with a note saying why, and goes on by itself once that is put right. When its
  connection is removed or holds another login (its endpoint, header names or sign-in changed, or a login was added
  again under its name), the thread can't go on: stop it, and start it again. A paused thread takes no message.
- When the office starts again, a thread goes on where its run stands, or ends as its run ended. Threads that were at
  work when it stopped or went down get their slots back first; then the others whose runs go on, then those waiting
  to start, each oldest first.
- If the office crashes three times in a row while starting a thread or at the same step without finishing
  a call, the thread fails and tells you where it stopped. A crash during a chat reply doesn't count
  for threads. The chat rests first. Restarts, updates and shutdowns don't count.

### Starting a thread

A person starts a thread, or your employee starts one from any of its chats and threads. Only your CEO, or a person
your employee reports to, directly or up the chain, lists and starts its SOPs, in a chat or outside one: an AI manager
on the chain can't, but a person above it can. Anyone may still chat with your employee; anyone else who tries to start
one is told who may.

In a chat or thread, only its people start threads from it. Your employee's own start there is for the chat's or
thread's person: when that person may not start its SOPs, the start is refused, and your employee is told who may, to
tell them. So in a chat opened by someone off the chain, your CEO types `/sop` there themselves; anyone else on the
chain starts one from their own chat or outside one. Outside a chat (the TUI's home screen, HQ's person panel), the
starter picks the folder and [the mode](/instruments/#the-mode) the thread starts in (`auto` to begin with), and the
thread answers to them.

- **In the TUI**, `/sop` in a chat starts a thread from that chat, and "Start an SOP thread from …" in the command
  palette starts one from the thread in the pane. On the home screen, `/sop` starts one of the employee you're with,
  in a folder and a mode you give; find it in the picker of a chat with them. Pick the SOP, then fill in the form of
  its inputs: one field per input the flow takes from a start, required ones marked, a record or a list typed as
  JSON. Tab moves to the next field and shift+Tab back; Enter on the last field, or ctrl+s, starts it. The office
  checks the inputs as the run will, their types and the flow's `asserts:` both, and the form says what doesn't fit.
- **In HQ**, an employee's panel starts one of their SOPs with the same form, in a folder and a mode you give.
- **Your employee** starts one with its `sop` tools, which the chat flow grants: `sop_list` names the SOPs it may
  start from there (and says when none starts for the chat's person), `sop_start` starts one with its inputs and
  gives the thread back at once, `sop_status` reads how its threads stand, `sop_message` sends one a message, and
  `sop_stop` stops one. Its result comes back to the chat as a message when it ends. `sop_start` offers the SOPs listed at the chat's commit, with their inputs; an
  employee who lists none has no `sop` tools.

- **What it takes.** A thread your employee starts, or one that the chat's or thread's approver starts there, takes
  that session's mode, a copy of its session rules, its folder, company commit, connection and model, and its person:
  it never starts looser than the session it came from. Your rules files apply beside the copy, and the stricter rule
  wins. Your CEO's start in a chat someone else opened begins as a new chat does: `auto`, no session rules, the
  company's latest commit, your employee's own model, and your CEO as its person. A start outside a chat begins the
  same way, in the folder and mode its starter picks, with them as its person. Only a thread's person changes its
  mode or rules later.
- **What refuses it**, before anything is stored, with the reason: the SOP doesn't pass the company's lint at the
  thread's commit, isn't listed there, is no longer listed in `person.yaml`, is given an input its flow doesn't take
  or inputs that don't fit its types or `asserts:`, or already runs up the chain of threads it would start from; or
  the thread's person isn't your CEO or a person your employee reports to. So does a rule: a deny rule on
  [the flow's file](/instruments/#rules-on-a-flow), or on a tool or flow that its own steps call, refuses it in every
  mode, and in `dontAsk` allow rules must cover each module and MCP tool they call, as for a
  [granted flow](/instruments/#the-mode). A queued start is judged by the rules again when its turn comes, and the
  thread fails with the reason if they refuse it; an ask rule doesn't ask a second time.
- **A tool module's alias.** Rules name a module by its alias, and a module is its file in the company repo (a link
  counts as the file it leads to, which must be a regular file in the repo). A start is refused when a module the SOP
  reaches is imported under another alias by any flow the company lists or keeps in `shared/flows/`,
  at the thread's commit or at your latest commit, whose rules judge it; and while such a flow, or a `person.yaml`,
  doesn't load, since its aliases can't be known; `opencorp doctor` names each such file and why it doesn't load. A
  thread that starts at an older commit is refused when a module it reaches changed since, or is over 4 MiB: each must
  be in your latest commit at the same path, as a plain file with the same contents. Start it from your latest commit
  instead.
- **Your employee's start** is also a tool call, `host sop start <name>`, decided as starting a Codex session is: a
  deny rule refuses it, and an ask rule or `ask` mode asks the thread's person on a card before it starts. A person's
  start asks nothing, so while a rules file doesn't load it is refused, saying which.
- **What your employee reaches.** Its SOP tools see and steer only the threads it started from that chat or thread,
  or that the approver started there, and theirs in turn; a thread someone else starts there answers to them.

### When a thread ends

- A thread that ends keeps its result: its run's output as text, or why it failed or was stopped. A result over
  64 KiB is cut, with a note saying so.
- The chat or thread it was started from gets the result as one message in its inbox of messages, which its agent
  reads as a turn. No other session gets it. One that can't take it yet (queued, or paused) gets it once it can, and
  a restart sends it again only if it never arrived. One that has ended, or whose flow has no inbox of messages, never
  gets it.
- When a chat leaves the result out because the reply to it failed, its employee still reads that the thread ended, and
  that you can read the result on the thread. The chat says which thread's result it was.
- When someone other than that chat's or thread's approver started the thread there, its result, and any question it
  asks the chat, says who did: `started here by @lan`.
- The result stays with the thread until its person, or one of the people of the chat it was started from,
  dismisses it.
- Ending the chat a thread was started from leaves the thread running.
- When someone leaves the company (their folder goes from `people/`), the office stops the threads of theirs, if
  they are an employee, and every thread whose person they were, with the reason `person_removed`. It checks again
  each time it starts. A person file that doesn't load isn't someone leaving.

### Follow a thread

In the TUI, the threads started from a chat show in a bar under its prompt, each with a mark: `●` running, `?`
waiting, `✓` done, `✗` failed, `○` queued and `■` stopped, such as `● review r1  ✓ fix-bugs r2  ? ask @kai`. An ask
thread, in which an employee you asked answers, shows while it runs. A finished thread stays in the bar until its result
is dismissed. The picker (↓ at the end of the prompt) lists them, and every other SOP and ask thread of the
chat's employee, after the chat's Codex and Claude Code sessions, with how each stands: queued, running or waiting on
you, and under ctrl+a done, failed or stopped. A paused thread, waiting with no question open, shows its note.

What an SOP thread started from a chat waits on also shows in the chat, above the prompt, named for the thread, such as
`drive r1`: a card for each of its questions and approvals to you, its Codex and Claude Code sessions' included, and a
line when it waits on someone else, is at its cost cap or is paused. ctrl+t moves between the card and the prompt, so
you can answer there or go on chatting. While the thread's pane is open, you answer its cards in the pane.

Click a thread in the bar, or pick it, to open it in [the pane](/instruments/#the-pane), which shows:

- its run, node by node as it runs, with each node's kind; the open node and the newest also show their inputs and
  outputs, and an agent's model calls with their tool calls. Click a node to show or hide its own;
- a card for each of its questions to you, and its Codex and Claude Code sessions', answered there, and a line for each
  waiting on someone else, such as `@minh asks: Which db? · waiting on @kai`;
- a box that sends to its inbox of messages while it runs, when its flow has one. An ask thread has none;
- its result once it ends.

| Key, in the pane | What it does |
|---|---|
| ctrl+s, then y | Stops the thread; only its person or your CEO may |
| ctrl+t | Answers a question waiting on someone else yourself, if the thread is yours |
| ctrl+o | Fills in a form for one of its typed inboxes, such as a verdict, and sends the value; only the thread's person may |
| ctrl+r | Dismisses its result; only the thread's person, your CEO, or whoever opened the chat it was started from may |

A running SOP thread's row in the picker offers ctrl+d, its Esc. Esc cuts the agent at work that reads the thread's
messages as it works, or else the next one to start before the thread next takes a message, and the thread goes on; an
agent cut whose output isn't `Optional` fails the thread. A thread whose agents read none, such as an ask thread, has
nothing Esc stops. If a reply waits for a slot or a higher cost cap, Esc still stops it. The stop
survives an office restart. A thread's cards have no Esc stop and no "Chat about this".

### What an SOP remembers

An SOP's flow may declare two memories, and no other: `profile: !FileMemory`, the employee's profile, which an SOP
only reads, and `notes: !FileMemory`, the SOP's notes. Its agents read the notes and add to them, so each run learns
from the runs before it. The notes are the folder `sops/<name>/memory/` in the company repo.

- Every run of one SOP shares its notes, whichever employee runs it. What one employee's run writes, a later run of
  another employee reads in its prompt. Notes are text, never permissions: they change no rule, mode or grant, but
  they can steer a later run. List an SOP only for employees whose runs you'd let teach each other.
- Every change to the notes is a commit, `notes(sops/<name>): <session> (@handle)`, naming the employee whose run made
  it. Read, edit or revert the notes as any other file: your edit is committed as `notes(sops/<name>): hand edit`.
- A run can't erase the notes, read their history or reset them.
