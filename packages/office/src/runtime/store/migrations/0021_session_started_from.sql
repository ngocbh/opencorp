-- Where an SOP thread was started from: the thread, its run and the node that started it (JSON), which the thread's run
-- is linked to once it is admitted; and an employee's start's key, the call that started it, unique so the same call
-- made again finds the thread it made. Both null for a thread a person started on the home screen.
ALTER TABLE sessions ADD COLUMN started_from TEXT;
ALTER TABLE sessions ADD COLUMN start_key TEXT;
CREATE UNIQUE INDEX sessions_start_key ON sessions (start_key);
