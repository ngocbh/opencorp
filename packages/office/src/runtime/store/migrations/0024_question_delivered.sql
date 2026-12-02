-- When a starter chat's run got a question an SOP thread it started asked it (`ask_question` with `to: starter`): null
-- until then, and for every other question. The questions addressed to a session are read by that session: the ones
-- still owed to it, and those its turn left unanswered.
ALTER TABLE questions ADD COLUMN delivered_at TEXT;
CREATE INDEX questions_addressee_session ON questions (addressee_session) WHERE addressee_session IS NOT NULL;
