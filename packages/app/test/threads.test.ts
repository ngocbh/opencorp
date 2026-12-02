import { expect, test } from "bun:test"
import type { Question, Session } from "@opencorp/protocol"
import {
  endedRun,
  inputRows,
  isLive,
  mayDismiss,
  mayStop,
  newest,
  pausedNote,
  personThreads,
  threadKind,
  threadName,
} from "../src/threads/threads"

const T = "2026-10-19T10:00:00.000Z"
const s = (id: string, over: Partial<Session> = {}) =>
  ({ id, person: "minh", kind: "sop", status: "busy", name: `triage r${id}`, sop: { name: "triage", inputs: {} },
     waiting_on: [], capped: false, result: null, result_dismissed_at: null, model_note: null, opened_by: "ann",
     updated_at: T, ...over }) as Session
const q = (id: string, session: string, over: Partial<Question> = {}) =>
  ({ id, session_id: session, status: "open", source: "ask_question", addressee: "ann", ...over }) as Question

test("a thread goes by its name; an ask thread, or an SOP thread not named yet, by what it is", () => {
  expect(threadName(s("1"))).toBe("triage r1")
  expect(threadName(s("1", { name: null }))).toBe("triage")
  expect(threadName(s("1", { kind: "ask", name: null, sop: null }))).toBe("ask thread")
  expect([threadKind(s("1")), threadKind(s("2", { kind: "ask" }))]).toEqual(["SOP thread", "ask thread"])
})

test("a person's threads: the live ones, and the SOP threads whose result waits to be dismissed, in the state's order", () => {
  const sessions = [
    s("1", { status: "queued" }),
    s("2", { status: "idle" }),
    s("3", { kind: "ask", name: null, sop: null, status: "waiting", waiting_on: ["ann"] }),
    s("4", { status: "ended", result: "Opened #12." }),
    s("5", { status: "failed", result: "Failed: no model." }),
    s("6", { status: "ended", result: "Done.", result_dismissed_at: T }),
    s("7", { kind: "ask", name: null, sop: null, status: "ended" }),
    s("8", { person: "kai" }),
    s("9", { kind: "main", name: null, sop: null }),
    s("10", { kind: "side", name: null, sop: null }),
  ]
  expect(personThreads(sessions, "minh").map((x) => x.id)).toEqual(["1", "2", "3", "4", "5"])
})

test("a paused thread waits on its person with its note and no question open; a model note alone isn't a pause", () => {
  const note = "Connection 'work' can't be used now: this thread waits until it is back as it was; Stop ends it."
  const paused = s("1", { status: "waiting", waiting_on: ["ann"], model_note: note })
  expect(pausedNote(paused, [])).toBe(note)
  // Waiting on a question, its model note is why it runs on the model it does.
  expect(pausedNote(paused, [q("a", "1")])).toBeNull()
  expect(pausedNote(paused, [q("a", "1", { status: "answered" }), q("b", "2")])).toBe(note)
  expect(pausedNote({ ...paused, capped: true }, [])).toBeNull()
  expect(pausedNote({ ...paused, status: "busy" }, [])).toBeNull()
  expect(pausedNote({ ...paused, model_note: null }, [])).toBeNull()
})

test("only a live thread's people may stop it: its opener and the CEO", () => {
  expect(mayStop(s("1"), "ann", "ceo")).toBe(true)
  expect(mayStop(s("1"), "ceo", "ceo")).toBe(true)
  expect(mayStop(s("1"), "bo", "ceo")).toBe(false)
  expect(mayStop(s("1", { opened_by: null }), "ceo", "ceo")).toBe(true)
  expect(mayStop(s("1", { status: "queued" }), "ann", "ceo")).toBe(true)
  expect(mayStop(s("1", { status: "ended", result: "Done." }), "ann", "ceo")).toBe(false)
  expect(mayStop(s("1"), undefined, "ceo")).toBe(false)
  expect([isLive(s("1", { status: "waiting" })), isLive(s("1", { status: "failed" }))]).toEqual([true, false])
})

test("a thread's result is dismissed by its person or by one of the people of the chat it was started from", () => {
  const chat = s("C", { kind: "main", opened_by: "lan" })
  const from = { session_id: "C", run_id: "R0", node_id: null, trusted: false }
  const ended = s("1", { status: "ended", result: "Done.", started_from: from })
  const sessions = [chat, ended]
  expect(["ann", "lan", "ceo", "bo"].map((who) => mayDismiss(ended, who, "ceo", sessions))).toEqual([
    true,
    true,
    true,
    false,
  ])
  // Its chat not in the state: its own people alone.
  expect(["ann", "ceo", "lan"].map((who) => mayDismiss(ended, who, "ceo", [ended]))).toEqual([true, true, false])
  // Nothing to dismiss once dismissed, nor while it runs, nor for nobody.
  expect(mayDismiss({ ...ended, result_dismissed_at: T }, "ann", "ceo", sessions)).toBe(false)
  expect(mayDismiss(s("2", { result: null }), "ann", "ceo", sessions)).toBe(false)
  expect(mayDismiss(ended, undefined, "ceo", sessions)).toBe(false)
})

test("an input shows a string as it is and anything else as JSON", () => {
  expect(inputRows({ task: "Fix the build.\nThen tell me.", issue: 12, labels: ["bug"], empty: null })).toEqual([
    ["task", "Fix the build.\nThen tell me."],
    ["issue", "12"],
    ["labels", '[\n  "bug"\n]'],
    ["empty", "null"],
  ])
})

test("the newer of two copies of a session wins; either alone is itself", () => {
  const older = s("1", { status: "busy" })
  const newer = s("1", { status: "ended", updated_at: "2026-10-19T10:00:01.000Z" })
  expect(newest(older, newer)).toBe(newer)
  expect(newest(newer, older)).toBe(newer)
  expect(newest(undefined, older)).toBe(older)
  expect(newest(older, undefined)).toBe(older)
  expect(newest(undefined, undefined)).toBeUndefined()
})

test("an ended thread's last run tells how it ended; a live or failed one, or one with no run, needs none read", () => {
  expect(endedRun(s("1", { status: "ended", run_ids: ["R1", "R2"] }))).toBe("R2")
  expect(endedRun(s("2", { kind: "ask", status: "ended", run_ids: ["R3"] }))).toBe("R3")
  expect(endedRun(s("3", { status: "busy", run_ids: ["R4"] }))).toBeUndefined()
  expect(endedRun(s("4", { status: "failed", run_ids: ["R5"] }))).toBeUndefined()
  expect(endedRun(s("5", { status: "ended", run_ids: [] }))).toBeUndefined()
})
