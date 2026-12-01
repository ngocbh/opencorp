// The threads a chat started, as the picker, the bar and the pane list them: which they are, how each stands, and
// what its mark and status say.
import { describe, expect, test } from "bun:test"
import type { Question, Session } from "@opencorp/protocol"
import { emptyState } from "@opencorp/client"
import {
  barThreads,
  THREAD_MARK,
  threadName,
  threadNote,
  threadsFrom,
  threadState,
  threadStatus,
} from "../../../src/routes/session/threads"

const AT = "2026-12-01T10:00:00.000Z"
let n = 0
const id = () => `01JB000000000000000000${String(++n).padStart(4, "0")}`

function session(fields: Partial<Session>): Session {
  return {
    id: id(),
    person: "minh",
    harness: "yian",
    office: "laptop",
    cwd: "/tmp/proj",
    repo_commit: "a".repeat(40),
    status: "busy",
    kind: "sop",
    created_at: AT,
    updated_at: AT,
    ...fields,
  }
}

const CHAT = "01JB0000000000000000CHAT00"
const from = (sid: string) => ({ session_id: sid, run_id: "R1", node_id: null, trusted: true })

describe("threads", () => {
  test("a chat's threads are the SOP threads started from it and the ask threads answering its questions, oldest first", () => {
    const state = emptyState()
    const later = session({ name: "review r2", started_from: from(CHAT), created_at: "2026-12-01T11:00:00.000Z" })
    const first = session({ name: "review r1", started_from: from(CHAT) })
    const elsewhere = session({ name: "review r3", started_from: from("01JB00000000000000000THER0") })
    const home = session({ name: "review r4" })
    const ask = session({ kind: "ask", person: "kai", question_id: "Q1", created_at: "2026-12-01T10:30:00.000Z" })
    const otherAsk = session({ kind: "ask", person: "kai", question_id: "Q2" })
    const chat = session({ id: CHAT, kind: "main" })
    state.sessions = [later, first, elsewhere, home, ask, otherAsk, chat]
    state.questions = {
      Q1: { id: "Q1", session_id: CHAT } as Question,
      Q2: { id: "Q2", session_id: "01JB00000000000000000THER0" } as Question,
    }
    expect(threadsFrom(state, CHAT).map((s) => s.id)).toEqual([first.id, ask.id, later.id])
  })

  test("the bar keeps a finished SOP thread until its result is dismissed, and an ask thread only while it runs", () => {
    const state = emptyState()
    const done = session({ status: "ended", result: "Done.", started_from: from(CHAT) })
    const dismissed = session({ status: "ended", result: "Done.", result_dismissed_at: AT, started_from: from(CHAT) })
    const failed = session({ status: "failed", result: "Failed: it broke.", started_from: from(CHAT) })
    const asking = session({ kind: "ask", question_id: "Q1" })
    const answered = session({ kind: "ask", question_id: "Q2", status: "ended" })
    state.sessions = [done, dismissed, failed, asking, answered]
    state.questions = {
      Q1: { id: "Q1", session_id: CHAT } as Question,
      Q2: { id: "Q2", session_id: CHAT } as Question,
    }
    expect(barThreads(state, CHAT).map((s) => s.id)).toEqual([done.id, failed.id, asking.id])
  })

  test("a thread is queued, running, waiting, failed, or once its run's end is read done or stopped", () => {
    expect(threadState(session({ status: "queued" }))).toBe("queued")
    for (const status of ["starting", "busy", "idle", "ending"] as const)
      expect(threadState(session({ status }))).toBe("running")
    expect(threadState(session({ status: "waiting" }))).toBe("waiting")
    expect(threadState(session({ status: "failed", run_ids: ["R1"] }))).toBe("failed")
    const ended = session({ status: "ended", run_ids: ["R1"] })
    expect(threadState(ended, "finished")).toBe("done")
    expect(threadState(ended, "interrupted")).toBe("stopped")
    expect(threadState(ended, "failed")).toBe("failed")
    // Not read yet: neither.
    expect(threadState(ended)).toBe(null)
    // Stopped before its run started.
    expect(threadState(session({ status: "ended", run_ids: [] }))).toBe("stopped")
  })

  test("each state has its mark", () => {
    expect(THREAD_MARK).toEqual({ queued: "○", running: "●", waiting: "?", done: "✓", failed: "✗", stopped: "■" })
  })

  test("a waiting thread says whom it waits on, you first by name; a paused one's note is its model note", () => {
    const people = [{ handle: "minh" }, { handle: "ngocbh" }, { handle: "kai" }]
    const waiting = session({ status: "waiting", waiting_on: ["ngocbh"] })
    expect(threadStatus(waiting, "ngocbh", null)).toBe("waiting on you")
    expect(threadStatus(session({ status: "waiting", waiting_on: ["kai", "ngocbh"] }), "ngocbh", null)).toBe(
      "waiting on @kai, you",
    )
    expect(threadStatus(session({ status: "waiting", waiting_on: [] }), "ngocbh", null)).toBe("waiting")
    expect(threadStatus(session({ status: "queued" }), "ngocbh", null)).toBe("queued")
    expect(threadStatus(session({ status: "ended", run_ids: ["R1"] }), "ngocbh", "interrupted")).toBe("stopped")
    expect(threadStatus(session({ status: "ended", run_ids: ["R1"] }), "ngocbh", undefined)).toBe("ended")
    const paused = session({ status: "waiting", waiting_on: ["ngocbh"], model_note: "Connection 'office' changed." })
    expect(threadNote(paused)).toBe("Connection 'office' changed.")
    expect(threadNote(session({ status: "busy", model_note: "Not on gpt-5." }))).toBe(null)
    expect(threadName(session({ name: "review r1" }), people)).toBe("review r1")
    expect(threadName(session({ kind: "ask", person: "kai" }), people)).toBe("ask @kai")
  })
})
