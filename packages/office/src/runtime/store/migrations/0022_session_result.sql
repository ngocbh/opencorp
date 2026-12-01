-- An SOP thread's result, stored as it ends: its run's output as text, or why it failed or was stopped. When its
-- starter's run got it as a message, and when its person dismissed it. All null while it runs, and for every other
-- session. The results still owed to a starter are read by the starter.
ALTER TABLE sessions ADD COLUMN result TEXT;
ALTER TABLE sessions ADD COLUMN result_delivered_at TEXT;
ALTER TABLE sessions ADD COLUMN result_dismissed_at TEXT;
CREATE INDEX sessions_ends_owed ON sessions (json_extract(started_from, '$.session_id'))
  WHERE result IS NOT NULL AND result_delivered_at IS NULL;
