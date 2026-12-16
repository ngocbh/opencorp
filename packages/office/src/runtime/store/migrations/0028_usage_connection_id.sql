-- The id of the connection a model call ran on, as its run log names it; null for a call that named none, and for
-- calls recorded before this.
ALTER TABLE usage ADD COLUMN connection_id TEXT;
