/** Sessions, their runs, recent sessions, and worked folders. */
import { expect, test } from "bun:test"
import { now } from "@opencorp/protocol"
import {
  DuplicateKey,
  InvalidTransition,
  NotFound,
  NotItsPerson,
  StoreError,
  newId,
  type SessionRecord,
  type Store,
} from "../../../src/runtime/store/store.ts"
import { openStore, proposal, recordEvents, session, thrown } from "./helpers.ts"

const NO_SESSION = "01K6A0000000000000000000ZZ"

/** How many sessions the store holds. */
function sessionCount(store: Store): unknown {
  return store.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()!.n
}

test("session round trips with runs", () => {
  const store = openStore()
  const events = recordEvents(store)
  const s = session({ run_ids: ["run-1", "run-2"], seed: "ctx", cost_cap_usd: 2.5, kind: "side", question_id: null })
  const got = store.createSession(s)
  expect(got).toEqual(s)
  expect(store.getSession(s.id)).toEqual(s)
  expect(events.at(-1)!.type).toBe("session.created")
})

test("add session run appends and emits", () => {
  const store = openStore()
  const events = recordEvents(store)
  const s = store.createSession(session())
  store.addSessionRun(s.id, "run-1")
  const got = store.addSessionRun(s.id, "run-2")
  expect(got.run_ids).toEqual(["run-1", "run-2"])
  expect(store.sessionForRun("run-2")!.id).toBe(s.id)
  expect(store.sessionForRun("nope")).toBeUndefined()
  const event = events.at(-1)!
  expect([event.type, event.data.run_ids]).toEqual(["session.updated", ["run-1", "run-2"]])
  // The event a listener keeps shares nothing with the record the caller got.
  got.run_ids.push("run-3")
  expect(event.data.run_ids).toEqual(["run-1", "run-2"])
})

test("a run belongs to one session", () => {
  const store = openStore()
  const a = store.createSession(session())
  const b = store.createSession(session())
  expect(thrown(() => store.createSession(b))).toBeInstanceOf(DuplicateKey)
  store.addSessionRun(a.id, "run-1")
  expect(thrown(() => store.addSessionRun(b.id, "run-1"))).toBeInstanceOf(DuplicateKey)
  expect(thrown(() => store.addSessionRun(NO_SESSION, "run-9"))).toBeInstanceOf(NotFound)
  // A clash on a later run id undoes the whole create, the session row and its earlier runs too.
  const c = session({ run_ids: ["run-new", "run-1"] })
  expect(thrown(() => store.createSession(c))).toBeInstanceOf(DuplicateKey)
  expect(store.getSession(c.id)).toBeUndefined()
  expect(store.sessionForRun("run-new")).toBeUndefined()
})

test("sessions filter by folder and kind", () => {
  const store = openStore()
  const here = store.createSession(session({ cwd: "/w/app" }))
  store.createSession(session({ cwd: "/w/app", kind: "side" }))
  store.createSession(session({ cwd: "/w/other" }))
  expect(store.listSessions({ kind: "main", cwd: "/w/app" }).map((s) => s.id)).toEqual([here.id])
})

test("update session", () => {
  const store = openStore()
  const events = recordEvents(store)
  const s = store.createSession(session())
  const got = store.updateSession(s.id, { status: "busy", cost: 0.25, model: "gpt-4o-mini" })
  expect([got.status, got.cost]).toEqual(["busy", 0.25])
  expect(got.updated_at >= s.updated_at).toBe(true)
  // An explicit undefined changes nothing; it never resets a field to its default.
  const kept = store.updateSession(s.id, {
    cost: undefined,
    model: undefined,
    updated_at: undefined,
  } as Partial<SessionRecord>)
  expect([kept.cost, kept.model]).toEqual([0.25, "gpt-4o-mini"])
  expect(kept.updated_at >= got.updated_at).toBe(true)
  expect(thrown(() => store.updateSession(s.id, { run_ids: ["x"] }))).toBeInstanceOf(StoreError)
  expect(events.at(-1)!.data.status).toBe("busy")
})

test("recent sessions per person", () => {
  const store = openStore()
  const old = store.createSession(session({ updated_at: "2026-09-29T10:00:00.000Z" }))
  const fresh = store.createSession(session({ updated_at: "2026-09-29T11:00:00.000Z" }))
  store.createSession(session({ person: "lan" }))
  const ids = (sessions: SessionRecord[]) => sessions.map((s) => s.id)
  expect(ids(store.listSessions({ person: "minh" }))).toEqual([fresh.id, old.id])
  store.updateSession(old.id, { status: "busy" })
  expect(ids(store.listSessions({ person: "minh" }))).toEqual([old.id, fresh.id])
  expect(ids(store.listSessions({ person: "minh", limit: 1 }))).toEqual([old.id])
  expect(ids(store.listSessions({ status: ["busy"] }))).toEqual([old.id])
})

test("a status list of any length compiles one statement", () => {
  const store = openStore()
  const busy = store.createSession(session({ status: "busy" }))
  store.createSession(session())
  const db = store.db
  const prepare = db.prepare.bind(db)
  const texts = new Set<string>()
  db.prepare = (sql: string) => {
    if (sql.startsWith("SELECT * FROM sessions")) texts.add(sql)
    return prepare(sql)
  }
  for (const status of [["busy"], ["busy", "busy"], ["closed", "busy", "busy"]]) {
    expect(store.listSessions({ status }).map((s) => s.id)).toEqual([busy.id])
  }
  // The statement cache never evicts, so a SQL text per list length would grow it without bound.
  expect(texts.size).toBe(1)
})

test("worked folders order for the picker", () => {
  const store = openStore()
  const events = recordEvents(store)
  store.touchWorkedFolder("minh", "/a", "2026-09-29T10:00:00.000Z")
  store.touchWorkedFolder("minh", "/b", "2026-09-29T11:00:00.000Z")
  store.touchWorkedFolder("minh", "/c", "2026-09-29T09:00:00.000Z")
  store.touchWorkedFolder("lan", "/z")
  expect(store.workedFolders("minh").map((f) => f.cwd)).toEqual(["/b", "/a", "/c"])
  store.touchWorkedFolder("minh", "/c", "2026-09-29T12:00:00.000Z")
  expect(store.workedFolders("minh", 2).map((f) => f.cwd)).toEqual(["/c", "/b"])
  expect(events).toEqual([])
})

const OWNED_WRITES: Record<string, (store: Store) => unknown> = {
  // Stands in for add_question until the store has questions.
  question: (store) => {
    const t = now()
    store.transaction((tx) =>
      tx.insert("questions", {
        id: newId(),
        session_id: NO_SESSION,
        run_id: "run-1",
        source: "ask_question",
        asker: "minh",
        addressee: "ngoc",
        question: "Which db?",
        status: "open",
        created_at: t,
        updated_at: t,
      }),
    )
  },
  proposal: (store) => store.addProfileProposal(proposal(NO_SESSION)),
  run: (store) => store.addSessionRun(NO_SESSION, "run-9"),
}

test.each(["question", "proposal", "run"])("session owned rows need their session [%s]", (write) => {
  const store = openStore()
  const events = recordEvents(store)
  expect(thrown(() => OWNED_WRITES[write]!(store))).toBeInstanceOf(NotFound)
  expect(events).toEqual([])
})

test("opened by round trips", () => {
  const store = openStore()
  const s = store.createSession(session({ opened_by: "ngocbh" }))
  expect(store.getSession(s.id)).toEqual(s)
  expect(s.opened_by).toBe("ngocbh")
})

test("a session keeps its connection model and note", () => {
  const store = openStore()
  const s = store.createSession(session({ connection: "azure-2", model: "gpt-4o-mini", model_note: "n" }))
  const got = store.getSession(s.id)!
  expect(got).toEqual(s)
  expect([got.connection, got.model, got.model_note]).toEqual(["azure-2", "gpt-4o-mini", "n"])
})

test("a codex session keeps its model usage and parent", () => {
  const store = openStore()
  const first = store.createSession(session({ harness: "codex", harness_session_id: "thr_1" }))
  const usage = { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 }
  const s = store.createSession(
    session({
      harness: "codex",
      harness_session_id: "thr_1",
      harness_model: "gpt-5.5-codex",
      harness_usage: usage,
      parent_session_id: first.id,
    }),
  )
  const got = store.getSession(s.id)!
  expect(got).toEqual(s)
  expect([got.harness_usage!.output_tokens, got.parent_session_id]).toEqual([2, first.id])
  const more = { input_tokens: 11, cached_input_tokens: 4, output_tokens: 3 }
  expect(store.updateSession(s.id, { harness_usage: more }).harness_usage!.input_tokens).toBe(11)
  expect(store.updateSession(s.id, { harness_usage: null }).harness_usage).toBeNull()
  expect(store.getSession(s.id)!.harness_usage).toBeNull()
})

test("a codex session keeps its open turn", () => {
  const store = openStore()
  const s = store.createSession(session({ harness: "codex", harness_session_id: "thr_1" }))
  expect(s.harness_turn_id).toBeNull()
  expect(store.updateSession(s.id, { harness_turn_id: "turn_1" }).harness_turn_id).toBe("turn_1")
  expect(store.getSession(s.id)!.harness_turn_id).toBe("turn_1")
  expect(store.updateSession(s.id, { harness_turn_id: null }).harness_turn_id).toBeNull()
  expect(store.getSession(s.id)!.harness_turn_id).toBeNull()
})

test("a session keeps who it waits on and whether its cap holds it", () => {
  const store = openStore()
  const s = store.createSession(session({ status: "waiting", waiting_on: ["ngocbh", "lan"], capped: true }))
  const got = store.getSession(s.id)!
  expect(got).toEqual(s)
  expect([got.waiting_on, got.capped]).toEqual([["ngocbh", "lan"], true])
  const changed = store.updateSession(s.id, { status: "idle", waiting_on: [], capped: false })
  expect([changed.waiting_on, changed.capped]).toEqual([[], false])
  // A corrupt JSON column is refused without quoting its text.
  store.db.prepare("UPDATE sessions SET waiting_on = 'sk-not-json' WHERE id = ?").run(s.id)
  const error = thrown(() => store.getSession(s.id))
  expect(error).toBeInstanceOf(StoreError)
  expect((error as Error).message).not.toContain("sk")
})

test("a session is priced until it is marked unpriced in some or all of its calls, which round trips", () => {
  const store = openStore()
  const s = store.createSession(session())
  expect(store.getSession(s.id)!.unpriced).toBe("none")
  expect(store.updateSession(s.id, { unpriced: "some" }).unpriced).toBe("some")
  expect(store.getSession(s.id)!.unpriced).toBe("some")
  expect(store.updateSession(s.id, { unpriced: "all" }).unpriced).toBe("all")
})

test("a field with no column needs a store migration", () => {
  const store = openStore()
  const error = thrown(() => store.createSession({ ...session(), extra: 1 } as SessionRecord))
  expect(error).toBeInstanceOf(StoreError)
  expect((error as Error).message).toMatch(/needs a store migration/)
  expect(sessionCount(store)).toBe(0)
  expect(thrown(() => store.createSession({ ...session(), cost: -1 }))).toBeInstanceOf(StoreError)
  expect(sessionCount(store)).toBe(0)
})

test("a session counts its turns from zero", () => {
  const store = openStore()
  const s = store.createSession(session())
  expect(store.getSession(s.id)!.turns).toBe(0)
  store.updateSession(s.id, { turns: 3 })
  expect(store.getSession(s.id)!.turns).toBe(3)
})

test("a new session is in auto mode, and a mode change is stored and emitted", () => {
  const store = openStore()
  const events = recordEvents(store)
  const s = store.createSession(session())
  expect(s.mode).toBe("auto")
  const got = store.updateSession(s.id, { mode: "ask" })
  expect(got.mode).toBe("ask")
  expect(store.getSession(s.id)!.mode).toBe("ask")
  const event = events.at(-1)!
  expect([event.type, event.data.mode]).toEqual(["session.updated", "ask"])
})

test("an SOP thread is named for its SOP, numbered per person and SOP as it is stored, and keeps its inputs", () => {
  const store = openStore()
  const events = recordEvents(store)
  const thread = (person: string, name: string, inputs: Record<string, unknown> = {}) =>
    store.createSopThread(session({ person, kind: "sop", sop: { name, inputs } }))
  const first = thread("minh", "issue-to-pr", { issue: 12, labels: ["bug"] })
  expect([first.name, first.sop]).toEqual(["issue-to-pr r1", { name: "issue-to-pr", inputs: { issue: 12, labels: ["bug"] } }])
  expect(store.getSession(first.id)).toEqual(first)
  const event = events.at(-1)!
  expect([event.type, event.data.name]).toEqual(["session.created", "issue-to-pr r1"])
  // A chat of minh's is no thread of an SOP.
  store.createSession(session({ person: "minh" }))
  expect(thread("minh", "issue-to-pr").name).toBe("issue-to-pr r2")
  expect(thread("minh", "triage").name).toBe("triage r1")
  expect(thread("kai", "issue-to-pr").name).toBe("issue-to-pr r1")
  // An ended thread still counts.
  store.updateSession(first.id, { status: "ended" })
  expect(thread("minh", "issue-to-pr").name).toBe("issue-to-pr r3")
  // Only an SOP thread is named so.
  expect(thrown(() => store.createSopThread(session()))).toBeInstanceOf(StoreError)
  expect(thrown(() => store.createSopThread(session({ kind: "sop" })))).toBeInstanceOf(StoreError)
  expect(store.listSessions({ kind: "sop" })).toHaveLength(5)
})

test("a cap tree is its root and every session that names it, and its cost is theirs summed, ended ones too", () => {
  const store = openStore()
  const root = store.createSession(session({ cost: 1.5 }))
  const child = store.createSession(session({ kind: "sop", cap_session_id: root.id, cost: 2 }))
  const ended = store.createSession(session({ kind: "sop", cap_session_id: root.id, cost: 0.25, status: "ended" }))
  const own = store.createSession(session({ kind: "sop", cost: 7 }))
  expect(store.getSession(child.id)!.cap_session_id).toBe(root.id)
  expect(store.capTree(root.id).map((s) => s.id)).toEqual([root.id, child.id, ended.id])
  expect(store.capTreeCost(root.id)).toBe(3.75)
  // A session with its own cap is a tree of one.
  expect([store.capTree(own.id).map((s) => s.id), store.capTreeCost(own.id)]).toEqual([[own.id], 7])
  // A root that is gone leaves its threads' cost, and no tree at all is nothing.
  store.db.prepare("DELETE FROM sessions WHERE id = ?").run(root.id)
  expect([store.capTree(root.id).map((s) => s.id), store.capTreeCost(root.id)]).toEqual([[child.id, ended.id], 2.25])
  expect([store.capTree(NO_SESSION), store.capTreeCost(NO_SESSION)]).toEqual([[], 0])
})

test("a cap tree's cost counts only key spend, not what its subscriptions' calls would cost at the API", () => {
  const store = openStore()
  const root = store.createSession(session({ cost: 4, subscription_cost: 3 }))
  store.createSession(session({ kind: "sop", cap_session_id: root.id, cost: 2.5, subscription_cost: 0.5 }))
  const subscribed = store.createSession(session({ kind: "sop", cost: 9, subscription_cost: 9 }))
  expect(store.capTreeCost(root.id)).toBe(3)
  expect(store.capTreeCost(subscribed.id)).toBe(0)
})

test("an SOP thread keeps where it was started from, and one start key names one thread", () => {
  const store = openStore()
  const from = { session_id: NO_SESSION, run_id: "run-1", node_id: "work", trusted: true }
  const key = "run-1/work/1/0"
  const thread = store.createSopThread(
    session({ kind: "sop", sop: { name: "triage", inputs: {} }, started_from: from, start_key: key }),
  )
  expect([thread.started_from, thread.start_key]).toEqual([from, key])
  expect(store.sessionByStartKey(key)?.id).toBe(thread.id)
  expect(store.sessionByStartKey("run-1/work/1/1")).toBeUndefined()
  // The same call made again stores no second thread, and leaves no name used up.
  const again = session({ kind: "sop", sop: { name: "triage", inputs: {} }, start_key: key })
  expect(thrown(() => store.createSopThread(again))).toBeInstanceOf(DuplicateKey)
  expect(store.getSession(again.id)).toBeUndefined()
  // A start a person made has no key, and any number of them do.
  const first = store.createSopThread(session({ kind: "sop", sop: { name: "triage", inputs: {} } }))
  const second = store.createSopThread(session({ kind: "sop", sop: { name: "triage", inputs: {} } }))
  expect([first.start_key, first.started_from, second.name]).toEqual([null, null, "triage r3"])
})

test("a thread's result is owed to its starter until its run gets it, which is marked once", () => {
  const store = openStore()
  const starter = store.createSession(session())
  const from = { session_id: starter.id, run_id: "run-1", node_id: "work", trusted: true }
  const thread = (over: Partial<SessionRecord> = {}) =>
    store.createSopThread(session({ kind: "sop", sop: { name: "triage", inputs: {} }, started_from: from, ...over }))
  const done = thread({ status: "ended", result: "Done." })
  const failed = thread({ status: "failed", result: "Failed: no reason given" })
  // Running: no result yet. Started by a person on the home screen: no starter to owe it to.
  thread()
  thread({ status: "ended", result: "Done.", started_from: null })
  // Another starter's.
  const other = store.createSession(session())
  const elsewhere = thread({ status: "ended", result: "Done.", started_from: { ...from, session_id: other.id } })
  expect(store.endsOwed().map((s) => s.id)).toEqual([done.id, failed.id, elsewhere.id])
  expect(store.endsOwed(starter.id).map((s) => s.id)).toEqual([done.id, failed.id])
  expect(store.endsOwed(other.id).map((s) => s.id)).toEqual([elsewhere.id])
  const events = recordEvents(store)
  const at = "2026-12-01T10:00:00.000Z"
  expect(store.markEndDelivered(done.id, at)).toBe(true)
  expect(store.getSession(done.id)!.result_delivered_at).toBe(at)
  expect(events.map((e) => [e.type, e.subject_id])).toEqual([["session.updated", done.id]])
  // Once: a second mark changes nothing, and tells no one.
  expect(store.markEndDelivered(done.id, "2026-12-01T11:00:00.000Z")).toBe(false)
  expect(store.getSession(done.id)!.result_delivered_at).toBe(at)
  expect(events).toHaveLength(1)
  expect(store.endsOwed(starter.id).map((s) => s.id)).toEqual([failed.id])
  // A thread with no result, or no session at all, is never marked.
  expect(store.markEndDelivered(starter.id)).toBe(false)
  expect(store.markEndDelivered(NO_SESSION)).toBe(false)
})

test("only a thread's people dismiss its result, once it has one, and who did is kept", () => {
  const store = openStore()
  const thread = (over: Partial<SessionRecord> = {}) =>
    store.createSopThread(session({ kind: "sop", sop: { name: "triage", inputs: {} }, opened_by: "lan", ...over }))
  const people = ["lan", "ngocbh"]
  const done = thread({ status: "ended", result: "Done." })
  for (const by of ["minh", "kai", ""])
    expect(thrown(() => store.dismissResult(done.id, by, people))).toBeInstanceOf(NotItsPerson)
  expect(store.getSession(done.id)!.result_dismissed_at).toBeNull()
  const at = "2026-12-01T10:00:00.000Z"
  expect(store.dismissResult(done.id, "ngocbh", people, at)).toMatchObject({
    result_dismissed_at: at,
    result_dismissed_by: "ngocbh",
  })
  // Again: as it stands.
  expect(store.dismissResult(done.id, "lan", people, "2026-12-01T11:00:00.000Z")).toMatchObject({
    result_dismissed_at: at,
    result_dismissed_by: "ngocbh",
  })
  // A thread with no people is nobody's to dismiss.
  const nobodys = thread({ status: "ended", result: "Done.", opened_by: null })
  expect(thrown(() => store.dismissResult(nobodys.id, "lan", []))).toBeInstanceOf(NotItsPerson)
  // Nothing to dismiss while it runs; a chat has no result; no session at all.
  expect(thrown(() => store.dismissResult(thread().id, "lan", people))).toBeInstanceOf(InvalidTransition)
  const chat = store.createSession(session({ opened_by: "lan", status: "ended" }))
  expect(thrown(() => store.dismissResult(chat.id, "lan", people))).toBeInstanceOf(StoreError)
  expect(thrown(() => store.dismissResult(NO_SESSION, "lan", people))).toBeInstanceOf(NotFound)
})

test("the first person to end a session is kept as who ended it, and each Esc as who last pressed it", () => {
  const store = openStore()
  const chat = store.createSession(session({ opened_by: "lan" }))
  const events = recordEvents(store)
  expect(store.endedBy(chat.id, "ngocbh")).toBe(true)
  expect(store.getSession(chat.id)!.ended_by).toBe("ngocbh")
  expect(events.map((e) => e.type)).toEqual(["session.updated"])
  // An End of a session already ending changes nothing, and tells no one.
  expect(store.endedBy(chat.id, "lan")).toBe(false)
  expect(store.getSession(chat.id)!.ended_by).toBe("ngocbh")
  expect(events).toHaveLength(1)
  expect(store.endedBy(NO_SESSION, "lan")).toBe(false)
  const at = "2026-12-01T10:00:00.000Z"
  expect(store.interruptedBy(chat.id, "lan", at)).toMatchObject({ interrupted_by: "lan", interrupted_at: at })
  expect(store.interruptedBy(chat.id, "ngocbh")!.interrupted_by).toBe("ngocbh")
  expect(store.interruptedBy(NO_SESSION, "lan")).toBeUndefined()
})

test("an ask thread names the question it answers, one thread per question, and a side chat of that question is no ask thread", () => {
  const store = openStore()
  const questionId = newId()
  const side = store.createSession(session({ kind: "side", question_id: questionId }))
  expect(store.askThreadOf(questionId)).toBeUndefined()
  const thread = store.createSession(session({ kind: "ask", status: "queued", question_id: questionId }))
  expect(store.askThreadOf(questionId)?.id).toBe(thread.id)
  expect(store.askThreadOf(newId())).toBeUndefined()
  // A second ask thread of the question is refused, and stores nothing.
  const again = session({ kind: "ask", status: "queued", question_id: questionId })
  expect(thrown(() => store.createSession(again))).toBeInstanceOf(StoreError)
  expect(store.getSession(again.id)).toBeUndefined()
  expect(store.getSession(side.id)?.kind).toBe("side")
})
