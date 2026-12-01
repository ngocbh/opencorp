-- An SOP thread: a session of kind sop, named `<sop> r<n>` (its employee's n-th thread of that SOP), holding the SOP it
-- runs and the inputs it was started with (JSON). Every other session has neither.
ALTER TABLE sessions ADD COLUMN name TEXT;
ALTER TABLE sessions ADD COLUMN sop TEXT;
