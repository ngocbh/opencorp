/** The migration ladder applies numbered SQL files above PRAGMA user_version. */
import fs from "node:fs"
import { join } from "node:path"
import { expect, onTestFinished, test } from "bun:test"
import { openSqlite, sqliteErrorCode, type Sqlite } from "@ngocbh/yian/platform"
import { MIGRATIONS, MigrationError, migrate, userVersion, type MigrationFile } from "../../../src/runtime/store/migrate.ts"
import { Store, newId } from "../../../src/runtime/store/store.ts"
import { tempDir } from "../../helpers.ts"
import { COMMIT, session, thrown } from "./helpers.ts"

function open(): Sqlite {
  const db = openSqlite(join(tempDir(), "db.sqlite"))
  onTestFinished(() => db.close())
  return db
}

function files(entries: Record<string, string>): MigrationFile[] {
  return Object.entries(entries).map(([name, sql]) => ({ name, sql }))
}

function tables(db: Sqlite): Set<string> {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name)))
}

test("fresh db gets every file", () => {
  const db = open()
  expect(migrate(db, files({ "0001_a.sql": "CREATE TABLE a (x);", "0002_b.sql": "CREATE TABLE b (x);" }))).toBe(2)
  expect(tables(db)).toEqual(new Set(["a", "b"]))
  expect(userVersion(db)).toBe(2)
})

test("db at one gets only newer files", () => {
  const db = open()
  migrate(db, files({ "0001_a.sql": "CREATE TABLE a (x);" }))
  // Re-running 0001 would fail: table a already exists.
  migrate(db, files({ "0002_b.sql": "CREATE TABLE b (x);" }))
  expect(tables(db)).toEqual(new Set(["a", "b"]))
  expect(userVersion(db)).toBe(2)
})

test("gap applies in order", () => {
  const db = open()
  const ladder = files({
    "0003_c.sql": "INSERT INTO a VALUES (3);",
    "0001_a.sql": "CREATE TABLE a (x);\nINSERT INTO a VALUES (1);",
  })
  expect(migrate(db, ladder)).toBe(3)
  expect(db.prepare("SELECT x FROM a ORDER BY rowid").all().map((r) => r.x)).toEqual([1, 3])
})

test("failed file rolls back and keeps version", () => {
  const db = open()
  const ladder = files({ "0001_a.sql": "CREATE TABLE a (x);", "0002_bad.sql": "CREATE TABLE b (x);\nNOT SQL;" })
  expect(sqliteErrorCode(thrown(() => migrate(db, ladder)))).not.toBeUndefined()
  expect(tables(db)).toEqual(new Set(["a"]))
  expect(userVersion(db)).toBe(1)
})

test("db newer than code is refused", () => {
  const db = open()
  db.exec("PRAGMA user_version = 7")
  const e = thrown(() => migrate(db, files({ "0001_a.sql": "CREATE TABLE a (x);" })))
  expect(e).toBeInstanceOf(MigrationError)
  expect((e as Error).message).toMatch(/newer/)
})

test("bad names are refused", () => {
  for (const names of [["1_a.sql"], ["0001_A.sql"], ["0000_zero.sql"], ["0001_a.sql", "0001_b.sql"]]) {
    const db = open()
    const ladder = names.map((name) => ({ name, sql: "SELECT 1;" }))
    expect(() => migrate(db, ladder)).toThrow(MigrationError)
  }
})

test("a trigger body and a quoted semicolon apply whole", () => {
  const db = open()
  const sql = `
    -- a comment; with a semicolon
    CREATE TABLE a (x TEXT DEFAULT 'a;b');
    CREATE TRIGGER t AFTER INSERT ON a BEGIN
        UPDATE a SET x = 'y'; DELETE FROM a WHERE x = 'z';
    END;
    -- trailing comment
    `
  expect(migrate(db, files({ "0001_a.sql": sql }))).toBe(1)
  const objects = db.prepare("SELECT type, name FROM sqlite_master ORDER BY name").all()
  expect(objects).toEqual([
    { type: "table", name: "a" },
    { type: "trigger", name: "t" },
  ])
  db.exec("INSERT INTO a DEFAULT VALUES")
  expect(db.prepare("SELECT x FROM a").all()).toEqual([{ x: "y" }])
})

test("an incomplete statement is refused", () => {
  const db = open()
  const e = thrown(() => migrate(db, files({ "0001_a.sql": "CREATE TABLE a (x" })))
  expect(sqliteErrorCode(e)).not.toBeUndefined()
  expect((e as Error).message).toMatch(/incomplete input/)
  expect(tables(db).has("a")).toBe(false)
  expect(userVersion(db)).toBe(0)
})

test("every migration file is in the ladder", () => {
  const dir = new URL("../../../src/runtime/store/migrations/", import.meta.url)
  const names = fs.readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()
  expect(MIGRATIONS.map((m) => m.name)).toEqual(names)
  for (const m of MIGRATIONS) expect(m.sql).toBe(fs.readFileSync(new URL(m.name, dir), "utf8"))
})

test("the office migrations bring a fresh database to version 28", () => {
  const db = open()
  expect(migrate(db)).toBe(29)
  expect(tables(db).has("audit")).toBe(false)
  const questions = db.prepare("PRAGMA table_info(questions)").all()
  expect(questions.map((c) => c.name)).toContain("call_id")
  const turns = db.prepare("PRAGMA table_info(sessions)").all().find((c) => c.name === "turns")
  expect(turns?.dflt_value).toBe("0")
  const indexes = db.prepare("PRAGMA index_list(profile_proposals)").all()
  expect(indexes.map((i) => i.name)).toContain("profile_proposals_person")
  const runs = db.prepare("PRAGMA index_list(runs)").all().map((i) => i.name)
  expect(runs).toContain("runs_launched")
  const launched = db.prepare("PRAGMA index_info(runs_launched)").all()
  expect(launched.map((c) => c.name)).toEqual(["created_at"])
  const sessions = db.prepare("PRAGMA table_info(sessions)").all().map((c) => c.name)
  expect(sessions).toContain("harness_turn_id")
  const started = db.prepare("PRAGMA table_info(runs)").all().find((c) => c.name === "started_at")
  expect([started?.type, started?.dflt_value]).toEqual(["TEXT", null])
  expect(db.prepare("PRAGMA table_info(sessions)").all().find((c) => c.name === "mode")?.dflt_value).toBe("'auto'")
  const approval = db.prepare("PRAGMA table_info(questions)").all().find((c) => c.name === "approval")
  expect([approval?.type, approval?.dflt_value]).toEqual(["TEXT", null])
  const of = db.prepare("PRAGMA table_info(sessions)").all().find((c) => c.name === "instrument_of")
  expect([of?.type, of?.dflt_value]).toEqual(["TEXT", null])
  const subscription = db.prepare("PRAGMA table_info(usage)").all().find((c) => c.name === "subscription")
  expect([subscription?.type, subscription?.dflt_value, subscription?.notnull]).toEqual(["INTEGER", "0", 1])
  const part = db.prepare("PRAGMA table_info(sessions)").all().find((c) => c.name === "subscription_cost")
  expect([part?.type, part?.dflt_value, part?.notnull]).toEqual(["REAL", "0", 1])
  const by = db.prepare("PRAGMA table_info(sessions)").all().find((c) => c.name === "model_by")
  expect([by?.type, by?.dflt_value]).toEqual(["TEXT", null])
  const connectionId = db.prepare("PRAGMA table_info(runs)").all().find((c) => c.name === "connection_id")
  expect([connectionId?.type, connectionId?.dflt_value]).toEqual(["TEXT", null])
  const links = db.prepare("PRAGMA table_info(run_links)").all()
  expect(links.map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
    ["child_run_id", "TEXT", 0, 1],
    ["parent_run_id", "TEXT", 1, 0],
    ["parent_node_id", "TEXT", 0, 0],
    ["kind", "TEXT", 1, 0],
    ["label", "TEXT", 0, 0],
    ["created_at", "TEXT", 1, 0],
  ])
  const keys = db.prepare("PRAGMA foreign_key_list(run_links)").all()
  expect(keys.map((k) => [k.from, k.table, k.to, k.on_delete]).sort()).toEqual([
    ["child_run_id", "runs", "run_id", "CASCADE"],
    ["parent_run_id", "runs", "run_id", "CASCADE"],
  ])
  // One index by parent, then child: a parent's children are read in order, and its own column alone would repeat it.
  const linkIndexes = db.prepare("PRAGMA index_list(run_links)").all().filter((i) => i.origin === "c")
  expect(linkIndexes.map((i) => i.name)).toEqual(["run_links_parent_child"])
  const parent = db.prepare("PRAGMA index_info(run_links_parent_child)").all()
  expect(parent.map((c) => c.name)).toEqual(["parent_run_id", "child_run_id"])
  const addressed = db.prepare("PRAGMA table_info(questions)").all()
    .filter((c) => String(c.name).match(/^(addressee|fallback|asked_to)/))
  expect(addressed.map((c) => [c.name, c.type, c.dflt_value])).toEqual([
    ["addressee", "TEXT", null],
    ["addressee_session", "TEXT", null],
    ["fallback_note", "TEXT", null],
    ["asked_to", "TEXT", null],
  ])
  const thread = db.prepare("PRAGMA table_info(sessions)").all().filter((c) => c.name === "name" || c.name === "sop")
  expect(thread.map((c) => [c.name, c.type, c.dflt_value])).toEqual([["name", "TEXT", null], ["sop", "TEXT", null]])
  // A run's pin is gone: nothing checks one.
  expect(db.prepare("PRAGMA table_info(runs)").all().filter((c) => c.name === "pin_sha256")).toEqual([])
  const root = db.prepare("PRAGMA table_info(sessions)").all().filter((c) => c.name === "cap_session_id")
  expect(root.map((c) => [c.name, c.type, c.dflt_value])).toEqual([["cap_session_id", "TEXT", null]])
  // A tree's cost is read by its root.
  expect(db.prepare("PRAGMA index_info(sessions_cap)").all().map((c) => c.name)).toEqual(["cap_session_id"])
  const from = db.prepare("PRAGMA table_info(sessions)").all().filter((c) => c.name === "started_from" || c.name === "start_key")
  expect(from.map((c) => [c.name, c.type, c.dflt_value])).toEqual([["started_from", "TEXT", null], ["start_key", "TEXT", null]])
  // One thread per start key: the same call made again finds it.
  const keyed = db.prepare("PRAGMA index_list(sessions)").all().find((i) => i.name === "sessions_start_key")
  expect(keyed?.unique).toBe(1)
  expect(db.prepare("PRAGMA index_info(sessions_start_key)").all().map((c) => c.name)).toEqual(["start_key"])
  const result = db.prepare("PRAGMA table_info(sessions)").all().filter((c) => String(c.name).startsWith("result"))
  expect(result.map((c) => [c.name, c.type, c.dflt_value])).toEqual([
    ["result", "TEXT", null],
    ["result_delivered_at", "TEXT", null],
    ["result_dismissed_at", "TEXT", null],
    ["result_dismissed_by", "TEXT", null],
  ])
  // Who ended a session, who last pressed Esc on it and when.
  const acted = db.prepare("PRAGMA table_info(sessions)").all().filter((c) => /^(ended_by|interrupted_)/.test(String(c.name)))
  expect(acted.map((c) => [c.name, c.type, c.dflt_value])).toEqual([
    ["ended_by", "TEXT", null],
    ["interrupted_by", "TEXT", null],
    ["interrupted_at", "TEXT", null],
  ])
  // The ends still owed to a starter are read by the starter.
  const owed = db.prepare("PRAGMA index_xinfo(sessions_ends_owed)").all().filter((c) => c.key === 1)
  expect(owed.map((c) => c.name)).toEqual([null])
  // One ask thread per question.
  const asks = db.prepare("PRAGMA index_list(sessions)").all().find((i) => i.name === "sessions_ask_question")
  expect([asks?.unique, asks?.partial]).toEqual([1, 1])
  expect(db.prepare("PRAGMA index_info(sessions_ask_question)").all().map((c) => c.name)).toEqual(["question_id"])
  // When a starter chat's run got a question; the questions addressed to a session are read by that session.
  const delivered = db.prepare("PRAGMA table_info(questions)").all().find((c) => c.name === "delivered_at")
  expect([delivered?.type, delivered?.dflt_value]).toEqual(["TEXT", null])
  const bySession = db.prepare("PRAGMA index_list(questions)").all().find((i) => i.name === "questions_addressee_session")
  expect(bySession?.partial).toBe(1)
  expect(db.prepare("PRAGMA index_info(questions_addressee_session)").all().map((c) => c.name)).toEqual(["addressee_session"])
})

/** The schema of `db`: each table's, index's and trigger's SQL, by name. */
function schema(db: Sqlite): Record<string, unknown>[] {
  return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all()
}

test("a store at version 27 gets only the usage connection migration: its calls name none, and it matches a fresh one", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0028"))).toBe(27)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare("INSERT INTO usage (at, session_id, run_id, model, usd) VALUES (?, 's1', 'r1', 'm', 0.5)").run(at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT usd, connection_id FROM usage").all()).toEqual([{ usd: 0.5, connection_id: null }])
  const fresh = new Store(join(tempDir(), "store.sqlite"))
  onTestFinished(() => fresh.close())
  expect(schema(db)).toEqual(schema(fresh.db))
})

test("a store at version 25 gets only the unpriced migration: its calls and sessions were priced, and it matches a fresh one", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0026"))).toBe(25)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'ended', 'main', ?, ?)",
  ).run(at, at)
  db.prepare("INSERT INTO usage (at, session_id, run_id, model, usd) VALUES (?, 's1', 'r1', 'm', 0.5)").run(at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, unpriced FROM sessions").all()).toEqual([{ id: "s1", unpriced: "none" }])
  expect(db.prepare("SELECT usd, unpriced FROM usage").all()).toEqual([{ usd: 0.5, unpriced: 0 }])
  const fresh = new Store(join(tempDir(), "store.sqlite"))
  onTestFinished(() => fresh.close())
  expect(schema(db)).toEqual(schema(fresh.db))
})

test("a store at version 24 gets only the acted-by migration: nobody ended, interrupted or dismissed anything yet, and it matches a fresh one", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0025"))).toBe(24)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'ended', 'main', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(
    db.prepare("SELECT id, ended_by, interrupted_by, interrupted_at, result_dismissed_by FROM sessions").all(),
  ).toEqual([{ id: "s1", ended_by: null, interrupted_by: null, interrupted_at: null, result_dismissed_by: null }])
  const fresh = new Store(join(tempDir(), "store.sqlite"))
  onTestFinished(() => fresh.close())
  expect(schema(db)).toEqual(schema(fresh.db))
})

test("a store at version 23 gets only the delivered migration: its questions were never sent to a starter, and it matches a fresh one", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0024"))).toBe(23)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO questions (id, session_id, run_id, source, asker, addressee, question, status, created_at, updated_at) " +
      "VALUES ('q1', 's1', 'r1', 'ask_question', 'minh', 'ngoc', 'Which?', 'open', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, delivered_at FROM questions").all()).toEqual([{ id: "q1", delivered_at: null }])
  const fresh = new Store(join(tempDir(), "store.sqlite"))
  onTestFinished(() => fresh.close())
  expect(schema(db)).toEqual(schema(fresh.db))
})

test("a store at version 22 gets only the ask thread migration: its side chats may share a question, and it matches a fresh one", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0023"))).toBe(22)
  const at = "2026-12-01T00:00:00.000Z"
  const insert = db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, question_id, created_at, updated_at) " +
      "VALUES (?, 'minh', 'yian', 'mac', '/w', 'c0ffee', 'ended', ?, 'q1', ?, ?)",
  )
  insert.run("s1", "side", at, at)
  insert.run("s2", "side", at, at)
  expect(migrate(db)).toBe(29)
  insert.run("s3", "ask", at, at)
  expect(() => insert.run("s4", "ask", at, at)).toThrow()
  expect(db.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([{ id: "s1" }, { id: "s2" }, { id: "s3" }])
  const fresh = new Store(join(tempDir(), "store.sqlite"))
  onTestFinished(() => fresh.close())
  expect(schema(db)).toEqual(schema(fresh.db))
})

test("a store at version 21 gets only the result migration: its sessions have no result, and it matches a fresh one", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0022"))).toBe(21)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'ended', 'sop', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, result, result_delivered_at, result_dismissed_at FROM sessions").all()).toEqual([
    { id: "s1", result: null, result_delivered_at: null, result_dismissed_at: null },
  ])
  const fresh = new Store(join(tempDir(), "store.sqlite"))
  onTestFinished(() => fresh.close())
  expect(schema(db)).toEqual(schema(fresh.db))
})

test("a store at version 20 gets only the started-from migration: its sessions were started from nothing, and it matches a fresh one", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0021"))).toBe(20)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, started_from, start_key FROM sessions").all()).toEqual([
    { id: "s1", started_from: null, start_key: null },
  ])
  const fresh = new Store(join(tempDir(), "store.sqlite"))
  onTestFinished(() => fresh.close())
  expect(schema(db)).toEqual(schema(fresh.db))
})

test("a store at version 19 gets only the cap tree migration: its sessions keep their own cap, and it matches a fresh one", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0020"))).toBe(19)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, cap_session_id FROM sessions").all()).toEqual([{ id: "s1", cap_session_id: null }])
  const fresh = new Store(join(tempDir(), "store.sqlite"))
  onTestFinished(() => fresh.close())
  expect(schema(db)).toEqual(schema(fresh.db))
})

test("a store at version 18 gets only the run pin migration, and its runs have no pin", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0019"))).toBe(18)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO runs (run_id, session_id, driver, flow, flow_path, created_at) " +
      "VALUES ('r1', 's1', 'minh', 'chat', 'shared/flows/chat.yaml', ?)",
  ).run(at)
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0020"))).toBe(19)
  expect(db.prepare("SELECT run_id, pin_sha256 FROM runs").all()).toEqual([{ run_id: "r1", pin_sha256: null }])
})

test("a store at version 28 gets only the run pin's removal: its runs keep the rest, and it matches a fresh one", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.filter((m) => m.name < "0029"))).toBe(28)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO runs (run_id, session_id, driver, flow, flow_path, connection, config_sha256, pin_sha256, created_at) " +
      "VALUES ('r1', 's1', 'minh', 'chat', 'shared/flows/chat.yaml', 'office', ?, ?, ?)",
  ).run("e".repeat(64), "d".repeat(64), at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT * FROM runs").all()).toEqual([
    expect.objectContaining({ run_id: "r1", connection: "office", config_sha256: "e".repeat(64) }),
  ])
  expect(db.prepare("PRAGMA table_info(runs)").all().filter((c) => c.name === "pin_sha256")).toEqual([])
  const fresh = new Store(join(tempDir(), "store.sqlite"))
  onTestFinished(() => fresh.close())
  expect(schema(db)).toEqual(schema(fresh.db))
})

test("a store at version 16 gets only the addressee migration: a model question becomes ask_question, each with its addressee", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 16))).toBe(16)
  const at = "2026-12-01T00:00:00.000Z"
  const session = db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, opened_by, created_at, updated_at) " +
      "VALUES (?, 'minh', 'yian', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?, ?)",
  )
  session.run("s1", "ngoc", at, at)
  // Opened by nobody: its approver is the CEO at its pinned commit, which the migration can't read.
  session.run("s2", null, at, at)
  const item = db.prepare(
    "INSERT INTO work_items (id, title, kind, status, requester, assignee, created_at, updated_at) " +
      "VALUES (?, 'Budget?', 'question', 'open', 'minh', ?, ?, ?)",
  )
  item.run("w1", "kai", at, at)
  item.run("w2", null, at, at)
  const question = db.prepare(
    "INSERT INTO questions (id, session_id, run_id, source, asker, work_item_id, question, status, answer, " +
      "answer_kind, created_at, updated_at) VALUES (?, ?, 'run-1', ?, 'minh', ?, 'Which?', ?, ?, ?, ?, ?)",
  )
  question.run("q1", "s1", "ask_user", null, "open", null, null, at, at)
  question.run("q2", "s1", "ask_manager", "w1", "open", null, null, at, at)
  question.run("q3", "s1", "approval", null, "open", null, null, at, at)
  question.run("q4", "s2", "ask", null, "open", null, null, at, at)
  question.run("q5", "s2", "ask_user", null, "answered", '"A"', "text", at, at)
  question.run("q6", "s1", "ask_manager", "w2", "open", null, null, at, at)
  expect(migrate(db)).toBe(29)
  const rows = db.prepare(
    "SELECT id, source, asked_to, addressee, addressee_session, fallback_note, status, answer FROM questions ORDER BY id",
  ).all()
  const none = { addressee_session: null, fallback_note: null }
  expect(rows).toEqual([
    // A model's ask_user asked with no `to`; an ask_manager asked the manager.
    { id: "q1", source: "ask_question", asked_to: null, addressee: "ngoc", ...none, status: "open", answer: null },
    { id: "q2", source: "ask_question", asked_to: "manager", addressee: "kai", ...none, status: "open", answer: null },
    { id: "q3", source: "approval", asked_to: null, addressee: "ngoc", ...none, status: "open", answer: null },
    // No addressee can be named: an open one expires, an answered one keeps its answer, and the asker holds the column.
    { id: "q4", source: "ask", asked_to: null, addressee: "minh", ...none, status: "stale", answer: null },
    { id: "q5", source: "ask_question", asked_to: null, addressee: "minh", ...none, status: "answered", answer: '"A"' },
    { id: "q6", source: "ask_question", asked_to: "manager", addressee: "minh", ...none, status: "stale", answer: null },
  ])
})

test("a store at version 17 gets only the SOP thread migration, and its sessions have no name or SOP", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 17))).toBe(17)
  const at = "2026-12-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, name, sop FROM sessions").all()).toEqual([{ id: "s1", name: null, sop: null }])
})

test("a store at version 15 gets only the run links index migration, and keeps its links", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 15))).toBe(15)
  const at = "2026-11-29T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?)",
  ).run(at, at)
  const run = db.prepare(
    "INSERT INTO runs (run_id, session_id, driver, flow, flow_path, created_at) " +
      "VALUES (?, 's1', 'minh', 'chat', 'shared/flows/chat.yaml', ?)",
  )
  for (const id of ["r1", "r2"]) run.run(id, at)
  db.prepare(
    "INSERT INTO run_links (child_run_id, parent_run_id, parent_node_id, kind, created_at) " +
      "VALUES ('r2', 'r1', 'chat#0/ask', 'side_chat', ?)",
  ).run(at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT child_run_id, parent_run_id FROM run_links").all()).toEqual([
    { child_run_id: "r2", parent_run_id: "r1" },
  ])
  expect(db.prepare("PRAGMA index_info(run_links_parent)").all()).toEqual([])
})

test("a store at version 14 gets only the run links migration, and its runs have no links", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 14))).toBe(14)
  const at = "2026-11-28T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?)",
  ).run(at, at)
  db.prepare(
    "INSERT INTO runs (run_id, session_id, driver, flow, flow_path, created_at) " +
      "VALUES ('r1', 's1', 'minh', 'chat', 'shared/flows/chat.yaml', ?)",
  ).run(at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT run_id FROM runs").all()).toEqual([{ run_id: "r1" }])
  expect(db.prepare("SELECT * FROM run_links").all()).toEqual([])
})

test("a store at version 13 gets only the model_by migration, and its sessions have no switcher", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 13))).toBe(13)
  const at = "2026-11-26T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, model, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'idle', 'main', 'stub-2', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, model, model_by FROM sessions").all()).toEqual([{ id: "s1", model: "stub-2", model_by: null }])
})

test("a store at version 10 gets only the usage subscription migration, and its usage is billed", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 10))).toBe(10)
  db.prepare("INSERT INTO usage (at, session_id, run_id, model, usd) VALUES ('t', 's1', 'r1', 'm', 0.5)").run()
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT usd, subscription FROM usage").all()).toEqual([{ usd: 0.5, subscription: 0 }])
})

test("a store already at version 6 gets only the runs started_at migration", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 6))).toBe(6)
  expect(migrate(db)).toBe(29)
  const runs = db.prepare("PRAGMA table_info(runs)").all().map((c) => c.name)
  expect(runs).toContain("started_at")
  const sessions = db.prepare("PRAGMA table_info(hq_sessions)").all().map((c) => c.name)
  expect(sessions).toContain("issued_sha")
})

test("a store already at version 7 gets only the session mode migration, and its sessions are in auto", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 7))).toBe(7)
  const at = "2026-11-16T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'composer', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, mode FROM sessions").all()).toEqual([{ id: "s1", mode: "auto" }])
  const runs = db.prepare("PRAGMA table_info(runs)").all().map((c) => c.name)
  expect(runs).toContain("started_at")
})

test("a store at version 8 gets only the approval migration", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 8))).toBe(8)
  const at = "2026-11-17T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'composer', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?)",
  ).run(at, at)
  db.prepare(
    "INSERT INTO questions (id, session_id, run_id, source, asker, question, status, created_at, updated_at) " +
      "VALUES ('q1', 's1', 'run-1', 'ask_user', 'minh', 'Which db?', 'open', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, approval FROM questions").all()).toEqual([{ id: "q1", approval: null }])
  expect(db.prepare("PRAGMA table_info(sessions)").all().map((c) => c.name)).toContain("mode")
})

test("a store at version 9 gets only the instrument_of migration, and its sessions are no instrument", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 9))).toBe(9)
  const at = "2026-11-20T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'composer', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?)",
  ).run(at, at)
  expect(migrate(db)).toBe(29)
  expect(db.prepare("SELECT id, instrument_of FROM sessions").all()).toEqual([{ id: "s1", instrument_of: null }])
})

test("a store at version 11 renames its composer sessions yian, and new sessions are yian", () => {
  // The rename comes after the subscription cost migration.
  const last = MIGRATIONS.slice(10, 12).map((m) => m.name)
  expect(last).toEqual(["0011_usage_subscription.sql", "0012_session_harness_yian.sql"])
  const file = join(tempDir(), "store.sqlite")
  const db = openSqlite(file)
  expect(migrate(db, MIGRATIONS.slice(0, 11))).toBe(11)
  const at = "2026-11-22T00:00:00.000Z"
  const insert = db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES (?, 'minh', ?, 'mac', '/w', ?, 'idle', 'main', ?, ?)",
  )
  const ids = { composer: newId(), codex: newId(), claude: newId() }
  for (const [harness, id] of Object.entries(ids)) insert.run(id, harness, COMMIT, at, at)
  db.close()
  const store = new Store(file)
  onTestFinished(() => store.close())
  expect(userVersion(store.db)).toBe(29)
  const harness = (id: string) => store.db.prepare("SELECT harness FROM sessions WHERE id = ?").get(id)?.harness
  expect([harness(ids.composer), harness(ids.codex), harness(ids.claude)]).toEqual(["yian", "codex", "claude"])
  expect(store.getSession(ids.composer)?.harness).toBe("yian")
  const fresh = store.createSession(session())
  expect([fresh.harness, harness(fresh.id)]).toEqual(["yian", "yian"])
})

test("a store at version 12 drops its audit table, rows and index, and keeps everything else", () => {
  const db = open()
  expect(migrate(db, MIGRATIONS.slice(0, 12))).toBe(12)
  const at = "2026-11-23T00:00:00.000Z"
  db.prepare(
    "INSERT INTO sessions (id, person, harness, office, cwd, repo_commit, status, kind, created_at, updated_at) " +
      "VALUES ('s1', 'minh', 'yian', 'mac', '/w', 'c0ffee', 'idle', 'main', ?, ?)",
  ).run(at, at)
  db.prepare(
    "INSERT INTO audit (at, person, session_id, run_id, kind, tool, args, outcome, detail) " +
      "VALUES (?, 'minh', 's1', 'r1', 'workspace', 'terminal_run', '{}', 'ok', 'by read-only')",
  ).run(at)
  db.prepare("INSERT INTO usage (at, session_id, run_id, model, usd) VALUES (?, 's1', 'r1', 'm', 0.5)").run(at)
  expect(migrate(db)).toBe(29)
  expect(tables(db).has("audit")).toBe(false)
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'audit_session'").all()).toEqual([])
  expect(db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "s1" }])
  expect(db.prepare("SELECT usd FROM usage").all()).toEqual([{ usd: 0.5 }])
})
