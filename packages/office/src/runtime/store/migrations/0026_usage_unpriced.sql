-- A model call no price list priced: it counts $0, toward its cap and in cost reports.
ALTER TABLE usage ADD COLUMN unpriced INTEGER NOT NULL DEFAULT 0;
-- How many of a session's model calls were unpriced: 'none', 'some' or 'all'.
ALTER TABLE sessions ADD COLUMN unpriced TEXT NOT NULL DEFAULT 'none';
