-- Who acted on a session: the person who ended the chat or stopped the thread, who last pressed Esc on it and when,
-- and who dismissed an SOP thread's result. Null until someone did, and for good when the office ended it.
ALTER TABLE sessions ADD COLUMN ended_by TEXT;
ALTER TABLE sessions ADD COLUMN interrupted_by TEXT;
ALTER TABLE sessions ADD COLUMN interrupted_at TEXT;
ALTER TABLE sessions ADD COLUMN result_dismissed_by TEXT;
