-- An ask thread: a session of kind ask, in which an employee answers one question another thread asked them, named by
-- its `question_id` as a side chat names the question it discusses. One ask thread per question, so the same call
-- asked again finds the thread it made.
CREATE UNIQUE INDEX sessions_ask_question ON sessions (question_id) WHERE kind = 'ask';
