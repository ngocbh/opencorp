/// <reference path="../../files.d.ts" />
// The reference brings in the `*.sql` declaration for an importer's program too, such as the app's typecheck.
/** Numbered SQL migrations, applied in order above `PRAGMA user_version`. */
import { type Sqlite } from "@ngocbh/yian/platform"
import { embedded } from "../../platform.ts"
import initial from "./migrations/0001_initial.sql" with { type: "file" }
import calls from "./migrations/0002_calls_and_turns.sql" with { type: "file" }
import proposals from "./migrations/0003_profile_proposals.sql" with { type: "file" }
import launched from "./migrations/0004_runs_launched.sql" with { type: "file" }
import harnessTurn from "./migrations/0005_session_harness_turn.sql" with { type: "file" }
import issuedSha from "./migrations/0006_hq_session_issued_sha.sql" with { type: "file" }
import started from "./migrations/0007_runs_started.sql" with { type: "file" }
import mode from "./migrations/0008_session_mode.sql" with { type: "file" }
import approval from "./migrations/0009_question_approval.sql" with { type: "file" }
import instrumentOf from "./migrations/0010_session_instrument_of.sql" with { type: "file" }
import usageSubscription from "./migrations/0011_usage_subscription.sql" with { type: "file" }
import harnessYian from "./migrations/0012_session_harness_yian.sql" with { type: "file" }
import dropAudit from "./migrations/0013_drop_audit.sql" with { type: "file" }
import modelBy from "./migrations/0014_session_model_by.sql" with { type: "file" }
import runLinks from "./migrations/0015_run_links.sql" with { type: "file" }
import runLinksParentChild from "./migrations/0016_run_links_parent_child.sql" with { type: "file" }
import questionAddressee from "./migrations/0017_question_addressee.sql" with { type: "file" }
import sessionSop from "./migrations/0018_session_sop.sql" with { type: "file" }
import runPin from "./migrations/0019_run_pin.sql" with { type: "file" }
import sessionCapTree from "./migrations/0020_session_cap_tree.sql" with { type: "file" }
import sessionStartedFrom from "./migrations/0021_session_started_from.sql" with { type: "file" }
import sessionResult from "./migrations/0022_session_result.sql" with { type: "file" }
import sessionAsk from "./migrations/0023_session_ask.sql" with { type: "file" }
import questionDelivered from "./migrations/0024_question_delivered.sql" with { type: "file" }
import sessionActedBy from "./migrations/0025_session_acted_by.sql" with { type: "file" }
import usageUnpriced from "./migrations/0026_usage_unpriced.sql" with { type: "file" }
import runConnectionId from "./migrations/0027_run_connection_id.sql" with { type: "file" }
import usageConnectionId from "./migrations/0028_usage_connection_id.sql" with { type: "file" }
import dropRunPin from "./migrations/0029_drop_run_pin.sql" with { type: "file" }

const NAME = /^(\d{4})_[a-z0-9_]+\.sql$/

/** A migration file is misnamed, or the database is newer than the code. */
export class MigrationError extends Error {
  override name = "MigrationError"
}

/** One migration: its file name (`NNNN_<name>.sql`) and its SQL. */
export interface MigrationFile {
  name: string
  sql: string
}

/** The office's migrations, in order; a new `.sql` file in `migrations/` is added here too. */
export const MIGRATIONS: MigrationFile[] = [
  { name: "0001_initial.sql", sql: embedded(initial).toString("utf8") },
  { name: "0002_calls_and_turns.sql", sql: embedded(calls).toString("utf8") },
  { name: "0003_profile_proposals.sql", sql: embedded(proposals).toString("utf8") },
  { name: "0004_runs_launched.sql", sql: embedded(launched).toString("utf8") },
  { name: "0005_session_harness_turn.sql", sql: embedded(harnessTurn).toString("utf8") },
  { name: "0006_hq_session_issued_sha.sql", sql: embedded(issuedSha).toString("utf8") },
  { name: "0007_runs_started.sql", sql: embedded(started).toString("utf8") },
  { name: "0008_session_mode.sql", sql: embedded(mode).toString("utf8") },
  { name: "0009_question_approval.sql", sql: embedded(approval).toString("utf8") },
  { name: "0010_session_instrument_of.sql", sql: embedded(instrumentOf).toString("utf8") },
  { name: "0011_usage_subscription.sql", sql: embedded(usageSubscription).toString("utf8") },
  { name: "0012_session_harness_yian.sql", sql: embedded(harnessYian).toString("utf8") },
  { name: "0013_drop_audit.sql", sql: embedded(dropAudit).toString("utf8") },
  { name: "0014_session_model_by.sql", sql: embedded(modelBy).toString("utf8") },
  { name: "0015_run_links.sql", sql: embedded(runLinks).toString("utf8") },
  { name: "0016_run_links_parent_child.sql", sql: embedded(runLinksParentChild).toString("utf8") },
  { name: "0017_question_addressee.sql", sql: embedded(questionAddressee).toString("utf8") },
  { name: "0018_session_sop.sql", sql: embedded(sessionSop).toString("utf8") },
  { name: "0019_run_pin.sql", sql: embedded(runPin).toString("utf8") },
  { name: "0020_session_cap_tree.sql", sql: embedded(sessionCapTree).toString("utf8") },
  { name: "0021_session_started_from.sql", sql: embedded(sessionStartedFrom).toString("utf8") },
  { name: "0022_session_result.sql", sql: embedded(sessionResult).toString("utf8") },
  { name: "0023_session_ask.sql", sql: embedded(sessionAsk).toString("utf8") },
  { name: "0024_question_delivered.sql", sql: embedded(questionDelivered).toString("utf8") },
  { name: "0025_session_acted_by.sql", sql: embedded(sessionActedBy).toString("utf8") },
  { name: "0026_usage_unpriced.sql", sql: embedded(usageUnpriced).toString("utf8") },
  { name: "0027_run_connection_id.sql", sql: embedded(runConnectionId).toString("utf8") },
  { name: "0028_usage_connection_id.sql", sql: embedded(usageConnectionId).toString("utf8") },
  { name: "0029_drop_run_pin.sql", sql: embedded(dropRunPin).toString("utf8") },
]

/** The database's `PRAGMA user_version`: the last migration applied. */
export function userVersion(db: Sqlite): number {
  return db.prepare("PRAGMA user_version").get()!.user_version as number
}

/** `files` as `[number, file]` pairs, in order; throws `MigrationError` on a bad name or a repeated number. */
export function ladder(files: MigrationFile[]): [number, MigrationFile][] {
  const found = new Map<number, MigrationFile>()
  for (const file of files) {
    const match = NAME.exec(file.name)
    if (!match || Number(match[1]) === 0) throw new MigrationError(`bad migration file name: ${file.name}`)
    const number = Number(match[1])
    const other = found.get(number)
    if (other) throw new MigrationError(`two migrations numbered ${match[1]}: ${other.name}, ${file.name}`)
    found.set(number, file)
  }
  return [...found].sort(([a], [b]) => a - b)
}

/** The refusal of a store at schema `version`, newer than this code's `latest`. */
export function newerStore(version: number, latest: number): MigrationError {
  return new MigrationError(`store is at version ${version}, newer than this code (${latest})`)
}

/** The schema version the last of `files` brings a store to. */
export function latestVersion(files = MIGRATIONS): number {
  return ladder(files).at(-1)?.[0] ?? 0
}

/** Applies each migration numbered above `user_version`, in order, one transaction each. Gaps in the
 *  numbering are allowed. Returns the new `user_version`. */
export function migrate(db: Sqlite, files = MIGRATIONS): number {
  const steps = ladder(files)
  const latest = steps.at(-1)?.[0] ?? 0
  const current = userVersion(db)
  if (current > latest) throw newerStore(current, latest)
  for (const [number, file] of steps) {
    if (number <= current) continue
    db.exec("BEGIN IMMEDIATE")
    try {
      // Another process may have applied it while this one waited for the write lock.
      if (userVersion(db) >= number) {
        db.exec("ROLLBACK")
        continue
      }
      // SQLite runs the whole script as it parses it, so trigger bodies and quoted `;` stay whole.
      db.exec(file.sql)
      db.exec(`PRAGMA user_version = ${number}`)
      db.exec("COMMIT")
    } catch (error) {
      try {
        db.exec("ROLLBACK")
      } catch {
        // SQLite may already have ended the transaction; the original error is the one to report.
      }
      throw error
    }
  }
  return userVersion(db)
}
