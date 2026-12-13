/** What a replaced run's background calls leave the fresh run: the calls that stop, and the notes the run owed. */
import { expect, test } from "bun:test"
import type { BackgroundCallInfo, RunInspection, RunLogEntry } from "@ngocbh/yian/run"
import {
  noteHandle,
  owedNotes,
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

const settled = (seq: number, handle: string, outcome: string, result: string | null, delivered = "held") =>
  entry(seq, "background_settled", { handle, outcome, delivered, result })

const cancelled = (seq: number, handles: string[], why: string, by: object | null = null) =>
  entry(seq, "background_cancelled", { inbox: "messages", handles, by, why })

/** The text a note's agent reads. */
const said = (note: { message: { parts: readonly object[] } }) => {
  const [part] = note.message.parts as { text?: string; summary?: string }[]
  return part!.text ?? part!.summary
}

test("an owed end is loud and quotes its result fenced; an owed cancel and a lost call are quiet, and say what is known", () => {
  const calls = [call("1", "owed", "done"), call("2", "owed", "cancelled"), call("3", "owed", "cancelled"), call("4", "held", "lost")]
  const notes = owedNotes(
    [
      settled(5, "1", "done", "shell 1: `make` ended, exit 0\n```\nok\n```"),
      cancelled(6, ["2"], "host", { kind: "user", name: "lan" }),
      cancelled(7, ["3"], "stop"),
      settled(8, "4", "lost", null),
    ],
    calls,
  )
  expect(notes.map((note) => [note.at, note.key, note.inbox, note.message.author])).toEqual([
    [5, "background:1:end", "messages", "shell 1"],
    [6, "background:2:cancelled", "messages", "shell 2"],
    [7, "background:3:cancelled", "messages", "shell 3"],
    [8, "background:4:lost", "messages", "shell 4"],
  ])
  expect(notes.map(said)).toEqual([
    "shell 1 (handle `1`) ended: done.\n\nIt ended with:\n\n````\nshell 1: `make` ended, exit 0\n```\nok\n```\n````",
    "shell 2 (handle `2`) was cancelled: @lan cancelled it.",
    "shell 3 (handle `3`) was cancelled.",
    "shell 4 (handle `4`) is run by no process any more: its outcome is unknown; check before retrying.",
  ])
  expect(notes.map((note) => note.message.parts[0]!.type)).toEqual(["text", "action", "action", "action"])
})

test("no note of a call that owes none: one whose end went, was shown or refused, or that the model cancelled", () => {
  const calls = [call("1", "settled", "done"), call("2", "owed", "done"), call("3", "owed", "cancelled")]
  expect(owedNotes([settled(5, "1", "done", "ok"), settled(6, "2", "done", "ok", "refused"), cancelled(7, ["3"], "model")], calls)).toEqual([])
})

test("a result over the limit of yian's own end notes is cut, and an empty one says so", () => {
  const notes = owedNotes([settled(5, "1", "done", "x".repeat(20_000)), settled(6, "2", "failed", "")], [call("1", "owed", "done"), call("2", "owed", "failed")])
  expect(said(notes[0]!)).toContain(`${"x".repeat(16_000)}\n… cut at 16000 characters`)
  expect(said(notes[0]!)).not.toContain("x".repeat(16_001))
  expect(said(notes[1]!)).toBe("shell 2 (handle `2`) ended: failed.\n\nIt said nothing.")
})

test("a quieted note says what it said as an action; an action, or any other send, stays as it is", () => {
  const [loud] = owedNotes([settled(5, "1", "done", "ok")], [call("1", "owed", "done")])
  const quiet = quieted(loud!)
  expect(quiet.message.parts).toEqual([
    { type: "action", tool: "background", summary: said(loud!)!, arguments: { handle: "1", tool: "terminal_run" } },
  ])
  expect([quiet.key, quiet.at, quiet.message.author]).toEqual(["background:1:ended", 5, "shell 1"])
  expect(quieted(quiet)).toBe(quiet)
  // The chat shows it as the loud one, and not once more when a replaced run's agent has read it.
  expect(shownMessage(quiet.message, quiet.key)).toEqual(shownMessage(loud!.message, loud!.key))
  for (const read of [loud!, quiet]) {
    const again = readAgain(read)
    expect([again.key, again.message]).toEqual(["background:1:shown", quiet.message])
    expect(shownMessage(again.message, again.key)).toBeNull()
  }
  // A held cancel goes again under an end's key, as the action it was.
  const cancel = { ...quiet, key: "background:1:end:again:5" }
  expect([quieted(cancel), readAgain(cancel), shownMessage(cancel.message, cancel.key)]).toEqual([cancel, cancel, null])
  const person = { ...loud!, key: null }
  expect(quieted(person)).toBe(person)
  expect([noteHandle("background:r1/chat#0/reply/2/0:end:again:5"), noteHandle("terminal_close:1"), noteHandle(null)]).toEqual(["r1/chat#0/reply/2/0", null, null])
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
    // As the office writes one from the log, whole.
    const [note] = owedNotes([settled(5, "1", "done", own)], [{ ...call("1", "owed", "done"), label }])
    expect(said({ message: shownMessage(note!.message, note!.key)! })).toBe(own)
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
