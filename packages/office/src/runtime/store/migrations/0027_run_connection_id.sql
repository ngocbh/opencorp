-- The id of the connection a run started on: one added again under its name is another, and counts as removed.
ALTER TABLE runs ADD COLUMN connection_id TEXT;
