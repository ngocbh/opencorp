-- The pin of the connection a run started on: a hash of its config without the key, the reasoning summary or the
-- header values. An SOP thread's run goes on only while its connection gives the same pin.
ALTER TABLE runs ADD COLUMN pin_sha256 TEXT;
