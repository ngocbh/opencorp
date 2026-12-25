/** The terminal instrument's shell: an interactive bash on a PTY, with job control and no line editing, aliases, brace
 *  expansion or history, which an agent and the owner share.
 *
 *  **What the model sees** is the screen as it is (`ModelView`), and the record keeps it. The owner's keys go
 *  straight to the running command; what the terminal echoes of them is screen output like any other, and input it
 *  doesn't echo, as at a password prompt, is in no output, so it reaches no view, record or log. The shell keeps no
 *  copy of the owner's keys and logs nothing. Only the echo of the line the host types for the agent is cut, with
 *  `$ <command>` in its place.
 *
 *  **When the shell is at its prompt, the kernel decides.** The office holds the terminal, so it reads which process
 *  group holds its foreground (`PtyProcess.foreground`, by the ids the office's processes see, through the sandbox's
 *  PID namespace). With job control on, each job holds it in a group of its own, and the shell's group only while the
 *  shell runs itself: at its prompt, or in a builtin. So the shell is back at its prompt only when a marker the office
 *  takes says so (below) and, as the marker comes, the foreground group is the one the shell held when it was ready,
 *  still led by the shell (`isShell`: the name, start and program file it had then, and not stopped), with nothing
 *  else in it (where the owner's `$(…)`'s program would be, or a process that joined it), and job control still on, as
 *  each marker's options say (off, each program runs in the shell's own group, where the shell then isn't alone). A
 *  marker that comes while the kernel says otherwise is taken as nothing but the next nonce it names, which the shell
 *  may have moved on to (one forged needed a nonce the office takes anyway): no text a program prints, with whatever
 *  nonce, makes the office type into another program or give the owner's line away.
 *  The end of the agent's command that comes with the shell in front but not alone, or job control off, is taken, and
 *  the shell held as not at its prompt (`away`) until a marker that passes. What is held hides no marker after it: the
 *  command's nonce is still taken, and a command whose end came while a line typed ahead held the terminal ends at the
 *  shell's next prompt, with the exit its end gave. So it is when, right before it types the agent's command, the
 *  office reads the kernel again, or the owner starts a line at the idle prompt, and it says the same: the owner's view
 *  says why and how out (end that program, or close the shell), once, and the owner's key
 *  still goes. A prompt the kernel holds with the shell in front, as the owner's command ends, says so too, and after
 *  3 s refusals say to close the shell. With the shell in front and no marker, the shell is idle but unknown: the
 *  office waits. The markers carry the details: exit codes, the folder, the nonce chain, whether the drain ran. An
 *  `exec` of bash itself, or of a script bash runs, keeps the shell's name, start and program file, and passes as the
 *  shell; in the Linux sandbox, where the shell runs sealed from a copy of its own (below), only an `exec` of that copy
 *  (`$BASH`) does. sh prints its markers as it expands its prompt, whose programs (the next nonce's `od`, and the check
 *  that keeps it out of programs' environments) bash's sh runs with job control, in groups of their own: so sh's
 *  markers are judged once that prompt has been expanded (`PS1`'s own marker shows), or after 2 s.
 *
 *  **What the kernel can't tell apart:** the shell at its prompt from the shell running itself, in a builtin that reads
 *  the terminal (the owner's `read`, which a line typed then feeds) or between two of a line's programs (`ssh a; ssh
 *  b`, which a line typed then is left queued for). A marker forged at such a moment, with a nonce that shell code the
 *  agent's command left (a function named `builtin`, a trap) or a program that can read the shell's memory (below)
 *  found, still makes the office type there. A process the agent's commands leave in the shell's session can move the
 *  foreground (`tcsetpgrp`, with SIGTTOU ignored) between the office's read and its write, or while the owner's
 *  program runs, whose next keys then reach it: bash needs `tcsetpgrp` for its jobs, and the sandbox's seccomp filter,
 *  which sees only a call's number and arguments, can't tell bash's calls from another process's. Nor can it refuse a
 *  `setpgid` into the shell's group, as bash's pipelines make theirs; the shell, not alone in its group then, is held.
 *  Pushing input into the terminal itself (TIOCSTI), to whatever program holds it, the owner's ssh included, the
 *  sandbox refuses: its seccomp filter on Linux (doctor warns where it can't load), Seatbelt's profile on macOS. The
 *  sandbox is the security boundary.
 *
 *  **Where a command ends.** The host types the agent's command as `{ \__oc_b <start> '<folder>' && eval
 *  '<command>'; }; { \__oc_s <nonce> $?; } 2>/dev/null`, with a fresh start token and nonce for each command. `__oc_b`
 *  prints a start marker with the start token and the prompt's nonce (below), which no typed line holds: the shell
 *  itself has read the line, and no end counts before that. It fails, and its marker says why, when the shell isn't in
 *  the folder the gate decided the command in, as a line typed ahead can move it after the office looked, or writes
 *  what it reads elsewhere by then (below): the command doesn't run, and its end has no exit (`unrun`). It compares the
 *  folders themselves (`-ef`), so one renamed or removed since counts as another, unless its old name leads there; with
 *  the folder unknown to the gate, nothing is compared. `__oc_s` sets `__oc_n` to the nonce and keeps the command's
 *  exit code; the `PROMPT_COMMAND` the shell's set-up line installs then puts the terminal's line settings back as they
 *  were at the start, prints a marker (an OSC holding `__oc_n`, the exit code, whether it drained the terminal and the
 *  next prompt's nonce) and clears `__oc_n`. Only a marker with the command's nonce ends it, or the shell's next prompt
 *  once a Ctrl-C has reached it.
 *  - The nonce is in no variable, `PS1` or environment while the command runs, or between commands: it reaches the
 *    shell in the typed line's last call, which runs once the command has. The shell reads the whole line before it
 *    runs any of it, so nothing of it is left for the command to read as input.
 *  - `__oc_s`, the prompt's function and `PROMPT_COMMAND` are read-only, so a command can't redefine or unset them.
 *    They print each marker with the builtin printf, so no program's arguments hold a nonce, and run `stty`, `pwd`,
 *    sh's `od` and `sh` at the paths the set-up found, each without the loader's variables a command exports
 *    (`CLEAN`).
 *    That stops a function named `printf` or `stty`, but not one named `builtin`, or by a program's path, which bash
 *    looks for before the program: shell code a command leaves, which changes how the shell runs (below).
 *  - The line settings come back before each marker, so a command's `stty eof ';'` can't split the next typed line.
 *  - No history keeps a line the office types, which names `__oc_` (`HISTIGNORE`, read-only), and no trace has its
 *    nonce: the call that takes it runs with its stderr, where xtrace writes, going nowhere.
 *  - The shell can't turn verbose off before it reads a line (bash puts back what its prompt changes), so once it or
 *    xtrace has written to anything but the terminal (a command's `exec 2>file`), the agent's commands are refused
 *    until the shell is closed, as that file would get the line's nonce. No later marker says otherwise. A line typed
 *    ahead can do it after the last marker: the file then gets a nonce, of a command that doesn't run.
 *  - `eval` takes a command whatever its syntax: one that doesn't parse fails and still ends.
 *  - A nonce or start token the shell prints (with `set -x`, say) is neutralised in the views, even split across
 *    reads.
 *  - The gate's folder (`cwd`) is the kernel's on Linux, whatever a marker says. On macOS it is the marker's, as the
 *    kernel has it (`pwd -P`, by path), not as `$PWD` says: only a marker with the agent's nonce sets it, so after any
 *    other end, the owner's command or one a Ctrl-C stopped, it is unknown until the agent's next command ends. A
 *    command that can forge its end (below) can forge that marker's folder too.
 *
 *  Without `PROMPT_COMMAND` (another sh), the typed line puts the settings back and prints the marker itself with sh's
 *  builtin printf (`SH_END`, which `eval` runs once `set --` has put the nonce in `$1`), and `PS1`
 *  is a prompt's marker. A prompt's marker is the shell back at its prompt: the end of the owner's command, and of the
 *  agent's once a Ctrl-C has reached it (a Ctrl-C stops the rest of the line).
 *
 *  **A command with no end of its own.** The shell drops the rest of a line when a program of it dies of SIGINT, the
 *  command's end with it. But a prompt's marker with no end proves nothing, as the command can print it (below) and
 *  then wait in a builtin, which the kernel can't tell from the prompt, for the next line the office types. So once the
 *  kernel has said for 3 s after such a marker that the shell sits at its prompt, the command ends with no exit, and
 *  the office types no more for the agent in that shell: there is no line to take, and the shell is the owner's until
 *  it's closed. A prompt after a Ctrl-C ends a command that way too when the kernel says that the shell ignores SIGINT
 *  (Linux only) or that the terminal sends none. One that only catches it (`trap : INT`, or in a program of its line
 *  that then exits as usual), or ignores it for a while, can still print its own end after a Ctrl-C and read on: the
 *  module's limit.
 *
 *  **A command whose line the shell never read** didn't run, and ends saying so (`UNRUN`). The office can't always know
 *  that the shell still has a line of the owner's to read, typed as the last command ended: one that reads a line
 *  itself (`read`) takes the agent's. So when a prompt comes before the start marker, or the agent stops a command that
 *  hasn't started, and the shell then sits at its prompt for 3 s, a Ctrl-C drops whatever is left of the line, and the
 *  prompt it brings ends the command. The line is never typed twice.
 *
 *  **A prompt's nonce.** A prompt's marker has no command's nonce, so it carries the prompt's own: each marker names
 *  the nonce the shell's next prompt will carry, 8 bytes from `/dev/urandom` that the shell keeps (`__oc_q`), and the
 *  office takes a prompt's marker only with the nonce the marker it last took named. bash reads them with builtins
 *  alone, in a fork of itself (`NEXT_BASH`); sh with `od`, at a pinned path (`RANDOM_SH`). A shell whose first prompt
 *  names none (no `/dev/urandom`, or sh's `od`) fails to start, as no command of the owner's could end. The shell
 *  prints the nonce only in its markers: the prompt's trace goes nowhere, none can go to another file
 *  (`BASH_XTRACEFD` is read-only), and a command that prints it shows `[nonce]`, even split across reads. No program's
 *  arguments hold it, and no loader's variables a command exports reach sh's `od`. It never reaches a program's
 *  environment: bash keeps it in an array's element, which bash never exports, whatever `set -a`, `export` or a
 *  nameref says; sh has no arrays, so its prompt names no nonce (0) while allexport is on or the nonce is found in the
 *  environment, and the agent's line unsets it before it makes the next, so an `export` doesn't last. A sh left with
 *  `set -a` on takes no prompt until it's off. So no program the shell runs, the agent's or the owner's, can know it,
 *  unless it can read the shell's memory, or the output of what makes it: on Linux with `kernel.yama.ptrace_scope` 0,
 *  or no Yama, any program of the user's can, but none in the sandbox, whose seccomp filter refuses ptrace and
 *  process_vm_readv, and which runs the shell, its forks and sh's `od` sealed (`sealed.ts`), their `/proc/<pid>/`
 *  closed to every other process there; doctor warns where the sandbox can't keep it. A program of the user's outside
 *  the sandbox still can. Code the shell runs itself can read it: the agent's command, which the permission check asks
 *  about when it names `__oc_` (`policy.ts`), and which can use it only to forge the prompt after a Ctrl-C has reached
 *  it, as the office takes no other prompt while that command runs; the owner's command; and a function or trap a
 *  command leaves, which changes how the shell runs and so can forge any marker, as a DEBUG trap can a command's end. A
 *  marker the office can't take changes nothing: the owner's command still runs, their line stays held, the drain still
 *  waits, and the agent waits with them. A prompt makes its next nonce its own only once its marker is out, so one a
 *  Ctrl-C starts over carries the nonce the office expects, or the one it just took, which the office takes again once
 *  a Ctrl-C has reached the terminal. After one reached the agent's command, which could read that nonce, the office
 *  only adds the next one it names to those the shell's next prompt may carry.
 *
 *  **A prompt that isn't the shell's own.** bash's `PS1` is a marker that a prompt shows, which a shell that takes
 *  `PS1` from the environment (a sub-shell, or one `exec` put in the shell's place) shows too; sh's prompt is its
 *  marker, which such a shell prints with no nonce. A prompt the office can't verify never ends the command that
 *  started it. Once one has shown for 3 s while the office waits for the shell's own (the owner's command's end, or
 *  the end of the agent's command a Ctrl-C reached), the owner's view and the model's say how to leave it (`exit`)
 *  or close the shell, and the agent's refusals say to close it; it fails closed, but visibly. When the shell's own
 *  prompts name no nonce any more (sh's with `set -a` on, or `od` stopped), leaving can't help: they say to close the
 *  shell (the employee's close, or ctrl+d once it's idle).
 *
 *  The marker keeps the record's boundaries and exit codes, and macOS's folder, honest; the kernel, not the marker,
 *  says the shell is at its prompt (above). The shell holds the typed line, nonce and all, while it runs it, so a
 *  command that changes how the shell runs it can still forge its end (a DEBUG trap sees the line, in
 *  `BASH_COMMAND`) or hide it (a command that hides it leaves the shell running until it is closed), and a command
 *  that outlives a Ctrl-C can forge the prompt after it with the nonce it read; either ends the command only while the
 *  shell holds the terminal. A program that can read the shell's memory (above) can read both nonces. Shell code a
 *  command leaves behind (a function named `builtin`, `printf` in sh, or a pinned program's path, which the shell looks
 *  for before the builtin or the program, or a trap) runs inside the shell and can subvert any marker, but not what
 *  the kernel says: what it can still do is the kernel's limit above. The owner's own command can end early by
 *  printing its prompt's marker from the shell itself (`printf` is a builtin).
 *
 *  **An unfinished line** the agent leaves when its command ends is killed (Ctrl-U), so neither the next command nor
 *  the owner's next line takes it on; a line the owner typed after it on the same line goes with it.
 *
 *  **Stopping the agent's command.** Its interrupt, and a cut-off call's stop, send Ctrl-C only once the start marker
 *  says the shell has read the command's line: a Ctrl-C before that would make the terminal throw the unread line away,
 *  so whether the command ran at all would depend on timing. A Ctrl-C that comes as the command starts can still be
 *  dropped (bash ignores one that comes while it waits on a child that exits normally), so it goes again, up to three
 *  times, while the command runs on. One that comes as the shell starts a program can stop the line and leave that
 *  program running, in a group of its own: so the first waits, up to 300 ms after the shell read the line, while the
 *  shell's own group holds the terminal, for the command's program to hold it, and the line stops once that program
 *  does. An interrupt's goes nowhere if a secret prompt or the owner's line holds the shell as it waits. Past the
 *  wait it goes to the shell, which stops a command running in the shell itself; one whose program the shell was just
 *  starting can stop its line and leave that program, the agent's own, running until it ends: no Ctrl-C reaches it.
 *  No Ctrl-C goes while a job of the owner's holds the terminal (one the agent's `fg` brought back). The prompt after a line a Ctrl-C stopped still sends SIGINT to the shell's children in its own group (`pkill
 *  -P -g`, at its pinned path), what a `$(…)` left; a job in the background, in a group of its own, is spared. The
 *  owner's keys go straight to the terminal.
 *
 *  **The agent's keys**, and its interrupt, wait while the shell's session holds a job of the owner's: a process the
 *  kernel dates from before the running command began, and not the agent's own (`foreignJob`). Stopped or in the
 *  background, it would read a key typed now, queued in the terminal, once `fg` brought it back; no descriptor of the
 *  terminal reaches the office to flush that queue. The agent's own jobs are known by the kernel's ids, as each of
 *  its commands ends (`ownJobs`): the groups it made, every process in them started since it began, each with its
 *  leader's start, so a group that took a dead one's id isn't one. They, and whatever the running command starts,
 *  take its keys, whoever brings them back. Once its command's end has come but can't be taken yet (`endCame`), its
 *  keys, interrupt and Ctrl-C go nowhere: what holds the terminal then isn't its command, and may be a line the owner
 *  typed while it ran, which a command can keep the prompt from dropping (`strayKeys`); while those keys aren't
 *  dropped, nothing the command's end leaves is recorded as its own.
 *
 *  **The owner's line.** A line the owner is part-way through holds the shell for them: the agent's commands, keys and
 *  interrupt are refused until Enter runs it or Ctrl-C gives it back. Ctrl-D gives back only an empty line: part-way
 *  through one, it hands the text on unended. At bash's own prompt, where nothing runs, the terminal reads whole lines
 *  with the line settings the prompt put back, so the office knows what the keys do there: when every key since the
 *  last Enter or Ctrl-C was typed there, Ctrl-U (the kill key) gives the line back, and so does deleting it, counted
 *  from the keys: printable characters add their bytes and Backspace (DEL, the erase key) takes one off, until an
 *  arrow, Tab or other control key makes the count unknown. A key typed anywhere else (into a running command, over
 *  ssh, at a secret prompt, or in sh, whose prompt keeps the owner's own line settings) may reach a program, or the
 *  shell, as it is, so only Enter or Ctrl-C frees that line; a Ctrl-C at the prompt once the shell prompts again, as
 *  it drops what it read of the line then. Nothing the owner left joins the agent's next command, or runs before it:
 *  after their keys on the idle shell's line (but for a line their Enter sent), it goes after a kill (Ctrl-U). Keys
 *  typed anywhere else may reach the shell later as they are, whole lines among them (a raw program leaves them
 *  queued, Enter and Ctrl-C as plain bytes), past a kill's reach, as turning whole lines back on hands them to the
 *  shell. For those the office makes the drain flag, a file in the shell's temp folder, before it writes the key; the
 *  shell's next prompt (bash's prompt function, sh's prompt and the agent's typed line) removes it and reads and drops
 *  everything the terminal holds, before the shell reads a line, and its marker says it drained. The agent's next
 *  command waits for a marker that says so; without one in 2 s the shell stays the owner's until one does. No prompt
 *  drops the agent's own line: the office removes the flag before it types, then asks the kernel, which shows a prompt
 *  that took the flag before as another program in the shell's group, and makes it again only once the shell has read
 *  the line. A flag that is gone proves nothing, as a command or a process it left can remove it: the prompt then
 *  drains nothing, its marker says so, and the office makes the flag again. Only a prompt's marker the office takes
 *  (its nonce) can say it drained. The owner's type-ahead on the idle line is never dropped. Neither the kill nor the
 *  drain goes into a running program. The shell's state says when the owner holds it (`ownerTyping`).
 *
 *  **Secret prompts.** While a command runs, the shell checks `ownerPrompt` after each output chunk and every 200 ms.
 *  At a secret prompt (a password, passphrase or code) it waits for the owner and refuses the agent's keys and its
 *  interrupt, in every mode; so does a line the owner is part-way through. A reply ends on the prompt only once it has
 *  held for 50 ms, as a command that hides the input as it ends (`stty -echo`) looks the same until the shell's prompt
 *  puts the terminal back. Should the prompt end while the owner is part-way through their answer (the program timed
 *  out, or turned echo back on), the shell kills that line and drops the owner's keys until their Enter, saying so in
 *  the view, so a partial password never reaches a shell prompt or the record. Every other prompt, ssh's host-key
 *  question and Duo's menu among them, is the mode's to decide.
 *
 *  **What isn't guarded yet.** A password the owner types at a secret prompt can be read by other processes the agent
 *  started in the same terminal: a background process left over from an earlier command that reads the terminal, one
 *  that reads the memory of a program the owner runs there, which takes the secret (on Linux where Yama's
 *  `ptrace_scope` is 0, through `/proc/<pid>/mem`: the sandbox refuses ptrace and process_vm_readv, and seals the
 *  shell and ssh, but no other program, which on Linux 4.18 nothing can), or a fake prompt the agent's command
 *  prints itself. Nothing in the shell stops that yet: only the commands the session lets run stand in the way. In
 *  ask mode the owner approves each command; in default mode, each one past the rules and the known read-only forms;
 *  in auto and dontAsk, the rules and Auto's check decide, and no one reads a command for this. */
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Instrument } from "@opencorp/protocol"
import type { PtyProcess } from "../../platform.ts"
import { SEALED_DIR } from "../../runtime/sandbox/sealed.ts"
import {
  currentFolder, groupMembers, ignoresSigint, type ProcessInfo, processClock, processInfo, programOf,
} from "../../util/proc.ts"
import { type OwnerPrompt, ownerPrompt } from "./guards.ts"
import { ModelView, PlainText } from "./output.ts"
import type { InstrumentRecord } from "./record.ts"

/** A shell's state, as its host lists it. `command` is the agent's command while it runs, never the owner's.
 *  `ownerTyping` says a line the owner is part-way through, or their Ctrl-C whose prompt hasn't come, holds the idle or
 *  running shell, which they can give back: never at a secret prompt, or while the rest of a line is dropped, which
 *  hold it on their own terms. `unrun` says why the agent's last command never ran, or why nothing tells how it ended
 *  (`UNRUN`): it then has no exit. */
export interface ShellState {
  status: Instrument["status"]
  waiting: OwnerPrompt | null
  command: string | null
  exit: number | null
  error: string | null
  ownerTyping: boolean
  unrun?: string | undefined
}

/** What a call on the shell returns: its state, and a page of the model's view from where the call started. `next`
 *  is where the agent reads on from; `refused` says why nothing was done; `skipped`, that the page's start is no
 *  longer in memory. */
export interface Reply {
  shell: string
  status: ShellState["status"]
  exit: number | null
  waiting: OwnerPrompt | null
  output: string
  next: number
  more: boolean
  refused?: string
  skipped?: string
}

/** What a shell's host binds: how its PTY starts, its env, its record, and where its state and live output go. */
export interface ShellHost {
  /** Starts argv on a PTY: `startOnTerminal` with the host's profile, or `spawnPty` in tests. `seal` names the
   *  programs besides the shell that see its secrets (sh's `od`), which a sandboxed host seals with it
   *  (`startOnTerminal`'s `sealed.also`); the shell runs each from `SEALED_DIR` where it finds it there. */
  start(
    argv: readonly string[],
    io: {
      cols: number
      rows: number
      env: Record<string, string>
      onData(chunk: Uint8Array): void
      seal?: readonly string[]
    },
  ): PtyProcess
  /** The shell's environment (`scrubbedEnv` and `TERM` in the sandbox), which the shell clears of what would run code
   *  or set options at its start. */
  env: Record<string, string>
  record: InstrumentRecord
  /** Who runs the agent's commands, as the record names them: the agent's handle. */
  driver: string
  /** Called on every state change, for the host's `instrument.updated`. */
  changed(state: ShellState): void
  /** The raw bytes, the wrapper's echo cut and `$ <command>` put in, for the owner's live view only. */
  output(chunk: Uint8Array): void
  /** Which shell: bash where `/bin/bash` exists, else sh. */
  shell?: "bash" | "sh"
}

/** The longest line the host types, in bytes. Linux cuts a typed line past 4095 bytes. */
const LINE_MAX = 1000
const LONG_LINE =
  "a line of this command is over 1000 bytes; a terminal cuts longer lines (Linux keeps 4095 bytes, macOS 1024): " +
  "write a script with the file tools and run it"
const SECRET = "the program is asking for a password; only the owner types it. Call read to see what happens next."
const OWNER_TYPING =
  "the owner is typing a line in this shell, which holds it for them until Enter runs it or Ctrl-C gives it back to " +
  "you; at the shell's prompt, Ctrl-U or deleting what they typed gives it back too. Call read, and try again once " +
  "they have; if they seem to have stopped, tell them how to give it back"
const OWNER_SECRET = "the shell is waiting for the owner at a prompt for a secret; only they can answer or stop it"
/** What the owner's live view and the model's say when a secret prompt ends under the owner's answer. */
const DROPPED_NOTE =
  "\r\n[the prompt ended while you were typing: the rest of that line is dropped until you press Enter]\r\n"
/** What the owner's live view and the model's say once the shell has shown, for `STUCK_MS`, a prompt the office can't
 *  verify while it waits for one: when it isn't the shell's own, how to leave it; when the shell's own prompts name no
 *  nonce any more (sh's with `set -a` on), which leaving can't help, to close the shell. */
const STUCK_NOTE =
  "\r\n[OpenCorp can't verify this prompt (a sub-shell's, or after exec), so it can't tell when the command ends: " +
  "type exit until the shell's own prompt is back (after exec, that ends the shell), or have your employee close " +
  "the shell]\r\n"
const LOST_NOTE =
  "\r\n[OpenCorp can't verify this shell's prompts any more (in sh, set -a does that), so it can't tell when a " +
  "command ends: have your employee close the shell, or press ctrl+d on it once it's idle]\r\n"
/** What a refusal adds then, for the agent. */
const STUCK =
  "this shell's prompt isn't its own (a sub-shell's, or after exec), so OpenCorp can't tell when the command ends; " +
  "if it doesn't end, close this shell and run in a new one"
const LOST =
  "this shell's prompts can't be verified any more (in sh, `set -a` does that), so OpenCorp can't tell when a " +
  "command ends; close this shell and run in a new one"
/** What the owner's view shows, muted, the first time the agent's command is refused for that: why. */
const WRITES_NOTE =
  "\r\n\x1b[2m[your employee can't run commands here any more: this shell wrote what it reads or runs (set -v, " +
  "set -x) somewhere other than its terminal; the shell is yours until it's closed]\x1b[22m\r\n"
/** Why the agent's commands are refused once the shell has written what it reads or runs elsewhere (`SAME_STDERR`). */
const WRITES =
  "this shell wrote what it reads or runs (`set -v`, `set -x`) somewhere other than its terminal, where a program " +
  "could read the nonce of the line OpenCorp would type; close this shell and run in a new one"
/** Why they are refused once a command ended with no way to tell how, or whether it still reads the terminal. */
const UNTOLD =
  "the shell dropped the rest of a command's line, or shuts Ctrl-C out, so OpenCorp can't tell how that command " +
  "ended; close this shell and run in a new one"
/** Why the shell skipped the agent's command, as its start marker says (the shell is in another folder than the one it
 *  was decided in, or writes what it reads elsewhere), that it never read its line, or why a command's end says
 *  nothing (`untold`). */
export const UNRUN = {
  moved:
    "the command didn't run: the shell is no longer in the folder it was approved in (a line typed ahead moved it, " +
    "or the folder was renamed or removed); run it again to have it checked where the shell is now",
  writes: `the command didn't run: ${WRITES}`,
  unread:
    "the command didn't run: the shell never read its line (a line the owner typed took it, or a Ctrl-C dropped it); " +
    "run it again",
  untold: UNTOLD,
} as const
/** How long a prompt the office can't verify shows, while it waits for one, before the views say to close the shell. */
const STUCK_MS = 3_000
/** Why the kernel says the shell isn't at its prompt (`notInFront`, `notAlone`), whatever a marker says. */
const IN_FRONT = "another program holds the terminal"
const REPLACED = "the shell's process is no longer the shell (an exec replaced it) or is stopped"
const JOBS_OFF = "job control is off (`set +m`), so every program runs in the shell's process group; `set -m` turns it on"
const SHARED = "another program is in the shell's process group (one a $(…) or <(…) started, or one left running)"
const UNREADABLE = "the kernel can't say which program holds the terminal"
/** Why the shell can't start when the kernel can't say that it is at its prompt. */
const NO_FRONT =
  "the shell didn't take its terminal's foreground as its own process group's, so OpenCorp couldn't tell when it is " +
  "at its prompt"
/** Why the agent's command waits when the kernel says the shell isn't at its prompt, though a marker says it is. */
const AWAY = "the shell isn't at its prompt, as the kernel sees it"
/** What the owner's view says, muted, when the office finds that (`say`), and how to get out of it. */
const awayNote = (why: string): string =>
  `\r\n\x1b[2m[this shell isn't at its prompt: ${why}; what you type may go to that program: end it, or close ` +
  "this shell]\x1b[22m\r\n"
/** What a refusal adds once a prompt the kernel held has waited `STUCK_MS`. */
const HELD = "OpenCorp can't take the shell's prompt while that lasts; if it doesn't end, close this shell and run in a new one"
/** How long sh's markers wait for the end of its prompt's expansion (`SHOWN`), past which they are judged anyway (a
 *  prompt that goes to another stderr shows none). */
const PROMPT_END_MS = 2_000
/** How many next nonces of markers the kernel held the office keeps (`heldNonces`). */
const HELD_MAX = 16
/** Why the agent's keys and interrupt wait while a job that isn't its own is in the shell (`foreignJob`). */
const FOREIGN =
  "a job from before this command, which may be the owner's (started at the prompt, then stopped or put in the " +
  "background), is in this shell, and a key typed now could reach it once fg brings it back: only the owner types " +
  "or interrupts here while it is; run what needs typing in a new shell"
/** Why the agent's keys and interrupt wait once its command's end has come but can't be taken yet (`endCame`). */
const ENDED =
  "the command ended, but what holds the terminal now isn't the shell (a line the owner typed may be running as " +
  "theirs): only the owner types or interrupts here until the shell's prompt is back"
/** What a kill (Ctrl-U) echoes, whatever the line settings: erasures, or `^U` and a line end. */
const KILL_ECHO = "\b ^U\r\n"
/** The owner's keys that end their line (Enter, Ctrl-C; Ctrl-D only an empty one), kill it (Ctrl-U), and take a byte
 *  off it at the prompt (Backspace, which terminals send as DEL, the terminal's erase key; Ctrl-H isn't). */
const LINE_ENDS = new Set(["\r", "\n", "\x03", "\x04"])
const EOF = "\x04"
const KILL = "\x15"
const ERASE = "\x7f"

/** A marker: the OSC the shell prints at its prompt, with the agent's command's nonce (the prompt's own at any other
 *  prompt), the exit code, `1` when the prompt drained the terminal (`drain`) and where the shell writes what it reads
 *  (`SAME_STDERR`), the next prompt's nonce (`NEXT_BASH`) and, but for sh's prompt, the folder. */
const MARK = "\x1b]633;opencorp-mark;"
/** The text that begins the marker a prompt shows (`PS1`'s), which a shell prints once the prompt is expanded. */
const SHOWN = `${MARK};shown`
const MARKER =
  /\x1b\]633;opencorp-mark;([^;\x07\x1b]*);([^;\x07\x1b]*)(?:;([^;\x07\x1b]*)(?:;([^;\x07\x1b]*)(?:;([^\x07\x1b]*))?)?)?\x07/g
/** The first marker, which says the shell is ready. */
const READY = new RegExp(MARKER.source)
/** The longest folder a marker reports, in bytes: Linux's `PATH_MAX`. A longer one is unknown. */
const FOLDER_MAX = 4096
/** How far past `MARK` a marker runs: a nonce, a `;`, an exit code, a `;`, whether the prompt drained, a `;`, the next
 *  prompt's nonce, a `;` and the folder. */
const MARK_TAIL = 64 + FOLDER_MAX
/** What goes before each program a `kind` shell's prompt runs, at its pinned path: the loader's variables, emptied
 *  for it, so libraries a command exports (`LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`, and macOS's, where only bash
 *  runs) can't change what it does: the nonce's read, the drain, the line settings. A command that makes one of them
 *  read-only stops that program, and its prompt names no nonce. */
const CLEAN = {
  bash: "LD_PRELOAD= LD_AUDIT= LD_LIBRARY_PATH= DYLD_INSERT_LIBRARIES= DYLD_LIBRARY_PATH= ",
  sh: "LD_PRELOAD= LD_AUDIT= LD_LIBRARY_PATH= ",
}
/** 8 bytes of `/dev/urandom` as a signed decimal, which make sh's prompt's nonce: read by `od` at the path the set-up
 *  pinned (`CLEAN`), into a pipe, its trace going nowhere. In the sandbox that is od's sealed copy (`SEALED_DIR`),
 *  whose output, the pipe to the shell, no other process there can open (`/proc/<od>/fd/1`). A read that fails makes
 *  nothing, and no Ctrl-C stops it, nor the checks below: the shell would have no next nonce. They never take the
 *  terminal (`set +m`), as they can outlive a prompt a Ctrl-C starts over. */
const RANDOM_SH = `$({ set +m; trap "" INT; ${CLEAN.sh}"$__oc_o" -An -N8 -td8 /dev/urandom; } 2>/dev/null)`
/** bash: makes the next prompt's nonce and prints it, into `__oc_z[0]`, with no program whose output or memory
 *  another process could read: in a subshell, a fork of the shell (in the sandbox, sealed as the shell is) that runs
 *  only builtins, the builtin `read` takes 8 bytes of `/dev/urandom` (it skips a NUL) in the C locale, which the
 *  subshell alone sets, and the builtin `printf` gives 63 bits of them as a positive decimal, into the pipe to the
 *  shell. The prompt makes it its own (`__oc_q[0]`) only once its marker is out: a Ctrl-C that stops the prompt before
 *  then starts it over with the nonce the office expects, and one after, with the one it just took (which the office
 *  takes again). Each is an array's element, which bash never puts in a program's environment, whatever `set -a`,
 *  `export` or a nameref says, and arithmetic expansion assigns it. A read that fails makes 0, which names no
 *  prompt. */
const NEXT_BASH =
  "$((__oc_z[0] = $(LC_ALL=C; IFS= builtin read -r -N 8 v </dev/urandom && [[ ${#v} == 8 ]] && builtin printf -v h " +
  '"(%d & 127) << 56 | %d << 48 | %d << 40 | %d << 32 | %d << 24 | %d << 16 | %d << 8 | %d" ' +
  [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `"'\${v:${i}:1}"`).join(" ") +
  ' && builtin printf %d "$((h))") + 0))'
/** `ok` unless allexport (`set -a`) is on, which would export the nonce sh's prompt assigns. */
const shSafe = (ok: string): string => `case $- in (*a*) ;; (*) ${ok};; esac`
/** Whether sh's next nonce stays out of programs' environments, as `1` or nothing: sh has no arrays, and assigning,
 *  all its prompt can do, exports under `set -a`. Not with allexport on, nor once a nonce (`__oc_m`, the prompt's, or
 *  `__oc_q`, the next) is in a program's environment (`env`, at its pinned path, finds it, or can't run). It goes in
 *  `PS1`'s single quotes, so it has none, and in `PS1`, which the environment holds, so the names it looks for are
 *  split by quotes. */
const SAFE_SH =
  `$({ set +m; trap "" INT; ${shSafe(`case $(${CLEAN.sh}"$__oc_e" && ${CLEAN.sh}"$__oc_f" "\\n__oc_ok") in ` +
  `(*__oc_""[mqz]=*) ;; (*__oc_ok) ${CLEAN.sh}"$__oc_f" 1;; esac`)}; } 2>/dev/null)`
/** sh's prompt, which a sh writes to its stderr, wherever a command sends that. So what it prints holds no nonce: a
 *  `shown` marker, inside which the zeros of the arithmetic that keeps its values in the shell show (`$?` in
 *  `__oc_r`; the next nonce in `__oc_q`, as `NEXT_BASH` makes it, but 0, which names no prompt, while it wouldn't be
 *  safe: `SAFE_SH`; then the prompt's own, `__oc_m`, made the next). Its marker goes to the terminal from a subshell
 *  (`SH_MARK`), after the drain, printed with sh's builtin printf. */
const NEXT_SH = `$((0 * (__oc_q = (${RANDOM_SH} + 0) * (${SAFE_SH} + 0))))`
/** The end of the agent's line in sh: makes the nonce of the prompt that follows, as `NEXT_SH` does, into `__oc_z`,
 *  after the line has unset it, which no environment holds then, so only allexport is checked; the line makes it the
 *  prompt's (`__oc_m`) once its marker is out. */
const NEXT_SH_LINE =
  `$((__oc_z = (${RANDOM_SH} + 0) * ($(set +m; trap "" INT; ${shSafe(`${CLEAN.sh}"$__oc_f" 1`)}) + 0)))`
/** A prompt's nonce, as `NEXT_BASH` and `NEXT_SH` make it; 0 is a read that failed, or a nonce that wouldn't be
 *  safe. */
const PROMPT_NONCE = /^-?[1-9]\d{0,19}$/
/** The shell's start, when its first prompt names no nonce. */
const NO_NONCE = {
  bash: "the shell can't make its prompts' nonces: it reads them from /dev/urandom",
  sh:
    "the shell can't make its prompts' nonces: it reads /dev/urandom with /usr/bin/od or /bin/od, and checks " +
    "programs' environments with /usr/bin/env or /bin/env",
}
/** What a command's output shows in place of the nonce. */
const NONCE_SHOWN = "[nonce]"

/** `s` as one sh word. */
const shQuote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`

/** The drain: while its flag (`$2`) exists, removes it, then reads, with no wait, and drops whatever keys the terminal
 *  holds, whole lines or not. Its exit says whether it did all that. Then it puts the line settings back: `$5`, or
 *  those it found, reading whole lines, as it may have found another drain's. A shell that reads a terminal set to not
 *  wait reads its end, and exits: so no key stops the drain (Ctrl-C, Ctrl-\, Ctrl-Z), nor does losing the terminal. */
const DRAIN =
  `trap "" INT QUIT TSTP TTIN TTOU; s=; "$1" "$2" && { s=$("$3" -g); "$3" -icanon min 0 time 0 && "$4"; }; r=$?; ` +
  `s=\${5:-\${s:+$s icanon}}; [ -z "$s" ] || "$3" $s; exit $r`
/** Runs the drain (`__oc_j`), which puts back `settings`, and prints `1` for the marker if it dropped the keys. It is
 *  one program, which no Ctrl-C stops from its start and whose process group holds the terminal throughout: so none
 *  reaches the shell meanwhile, which would go on to read the terminal beside it. (bash runs a substitution's first
 *  program in the shell's own group, unless job control is turned on there.) It runs in the marker's own command
 *  substitution, so nothing a command sets can make it say it drained. */
const drain = (kind: "bash" | "sh", settings = ""): string =>
  `set +m; set -m; (trap "" INT; ${CLEAN[kind]}exec /bin/sh -c "$__oc_j" sh "$__oc_u" "$__oc_d" "$__oc_y" "$__oc_c" ` +
  `${settings}) </dev/tty >/dev/null 2>&1 && ${CLEAN[kind]}"$__oc_f" 1`

/** Whether the shell's stderr is the terminal it reads, or `/dev/tty`, as a test of its own descriptors: on Linux in
 *  `/proc`, which no program can change. In the sandbox one can change the links in `/dev` (`/dev/fd`), but none of its
 *  devices (`/dev/tty`). */
const FDS = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd"
const STDERR = {
  bash: `[[ -t 2 && ( ${FDS}/2 -ef ${FDS}/0 || ${FDS}/2 -ef /dev/tty ) ]]`,
  sh: `{ [ -t 2 ] && { [ ${FDS}/2 -ef ${FDS}/0 ] || [ ${FDS}/2 -ef /dev/tty ]; }; }`,
}

/** What the marker's third field adds after the drain's `1`: a comma, the shell's options (`$-`, read in the shell
 *  itself, as bash drops `v` from a subshell's), a comma, and `t` when its stderr is the terminal it reads (or
 *  `/dev/tty`): a check a program stopped says nothing, which counts as elsewhere. With verbose or xtrace on (`set -v`,
 *  `set -x`), the shell writes what it reads or runs there, where a program could read the nonce of the next line the
 *  office types: the office types no more lines in that shell (`WRITES`). bash's come in from its `PROMPT_COMMAND`, as
 *  `$2`, since the prompt's function sends its own stderr nowhere. */
const SAME_STDERR = `$(${STDERR.sh} && ${CLEAN.sh}"$__oc_f" t)`

/** The subshell that writes sh's prompt's marker to the terminal: the nonce the prompt carries, its exit code, the
 *  drain and where the shell writes what it reads (`SAME_STDERR`; `$-` in a subshell has no `v`, so sh's office
 *  takes any stderr but the terminal as writing there, which it checks before its own goes nowhere), and the next
 *  nonce. It prints `1` once the marker is out: only then does the prompt move on to its next nonce. */
const SH_MARK =
  `$(__oc_s=${SAME_STDERR}; { printf "\\033]633;opencorp-mark;%s;%s;%s,%s,%s;%s\\007" "\${__oc_m-}" "$__oc_r" ` +
  `"$(${drain("sh")})" "$-" "$__oc_s" "$__oc_q" >/dev/tty && printf 1; } 2>/dev/null)`

/** sh's prompt after a line a Ctrl-C stopped (its `__oc_a` still set): SIGINT to what the line left running in the
 *  shell's own process group (its children there; a job, in a group of its own, is spared, as one in the background
 *  must be), from a subshell that `exec` makes `pkill` itself (without the loader's variables), so it spares itself.
 *  It prints nothing. */
const SH_ABORTED = `$(case \${__oc_a-} in (start) ${CLEAN.sh}exec "$__oc_k" -INT -P $$ -g $$ >/dev/null 2>&1;; esac)`

/** sh's end of the agent's command, which its typed line runs with `eval` (a special builtin, which sh finds before
 *  any function) once `set --` has put the command's nonce, exit code and flags in `$1` to `$3`, which no program's
 *  environment holds: as bash's prompt does, it unsets `__oc_q` (so an `export` of it doesn't last), puts the line
 *  settings back after the drain, and prints the marker with sh's builtin `printf`, with the next prompt's nonce, its
 *  trace going nowhere; then it clears them. It goes in the set-up line's single quotes, so it has none. */
const SH_END =
  `unset __oc_q __oc_z __oc_a; ` +
  `{ printf "\\033]633;opencorp-mark;%s;%d;%s;%s;%s\\007" "$1" "$2" ` +
  `"$(${drain("sh", '"$__oc_t"')}),$3" "${NEXT_SH_LINE}" ` +
  `"$(${CLEAN.sh}"$__oc_w" -P 2>/dev/null)" >/dev/tty; unset __oc_m; __oc_m=$__oc_z; } 2>/dev/null; set --`

/** The set-up line a `kind` shell types first, its echo cut with everything else before the first marker. `flag` is
 *  the drain flag: while it exists, the next prompt (`drain`) removes it and first empties the terminal of the keys it
 *  holds. */
function setupLine(kind: "bash" | "sh", flag: string): string {
  const flagged = `__oc_d=${shQuote(flag)}; __oc_j=${shQuote(DRAIN)}; `
  // Job control is on (`set -m`): each job holds the terminal in a process group of its own, and the shell's group
  // holds it only while the shell runs itself, at its prompt or in a builtin, which the office reads from the kernel.
  if (kind === "bash") {
    // The prompt's work runs in read-only functions, which print each marker with the builtin printf, so no
    // program's arguments hold a nonce, and the command's nonce waits in an array's element, which no program's
    // environment holds; the programs they run go by the paths found here, without the loader's variables
    // (`CLEAN`). A function a command leaves can still stand in for any of them, even one named by a path, as bash
    // looks for a function first, or for `builtin`: shell code that changes how the shell runs, the module's limit.
    // The start's line settings are saved for each prompt to restore, after its drain. No history keeps a line the
    // office types, which names `__oc_` (`HISTIGNORE`); the prompt can't turn verbose or xtrace off for the next
    // line (bash puts back what `PROMPT_COMMAND` changes), so `PROMPT_COMMAND` passes the options and where stderr
    // goes, from outside the function (`SAME_STDERR`). After a line a Ctrl-C stopped (`__oc_b` without its
    // `__oc_s`), it sends SIGINT to what the line left running in the shell's group. It prints the nonce it carries
    // before it makes the next its own, and its trace (a command's `set -x`) goes nowhere, as it holds both; no trace
    // can go to another file (`BASH_XTRACEFD`). `PS1` is a marker that says a prompt shows, which a shell that takes
    // it from the environment (a sub-shell, or after `exec`) shows too.
    return (
      "set +B -m +o history; shopt -u expand_aliases; unalias -a; set +o emacs +o vi; " +
      "PS1=$'\\033]633;opencorp-mark;;shown\\007'; PS2=; readonly BASH_XTRACEFD; HISTIGNORE='*__oc_*'; " +
      "readonly HISTIGNORE; " +
      `__oc_y=$(type -P stty); __oc_f=$(type -P printf); __oc_w=$(type -P pwd); __oc_t=$("$__oc_y" -g </dev/tty); ` +
      `__oc_u=$(type -P rm); __oc_c=$(type -P cat); ` +
      `__oc_k=/usr/bin/pkill; [ -x $__oc_k ] || __oc_k=/bin/pkill; ` +
      `${flagged}readonly __oc_y __oc_f __oc_w __oc_t __oc_u __oc_c __oc_k __oc_d __oc_j; ` +
      `__oc_b() { [[ $- != *[vx]* ]] || ${STDERR.bash}; ` +
      `{ [[ $? == 0 ]] && __oc_a[1]=start || __oc_a[1]=writes; [[ -z $2 || . -ef $2 ]] || __oc_a[1]=moved; ` +
      `__oc_a[0]=1; builtin printf "\\033]633;opencorp-mark;%s;%s;%s\\007" "$1" "\${__oc_a[1]}" "\${__oc_q[0]-}" ` +
      `>/dev/tty; [[ \${__oc_a[1]} == start ]]; } 2>/dev/null; }; ` +
      `__oc_s() { __oc_a[0]=; __oc_n[0]=$1; ${CLEAN.bash}/bin/sh -c 'exit "$1"' sh "$2"; }; ` +
      `__oc_p() { case \${__oc_a[0]-} in (1) ${CLEAN.bash}"$__oc_k" -INT -P $$ -g $$ >/dev/null 2>&1;; esac; ` +
      `__oc_a[0]=; builtin printf "\\033]633;opencorp-mark;%s;%d;%s;%s;%s\\007" "\${__oc_n[0]:-\${__oc_q[0]-}}" "$1" ` +
      `"$(${drain("bash", '"$__oc_t"')}),$2" "${NEXT_BASH}" ` +
      `"$(${CLEAN.bash}"$__oc_w" -P 2>/dev/null)" >/dev/tty; __oc_q[0]=\${__oc_z[0]}; __oc_n[0]=; } 2>/dev/null; ` +
      `readonly -f __oc_b __oc_s __oc_p; ` +
      `PROMPT_COMMAND='__oc_p "$?" "$-,$(${STDERR.bash} && builtin printf t)"'; ` +
      "readonly PROMPT_COMMAND\n"
    )
  }
  // sh's set may not know some of these options, and a special builtin's error would end the line, so each goes
  // last, alone and through `command`. A sh that is bash edits lines unless told not to. The prompt prints itself,
  // and the agent's line its markers with sh's builtin printf (`SH_END`), so no program's arguments hold a nonce; the
  // programs they run go by the paths found here, without the loader's variables (`CLEAN`). A function a command
  // leaves can stand in for printf, or for a program by its path: the module's limit. The prompt expands its nonce,
  // then its drain, each time, after the exit code it reports and before it shows, and then makes the next; what it
  // runs leaves no trace (a command's `set -x`), and a sh that is bash sends none to another file (`BASH_XTRACEFD`).
  return (
    `PS1="$(printf '\\033]633;opencorp-mark;;shown;')"'$((0 * (__oc_r = $?)))${SH_ABORTED}${NEXT_SH}` +
    `$((0 * ((${SH_MARK} + 0) ? (__oc_m = __oc_q) : 0)))'"$(printf '\\007')"; ` +
    "PS2=; set -m; unalias -a; readonly BASH_XTRACEFD; HISTIGNORE='*__oc_*'; readonly HISTIGNORE; " +
    `__oc_y=$(command -v stty); __oc_t=$("$__oc_y" -g </dev/tty); ` +
    `__oc_u=$(command -v rm); __oc_c=$(command -v cat); ${flagged}` +
    "__oc_f=/usr/bin/printf; [ -x $__oc_f ] || __oc_f=printf; " +
    "__oc_w=/bin/pwd; [ -x $__oc_w ] || __oc_w=/usr/bin/pwd; " +
    `__oc_o=${SEALED_DIR}/od; [ -x $__oc_o ] || __oc_o=/usr/bin/od; [ -x $__oc_o ] || __oc_o=/bin/od; ` +
    "__oc_e=/usr/bin/env; [ -x $__oc_e ] || __oc_e=/bin/env; " +
    "__oc_k=/usr/bin/pkill; [ -x $__oc_k ] || __oc_k=/bin/pkill; " +
    `__oc_v='set -- $? "$-,${SAME_STDERR}"'; __oc_x='${SH_END}'; ` +
    "readonly __oc_y __oc_t __oc_f __oc_w __oc_u __oc_c __oc_o __oc_e __oc_k __oc_d __oc_j __oc_v __oc_x; " +
    "for o in '+o emacs' '+o vi' +B '+o history'; do command set $o 2>/dev/null; done; " +
    "command shopt -u expand_aliases 2>/dev/null\n"
  )
}
const ARGV = { bash: ["/bin/bash", "--noprofile", "--norc", "--noediting", "-i"], sh: ["/bin/sh", "-i"] }
/** Where sh's set-up looks for `od` after its sealed copy, which a sandboxed host makes of the first found. */
const OD = ["/usr/bin/od", "/bin/od"]
/** Variables the shell never takes from its host: they would run code at its start or turn options back on. */
const DROPPED = new Set(["ENV", "BASH_ENV", "PROMPT_COMMAND", "SHELLOPTS", "BASHOPTS", "BASH_XTRACEFD"])

/** How often a running command's screen is checked for a secret prompt, beside after each chunk of its output. */
const GUARD_MS = 200
/** Two of those checks: how long a command gets to show a secret prompt before a reply a steer ends early. */
export const PROMPT_CHECK_MS = 2 * GUARD_MS
/** How long a secret prompt must hold before a reply ends on it: a command that hides the input as it ends
 *  (`stty -echo`) is over by then, its prompt having put the terminal back. */
const ASKED_MS = 50
/** How long a Ctrl-C to the agent's command waits for its end before it goes again, and how many times it does: bash
 *  drops a Ctrl-C that comes while it waits on a child that then exits normally, as at the command's start. */
const CTRL_C_AGAIN_MS = 300
const CTRL_C_AGAIN = 3
/** How long after a Ctrl-C the prompt it started over may come, with the office having taken its first marker since. */
const RESTART_MS = 1_000
/** How often a Ctrl-C that waits for the command's program to hold the terminal looks again. */
const CTRL_C_WAIT_MS = 20
const START_MS = 15_000
/** How long the agent's command waits for a prompt that drops what the owner left (`drained`). */
const DRAIN_MS = 2_000
const HANGUP_MS = 2_000
/** The longest a reply waits, whatever it is asked. */
const WAIT_MAX_MS = 10 * 60_000

/** A control character a command can't hold: all but newline and tab. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/
/** A key that is no printable character: the terminal or the program edits the line with it. */
const KEY_CONTROL = /[\x00-\x1f\x7f-\x9f]/
/** The bytes of a command's nonce, 16 hex digits. */
const NONCE_BYTES = 8

/** Which shell a PTY shell runs: `choice`, or bash where `/bin/bash` exists, else sh. */
export function shellKind(choice?: "bash" | "sh"): "bash" | "sh" {
  return choice ?? (fs.existsSync("/bin/bash") ? "bash" : "sh")
}

/** The line the host types for the agent's `command` in a `kind` shell, with `start` and `nonce`; sh's ends with
 *  `SH_END`. The command runs only if the shell is in `folder` (null: wherever it is) and doesn't write what it reads
 *  elsewhere (`STDERR`), as its start marker says. No part of it, read alone or after an unfinished line, runs the
 *  command without that check. What takes the nonce runs with its trace (`set -x`) going nowhere. It names `__oc_`, so
 *  no history keeps it (`HISTIGNORE`, read-only). */
function typedLine(command: string, start: string, nonce: string, kind: "bash" | "sh", folder: string | null): string {
  // Each part of a long folder goes on a line of its own.
  const where = [...(folder ?? "").matchAll(/.{1,100}/gsu)].map(([part]) => shQuote(part)).join("\\\n")
  const line = (gap: string): string => {
    const run = `${gap}&& eval ${shQuote(command)}; }`
    return kind === "bash"
      ? `{ \\__oc_b ${start} ${where}${run}; { \\__oc_s ${nonce} $?; } 2>/dev/null\n`
      : `{ __oc_a=start; ${where && `[ . -ef ${where} ] || __oc_a=moved; `}${STDERR.sh} || __oc_a=writes; ` +
          `{ printf '\\033]633;opencorp-mark;%s;%s;%s\\007' ${start} "$__oc_a" "\${__oc_m-}" >/dev/tty; } ` +
          `2>/dev/null; [ "$__oc_a" = start ]${run}; eval "$__oc_v"; ` +
          `{ set -- ${nonce} "$@"; eval "$__oc_x"; } 2>/dev/null\n`
  }
  // One line when it fits: another program on the terminal then reads all of it or none.
  return longLine(line(" ")) ? line("\\\n") : line(" ")
}

/** Whether a line of `text` is too long to type. */
const longLine = (text: string): boolean => text.split("\n").some((line) => Buffer.byteLength(line) > LINE_MAX)

/** `env` for the shell: its prompts empty, no history file, and nothing that runs code or sets options at its start. */
function shellEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (!DROPPED.has(key) && !key.startsWith("BASH_FUNC_") && !key.startsWith("__oc_")) out[key] = value
  }
  return { ...out, PS1: "", PS2: "", HISTFILE: "/dev/null" }
}

/** Where a possible marker starts at the end of `text`, held back for the next chunk; -1 when there's none. */
function heldFrom(text: string): number {
  const at = text.lastIndexOf("\x1b")
  if (at < 0 || text.length - at > MARK.length + MARK_TAIL) return -1
  const tail = text.slice(at)
  if (tail.length <= MARK.length) return MARK.startsWith(tail) ? at : -1
  return tail.startsWith(MARK) && !/[\x07\x1b]/.test(tail.slice(1)) ? at : -1
}

/** A marker's folder (its bytes, one char each) as text; null when it isn't an absolute path the gate can read: over
 *  `FOLDER_MAX` bytes, not UTF-8, or holding a control character. */
function folderOf(raw: string | undefined): string | null {
  if (raw === undefined || raw.length > FOLDER_MAX) return null
  const folder = Buffer.from(raw, "latin1").toString("utf8")
  return folder.startsWith("/") && !/[\x00-\x1f\x7f-\x9f\ufffd]/.test(folder) ? folder : null
}

/** The next prompt's nonce a marker names; null when it names none (a read that failed, or an older form). */
function promptNonce(raw: string | undefined): string | null {
  return raw !== undefined && PROMPT_NONCE.test(raw) ? raw : null
}

/** `view`'s text from `from` to its end, at most its last `max` characters, where that text starts, and `cursor`. */
export function peekView(
  view: ModelView,
  from: number,
  max: number,
  cursor: number,
): { output: string; start: number; cursor: number } {
  const end = view.length
  const start = Math.min(end, Math.max(0, from, end - Math.max(0, max)))
  return { output: start < end ? view.page(start, end - start).output : "", start, cursor }
}

/** `text`'s UTF-8 bytes as a string of one char per byte, as the shell's output is parsed. */
const bytesOf = (text: string): string => Buffer.from(text, "utf8").toString("latin1")

/** A shell on a PTY that an agent drives and its owner can type into. */
export class PtyShell {
  private pty: PtyProcess | null = null
  private readonly view = new ModelView()
  private readonly decoder = new TextDecoder()
  private current: ShellState = {
    status: "starting", waiting: null, command: null, exit: null, error: null, ownerTyping: false,
  }
  /** The agent's running command's nonce. */
  private nonce: string | null = null
  /** The nonce the shell's next prompt carries, as the last marker the office took named it; null when none did. */
  private nextNonce: string | null = null
  /** The nonce of the last marker the office took, which a prompt a Ctrl-C started over carries again. */
  private lastNonce: string | null = null
  /** The next nonce named by the prompt that ended the agent's command after a Ctrl-C. The command could read that
   *  prompt's own nonce, and so forge one started over: until the shell itself says which nonce its prompt left, at the
   *  next command's start, such a prompt only adds the one it names, and this one stays expected. */
  private spareNonce: string | null = null
  /** A Ctrl-C reached the terminal since the office last took a marker, or the agent's command started. */
  private ctrlCSince = false
  /** When a Ctrl-C last went to the terminal (`performance.now()`). */
  private ctrlCAt = Number.NEGATIVE_INFINITY
  /** The office took a marker since bash's prompt last showed (`PS1`'s marker): the prompt that shows is its own. */
  private taken = false
  /** A prompt the office can't verify showed while it waited for one, and how long ago (`STUCK_MS`), since the last
   *  marker it took; once that's long enough, the views have said to close the shell. */
  private unverified: ReturnType<typeof setTimeout> | undefined
  /** What the views said then: that the prompt isn't the shell's own, or that its prompts name no nonce any more. */
  private stuck: "foreign" | "lost" | "held" | null = null
  /** Why the agent's commands are refused here for good, which nothing takes back: a marker has said the shell writes
   *  what it reads or runs elsewhere (`SAME_STDERR`), or a command's end couldn't be told (`untold`). And whether the
   *  owner's view has said so for the first (`WRITES_NOTE`). */
  private barred: typeof WRITES | typeof UNTOLD | null = null
  private writesSaid = false
  /** Its start token, whether its start marker has come (the shell has read its line), and when. */
  private startToken: string | null = null
  private begun = false
  private begunAt = 0
  /** A Ctrl-C for it waits for its start marker: the agent's interrupt's, or a cut-off's, which goes whatever holds
   *  the shell. */
  private stopWanted: false | "interrupt" | "stop" = false
  /** The Ctrl-C to it that goes again if it hasn't ended. */
  private again: ReturnType<typeof setTimeout> | undefined
  /** The owner's command runs: one they started at the prompt. */
  private ownerRunning = false
  /** A Ctrl-C reached the agent's command: the shell's prompt ends it, nonce or not. */
  private interrupted = false
  /** The echo still to cut of the line the host typed, as bytes, and how much of it has come. */
  private echo: string | null = null
  private echoAt = 0
  /** A possible marker's start, held back for the next chunk, and how many guard checks it has waited. */
  private held = ""
  private heldChecks = 0
  /** What the shell keeps of the owner's keys, with the next three: how many bytes of printable text their line holds,
   *  as their keys at the prompt say; whether a control key there has made that count unknown; and whether a key went
   *  anywhere but bash's idle prompt, where only Enter or Ctrl-C frees the line. */
  private ownerBytes = 0
  private ownerUnknown = false
  private ownerElsewhere = false
  /** The owner has typed at the prompt since its last kill or their Enter there: the agent's next command goes after a
   *  kill. */
  private killFirst = false
  /** The owner has typed while the shell wasn't at its idle prompt reading whole lines: the agent's next command waits
   *  for a prompt whose marker says it drained the terminal. */
  private strayKeys = false
  /** The owner's Ctrl-C reached the idle shell, which drops what it read of their line as it prompts again: until that
   *  prompt, the agent's line could go with it. */
  private promptDue = false
  /** Those keys went to a secret prompt. */
  private ownerAtSecret = false
  /** A secret prompt ended under the owner's answer: their keys are dropped until their Enter. */
  private dropping = false
  /** What the agent typed without Enter since its last Enter, Ctrl-C or an owner key. */
  private agentLine = ""
  /** The terminal's line may hold what the agent typed without Enter, owner keys after it or not. */
  private agentDirty = false
  /** A kill (Ctrl-U) was sent since the last typed line: its echo may come before that line's. */
  private killSent = false
  /** sh's prompt marker is still to come after the agent's line printed its own. */
  private promptAfter = false
  /** Where the agent reads on from: the last reply's `next`. */
  private cursor = 0
  /** What came before the shell was ready, as bytes. */
  private startup = ""
  private ready: (() => void) | null = null
  private guardTimer: ReturnType<typeof setInterval> | null = null
  private readonly waiters = new Set<() => void>()
  /** How many secret prompts have held the shell for `ASKED_MS`: a reply's wait ends on each. */
  private holds = 0
  /** Runs while a secret prompt has held the shell for less. */
  private asking: ReturnType<typeof setTimeout> | undefined
  /** The folder the agent's last command ended in, as its marker said; null when unknown. */
  private folder: string | null = null
  /** The shell's process group, by the id the office's processes see, with its leader's name and start: the
   *  terminal's foreground group when the shell was ready, before anything but its set-up line had run. */
  private group: { id: number; name: string; started: number; program: string | null } | null = null
  /** The office took the shell's prompt, but the kernel said as it came to type the agent's command that the shell
   *  wasn't at it: it waits for the shell's next prompt, as for the owner's command. */
  private away = false
  /** Why the kernel said the shell wasn't at its prompt when the last marker the office would have taken came, or
   *  when it went `away`; null once it takes one. */
  private behind: string | null = null
  /** The agent's command's end came, but the kernel held it: what holds the terminal is no longer that command. Its
   *  exit code, for the prompt that ends it. */
  private endHeld: { exit: number | null } | null = null
  /** Once the shell has sat at its prompt for `STUCK_MS`, the office ends the agent's command (`sits`): when it was
   *  last seen anywhere else. Null when nothing calls for that. */
  private sitting: number | null = null
  /** Whether the owner's view has said so since the shell went `away`. */
  private awaySaid = false
  /** The next nonces that markers the kernel held named: the shell moved on to one of them, unless the marker was
   *  forged, which needed a nonce the office would take anyway. The next prompt may carry any of them. */
  private readonly heldNonces = new Set<string>()
  /** When the running command began, on the clock processes' starts are read on, and when the agent's did. */
  private since = Number.POSITIVE_INFINITY
  private agentSince = Number.POSITIVE_INFINITY
  /** The agent's own jobs, as the kernel had them as each of its commands ended (`ownJobs`): the process groups its
   *  commands made, each with its leader's start (null when it had gone), and what they started in the shell's own
   *  group, by pid and start. */
  private readonly agentGroups = new Map<number, number | null>()
  private readonly agentProcs = new Set<string>()
  /** How many of the agent's commands have ended: a reply's wait ends with its command, even one held `away`. */
  private ends = 0
  /** sh's markers since its prompt began, to judge once the prompt has been expanded (`deferred`), and the timer
   *  that judges them if it never shows. */
  private readonly deferred: [string, string, string, string | undefined, string | undefined][] = []
  private deferTimer: ReturnType<typeof setTimeout> | undefined
  /** Whether the shell is alone in its group, read once per chunk of output (`notAlone`) while one is parsed. */
  private aloneNow: string | null | undefined
  private parsing = false
  /** Settles once the shell's process has ended and the shell has taken its exit (or it never started). */
  private ended: Promise<void> = Promise.resolve()

  /** The drain flag, in the shell's temp folder (its home without one), and the set-up line that names it. */
  private readonly flag: string
  private readonly setup: string

  private constructor(
    readonly id: string,
    readonly name: string,
    private readonly host: ShellHost,
    private readonly kind: "bash" | "sh",
  ) {
    const dir = host.env.TMPDIR ?? host.env.HOME ?? os.tmpdir()
    this.flag = path.join(dir, `.opencorp-drain-${randomBytes(6).toString("hex")}`)
    this.setup = setupLine(kind, this.flag)
  }

  /** Starts a shell on `host`'s PTY and resolves once it is ready at its prompt, or has failed (`state().error` says
   *  why, and the record ends failed). */
  static async open(
    id: string,
    name: string,
    host: ShellHost,
    size: { cols: number; rows: number } = { cols: 80, rows: 24 },
  ): Promise<PtyShell> {
    const shell = new PtyShell(id, name, host, shellKind(host.shell))
    await shell.start(size)
    return shell
  }

  state(): ShellState {
    return { ...this.current }
  }

  /** The agent's unfinished line: what it typed without Enter since its last Enter, Ctrl-C or an owner key. */
  pendingLine(): string {
    return this.agentLine
  }

  /** The folder the shell is in. Linux: the one the kernel has it in now, whoever moved it, never what a marker says.
   *  macOS: where its first prompt (bash's) or the agent's last command said it was, and null after a command that
   *  ended without the agent's nonce (the owner's, or one a Ctrl-C stopped). Null for a folder that is gone, or whose
   *  name holds a control character, isn't UTF-8 or is over 4096 bytes. */
  cwd(): string | null {
    if (process.platform !== "linux") return this.folder
    const { status } = this.current
    if (this.group === null || status === "ended" || status === "failed") return null
    return folderOf(currentFolder(this.group.id) ?? undefined)
  }

  /** Runs the agent's `command`, if the shell is still in `folder` as it starts (null: wherever it is; else it ends at
   *  once, `unrun`), and waits for its end, a secret prompt, `waitMs` or `signal`. Refused, with nothing
   *  typed, when the shell isn't idle, the owner is part-way through a line, the command is empty or holds a control
   *  character other than newline and tab, or a line of it would be over 1000 bytes. Its record names `callId`, the
   *  yian call that ran it, when given. */
  async run(
    command: string,
    waitMs: number,
    signal?: AbortSignal,
    callId?: string,
    folder: string | null = null,
  ): Promise<Reply> {
    let why = this.runProblem(command)
    if (why !== null) return this.refusal(why)
    if (this.strayKeys) {
      await this.drained()
      why = this.runProblem(command)
      if (why !== null) return this.refusal(why)
    }
    why = this.notReady()
    if (why !== null) return this.refusal(why)
    const nonce = randomBytes(NONCE_BYTES).toString("hex")
    const token = randomBytes(NONCE_BYTES).toString("hex")
    const typed = typedLine(command, token, nonce, this.kind, folder)
    try {
      this.host.record.command(command, this.host.driver, callId)
    } catch (error) {
      return this.refusal(`the shell's record can't be written: ${(error as Error).message}`)
    }
    // Again, as close to the write as it can be: recording took time, in which a program could take the terminal. With
    // the drain flag gone first, no prompt that a key of the owner's still brings up drops this line with their keys:
    // one that took the flag before has its subshell in the shell's group until it has drained, which the kernel shows.
    this.unflag()
    why = this.notReady()
    if (why !== null) {
      try {
        this.host.record.exit(null)
      } catch {
        // meta.json can't be written; the command never ran, which the record shows as no exit.
      }
      return this.refusal(why)
    }
    this.since = this.agentSince = processClock() ?? Number.POSITIVE_INFINITY
    this.behind = null
    this.endHeld = null
    // A marker's start held back at the prompt was output after all; the echo must come first.
    this.emit(this.held)
    this.held = ""
    // From where the agent last read, so what came in between (the owner's command, say) is read once.
    const start = this.cursor
    this.nonce = nonce
    this.startToken = token
    this.begun = this.stopWanted = false
    this.interrupted = false
    if (this.killFirst) this.kill()
    this.echo = bytesOf(typed).replaceAll("\n", "\r\n")
    this.echoAt = 0
    this.emit(bytesOf(`$ ${command.replaceAll("\n", "\r\n")}\r\n`))
    this.set({ status: "running", waiting: null, command, exit: null, unrun: undefined })
    this.write(typed)
    await this.wait(waitMs, signal)
    return this.reply(start)
  }

  /** Types `text` (printable ASCII, at most 1000 bytes on a line) into the running command, with Enter when `enter`,
   *  and waits as `run` does. Refused at a secret prompt, while the owner is part-way through a line, and when
   *  nothing runs. */
  async type(text: string, opts: { enter: boolean; waitMs: number; signal?: AbortSignal }): Promise<Reply> {
    const why = this.typeProblem(text)
    if (why !== null) return this.refusal(why)
    const from = this.cursor
    this.agentLine = opts.enter ? "" : this.agentLine + text
    this.agentDirty = !opts.enter && (this.agentDirty || text !== "")
    this.write(opts.enter ? `${text}\r` : text)
    await this.wait(opts.waitMs, opts.signal)
    return this.reply(from)
  }

  /** The model's view from `from` (the last reply's `next` by default), once the running command ends, a secret
   *  prompt holds it, `waitMs` passes or `signal` aborts; at once when nothing runs. */
  async read(opts: { waitMs: number; from?: number; signal?: AbortSignal }): Promise<Reply> {
    const from = opts.from ?? this.cursor
    await this.wait(opts.waitMs, opts.signal)
    return this.reply(from)
  }

  /** Sends Ctrl-C to the agent's own running command. Refused when nothing runs, or the command is the owner's. */
  interrupt(): Reply {
    if (this.current.status === "waiting") return this.refusal(OWNER_SECRET)
    if (this.ownerHolds()) return this.refusal(OWNER_TYPING)
    if (this.nonce === null) {
      const why = this.ownerRunning ? "the running command is the owner's; only they can stop it" : "nothing is running"
      return this.refusal(why)
    }
    // A Ctrl-C a raw program leaves queued, as a byte, is a key like any other.
    if (this.endCame()) return this.refusal(ENDED)
    const foreign = this.foreignJob(false)
    if (foreign !== null) return this.refusal(foreign)
    this.interrupted = true
    this.agentLine = ""
    this.agentDirty = false
    this.ctrlC("interrupt")
    return this.reply(this.cursor)
  }

  /** Stops the agent's running command for a call cut off, as the owner's Ctrl-C would, whatever holds it (a secret
   *  prompt, a line the owner is typing): Ctrl-C once the shell has read the command's line. Nothing when no command of
   *  the agent's runs. What the shell keeps of the owner's keys stays: a secret prompt that ends under their answer
   *  drops the rest of it until their Enter, so it never reaches the shell's prompt. */
  stop(): void {
    if (this.nonce === null) return
    this.interrupted = true
    this.agentLine = ""
    this.agentDirty = false
    this.ctrlC("stop")
  }

  /** Ctrl-C to the agent's command, for `why`, now if the shell has read its line, else once its start marker comes, or
   *  once the shell has sat at its prompt without reading it (`sits`). */
  private ctrlC(why: "interrupt" | "stop"): void {
    if (this.begun) return this.sendCtrlC(CTRL_C_AGAIN, why === "stop")
    this.stopWanted = why
    this.sitting ??= performance.now()
  }

  /** Writes Ctrl-C, and again after `CTRL_C_AGAIN_MS`, `left` more times at most, while the same command of the
   *  agent's runs, no secret prompt holds it and the owner isn't typing a line; the first, a cut-off's (`force`),
   *  whatever holds it. None goes while a job of the owner's holds the terminal (one the command's `fg` brought back).
   *
   *  The first waits, up to `CTRL_C_AGAIN_MS` after the shell read the line, while the shell's own group holds the
   *  terminal: the shell may be starting the command's first program, and a Ctrl-C then stops the line but can leave
   *  that program running in a group of its own. Once the program holds the terminal, the Ctrl-C reaches it, and the
   *  line stops as it ends. An interrupt's goes nowhere once a secret prompt or the owner's line holds the shell as it
   *  waits. Past the wait it goes anyway, to the shell: a command that runs in the shell itself (a builtin's loop)
   *  stops, and one whose program the shell was just starting can stop its line and leave that program running, the
   *  agent's own, in a group of its own, until it ends. */
  private sendCtrlC(left: number, force = false): void {
    const nonce = this.nonce
    clearTimeout(this.again)
    if (this.endCame()) return
    const held = this.current.status === "waiting" || this.ownerHolds()
    if (!force && left === CTRL_C_AGAIN && held) return
    const early = performance.now() - this.begunAt < CTRL_C_AGAIN_MS
    if (left === CTRL_C_AGAIN && early && this.group !== null && this.pty?.foreground() === this.group.id) {
      this.again = setTimeout(() => {
        if (this.nonce === nonce) this.sendCtrlC(left, force)
      }, CTRL_C_WAIT_MS)
      return
    }
    if (this.foreignJob(true) !== null) return
    this.write("\x03")
    if (left === 0) return
    this.again = setTimeout(() => {
      if (this.nonce === nonce && this.current.status === "running" && !this.ownerHolds()) this.sendCtrlC(left - 1)
    }, CTRL_C_AGAIN_MS)
  }

  /** Writes the owner's keys to the PTY, straight to the running command. The shell keeps only how far the owner's
   *  line holds the shell (the module's "The owner's line"), and whether their keys went to a secret prompt; an Enter
   *  at the prompt starts the owner's command. While a secret prompt that ended under their answer is being dropped,
   *  their keys up to their Enter go nowhere. */
  ownerKeys(data: string): void {
    const { status } = this.current
    if (status === "starting" || status === "ended" || status === "failed") return
    this.agentLine = ""
    // The owner's first key on the idle shell's line: the kernel, as for the agent's command, says whether a program
    // that isn't the shell would read it. The key still goes; the shell is held `away`, and their view says why.
    if (status === "idle" && !this.ownerHolds()) {
      const why = this.notInFront() ?? this.notAlone()
      if (why !== null) {
        this.behind = why
        this.goAway(null)
      }
    }
    let keys = ""
    for (const key of data) {
      const ends = LINE_ENDS.has(key)
      if (this.dropping) {
        if (ends) {
          this.dropping = false
          this.ownerLineGone()
        }
        continue
      }
      keys += key
      // A key on the idle shell's line, read whole, stays there for a kill; any other may reach the shell later as it is.
      const line = this.atIdleLine()
      const prompt = line && this.kind === "bash"
      if (line) this.killFirst = true
      else this.stray()
      if (ends) {
        this.ownerAtSecret = false
        // Ctrl-D hands a part-typed line on unended: whoever reads it holds it now.
        if (key === EOF && this.ownerLineHeld()) this.ownerElsewhere = true
        else this.ownerLineGone()
        if (key === "\x03" && this.nonce !== null) {
          this.interrupted = true
          this.makeFlag()
        }
        if (key === "\x03" && this.current.status === "idle") this.promptDue = true
        if ((key === "\r" || key === "\n") && (this.current.status === "idle" || this.away)) {
          this.since = processClock() ?? Number.POSITIVE_INFINITY
        }
        if ((key === "\r" || key === "\n") && this.current.status === "idle") {
          // The shell takes the line whole: nothing of it is left for a kill.
          if (line) this.killFirst = false
          this.ownerRunning = true
          this.set({ status: "running", waiting: null, command: null, exit: null })
        }
        continue
      }
      if (this.current.status === "waiting") this.ownerAtSecret = true
      if (!prompt) this.ownerElsewhere = true
      else if (key === KILL && !this.ownerElsewhere) {
        // The terminal kills its whole line: all of it was typed at the prompt.
        this.ownerLineGone()
        continue
      }
      if (key === ERASE) this.ownerBytes = Math.max(0, this.ownerBytes - 1)
      else if (KEY_CONTROL.test(key)) this.ownerUnknown = true
      else this.ownerBytes += Buffer.byteLength(key)
    }
    if (keys !== "") this.write(keys)
    this.set({})
  }

  /** Whether the owner's line holds the shell: they are part-way through it, the rest of it is being dropped, or the
   *  shell is still to prompt again after their Ctrl-C. */
  private ownerHolds(): boolean {
    return this.dropping || this.promptDue || this.ownerLineHeld()
  }

  /** Whether the owner is part-way through a line, as far as their keys say. */
  private ownerLineHeld(): boolean {
    return this.ownerElsewhere || this.ownerUnknown || this.ownerBytes > 0
  }

  /** The owner's line has ended or been killed: nothing of it holds the shell. */
  private ownerLineGone(): void {
    this.ownerBytes = 0
    this.ownerUnknown = this.ownerElsewhere = false
  }

  /** Whether a key goes to the idle shell's line now, which the terminal reads whole: nothing runs to read it. At
   *  bash's, whose prompt puts its line settings back, the office knows what the keys do there too. */
  private atIdleLine(): boolean {
    return this.current.status === "idle" && this.pty !== null && this.pty.modes().canonical
  }

  resize(cols: number, rows: number): void {
    try {
      this.pty?.resize(cols, rows)
    } catch {
      // The terminal has closed: the shell has ended.
    }
  }

  /** Ends the shell: SIGHUP to its process group, then SIGKILL after 2 s; resolves once it has ended. */
  async close(): Promise<void> {
    const pty = this.pty
    if (pty === null || this.current.status === "ended" || this.current.status === "failed") return await this.ended
    pty.kill("SIGHUP")
    const kill = setTimeout(() => pty.kill("SIGKILL"), HANGUP_MS)
    await this.ended
    clearTimeout(kill)
  }

  private async start(size: { cols: number; rows: number }): Promise<void> {
    this.host.record.follow(this.view)
    let pty: PtyProcess
    try {
      const env = shellEnv(this.host.env)
      const seal = this.kind === "sh" ? OD.filter((p) => fs.existsSync(p)).slice(0, 1) : []
      pty = this.host.start(ARGV[this.kind], { ...size, env, seal, onData: (chunk) => this.onData(chunk) })
    } catch (error) {
      this.fail(`the shell couldn't start: ${(error as Error).message}`)
      return
    }
    this.pty = pty
    this.ended = pty.exited.then(
      (code) => this.onExit(code),
      () => this.onExit(null),
    )
    this.write(this.setup)
    let timer: ReturnType<typeof setTimeout> | undefined
    await new Promise<void>((resolve) => {
      this.ready = resolve
      const late = () => this.fail(`the shell wasn't ready within ${START_MS / 1000} s${this.startupTail()}`)
      timer = setTimeout(late, START_MS)
    })
    clearTimeout(timer)
  }

  /** What the PTY printed: before the shell is ready, its start-up; then the wrapper's echo is cut, markers are taken
   *  out and acted on, and the rest goes to both views. */
  private onData(chunk: Uint8Array): void {
    let text = this.held + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1")
    this.held = ""
    this.heldChecks = 0
    this.aloneNow = undefined
    this.parsing = true
    try {
      this.parse(text)
    } finally {
      this.parsing = false
      this.aloneNow = undefined
    }
  }

  /** `onData`'s work on `text`, the chunk with what was held back before it. */
  private parse(text: string): void {
    if (this.current.status === "starting") {
      const rest = this.started(text)
      if (rest === null) return
      text = rest
    }
    if (this.current.status === "failed") return
    text = this.cutEcho(text)
    let at = 0
    for (const match of text.matchAll(MARKER)) {
      this.emit(this.neutral(text.slice(at, match.index)))
      at = match.index + match[0].length
      this.marker(match[1]!, match[2]!, match[3] ?? "", match[4], match[5])
    }
    let rest = text.slice(at)
    const hold = this.holdFrom(rest)
    if (hold >= 0) {
      this.held = rest.slice(hold)
      rest = rest.slice(0, hold)
    }
    this.emit(this.neutral(rest))
    this.guard()
  }

  /** Where the end of `text` may be cut short, to hold back for the next chunk: a marker's start, or the start of the
   *  running command's nonce or start token; -1 when it isn't. */
  private holdFrom(text: string): number {
    const marker = heldFrom(text)
    if (marker >= 0) return marker
    // The next prompt's nonce too, but only while a command runs, which can print it: the guard's timed check lets
    // what is held go then, which nothing would at the idle prompt.
    const busy = this.current.status === "running" || this.current.status === "waiting"
    // From the earliest place any of them may start: a short match of one mustn't let a longer one of another go.
    let from = -1
    const prompts = busy ? [this.nextNonce ?? "", ...this.heldNonces] : []
    for (const secret of [this.nonce ?? "", this.startToken ?? "", ...prompts]) {
      for (let n = Math.min(secret.length - 1, text.length); n > 0; n--) {
        if (!secret.startsWith(text.slice(-n))) continue
        if (from < 0 || text.length - n < from) from = text.length - n
        break
      }
    }
    return from
  }

  /** Takes start-up output until the first marker: then the shell is ready, if its line editing is off (echo and
   *  whole lines on), and what followed the marker is returned. Null until then, or when the start failed. Nothing
   *  but the shell runs before it, so it names the first prompt's nonce. */
  private started(text: string): string | null {
    this.startup = (this.startup + text).slice(-64 * 1024)
    const found = READY.exec(this.startup)
    if (found === null) return null
    // sh's first marker comes as its prompt is expanded: the kernel is read once it has been (`marker`).
    if (this.kind === "sh" && !this.startup.slice(found.index + found[0].length).includes(SHOWN)) return null
    const rest = this.startup.slice(found.index + found[0].length)
    this.folder = folderOf(found[5])
    this.nextNonce = promptNonce(found[4])
    this.taken = true
    if (this.nextNonce === null) {
      // No prompt after this one could be taken: the owner's first command would never end.
      this.fail(NO_NONCE[this.kind])
      return null
    }
    this.startup = ""
    const modes = this.pty!.modes()
    if (!modes.echo || !modes.canonical) {
      this.fail("the shell's line editing couldn't be turned off")
      return null
    }
    // Nothing but the set-up line has run, so the terminal's foreground group is the shell's own, led by the shell
    // and holding nothing else, and job control is on, as the marker's options say (sh's come from a subshell, which
    // keeps the shell's `m`).
    const front = this.pty!.foreground()
    const leader = front === null ? null : processInfo(front)
    const jobs = (found[3] ?? "").split(",")[1]?.includes("m") === true
    if (front === null || leader === null || leader.group !== front || !jobs) {
      this.fail(NO_FRONT)
      return null
    }
    // A program that can't be read here (a system that hides it) leaves the shell told by its name and start only.
    this.group = { id: front, name: leader.name, started: leader.started, program: programOf(front) }
    if (this.notInFront() !== null || this.notAlone() !== null) {
      this.fail(NO_FRONT)
      return null
    }
    this.set({ status: "idle" })
    this.ready?.()
    return rest
  }

  /** Cuts the echo of the line the host typed from the front of `text`: exact, since the shell has no line editing.
   *  A kill's echo may come first, and stays. Other output first stops the cut, and the rest of the echo shows, as on
   *  screen, its nonce neutralised. */
  private cutEcho(text: string): string {
    if (this.echo === null) return text
    let kept = ""
    let at = 0
    if (this.echoAt === 0 && this.killSent) while (at < text.length && KILL_ECHO.includes(text[at]!)) kept += text[at++]
    // A marker isn't on the screen (bash's prompt shows one as it reads the line): it stays, and the cut goes on
    // after it; one cut short waits, held, for the next chunk.
    let short = false
    while (at < text.length && this.echoAt < this.echo.length) {
      if (text[at] === "\x1b") {
        const end = text.startsWith(MARK, at) ? text.indexOf("\x07", at) : -1
        if (end >= 0 && !text.slice(at + 1, end).includes("\x1b")) {
          kept += text.slice(at, end + 1)
          at = end + 1
          continue
        }
        short = heldFrom(text.slice(at)) === 0
        if (short) break
      }
      if (text[at] !== this.echo[this.echoAt]) break
      at += 1
      this.echoAt += 1
    }
    if (this.echoAt > 0) this.killSent = false
    if (this.echoAt === this.echo.length || (at < text.length && !short)) this.echo = null
    return kept + text.slice(at)
  }

  /** `text` with the agent's command's nonce and start token, and the next prompt's nonce, neutralised. */
  private neutral(text: string): string {
    for (const secret of [this.nonce, this.startToken, this.nextNonce, ...this.heldNonces]) {
      if (secret !== null && text.includes(secret)) text = text.replaceAll(secret, NONCE_SHOWN)
    }
    return text
  }

  /** A marker with `nonce`, `exitText`, whether it drained, the next prompt's nonce and the folder. With `start` for
   *  `exitText`, the start of the agent's command when it holds its start token. Else the end of the agent's command
   *  when it holds that command's nonce, or a prompt when it holds the prompt's (`nextNonce`): the end of the owner's
   *  command, or of the agent's once a Ctrl-C has reached it. A prompt before that ends nothing, as the command can
   *  read its nonce: only the next one it names is kept, and the shell watched (`sits`). Any other is ignored, its
   *  drain and next nonce with it. Only the agent's command's end sets the folder. */
  private marker(
    nonce: string,
    exitText: string,
    flags: string,
    next: string | undefined,
    folder: string | undefined,
  ): void {
    if (exitText === "start" || exitText === "moved" || exitText === "writes") return this.begin(nonce, exitText, flags)
    if (exitText === "shown") {
      this.judgeDeferred()
      return this.shown()
    }
    // sh prints its markers as its prompt is expanded, and the programs that expansion runs (the next nonce's `od`,
    // the check that keeps it out of programs' environments) can hold the terminal, in groups of their own, or the
    // shell's group, as the marker's printer does: the kernel's word is read once the prompt is expanded, which sh
    // shows after they have all ended.
    if (this.kind === "sh") {
      this.deferred.push([nonce, exitText, flags, next, folder])
      this.deferTimer ??= setTimeout(() => {
        this.deferTimer = undefined
        this.judgeDeferred()
      }, PROMPT_END_MS)
      return
    }
    this.judge(nonce, exitText, flags, next, folder)
  }

  /** Whether the agent's command's end has come, but isn't taken: held by the kernel, or one of sh's markers that
   *  waits for its prompt's end. Its keys and Ctrl-C would go to what holds the terminal after it: a line the owner
   *  typed while it ran, which no prompt dropped (a command can keep it from doing so), runs then as theirs. */
  private endCame(): boolean {
    return this.nonce !== null && (this.endHeld !== null || this.deferred.some(([nonce]) => nonce === this.nonce))
  }

  /** Judges sh's markers that waited for its prompt's end, in the order they came. */
  private judgeDeferred(): void {
    clearTimeout(this.deferTimer)
    this.deferTimer = undefined
    for (const marker of this.deferred.splice(0)) this.judge(...marker)
  }

  /** A marker, as `marker` describes it, judged now: with what the kernel says of the shell. */
  private judge(
    nonce: string,
    exitText: string,
    flags: string,
    next: string | undefined,
    folder: string | undefined,
  ): void {
    const [drain = "", options = "", stderr = ""] = flags.split(",")
    const drained = drain === "1"
    const ending = this.begun && this.nonce !== null && nonce === this.nonce
    const exit = /^-?\d+$/.test(exitText) ? Number(exitText) : null
    // A prompt a Ctrl-C started over once its marker was out names the nonce of the marker the office last took: taken
    // only once a Ctrl-C has reached the terminal since, or just before the office read that marker.
    const recent = this.ctrlCSince || performance.now() - this.ctrlCAt < RESTART_MS
    const again = recent && this.lastNonce !== null && nonce === this.lastNonce
    const prompt = !ending && (this.expects(nonce) || (again && this.spareNonce === null))
    // sh's prompt after the agent's line may come once the agent's next line is typed, but always before it runs. Once
    // that line's end has been held, the shell's next prompt ends it. Before that, only a Ctrl-C does that was sent
    // since the shell read the line, or that drops the line unread.
    const dropped = this.interrupted && this.ctrlCSince && (this.begun || exit === 130)
    const over = this.nonce === null || this.endHeld !== null || dropped
    if (!ending && !(prompt && (this.promptAfter || over))) {
      if (prompt) this.sitting ??= performance.now()
      if (prompt || again) this.hold(next)
      return this.doubt()
    }
    const elsewhere = stderr !== "t" && (this.kind === "sh" || /[vx]/.test(options))
    if (elsewhere) this.barred ??= WRITES
    // The kernel decides whether the shell is at its prompt; the marker only says what it ended with. The shell's
    // group must hold the terminal, nothing else may be in that group (their `$(…)` program would be, or a process
    // that joined it), and job control must be on, as the marker's options say.
    const front = this.notInFront()
    const shared = front ?? (/m/.test(options) ? this.notAlone() : JOBS_OFF)
    // The end of the agent's command with the shell in front but not alone: its end is taken, the shell held `away`.
    const awayEnd = front === null && shared !== null && this.begun
    if (shared !== null && !awayEnd) {
      // Taken as nothing but the next nonce it names, which the shell may have moved on to; the prompt that shows
      // next is the shell's own, unverified.
      this.behind = `a prompt's mark came while ${shared}`
      this.taken = true
      if (ending) this.endHeld = { exit }
      // sh's prompt after the agent's line came, held: the next is the owner's.
      if (prompt && this.promptAfter) this.promptAfter = false
      this.hold(next)
      // With another program in front, its own screen is the owner's: the shell's prompt comes once it ends.
      if (shared !== IN_FRONT) this.heldPrompt(shared)
      return
    }
    this.behind = awayEnd ? `its command ended while ${shared}` : null
    this.took()
    // Not while the shell writes what it reads or runs elsewhere, where a program could read it.
    this.lastNonce = elsewhere ? null : nonce
    this.nextNonce = promptNonce(next)
    if (this.begun && !ending) this.spareNonce = this.nextNonce
    this.prompted(drained)
    if (prompt && this.promptAfter) {
      // sh's prompt after the agent's line, which already ended it: never the end of a command started since. The
      // owner's Ctrl-C while sh makes it starts it over, and the one prompt that comes then has a Ctrl-C's exit.
      this.promptAfter = false
      if (!(this.promptDue && exit === 130)) return
    }
    // A fresh prompt: the shell has dropped what it read of a line a Ctrl-C stopped.
    if (prompt && this.promptDue) {
      this.promptDue = false
      this.set({})
    }
    if (this.nonce !== null && !this.begun) this.skip("unread")
    // A Ctrl-C can't have stopped a command that shuts it out, so this prompt may be the command's own.
    const deaf = () => !this.pty!.modes().signals || ignoresSigint(this.group!.id)
    if (this.begun && !ending && this.endHeld === null && deaf()) this.skip("untold")
    const exited = ending || this.endHeld === null ? exit : this.endHeld.exit
    const ended = this.nonce !== null && this.current.unrun !== undefined ? null : exited
    if (this.nonce !== null) {
      this.promptAfter = this.kind === "sh" && ending && !awayEnd
      this.keepExit(ended)
    } else if (!this.ownerRunning && !this.away) return
    this.folder = ending ? folderOf(folder) : null
    this.settle()
    if (awayEnd) {
      // The shell says each end once: if this one was forged, its own still comes, and names its next prompt.
      if (ending) this.heldNonces.add(nonce)
      return this.goAway(ended)
    }
    this.set({ status: "idle", waiting: null, command: null, exit: ended })
  }

  /** Whether the shell sits at its prompt while the agent's command is still to end: at each timed check, once a
   *  prompt's marker came that ends nothing, or the agent stopped a line the shell hasn't read. Once the kernel has
   *  said so for `STUCK_MS`, a command that has started ends there, `untold`. For a line the shell never read, a Ctrl-C
   *  goes, and the prompt it brings ends it; when none comes (`trap '' INT`), the shell's sitting there as long again
   *  does. */
  private sits(): void {
    if (this.sitting === null) return
    const now = performance.now()
    const free = this.current.status === "running" && !this.ownerHolds()
    if (!free || (this.notInFront() ?? this.notAlone()) !== null) this.sitting = now
    if (now - this.sitting < STUCK_MS) return
    if (this.begun) {
      this.skip("untold")
      this.keepExit(null)
      this.folder = null
      this.settle()
      return this.set({ status: "idle", waiting: null, command: null, exit: null })
    }
    const at = [...this.heldNonces].at(-1) ?? this.nextNonce ?? ""
    if (this.ctrlCSince) return this.judge(at, "130", ",m,t", at, undefined)
    this.sitting = now
    this.interrupted = true
    if (this.strayKeys) this.makeFlag()
    this.write("\x03")
  }

  /** The agent's command didn't run, or how it ended can't be told (`untold`): both views say why, and so does the
   *  state. After the second the office types no more for the agent here: a command that only printed a prompt's
   *  marker may still be reading the terminal, and would take the next line. */
  private skip(why: keyof typeof UNRUN): void {
    if (why === "untold") this.barred ??= UNTOLD
    this.emit(bytesOf(`[${UNRUN[why]}]\r\n`))
    this.set({ unrun: UNRUN[why] })
  }

  /** Puts the agent's command's exit in the record: one that can't be written now is kept for its next write. */
  private keepExit(exit: number | null): void {
    try {
      this.host.record.exit(exit)
    } catch {
      // meta.json can't be written now.
    }
  }

  /** Whether `nonce` is one the shell's next prompt may carry. */
  private expects(nonce: string): boolean {
    return [this.nextNonce, this.spareNonce].includes(nonce) || this.heldNonces.has(nonce)
  }

  /** Keeps `next`, the nonce a marker the office didn't take names for the prompt after it. */
  private hold(next: string | undefined): void {
    if (promptNonce(next) !== null) this.heldNonces.add(next!)
    if (this.heldNonces.size > HELD_MAX) this.heldNonces.delete(this.heldNonces.values().next().value!)
  }

  /** bash's prompt shows (`PS1`'s marker): its own when the office took a marker since it last showed, else a prompt
   *  the office can't verify (`doubt`). */
  private shown(): void {
    if (this.taken) this.taken = false
    else this.doubt()
  }

  /** Whether the office waits for a prompt: the end of the owner's command, the prompt their Ctrl-C brings, or the end
   *  of the agent's command once a Ctrl-C has reached it or its own end was held. */
  private waitsForPrompt(): boolean {
    const ends = this.nonce !== null && (this.interrupted || this.endHeld !== null)
    return this.ownerRunning || this.away || this.promptDue || ends
  }

  /** A prompt showed that the office can't verify. While it waits for one, the owner's live view and the model's say
   *  to close the shell once no marker it can take has come for `STUCK_MS`, and refusals say so too (`STUCK`). */
  private doubt(): void {
    if (!this.waitsForPrompt() || this.stuck !== null || this.unverified !== undefined) return
    this.unverified = setTimeout(() => {
      this.unverified = undefined
      const { status } = this.current
      if (!this.waitsForPrompt() || status === "ended" || status === "failed") return
      this.stuck = this.nextNonce === null ? "lost" : "foreign"
      this.emit(bytesOf(this.stuck === "lost" ? LOST_NOTE : STUCK_NOTE))
    }, STUCK_MS)
  }

  /** What a refusal says of a stuck shell, or null when it isn't. */
  private stuckWhy(): string | null {
    return this.stuck === null ? null : this.stuck === "lost" ? LOST : this.stuck === "held" ? HELD : STUCK
  }

  /** A prompt's marker the kernel held while the shell holds the terminal, as the office waits for one (the owner's
   *  command's end, say): the owner's view says why, once, and after `STUCK_MS` refusals say to close the shell. */
  private heldPrompt(why: string): void {
    if (!this.waitsForPrompt()) return
    this.say(why)
    if (this.stuck !== null || this.unverified !== undefined) return
    this.unverified = setTimeout(() => {
      this.unverified = undefined
      const { status } = this.current
      if (this.waitsForPrompt() && status !== "ended" && status !== "failed" && this.behind !== null) this.stuck = "held"
    }, STUCK_MS)
  }

  /** The owner's view says why the shell isn't at its prompt (`awayNote`), once until a marker is taken. */
  private say(why: string): void {
    if (this.awaySaid) return
    this.awaySaid = true
    this.emit(bytesOf(awayNote(why)))
  }

  /** Why the kernel says the shell isn't at the terminal now, or null: the terminal's foreground group must be the
   *  shell's, and its leader still the shell (`isShell`), neither stopped nor gone. No text a program prints changes
   *  what the kernel says. */
  private notInFront(): string | null {
    const group = this.group
    const front = this.pty?.foreground() ?? null
    if (group === null || front === null) return UNREADABLE
    if (front !== group.id) return IN_FRONT
    const leader = processInfo(group.id)
    return leader !== null && this.isShell(group.id, leader) && !leader.stopped && !leader.zombie ? null : REPLACED
  }

  /** Whether `pid`, as `info` has it, is the shell: its process, with the name, start and program file it had when it
   *  was ready. An `exec` of another program changes the name or the file; one of bash itself (`exec bash`, or a
   *  script bash runs) changes neither, and passes. */
  private isShell(pid: number, info: ProcessInfo): boolean {
    const group = this.group
    if (group === null || pid !== group.id || info.group !== group.id) return false
    if (info.name !== group.name || info.started !== group.started) return false
    return group.program === null || programOf(pid) === group.program
  }

  /** Why the shell isn't alone in its process group, or null: another program there (one a `$(…)` runs, as the
   *  shell's group holds the terminal while it does, or a process that joined it) could read what the office types.
   *  Read once per chunk of output while one is parsed, as markers forged in a flood would read it once each. */
  private notAlone(): string | null {
    if (this.parsing && this.aloneNow !== undefined) return this.aloneNow
    const group = this.group
    const members = group === null ? null : groupMembers(group.id)
    const why = members === null ? UNREADABLE : members.some((pid) => pid !== group!.id) ? SHARED : null
    if (this.parsing) this.aloneNow = why
    return why
  }

  /** Why the kernel says, as the office comes to type the agent's command, that the shell isn't at its prompt after
   *  all, or null. Then the office waits for its next prompt, as for the owner's command (`away`). */
  private notReady(): string | null {
    const why = this.notInFront() ?? this.notAlone()
    if (why === null) return null
    this.behind = why
    this.goAway(null)
    return `${AWAY}: ${why}. Call read, and run it again once the shell's prompt is back`
  }

  /** The kernel says the shell isn't at its prompt, though a marker the office took says it is: the office waits for
   *  its next prompt, as for the owner's command, and the owner's view says why, once. */
  private goAway(exit: number | null): void {
    this.away = true
    if (this.behind !== null) this.say(this.behind)
    this.set({ status: "running", waiting: null, command: null, exit })
  }

  /** Why the agent's keys or Ctrl-C could reach a program that isn't its own, or null. Every process of the shell's
   *  session (with `front`, only those in the terminal's foreground group) but the shell and a sandbox's own must have
   *  started since the running command began, or while one of the agent's commands ran. Any other is from an earlier
   *  command of the owner's: a job of theirs, stopped or in the background, would read a key typed now, queued in
   *  the terminal, once `fg` brings it back, and one in front reads it at once. */
  private foreignJob(front: boolean): string | null {
    const pty = this.pty
    if (pty === null || this.group === null) return UNREADABLE
    const group = front ? pty.foreground() : null
    const pids = front ? (group === null ? null : groupMembers(group)) : pty.session()
    if (pids === null) return UNREADABLE
    for (const pid of pids) {
      const info = processInfo(pid)
      // Gone since the listing, or past reading.
      if (info === null || info.zombie || this.isShell(pid, info)) continue
      // A sandbox's own processes, which lead the session, are in the leader's group when the shell isn't.
      if (info.group === pty.pid && pty.pid !== this.group.id) continue
      if (info.started >= this.since) continue
      if (this.agentGroup(info.group) || this.agentProcs.has(`${pid}:${info.started}`)) continue
      return FOREIGN
    }
    return null
  }

  /** Records, as the agent's command ends, what it started, as the kernel has it: each process group of the session
   *  whose every process started since the command began (a job the command made; the shell's and a sandbox's own
   *  aside), and each process it left in the shell's own group, by pid and start. Known so, not by when the command
   *  ended, a job it put in the background is its own however soon it started. What is gone leaves the sets, so a
   *  reused id names nothing of the agent's. */
  private ownJobs(): void {
    const pty = this.pty
    const shell = this.group
    const pids = pty?.session() ?? null
    if (pty === null || shell === null || pids === null) return
    // Each other group: whether every process in it is the command's, and its leader's start.
    const groups = new Map<number, { made: boolean; leader: number | null }>()
    const live = new Set<string>()
    for (const pid of pids) {
      const info = processInfo(pid)
      if (info === null || info.zombie || this.isShell(pid, info)) continue
      if (info.group === pty.pid && pty.pid !== shell.id) continue
      const id = `${pid}:${info.started}`
      const made = info.started >= this.agentSince
      live.add(id)
      if (info.group === shell.id) {
        if (made) this.agentProcs.add(id)
        continue
      }
      const group = groups.get(info.group) ?? { made: true, leader: null }
      groups.set(info.group, { made: group.made && made, leader: pid === info.group ? info.started : group.leader })
    }
    for (const group of this.agentGroups.keys()) if (!groups.has(group)) this.agentGroups.delete(group)
    for (const [id, group] of groups) if (group.made && !this.agentGroups.has(id)) this.agentGroups.set(id, group.leader)
    for (const id of this.agentProcs) if (!live.has(id)) this.agentProcs.delete(id)
  }

  /** Whether process group `id` is one the agent's commands made (`ownJobs`): recorded, and still the same group. A
   *  group id is a pid, free again once the group is gone: a group led now by a process other than the one recorded
   *  (another start, or a leader where there was none) took a recorded group's id. */
  private agentGroup(id: number): boolean {
    if (!this.agentGroups.has(id)) return false
    const recorded = this.agentGroups.get(id)!
    const leader = processInfo(id)
    if (leader === null || leader.zombie || leader.group !== id) return true
    if (leader.started === recorded) return true
    this.agentGroups.delete(id)
    return false
  }

  /** The office took a marker: the shell is at its own prompt, or its command ended. */
  private took(): void {
    this.taken = true
    this.heldNonces.clear()
    this.ctrlCSince = false
    clearTimeout(this.unverified)
    this.unverified = undefined
    this.stuck = null
    this.awaySaid = false
  }

  /** The shell has read the agent's command's line, if `token` is its start token and `prompt` the prompt's nonce,
   *  which no typed line holds: a Ctrl-C that waited goes now. */
  private begin(token: string, how: "start" | "moved" | "writes", prompt: string): void {
    if (this.nonce === null || token !== this.startToken || this.begun) return
    // sh reads a line only once its prompt is out, even one that went to another stderr and so never showed.
    this.judgeDeferred()
    if (!this.expects(prompt)) return
    this.begun = true
    this.sitting = null
    this.promptAfter = this.ctrlCSince = false
    // The shell itself says which nonce its prompt left: any other the office kept is spent.
    this.nextNonce = prompt
    this.spareNonce = null
    this.heldNonces.clear()
    if (this.strayKeys) this.makeFlag()
    if (how === "writes") this.barred ??= WRITES
    if (how !== "start") return this.skip(how)
    this.begunAt = performance.now()
    const wanted = this.stopWanted
    if (wanted === false) return
    this.stopWanted = false
    this.sendCtrlC(CTRL_C_AGAIN, wanted === "stop")
  }

  /** Clears what a command held: its nonce and start, its echo, and the agent's unfinished line, which a kill (Ctrl-U)
   *  takes off the terminal's line too, with any owner keys after it. */
  private settle(): void {
    if (this.nonce !== null) {
      this.ends += 1
      // Keys the owner typed that no prompt dropped may have run, after the agent's line, as theirs.
      if (!this.strayKeys) this.ownJobs()
    }
    this.nonce = null
    this.startToken = null
    this.begun = this.stopWanted = false
    clearTimeout(this.again)
    this.ownerRunning = false
    this.away = this.awaySaid = false
    this.endHeld = null
    this.sitting = null
    this.interrupted = false
    this.echo = null
    this.agentLine = ""
    if (this.agentDirty) this.kill()
    this.agentDirty = false
  }

  /** Kills the terminal's unfinished line (Ctrl-U), which the prompt's line settings make the kill key. The owner's
   *  keys on it go too; whether they went to a secret prompt still counts, for `drop`. */
  private kill(): void {
    this.write(KILL)
    this.killSent = true
    this.killFirst = false
    this.ownerLineGone()
  }

  /** Holds the shell for the owner while the screen asks a secret, and lets it go once it doesn't. */
  private guard(): void {
    const { status } = this.current
    if ((status !== "running" && status !== "waiting") || this.pty === null) return
    const waiting = ownerPrompt(this.lastLine(), this.pty.modes())
    if (waiting !== this.current.waiting) this.set({ status: waiting ? "waiting" : "running", waiting })
  }

  /** The tail of the view's unfinished last line: as much as a prompt check needs. */
  private lastLine(): string {
    const length = this.view.length
    const start = Math.max(this.view.page(length).next, length - 4096)
    return length > start ? this.view.page(start, length - start).output : ""
  }

  /** Sends `text` (bytes, one char each) to the owner's live view and the model's. */
  private emit(text: string): void {
    if (text === "") return
    const bytes = Buffer.from(text, "latin1")
    this.host.output(bytes)
    this.view.append(this.decoder.decode(bytes, { stream: true }))
  }

  private write(data: string): void {
    if (data.includes("\x03")) {
      this.ctrlCSince = true
      this.ctrlCAt = performance.now()
    }
    try {
      this.pty?.write(data)
    } catch {
      // The terminal has closed: the exit settles the state.
    }
  }

  /** Updates the state, with whether the owner's line holds the shell, tells the host, runs the guard's timer while a
   *  command runs, and wakes waiting replies. */
  private set(change: Partial<ShellState>): void {
    const next = { ...this.current, ...change }
    if (next.status !== "waiting") {
      clearTimeout(this.asking)
      this.asking = undefined
    } else if (this.current.status !== "waiting") this.asking = setTimeout(() => this.asked(), ASKED_MS)
    const dropping = this.current.status === "waiting" && next.status !== "waiting" && this.ownerAtSecret
    if (dropping && next.status !== "ended" && next.status !== "failed") this.drop()
    const live = next.status === "idle" || next.status === "running"
    next.ownerTyping = (this.ownerLineHeld() || this.promptDue) && !this.dropping && live
    const same = (Object.keys(next) as (keyof ShellState)[]).every((key) => next[key] === this.current[key])
    this.current = next
    if (same) return
    const busy = next.status === "running" || next.status === "waiting"
    if (busy && this.guardTimer === null) this.guardTimer = setInterval(() => this.check(), GUARD_MS)
    if (!busy && this.guardTimer !== null) {
      clearInterval(this.guardTimer)
      this.guardTimer = null
    }
    this.host.changed(this.state())
    this.wake()
  }

  /** A secret prompt has held the shell for `ASKED_MS`: if it still does, the replies that wait end on it. */
  private asked(): void {
    this.guard()
    if (this.current.status !== "waiting") return
    this.asking = undefined
    this.holds += 1
    this.wake()
  }

  /** Wakes the replies and flushes that wait, each to check whether its wait is over. */
  private wake(): void {
    for (const waiter of [...this.waiters]) waiter()
  }

  /** The owner's key goes where the shell may read it later as it is (`strayKeys`): the drain flag is made before the
   *  key is written, so any prompt that could find the key finds the flag too. It is opened without following a link,
   *  truncating, or waiting on a pipe, as the shell's commands can write its folder; a flag that can't be made leaves
   *  the agent's commands refused. */
  private stray(): void {
    this.strayKeys = true
    this.makeFlag()
  }

  /** Makes the drain flag, if it can: a flag that isn't there leaves the next prompt's marker saying it didn't drain.
   *  Not before the shell has read the agent's line, which a prompt that comes first would drop, unless a Ctrl-C has. */
  private makeFlag(): void {
    if (this.nonce !== null && !this.begun && !this.interrupted) return
    try {
      const { O_WRONLY, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants
      fs.closeSync(fs.openSync(this.flag, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600))
    } catch {
      // A link, pipe or folder a command put there: no prompt drains until it goes.
    }
  }

  /** A prompt the shell acts on came, its marker saying whether it drained the terminal. Only that says so: a flag that
   *  is gone may have been removed by a command, or a process it left. Without the drain, the owner's stray keys stay
   *  (the agent's next command waits), and the flag is made again for the next prompt. */
  private prompted(drained: boolean): void {
    if (!this.strayKeys) return
    if (!drained) return this.makeFlag()
    this.strayKeys = false
    this.wake()
  }

  /** Waits for a prompt that drained the terminal of the owner's stray keys, at most `DRAIN_MS`. Without one the shell
   *  may still hold them: it stays the owner's, and says so, until a prompt drains it (their Enter or Ctrl-C). */
  private async drained(): Promise<void> {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(check)
        resolve()
      }
      const check = () => {
        if (!this.strayKeys || this.current.status !== "idle") done()
      }
      const timer = setTimeout(done, DRAIN_MS)
      this.waiters.add(check)
      check()
    })
    if (!this.strayKeys || this.current.status !== "idle") return
    this.promptDue = true
    this.set({})
  }

  /** A secret prompt ended under the owner's answer: kills the line they were typing and drops their keys up to their
   *  Enter, telling them so. */
  private drop(): void {
    this.emit(bytesOf(DROPPED_NOTE))
    this.kill()
    this.ownerAtSecret = false
    this.dropping = true
  }

  /** The guard's timed check; a possible marker's start held through a whole check is plain output after all. */
  private check(): void {
    if (this.held !== "" && this.heldChecks++ > 0) {
      const held = this.held
      this.held = ""
      this.emit(this.neutral(held))
    }
    this.guard()
    this.sits()
  }

  /** Resolves once the command ends (or the shell does), a secret prompt has held it for `ASKED_MS`, `waitMs` passes or
   *  `signal` aborts, but not while a prompt has held it for less; at once when nothing runs. A wait that starts after
   *  that waits for what comes after the prompt. */
  private wait(waitMs: number, signal?: AbortSignal): Promise<void> {
    const holds = this.holds
    const ends = this.ends
    const over = () =>
      this.holds !== holds || this.ends !== ends || (this.current.status !== "running" && this.current.status !== "waiting")
    return new Promise((resolve) => {
      let late = signal?.aborted === true
      const ms = Number.isFinite(waitMs) ? Math.min(Math.max(0, waitMs), WAIT_MAX_MS) : 0
      const check = () => {
        if (!over() && (!late || this.asking !== undefined)) return
        clearTimeout(timer)
        signal?.removeEventListener("abort", stop)
        this.waiters.delete(check)
        resolve()
      }
      const stop = () => {
        late = true
        check()
      }
      const timer = setTimeout(stop, ms)
      signal?.addEventListener("abort", stop)
      this.waiters.add(check)
      check()
    })
  }

  /** Why the agent's `command` can't be typed into a `kind` shell whatever its state, or null: it is empty, holds a
   *  control character other than newline and tab, or a line of it, as the host types it, would be over 1000 bytes. */
  static commandProblem(command: string, kind: "bash" | "sh"): string | null {
    if (command.trim() === "") return "the command is empty"
    if (CONTROL.test(command)) return "a command can't hold a control character other than newline and tab"
    const zeros = "0".repeat(2 * NONCE_BYTES)
    const typed = typedLine(command, zeros, zeros, kind, null)
    if (longLine(typed)) return LONG_LINE
    return null
  }

  /** Why `run` would refuse `command` now, with nothing typed, or null: the shell isn't idle, the owner is part-way
   *  through a line, or the command can't be typed (`commandProblem`). */
  runProblem(command: string): string | null {
    const { status, error } = this.current
    if (status === "failed") return `the shell failed to start: ${error}`
    if (status === "ended") return "the shell has ended; start a new one"
    if (status === "starting") return "the shell is still starting"
    if (status === "waiting") return SECRET
    // A prompt's marker the kernel said wasn't the shell's: why.
    const behind = this.behind === null ? "" : ` (${this.behind})`
    if (status === "running" && this.ownerRunning) {
      return `the owner's command is running${behind}; ${this.stuckWhy() ?? "call read to follow it"}`
    }
    if (status === "running" && this.away) {
      return `${AWAY}${behind}; ${this.stuckWhy() ?? "call read, and run it again once the shell's prompt is back"}`
    }
    if (status === "running") {
      const what = this.stuckWhy() ?? "call read to follow it, type to answer it, or interrupt it"
      return `a command is still running in this shell${behind}; ${what}`
    }
    if (this.ownerHolds()) return OWNER_TYPING
    if (this.barred !== null) return this.barred
    // Its end couldn't be told from a forged one.
    if (this.nextNonce === null) return LOST
    return PtyShell.commandProblem(command, this.kind)
  }

  /** Why `type` would refuse `text` now, with nothing typed, or null: a secret prompt holds the shell, nothing runs,
   *  the owner is part-way through a line, or the text isn't printable ASCII or would make the line over 1000 bytes.
   *  It reads the screen as it is now, not at the last check: a read may have turned echo off since. */
  typeProblem(text: string): string | null {
    this.guard()
    const { status } = this.current
    if (status === "waiting") return SECRET
    if (status !== "running") return "nothing is running in this shell to type into; run a command"
    if (this.ownerHolds()) return OWNER_TYPING
    if (this.endCame()) return ENDED
    const foreign = this.foreignJob(false)
    if (foreign !== null) return foreign
    if (!/^[\x20-\x7e]*$/.test(text)) return "type takes printable ASCII only; interrupt sends Ctrl-C"
    if (this.agentLine.length + text.length > LINE_MAX) {
      return "a typed line would be over 1000 bytes, and a terminal cuts longer lines"
    }
    return null
  }

  /** Where the model's view ends now: where a command started here begins. */
  viewEnd(): number {
    return this.view.length
  }

  /** The model's view from `from` to its end, at most its last `max` characters, where that text starts, and where
   *  the agent reads on from; the agent's place doesn't move. */
  peek(from: number, max: number): { output: string; start: number; cursor: number } {
    return peekView(this.view, from, max, this.cursor)
  }

  /** The state and the view from `from`; the agent reads on from its `next`. */
  private reply(from: number): Reply {
    const page = this.view.page(from)
    this.cursor = page.next
    const { status, exit, waiting } = this.current
    const { output, next, more } = page
    const reply: Reply = { shell: this.id, status, exit, waiting, output, next, more }
    if (page.skipped !== undefined) reply.skipped = page.skipped
    return reply
  }

  /** A reply saying why nothing was done, with the shell's state, from where the agent last read. The first refusal
   *  while the shell writes what it reads elsewhere says why in the owner's view too. */
  refusal(why: string): Reply {
    if (why === WRITES && !this.writesSaid) {
      this.writesSaid = true
      this.emit(bytesOf(WRITES_NOTE))
    }
    const { status, exit, waiting } = this.current
    return { shell: this.id, status, exit, waiting, output: "", next: this.cursor, more: false, refused: why }
  }

  /** The shell's process has ended: what it held back is output, and the shell ends with its exit code. */
  private onExit(code: number | null): void {
    if (this.current.status === "starting") {
      this.fail(`the shell exited before it was ready${this.startupTail()}`)
      return
    }
    if (this.current.status === "failed") return
    this.deferred.length = 0
    clearTimeout(this.deferTimer)
    const held = this.held
    this.held = ""
    this.emit(this.neutral(held))
    this.view.append(this.decoder.decode())
    if (this.nonce !== null) {
      this.keepExit(code)
    }
    this.settle()
    this.unflag()
    clearTimeout(this.unverified)
    this.set({ status: "ended", waiting: null, command: null, exit: code })
    try {
      this.host.record.end("ended")
    } catch {
      // meta.json can't be written; output.log is complete and closed.
    }
  }

  /** Removes the drain flag, a link or file in its place included. */
  private unflag(): void {
    try {
      fs.unlinkSync(this.flag)
    } catch {
      // There is none, or a folder a command made there, which goes with the temp folder.
    }
  }

  /** The shell couldn't start: it ends failed, with `error`, and its process is killed. */
  private fail(error: string): void {
    if (this.current.status !== "starting") return
    this.set({ status: "failed", error })
    this.pty?.kill("SIGKILL")
    this.pty?.close()
    try {
      this.host.record.end("failed", error)
    } catch {
      // As in `onExit`.
    }
    this.ready?.()
  }

  /** The last of what the shell printed while starting, its set-up line's echo left out, for a failure's message. */
  private startupTail(): string {
    const plain = new PlainText().push(Buffer.from(this.startup, "latin1").toString("utf8"))
    const text = plain.replaceAll(this.setup.trim(), "").trim().slice(-300)
    return text === "" ? "" : `: ${text}`
  }
}
