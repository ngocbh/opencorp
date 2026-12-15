---
description: Test a PR, a branch or uncommitted work with a real employee in the dev office
---

Load the `verify-change` skill with the skill tool (or read `.claude/skills/verify-change/SKILL.md`) and follow it.

What to verify: $ARGUMENTS

Work out which change that is. It may be a PR number or URL, a branch, a folder, or a description of work that isn't committed or has no PR. With nothing given, verify this checkout's uncommitted work, or its branch's commits past `origin/main` if there is none. If it has neither, look at the other checkouts below: take the one with uncommitted work, and ask if there are several.

Show that an employee can do what the change says, is refused what it should refuse, and couldn't do it without the change. Record a video and a screenshot of the main message with and without the change, and look at them before you report.

Report PASS or FAIL for each behavior, with what you asked, what the employee got, what they got without the change, the exact version tested, the evidence path, the total cost, and what wasn't checked. Say how to try it in the dev office.

If I asked for a PR to be opened or updated, follow "Put the evidence in a pull request" when the checks pass. If one fails, report first and ask. Otherwise don't commit, push or post anything.

Don't fix the code or edit it for a test, and never touch the live office in `~/.opencorp`.

OpenCorp checkouts:

!`.claude/skills/verify-change/scripts/office.sh code`
