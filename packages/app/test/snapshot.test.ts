import { expect, test } from "bun:test"
import { emptyState } from "@opencorp/client"
import { ACTIVE, hqSnapshot, THREADS_KEPT } from "../src/data/snapshot"

const T = "2026-10-19T10:00:00.000Z"

test("HQ's snapshot reads the company, active sessions, open questions and costs, and replaces them", async () => {
  const asked: unknown[] = []
  const client: any = {
    company: { get: async () => ({ sha: "s1", company: { name: "Acme", ceo: "ngocbh" }, people: [], groups: [], issues: [] }) },
    sessions: {
      list: async (o: { kind?: string }) => (asked.push(o), o.kind ? [] : [{ id: "S1", status: "busy", updated_at: T }]),
    },
    questions: { list: async (o: unknown) => (asked.push(o), []) },
    costs: { since: async (s: string) => ({ since: s, people: {} }) },
  }
  const s = emptyState()
  s.questions.old = { id: "old", status: "open" } as any
  s.sessions = [{ id: "gone", status: "idle", updated_at: "2026-10-19T09:00:00.000Z" } as any]
  ;(await hqSnapshot(() => "2026-10-19T00:00:00.000Z")(client))(s)
  expect([s.company?.name, s.sessions.map((x) => x.id), Object.keys(s.questions), s.costs?.since]).toEqual([
    "Acme", ["S1"], [], "2026-10-19T00:00:00.000Z"])
  expect(asked).toEqual([
    { status: ACTIVE, limit: 500 },
    { kind: "sop", status: THREADS_KEPT, limit: 500 },
    { status: "open" },
  ])
})

test("HQ's snapshot keeps the SOP threads that rest until a message, and those whose result nobody dismissed", async () => {
  const thread = (id: string, status: string, over = {}) =>
    ({ id, kind: "sop", status, result: null, result_dismissed_at: null, updated_at: T, ...over })
  const client: any = {
    company: { get: async () => ({ sha: "s1", company: null, people: [], groups: [], issues: [] }) },
    sessions: {
      list: async (o: { kind?: string }) =>
        o.kind
          ? [
              thread("rests", "idle"),
              thread("done", "ended", { result: "Opened #12." }),
              thread("failed", "failed", { result: "Failed: no model." }),
              thread("dismissed", "ended", { result: "Done.", result_dismissed_at: T }),
            ]
          : [thread("runs", "busy")],
    },
    questions: { list: async () => [] },
    costs: { since: async (s: string) => ({ since: s, people: {} }) },
  }
  const s = emptyState()
  ;(await hqSnapshot(() => T)(client))(s)
  expect(s.sessions.map((x) => x.id).sort()).toEqual(["done", "failed", "rests", "runs"])
})
