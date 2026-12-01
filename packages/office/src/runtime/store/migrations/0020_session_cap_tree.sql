-- The root of the cap tree a session spends from: a thread started from another thread spends from its starter's
-- root, whose cap the tree's summed cost counts against. Null for a session with its own cap. A tree is read by its
-- root.
ALTER TABLE sessions ADD COLUMN cap_session_id TEXT;
CREATE INDEX sessions_cap ON sessions (cap_session_id);
