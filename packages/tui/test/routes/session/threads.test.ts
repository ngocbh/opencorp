// The threads a chat started, as the picker, the bar and the pane list them: which they are, how each stands, and
// what its mark and status say.
import { describe, expect, test } from "bun:test"
import type { Question, Session } from "@opencorp/protocol"
import { emptyState, formValue } from "@opencorp/client"
import {
  barThreads,
  inboxForm,
  THREAD_MARK,
  pauseNote,
  pickerThreads,
  threadName,
  threadsFrom,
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

  test("the picker lists the chat's threads and every SOP and ask thread of its employee, oldest first", () => {
    const state = emptyState()
    const chat = session({ id: CHAT, kind: "main" })
    const own = session({ name: "own r1", started_from: from(CHAT) })
    const nested = session({ name: "nested r2", started_from: from(own.id), created_at: "2026-12-01T09:00:00.000Z" })
    const theirs = session({ kind: "ask", person: "minh", question_id: "Q9" })
    const kai = session({ kind: "ask", person: "kai", question_id: "Q1", created_at: "2026-12-01T11:00:00.000Z" })
    const other = session({ person: "kai", name: "kai r1" })
    state.sessions = [chat, own, nested, theirs, kai, other]
    state.questions = { Q1: { id: "Q1", session_id: CHAT } as Question }
    expect(pickerThreads(state, CHAT).map((s) => s.id)).toEqual([nested.id, own.id, theirs.id, kai.id])
    expect(barThreads(state, CHAT).map((s) => s.id)).toEqual([own.id, kai.id])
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

  test("each state has its mark", () => {
    expect(THREAD_MARK).toEqual({ queued: "○", running: "●", waiting: "?", ended: "·", done: "✓", failed: "✗", stopped: "■" })
  })

  test("a paused thread's note shows while it waits with no open question; a thread's name is its own, or whom it asks", () => {
    const people = [{ handle: "minh" }, { handle: "ngocbh" }, { handle: "kai" }]
    const state = emptyState()
    const paused = session({ status: "waiting", waiting_on: ["ngocbh"], model_note: "Connection 'office' changed." })
    expect(pauseNote(state, paused)).toBe("Connection 'office' changed.")
    state.questions = { Q1: { id: "Q1", session_id: paused.id, status: "open", created_at: AT } as Question }
    expect(pauseNote(state, paused)).toBe(null)
    expect(threadName(session({ name: "review r1" }), people)).toBe("review r1")
    expect(threadName(session({ kind: "ask", person: "kai" }), people)).toBe("ask @kai")
  })
})

describe("a typed inbox's form", () => {
  test("a record takes a field per property and sends the record", () => {
    const items = {
      $defs: { level: { enum: ["low", "high"], type: "string" } },
      properties: { approve: { title: "Approve", type: "boolean" }, level: { $ref: "#/$defs/level" } },
      required: ["approve"],
      type: "object",
    }
    const form = inboxForm("decision", items)
    expect(form.fields.map((f) => [f.name, f.label, f.kind, f.required])).toEqual([
      ["approve", "Approve", "boolean", true],
      ["level", "level", "choice", false],
    ])
    const { value } = formValue(form.fields, { approve: "true", level: "high" })
    expect(form.toValue(value)).toEqual({ approve: true, level: "high" })
  })

  test("any other value takes one field, labelled by its title or the inbox's name, and sends what it holds", () => {
    const form = inboxForm("budget", { minimum: 1, type: "integer" })
    const fields = form.fields.map((f) => [f.name, f.label, f.kind, f.required])
    expect(fields).toEqual([["budget", "budget", "integer", true]])
    const { value, errors } = formValue(form.fields, { budget: "5" })
    expect(errors).toEqual({})
    expect(form.toValue(value)).toBe(5)
    const list = inboxForm("tags", { $defs: {}, items: { type: "string" }, title: "Tags", type: "array" })
    expect(list.fields.map((f) => [f.label, f.kind, f.hint])).toEqual([["Tags", "json", '["…"]']])
    expect(list.toValue(formValue(list.fields, { tags: '["a"]' }).value)).toEqual(["a"])
  })
})
