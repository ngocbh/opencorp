import { expect, test } from "bun:test"
import type { Session } from "@opencorp/protocol"
import { threadState } from "../src/threads"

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

test("a thread is queued, running, waiting or failed by its session, and once ended done or stopped by its last run", () => {
  expect(threadState(thread({ status: "queued" }))).toBe("queued")
  for (const status of ["starting", "busy", "idle", "ending"] as const) expect(threadState(thread({ status }))).toBe("running")
  expect(threadState(thread({ status: "waiting" }))).toBe("waiting")
  expect(threadState(thread({ status: "failed", run_ids: ["R1"] }), "finished")).toBe("failed")
  const ended = thread({ status: "ended", run_ids: ["R1"] })
  expect(threadState(ended, "finished")).toBe("done")
  expect(threadState(ended, "interrupted")).toBe("stopped")
  expect(threadState(ended, "failed")).toBe("failed")
  // Its result's words never decide it: a run that succeeded with output that reads as a stop is done.
  expect(threadState({ ...ended, result: "Stopped: nothing to do." }, "finished")).toBe("done")
  // Not read yet: neither.
  expect(threadState(ended)).toBe(null)
  // It ended before a run started.
  expect(threadState(thread({ status: "ended", run_ids: [] }))).toBe("stopped")
  expect(threadState(thread({ status: "failed", run_ids: [] }))).toBe("failed")
})
