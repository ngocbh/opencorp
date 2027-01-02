/** What a replaced run's background calls leave the fresh run: the calls that stop, and their notes as the fresh run's
 *  agent and the chat get them. The notes a run owes are in `background.test.ts`. */
import { expect, test } from "bun:test"
import type { BackgroundCallInfo, Message, RunInspection, RunLogEntry } from "@ngocbh/yian/run"
import {
  endOnce,
  noteHandle,
  ownKey,
  quieted,
  readAgain,
  shownMessage,
  stopNote,
  stoppedCalls,
} from "../../../src/runtime/worker/background_notes.ts"

/** Call `handle`, of shell 1, in `state`. */
function call(handle: string, state: BackgroundCallInfo["state"], outcome: BackgroundCallInfo["outcome"] = null): BackgroundCallInfo {
  const owner = { inbox: "messages", tool: "terminal_run", node: "chat#0/reply", owner: "o1", startedAt: 0, live: false }
  return { ...owner, handle, label: `shell ${handle}`, state, outcome, delivered: null }
}

/** A log entry of `kind` at `seq` whose record holds `fields`. */
const entry = (seq: number, kind: string, fields: object) => ({ seq, kind, envelope: { seq, record: fields } }) as unknown as RunLogEntry

const cancelled = (seq: number, handles: string[], why: string) =>
  entry(seq, "background_cancelled", { inbox: "messages", handles, by: null, why })

/** The text a note's agent reads. */
const said = (note: { message: { parts: readonly object[] } }) => {
  const [part] = note.message.parts as { text?: string; summary?: string }[]
  return part!.text ?? part!.summary
}

test("a quieted note says what it said as an action; an action, or any other send, stays as it is", () => {
  const text = "shell 1 (handle `1`) ended: done.\n\nok"
  const message: Message = { role: "user", author: "shell 1", parts: [{ type: "text", text }] }
  const loud = { at: 5, key: "background:1:end:again:5", message, by: { kind: "tool" as const, name: "terminal_run", node: "chat#0/reply" } }
  const quiet = quieted(loud)
  expect(quiet.message.parts).toEqual([
    { type: "action", tool: "background", summary: text, arguments: { handle: "1", tool: "terminal_run" } },
  ])
  expect([quiet.key, quiet.at, quiet.message.author]).toEqual(["background:1:ended", 5, "shell 1"])
  expect(quieted(quiet)).toBe(quiet)
  // The chat shows it as the loud one, and not once more when a replaced run's agent has read it.
  expect(shownMessage(quiet.message, quiet.key)).toEqual(shownMessage(message, loud.key))
  for (const read of [loud, quiet]) {
    const again = readAgain(read)
    expect([again.key, again.message]).toEqual(["background:1:shown", quiet.message])
    expect(shownMessage(again.message, again.key)).toBeNull()
  }
  // A held cancel goes again under an end's key, as the action it was.
  const cancel = { ...quiet, key: "background:1:end:again:5" }
  expect([quieted(cancel), readAgain(cancel), shownMessage(cancel.message, cancel.key)]).toEqual([cancel, cancel, null])
  const person = { ...loud, key: null }
  expect(quieted(person)).toBe(person)
  expect([noteHandle("background:r1/chat#0/reply/2/0:end:again:5"), noteHandle("terminal_close:1"), noteHandle(null)]).toEqual(["r1/chat#0/reply/2/0", null, null])
})

test("a quiet note a call sent while it ran shows as it is, keeps a key of its own, and shows once over a fresh run", () => {
  const note = (summary: string, key: string) => {
    const message: Message = {
      role: "user", author: "claude 1 turn", parts: [{ type: "action", tool: "background", summary, arguments: { handle: "1" } }],
    }
    return { key, message, by: { kind: "tool" as const, name: "claude_start", node: "chat#0/reply" } }
  }
  const text = "claude 1 needs approval from Ngoc (owner): host example.org"
  const sent = note(text, "background:1:1")
  expect(said({ message: shownMessage(sent.message, sent.key)! })).toBe(text)
  expect(ownKey(sent.message, sent.key)).toBe(sent.key)
  // Yian sends one a hold kept back again under an end's key, which the call's end then wouldn't be told from.
  const again = note(text, "background:1:end:again:5")
  expect(said({ message: shownMessage(again.message, again.key)! })).toBe(text)
  expect(ownKey(again.message, again.key)).toBe("background:1:note:again:5")
  expect(endOnce(ownKey(again.message, again.key)!)).not.toBe(endOnce("background:1:end"))
  // A cancel's, which yian starts with the call's handle, is the call's last, as an end is.
  const cancel = note("claude 1 turn (handle `1`) was cancelled after 3 s.", "background:1:end:again:6")
  expect([shownMessage(cancel.message, cancel.key), ownKey(cancel.message, cancel.key)]).toEqual([null, cancel.key])
  expect(ownKey(cancel.message, null)).toBeNull()
  // Nor is any other note about the call, such as its shell's close, whatever it says.
  const closed = note("The owner closed shell 1.", "background:1:closed")
  expect([shownMessage(closed.message, closed.key), readAgain(closed)]).toEqual([null, closed])
  // Read in a replaced run, it stays shown there, however many fresh runs follow.
  const read = readAgain(sent)
  expect([read.key, read.message, readAgain(read).key]).toEqual(["background:1:1:shown", sent.message, read.key])
  expect(shownMessage(read.message, read.key)).toBeNull()
})

test("the chat shows an end by the office's heading, else by yian's head without the call's handle; the rest as it is", () => {
  const handle = "r1/chat#0/reply/2/0"
  const shown = (label: string, rest: string, key = `background:${handle}:end`) => {
    const text = `${label} (handle \`${handle}\`) ${rest}`
    const message = { role: "user" as const, author: label, parts: [{ type: "text" as const, text }] }
    const lines = said({ message: shownMessage(message, key)! })!
    // What its agent reads is the message's own.
    expect(message.parts[0]!.text).toBe(text)
    return lines
  }
  const ended = "ended after 3 s: done.\n\n"
  for (const [label, own] of [
    ["shell 1 cmd 1", "shell 1: `make test` ended, exit 2\nIts last lines:\n```\nx\n```"],
    ["shell 12 cmd 3", "shell 12 (gone): `make` ended with no exit code: it was stopped when the office stopped\nMore."],
    ["codex 1 turn 1", "codex 1: the turn on `Fix it.` completed\nCodex said nothing."],
    ["claude 2 turn 1", 'claude 2: the turn on `Fix it.` failed: "usage limit reached"\nClaude Code said nothing.'],
    // A call that moved before it had a session signs as its tool.
    ["codex_start 1", "codex 1: the turn on `Fix it.` completed\nCodex said nothing."],
  ] as const) {
    expect(shown(label, ended + own)).toBe(own)
    // As yian writes one its run owed, which says no time.
    expect(shown(label, `ended: done.\n\n${own}`, `background:${handle}:end:again:5`)).toBe(own)
  }
  // No heading of the office's: a time limit, a refusal, and an output that isn't at the note's start.
  const limit = "It was stopped at its time limit (2h)."
  expect(shown("shell 1 cmd 1", `ended after 7200 s: timed_out.\n\n${limit}`)).toBe(`shell 1 cmd 1 ended after 7200 s: timed_out.\n\n${limit}`)
  expect(shown("codex 1 turn 1", "ended: failed.\n\nerror: x\nshell 1: y")).toBe("codex 1 turn 1 ended: failed.\n\nerror: x\nshell 1: y")
  // Still running: that is what it says.
  expect(shown("shell 1 cmd 1", "is still running.\n\nshell 1: `make` waits")).toBe("shell 1 cmd 1 is still running.\n\nshell 1: `make` waits")
  // Another call's head, or any other send's text, stays.
  const other = `shell 1 cmd 1 (handle \`${handle}\`) ${ended}shell 1: x`
  expect(shown("shell 1 cmd 1", `${ended}shell 1: x`, "background:r1/other:end")).toBe(other)
  expect(shown("shell 1 cmd 1", `${ended}shell 1: x`, "sent:1")).toBe(other)
})

test("the calls that stop: the open ones, and those the end of a run that failed cancelled; its records are read only then", () => {
  const unread = () => {
    throw new Error("read again")
  }
  const run = (status: string, background: BackgroundCallInfo[]) => ({ status, background }) as unknown as RunInspection
  const own = call("1", "settled", "cancelled")
  const handles = (calls: BackgroundCallInfo[]) => calls.map((each) => each.handle)
  expect(handles(stoppedCalls(run("waiting", [own, call("2", "open"), call("3", "settled", "done")]), unread))).toEqual(["2"])
  expect(handles(stoppedCalls(run("failed", [call("3", "settled", "done")]), unread))).toEqual([])
  const ends = run("failed", [own, call("2", "settled", "cancelled")])
  expect(handles(stoppedCalls(ends, () => [cancelled(4, ["1"], "host")]))).toEqual(["2"])
  expect(said(stopNote(call("2", "open"), 9))).toBe(
    "shell 2 (handle `2`) won't report back: the chat went on in a fresh run, which stops it if it still runs. Its end wasn't received, so its outcome is unknown; check before retrying.",
  )
})
