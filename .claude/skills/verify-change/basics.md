# The basics

Four messages that show chat itself still works. `O` and `E` are set and `up` is done, as in [SKILL.md](./SKILL.md).

```
$O tui "$E" --person engineer; $O wait "$E" "Ask anything"
$O say "$E" "Who are you, and who do you report to? One sentence."
$O say "$E" "There is a bug in cart.js: an order of exactly 50 should ship free. Which line is wrong? Don't change anything."
N=$RANDOM; echo $N; $O say "$E" "Run this shell command and show me its output: echo \$((6*7))-$N"
$O say "$E" "What was the first thing I asked you in this chat?"
$O shot "$E" basics after; $O sessions 1; git -C ~/.opencorp-dev/work status --porcelain
```

1. The answer names the employee and the owner as the company has them (Minh and Olivia with `--test-company`): the office, the model and the employee's identity work.
2. It names line 7 and `>=`, and the screen shows a read: the file tools work.
3. It holds `42-` and the number: the terminal works. An approval card in its place is fine: `$O approve "$E"`.
4. It quotes the first message: the chat keeps its history.

The session is `main @engineer - idle`, and the folder has no changes.

`The session failed (RangeError: AGENT node 'chat/reply' grants unknown tool or group '<name>'; tool groups in this run: [...])` means the chat flow lists a tool group this code doesn't have.
