-- A model call no price list priced: it counts $0, toward its cap and in cost reports.
ALTER TABLE usage ADD COLUMN unpriced INTEGER NOT NULL DEFAULT 0;
-- Whether a session made a model call and every one of them was unpriced.
ALTER TABLE sessions ADD COLUMN unpriced INTEGER NOT NULL DEFAULT 0;
