/** The cycle guard: a thread never starts an SOP that runs up the chain it was started from. */
import { expect, test } from "bun:test"
import { now } from "@opencorp/protocol"
import { checkSopCycle } from "../../../src/features/chat/sop_cycle.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { newId, type SessionRecord, type Store } from "../../../src/runtime/store/store.ts"
import { openStore, session } from "../../runtime/store/helpers.ts"

/** A session of SOP `sop` (a chat when null) with one run, started from run `from` when given, as its run's link of
 *  kind sop says. */
function thread(store: Store, sop: string | null, from: string | null = null): { session: SessionRecord; runId: string } {
  const stored = store.createSession(session(sop === null ? {} : { kind: "sop", sop: { name: sop, inputs: {} } }))
  const runId = newId()
  store.addRun({
    runId,
    sessionId: stored.id,
    driver: "minh",
    flow: sop ?? "chat",
    flowPath: `${sop ?? "chat"}.yaml`,
    connection: null,
    model: null,
    configSha256: null,
    replacesRunId: null,
    createdAt: now(),
  })
  store.addSessionRun(stored.id, runId)
  if (from !== null) store.addRunLink({ childRunId: runId, parentRunId: from, parentNodeId: "work", kind: "sop" })
  return { session: store.getSession(stored.id)!, runId }
}

/** The status and code `call` throws with, or null when it passes. */
function refusal(call: () => void): [number, string] | null {
  try {
    call()
  } catch (error) {
    if (error instanceof HarnessError) return [error.status, error.code]
    throw error
  }
  return null
}

/** A chat that started issue-to-pr, which started triage, which started review. */
function chain(store: Store) {
  const chat = thread(store, null)
  const issue = thread(store, "issue-to-pr", chat.runId)
  const triage = thread(store, "triage", issue.runId)
  const review = thread(store, "review", triage.runId)
  return { chat, issue, triage, review }
}

test("a thread can't start its own SOP", () => {
  const store = openStore()
  const { review } = chain(store)
  expect(refusal(() => checkSopCycle(store, "review", review.session, review.runId))).toEqual([422, "sop_cycle"])
})

test("a thread can't start an SOP that runs up its chain, one link up or two", () => {
  const store = openStore()
  const { review } = chain(store)
  for (const sop of ["triage", "issue-to-pr"]) {
    expect(refusal(() => checkSopCycle(store, sop, review.session, review.runId))).toEqual([422, "sop_cycle"])
  }
})

test("an SOP that runs nowhere up the chain starts, and so does any from a chat, which has no SOP", () => {
  const store = openStore()
  const { chat, triage, review } = chain(store)
  expect(refusal(() => checkSopCycle(store, "deploy", review.session, review.runId))).toBeNull()
  // Below the start, not above it: review runs under triage, so triage may start another review.
  expect(refusal(() => checkSopCycle(store, "review", triage.session, triage.runId))).toBeNull()
  for (const sop of ["issue-to-pr", "triage", "review"]) {
    expect(refusal(() => checkSopCycle(store, sop, chat.session, chat.runId))).toBeNull()
  }
})

test("the starter's newest run is the one checked when none is named, and a starter with no run checks only itself", () => {
  const store = openStore()
  const { review } = chain(store)
  expect(refusal(() => checkSopCycle(store, "issue-to-pr", review.session))).toEqual([422, "sop_cycle"])
  const fresh = store.createSession(session({ kind: "sop", sop: { name: "review", inputs: {} } }))
  expect(refusal(() => checkSopCycle(store, "review", fresh))).toEqual([422, "sop_cycle"])
  expect(refusal(() => checkSopCycle(store, "triage", fresh))).toBeNull()
})

test("links that loop end the walk rather than running it forever", () => {
  const store = openStore()
  const a = thread(store, "a")
  const b = thread(store, "b", a.runId)
  // Never written by the office: a run is linked once, to the run that started it.
  store.addRunLink({ childRunId: a.runId, parentRunId: b.runId, parentNodeId: null, kind: "sop" })
  expect(refusal(() => checkSopCycle(store, "c", b.session, b.runId))).toBeNull()
  expect(refusal(() => checkSopCycle(store, "a", b.session, b.runId))).toEqual([422, "sop_cycle"])
})
