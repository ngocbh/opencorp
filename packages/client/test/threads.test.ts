import { expect, test } from "bun:test"
import type { Session } from "@opencorp/protocol"
import { isThread, threadLabel, threadNote, threadState } from "../src/threads"

const thread = (over: Partial<Session> = {}): Session => ({
  id: "01JB0000000000000000000001",
  person: "minh",
  harness: "yian",
  office: "laptop",
  cwd: "/tmp/proj",
  repo_commit: "c",
  status: "busy",
  kind: "sop",
  created_at: "t0",
  updated_at: "t1",
  ...over,
})

test("a live thread is queued, running or waiting by its session, whatever its run says", () => {
  expect(threadState(thread({ status: "queued" }))).toBe("queued")
  for (const status of ["starting", "busy", "idle", "ending"] as const) {
    expect(threadState(thread({ status }))).toBe("running")
    expect(threadState(thread({ status, run_ids: ["R1"] }), "finished")).toBe("running")
  }
  expect(threadState(thread({ status: "waiting" }))).toBe("waiting")
  expect(threadState(thread({ status: "waiting", run_ids: ["R1"] }), "waiting")).toBe("waiting")
})

test("how an ended thread ended is its last run's: finished is done, failed failed, interrupted stopped", () => {
  const ended = thread({ status: "ended", run_ids: ["R1"] })
  expect(threadState(ended, "finished")).toBe("done")
  expect(threadState(ended, "interrupted")).toBe("stopped")
  expect(threadState(ended, "failed")).toBe("failed")
  expect(threadState(thread({ status: "interrupted", run_ids: ["R1"] }), "interrupted")).toBe("stopped")
  // Its result's words never decide it: a run that succeeded with output that reads as a stop is done.
  const worded: Session = { ...ended, result: "Stopped: nothing to do." }
  expect(threadState(worded, "finished")).toBe("done")
  // An ask thread keeps no result: its run alone tells.
  expect(threadState(thread({ kind: "ask", status: "ended", run_ids: ["R1"] }), "interrupted")).toBe("stopped")
  // Its run's end not read yet, or not final.
  expect(threadState(ended)).toBe("ended")
  expect(threadState(ended, "running")).toBe("ended")
})

test("a thread that ended with no run was stopped, and a failed one failed whatever its run says", () => {
  expect(threadState(thread({ status: "ended", run_ids: [] }))).toBe("stopped")
  expect(threadState(thread({ status: "failed", run_ids: [] }))).toBe("failed")
  expect(threadState(thread({ status: "failed", run_ids: ["R1"] }), "finished")).toBe("failed")
  expect(threadState(thread({ status: "failed", run_ids: ["R1"] }), "interrupted")).toBe("failed")
})

test("only SOP and ask sessions are threads", () => {
  expect(["main", "side", "profile_manager", "instrument", "sop", "ask"].filter((kind) => isThread({ kind } as Session)))
    .toEqual(["sop", "ask"])
})

test("a thread's label names whom it waits on, the viewer as you, after the cost cap when it holds it", () => {
  expect(threadLabel(thread({ status: "queued" }), "ngocbh")).toBe("queued")
  expect(threadLabel(thread({ status: "waiting", waiting_on: ["ngocbh"] }), "ngocbh")).toBe("waiting on you")
  expect(threadLabel(thread({ status: "waiting", waiting_on: ["kai", "ngocbh"] }), "ngocbh")).toBe("waiting on @kai, you")
  expect(threadLabel(thread({ status: "waiting", waiting_on: ["kai"] }))).toBe("waiting on @kai")
  expect(threadLabel(thread({ status: "waiting", waiting_on: ["kai"], capped: true }), "ngocbh")).toBe(
    "cost cap reached, waiting on @kai",
  )
  expect(threadLabel(thread({ status: "waiting", waiting_on: ["ngocbh"], capped: true }), "ngocbh")).toBe(
    "cost cap reached, waiting on you",
  )
  expect(threadLabel(thread({ status: "waiting" }))).toBe("waiting")
  const ended = thread({ status: "ended", run_ids: ["R1"] })
  expect(threadLabel(ended, "ngocbh", "interrupted")).toBe("stopped")
  expect(threadLabel(ended, "ngocbh")).toBe("ended")
})

test("a thread's model note is its pause only while it waits with no open question and under its cap", () => {
  const note = "Connection 'office' changed since this thread's run started."
  const paused = thread({ status: "waiting", waiting_on: ["ngocbh"], model_note: note })
  expect(threadNote(paused, false)).toBe(note)
  // A start's note about its model, while the thread waits on its question.
  expect(threadNote({ ...paused, model_note: "Not on gpt-5: it isn't offered." }, true)).toBe(null)
  expect(threadNote({ ...paused, capped: true }, false)).toBe(null)
  expect(threadNote(thread({ model_note: note }), false)).toBe(null)
  expect(threadNote(thread({ status: "waiting" }), false)).toBe(null)
})
