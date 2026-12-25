---
name: verify-change
description: Test an OpenCorp change for real, whether it is a pull request, a branch with no PR, or code not committed yet. Runs the code in a dev office with a real model, asks an employee in the TUI to do what the change is about, compares with and without it, records screenshots and video, and puts them in the PR when asked. Use when verifying a change to packages/ or the company template, or reproducing a chat bug. For the HQ web app alone, use packages/app's Playwright tests.
---

# Verify a change with a real employee

The **dev office** is a second office in `~/.opencorp-dev`. It runs the code under test with a real model and a copy of the owner's company (`~/.opencorp/company`): you send the owner's messages, usually to the `engineer`. It runs as the owner, with their home, so Claude Code, Codex and `gh` are signed in as in the live office. It stays up between runs so the owner can open the same chats. `scripts/office.sh` does everything below. The first `up` creates it.

## Rules

- **Never touch the live office**, `~/.opencorp`. Don't start, stop, restart or message it, and don't run `opencorp` without `office.sh`: it goes to the live one by default. The script only reads its saved model connection.
- **Never print or copy the key.** It is in `~/.opencorp/office/connections/`, or the file `VERIFY_CONNECTION` names, and `~/.opencorp-dev/home/office/connections/`.
- **Answers cost money**, about $0.01 to $0.05 a message. Each session is capped at $0.50. Report the total.
- **The dev office acts as the owner.** Claude Code, Codex and `gh` use the owner's logins, hooks and GitHub access, so an employee's session can reach what the owner can. Grant a test employee only what the test needs, test changes to GitHub on a throwaway repository, and read each approval card before `approve`.
- **Never sign anything in or out, and change nothing in the owner's home** (`~/.claude`, `~/.codex`, `gh`). If a login is missing, say so and stop.
- There is one dev office, so one run at a time. `up` refuses while a chat or SOP is working.

## Start

From the root of a checkout that has this skill. Shell variables don't survive between tool calls: set `O` and `E` (to the printed path) again in each one.

```
O=.claude/skills/verify-change/scripts/office.sh
E="$HOME/.opencorp-dev/evidence/$(date +%Y%m%d-%H%M%S)"; echo "$E"     # not a temp folder: a restart empties those
$O up "$E"
```

It needs `bun install` done in the checkout, a model connection saved by `opencorp init`, and `tmux`, `python3` and `curl`. Video also needs `ffmpeg`, and Playwright's browser: `(cd packages/app && bunx playwright install chromium)`.

`up` takes about 5 s and ends with `dev office up`. It stops the dev office, puts in the code and the company, and starts it again. Check the commit and the uncommitted files it prints are the ones you mean to test. With no options the code is this checkout's as it is now.

- The template's shared flows (`chat.yaml`, `issue_to_pr.yaml` and the rest of `packages/office/src/company/template/shared/`) come from the code under test, so a change to the template is tested too. The owner's company keeps its own, older copies, which can fail on newer code: `up` lists the ones it replaced, and `--own-flows` keeps the company's. The company's other flows are its own.
- `--overlay DIR` copies DIR's files over the company, to try a setting or add a person.
- The company is a copy of `~/.opencorp/company` as it is now, uncommitted changes included, without its people's devices and passwords. The real one is never changed. Its people's names and words show in the evidence.
- `--company DIR` runs a copy of another company repo. `--head` takes that repo's last commit, not its working tree.
- `--test-company` runs the skill's own small company (`company/`): Olivia, the CEO, and Minh, the `engineer`. Use it when the evidence will be published and the real company's names shouldn't show.
- The `company` line is `opencorp doctor`'s lint. Lint doesn't check the names in a flow's `tools:` list, and a wrong one fails every run of that flow, so a clean lint isn't a pass.

## Verify a code change

It doesn't need a PR, or even a commit. Pick the version to run:

| The work is | With the change | Without it |
| --- | --- | --- |
| a pull request | `--pr N` | `--base ~/.opencorp-dev/pr/N` |
| a branch, pushed or not | `--branch NAME` | `--base DIR` |
| not committed yet | nothing for this checkout, `--checkout DIR` for another | `--base DIR` |

`DIR` is the checkout or worktree that holds the work, `.` for this one. `$O code` lists them all, with their branch, commits and uncommitted files. `--branch` and `--checkout` run the folder as it is now, uncommitted edits included. `--base` runs what the work started from.

If it isn't clear which work is meant, match the request to `$O code`: one checkout with uncommitted files or the named topic is the answer. With several, ask.

The question is always: **can an employee now do what the change says, and only that?**

1. **Read it.** For a PR, `gh pr view N --repo ngocbh/opencorp` and `gh pr diff N --repo ngocbh/opencorp`. For local work, `git -C DIR diff $(git -C DIR merge-base HEAD origin/main)`, which has commits and uncommitted edits, and `git -C DIR status --short` for new files, which a diff leaves out: read those too. With no PR text, take what it should do from the owner's request and the diff, and say in the report what you took it to be. Write down each thing a user could notice: what should now work, what should be refused, what should stay the same. `up --pr` installs and runs the PR's code as the owner, so read the diff first, and stop and ask if its author isn't someone the owner works with.
2. **Set it up.** If the change adds a setting, no employee has it yet. Copy the file to change from `~/.opencorp/company` (or this skill's `company/` with `--test-company`) into `$E/overlay`, at the same path, and edit it there. Never edit either company for one test.
3. **Run it.** `$O up "$E" --pr N --overlay "$E/overlay"`, or with `--branch` or `--checkout`. Check the `code commit` and `uncommitted code files` it prints are the work you mean. The office runs a local folder's files live, so after any edit there, run `up` again and repeat the messages.
4. **Ask an employee to use it**, in plain words, as the owner would. Ask for a result they can't guess, and check it yourself. Then ask for what should be refused.
5. **Take it away.** Run the same message on the version without the change, from the table, and without the overlay: older code refuses a setting it doesn't know, and `up` then fails and says so. If the answer is the same, the test proved nothing about the change.
6. **Report** one row per behavior from step 1: what you asked, what the employee got, what they got without the change. Name the exact version tested: the commit, and how many uncommitted files. For a PR, add whether it merges cleanly (`gh pr view N --repo ngocbh/opencorp --json mergeable`).

When the change touches chats, sessions or flows, also run the basics in [basics.md](./basics.md).

Worked example, #1123, which lets `permissions.network` be a list of hosts. The overlay is `people/engineer/person.yaml` with this under `permissions:`:

```
  network:
    hosts: [registry.npmjs.org, "*.github.com", "www.iana.org:443"]
```

| Asked the engineer, "From your shell, what does each of these return?" | With the list | Without |
| --- | --- | --- |
| `https://registry.npmjs.org/left-pad/latest`, `https://api.github.com/zen` | 200, with facts from each body | `Could not resolve host` |
| `https://example.com/`, `https://github.com/` | 403 from the proxy | `Could not resolve host` |

## Drive

```
$O tui "$E" --person engineer; $O wait "$E" "Ask anything"   # a new chat
$O say "$E" "a message"       # types it, waits for the turn, prints the screen and status=idle turns=N cost=$...
$O approve "$E"               # chooses Yes on an approval card, then waits the same way
$O keys "$E" Enter            # also Escape, C-x, or -l "text"
$O wait "$E" "text" 60        # until the screen shows it
$O sessions                   # what the office recorded, newest first
$O api /people                # the office's API, for reading back
```

- `say` exits 1 when the chat failed, gave no answer in 180 s (or the seconds given after the text), or is waiting. Read the screen it prints: `waiting` is usually an approval card. Read its command before `approve`.
- `wait` before `keys`. A dialog that isn't open yet sends the text to the chat box.
- The employee's shell has system programs only: no `node` or `npm`. To test with them, copy a Node install into `~/.opencorp-dev/work/tools`, name that path in the message, and remove it at the end.
- Agents work in `~/.opencorp-dev/work`, a small git repo with `cart.js`. It has a planted bug: line 1 says orders of 50 or more ship free, and line 7 uses `>`. Leave the folder as you found it.

## Judge the answers

A real model words things differently each time. Check facts, not wording:

- Put a random value where only the right path can find it, and look for that value in the answer.
- Check claims yourself: read the file, run the command.
- For a change to a prompt, write a message that should bring out the changed behavior, and run it without the change too. Quote both answers in the report. One pair is a sample, not proof: say so, or repeat it three times.
- If one answer is off and nothing failed, ask once more in a new chat before calling it a bug. Report both.

When something fails, send the same message without the change. If it passes there, the change broke it.

## Evidence

`$O shot "$E" <scenario> "<label>"` saves the screen to `$E/transcripts/<scenario>.txt`. Take one before and after each scenario, then list it:

```
echo "- transcripts/<scenario>.txt | <what it proves> | PASS" >> "$E/clips.md"     # or FAIL
```

### Screenshots and video

For a code change, always record the same message with and without it, one clip each:

```
$O tui "$E" --person engineer; $O wait "$E" "Ask anything"
$O rec "$E" with-change "With the host list: only listed hosts open"     # name, then the title shown on top
$O say "$E" "the message"                                                # types slowly while recording
$O cut "$E"                          # media/with-change.mp4, and .png of its last screen
$O snap "$E" refused "github.com is not on the list"                     # a screenshot alone
```

- The title bar shows the title, the OpenCorp commit with its count of uncommitted files, and the real time. A wait over 3 s is shortened in the video, and the clock shows the jump.
- Titles say what is seen, not a verdict. Name the clips `with-...` and `without-...`.
- Keep one message and a short answer per clip: ask for "one line each". The screen is 34 lines high.
- **Look at every PNG in `media/` and `check/`** (a video's frames, one every 3 s) before using them. Check the answer is on screen and proves what the title says. Never use one you haven't looked at.
- A failed check gets a clip too. Don't record again until it passes and then show only that one.

`$E` also gets `run.txt` (code, company and model of the last `up`), `uncommitted.txt` and `code.diff` (the uncommitted code it ran, new files named but not in the diff), `lint.txt` and `office.log`.

## Put the evidence in a pull request

Only when the owner asks for it, in this request or after the report. "Verify" alone never commits, pushes or posts.

1. **Same code.** `$O same "$E" DIR`, with DIR the checkout the PR comes from. Every `with-` line must say `same code`, and `without-` lines say `OTHER code`. If a `with-` line doesn't, the code changed after the test: verify again. Run it after the commit too, so the evidence matches what is pushed.
2. **Safe to publish.** ngocbh/opencorp is public, and an uploaded file stays reachable after it is removed from the PR. Look at each file again for keys, private names, hosts or messages: with the owner's company, its people's names and profiles are in the captures, so record again with `--test-company` if they shouldn't be public. The owner's home folder is already drawn as `~`. `$O finish "$E"` checks the text of the captures for the model key.
3. **Write `$E/pr.md`.** For a new PR: why, what changed, then the section below, following `CONTRIBUTING.md` (`Fixes #N`, the exact checks run). For an open PR, start from `gh pr view N --repo ngocbh/opencorp --json body --jq .body > "$E/pr.md"`: replace what is between the two `verify` markers, or add the section at the end. Change nothing else in it.

```
<!-- verify:start -->
## Tested with a real employee

The company's `engineer`, in a dev office, on <commit>, with a real model. <The setting used.>

| Asked | With this change | Without it |
| --- | --- | --- |

![With the change: <what it shows>](./media/with-change.png)
![Without it: <what it shows>](./media/without-change.png)

Not tested: <list>
<!-- verify:end -->
```

4. **Send it.** Uncommitted work first goes on a feature branch, never `main`: run the repo's typecheck and tests, commit only the files of this change with a `feat:` or `fix:` prefix, and push that branch. Then:

```
cd "$E"     # the paths in pr.md start here
gh pr create --repo ngocbh/opencorp --head BRANCH --title "..." --body-file pr.md \
  --attach ./media/with-change.png --attach ./media/without-change.png \
  --attach ./media/with-change.mp4 --attach ./media/without-change.mp4
gh pr edit N --repo ngocbh/opencorp --body-file pr.md --attach ...          # for an open PR, the same files
```

   Images land where `pr.md` names them. Videos aren't named in it: `gh` adds them at the end, after the `verify:end` marker. Read the body back, move that marker below the video links, and send it once more with `--body-file` and no `--attach`, so the next update replaces the videos too.
   Write handles in backticks, never a bare `@engineer`: GitHub notifies whoever has that name.
   The table says only what the pictures show. A real model answers differently each time, so reread them after any new recording.
5. **Check it.** `gh pr view N --repo ngocbh/opencorp --json body --jq .body` has a `github.com/user-attachments` link for every file and no `./media/` left. If an upload failed, `gh` exits 1 and the PR exists anyway: attach only the missing file with `gh pr edit`. Give the owner the PR's link.

## Finish

Leave the dev office usable: on the PR, with its overlay, so the owner can try it, or on `--base` if chat failed. Then:

```
$O finish "$E"
```

It closes the test TUI, leaves the dev office running, and checks the key isn't in the evidence. `$O stop` stops the office. Never `pkill opencorp` or `tmux kill-server`: both hit the owner's own sessions.

## Report

PASS or FAIL per check, with the agent's answer, the evidence path, the screenshots and videos by full path, and the total cost. Offer to open or update the PR with them. For a FAIL, quote the error, name the file and line, and say whether it passes without the change. List what wasn't checked. Don't edit the code or the company to make a check pass.

Tell the owner how to look for themselves: `.claude/skills/verify-change/scripts/office.sh open` chats with the dev office in their terminal, and `/sessions` there lists the test chats. Say which code it was left on.
