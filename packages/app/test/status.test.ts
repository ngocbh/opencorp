import { expect, test } from "bun:test"
import type { Question, Session } from "@opencorp/protocol"
import { buildTree } from "../src/company/tree"
import { branchStatus, inOffice, needsYou, recipient, statusByPerson, totals } from "../src/company/status"
import { person } from "./people"

const s = (id: string, who: string, status: Session["status"], kind: Session["kind"] = "main") =>
  ({ id, person: who, status, kind, updated_at: "2026-10-19T10:00:00.000Z" }) as Session
const q = (id: string, session: string, over: Partial<Question> = {}) =>
  ({ id, session_id: session, status: "open", source: "ask_question", node_id: null, asker: "x", addressee: "ceo",
     addressee_session: null, ...over }) as Question

test("first match wins: waiting, busy, away; only active main and side sessions and threads count", () => {
  const m = statusByPerson(
    [s("1", "ann", "idle"), s("2", "ann", "busy"), s("3", "bo", "idle"), s("4", "cy", "busy", "profile_manager"),
     s("5", "dee", "idle"), s("6", "eve", "debriefing", "side"), s("7", "fay", "ended"), s("8", "fay", "failed"),
     s("9", "gus", "waiting")],
    [q("q1", "5")],
  )
  expect(Object.fromEntries(m)).toEqual({ ann: "busy", dee: "waiting", eve: "busy", gus: "waiting" })
})

test("an employee's SOP and ask threads count as their work: running is busy, and a card or a wait on them is waiting", () => {
  const m = statusByPerson(
    [s("1", "ann", "busy", "sop"), s("2", "bo", "queued", "sop"), s("3", "cy", "idle", "sop"), s("4", "dee", "ended", "sop"),
     s("5", "eve", "starting", "ask"), s("6", "fay", "waiting", "sop"), s("7", "gus", "idle", "sop")],
    [q("q1", "7")],
  )
  expect(Object.fromEntries(m)).toEqual({ ann: "busy", eve: "busy", fay: "waiting", gus: "waiting" })
})

test("only open questions count, and not on the office's own sessions", () => {
  const m = statusByPerson(
    [s("1", "ann", "idle"), s("2", "bo", "idle", "profile_manager")],
    [q("a", "1", { status: "answered" }), q("b", "1", { status: "stale" }), q("c", "2"), q("d", "missing")],
  )
  expect(Object.fromEntries(m)).toEqual({})
})

test("a branch takes its most urgent member's status", () => {
  const tree = buildTree([person("ceo", null), person("al", "ceo"), person("bo", "al")], { name: "A", ceo: "ceo" })
  const m = new Map([["bo", "waiting" as const], ["al", "idle" as const]])
  expect(branchStatus(tree.roots[0], m)).toBe("waiting")
  expect(branchStatus(tree.roots[0], new Map([["al", "idle" as const]]))).toBe("idle")
  expect(branchStatus(tree.roots[0], new Map())).toBe("away")
})

test("a card's recipient is its addressee, as the office named it; a session answers none for a person", () => {
  expect(recipient(q("a", "1", { addressee: "lead", work_item_id: "W1" }))).toBe("lead")
  expect(recipient(q("b", "1", { addressee: "ann" }))).toBe("ann")
  expect(recipient(q("c", "1", { addressee: "ann", addressee_session: "S2" }))).toBeNull()
})

test("needs you counts, per asking person, the open cards whose recipient is the viewer", () => {
  const sessions = [{ ...s("1", "minh", "idle"), opened_by: "ceo" } as Session, { ...s("2", "kai", "idle"), opened_by: "ann" } as Session]
  const questions = [q("a", "1"), q("b", "1"), q("c", "2", { addressee: "ann" }), q("d", "1", { addressee: "lead" })]
  expect(Object.fromEntries(needsYou("ceo", sessions, questions))).toEqual({ minh: 2 })
  expect(Object.fromEntries(needsYou("ann", sessions, questions))).toEqual({ kai: 1 })
  expect(Object.fromEntries(needsYou("lead", sessions, questions))).toEqual({ minh: 1 })
})

test("a card counts only when its session is in the list, as for status", () => {
  expect(Object.fromEntries(needsYou("ceo", [], [q("a", "gone", { asker: "zoe" })]))).toEqual({})
  const mac = { ...s("1", "ann", "idle"), office: "mac" } as Session
  const box = { ...s("2", "bo", "idle"), office: "box" } as Session
  const questions = [q("a", "1"), q("b", "2")]
  expect(Object.fromEntries(needsYou("ceo", inOffice([mac, box], "mac"), questions))).toEqual({ ann: 1 })
  expect(Object.fromEntries(needsYou("ceo", inOffice([mac, box], null), questions))).toEqual({ ann: 1, bo: 1 })
})

test("a collapsed branch totals people, busy, waiting, needs you and cost", () => {
  const tree = buildTree([person("ceo", null), person("al", "ceo"), person("bo", "al")], { name: "A", ceo: "ceo" })
  const status = new Map([["al", "busy" as const], ["bo", "waiting" as const]])
  const needs = new Map([["bo", 2]])
  const costs = { since: "x", people: { al: { usd: 1.5, unpriced_sessions: 0 }, bo: { usd: 0.25, unpriced_sessions: 3 } } }
  expect(totals(tree.roots[0], status, needs, costs)).toEqual({ people: 3, busy: 1, waiting: 1, needsYou: 2, usd: 1.75, unpriced: 3 })
  expect(totals(tree.roots[0].children[0].children[0], status, needs, null)).toEqual(
    { people: 1, busy: 0, waiting: 1, needsYou: 2, usd: 0, unpriced: 0 },
  )
})

test("the office filter keeps one office's sessions, or every office's with null", () => {
  const mac = { ...s("1", "ann", "busy"), office: "mac" } as Session
  const box = { ...s("2", "ann", "waiting"), office: "box" } as Session
  expect(inOffice([mac, box], null)).toEqual([mac, box])
  expect(statusByPerson(inOffice([mac, box], "box"), []).get("ann")).toBe("waiting")
})
