-- Who may answer each question: a person (`addressee`) or a session (`addressee_session`), and the note a question
-- that came to its addressee from elsewhere shows. A model's question is an `ask_question` now: the model's
-- `ask_user` asked the session's opener, and `ask_manager` the manager its work item is assigned to.
ALTER TABLE questions ADD COLUMN addressee TEXT;
ALTER TABLE questions ADD COLUMN addressee_session TEXT;
ALTER TABLE questions ADD COLUMN fallback_note TEXT;
UPDATE questions SET addressee = (
    SELECT work_items.assignee FROM work_items WHERE work_items.id = questions.work_item_id
) WHERE source = 'ask_manager';
-- Any other question is its session's approver's: the opener. With none, the approver is the CEO at the session's
-- pinned commit, which SQL can't read.
UPDATE questions SET addressee = (
    SELECT sessions.opened_by FROM sessions WHERE sessions.id = questions.session_id
) WHERE addressee IS NULL AND source <> 'ask_manager';
-- A question whose addressee can't be named here expires: no one may answer it. Its asker holds the column, which no
-- person answers as (an asker is an employee). An answered one keeps its answer, which its run takes as before.
UPDATE questions SET status = 'stale' WHERE addressee IS NULL AND status = 'open';
UPDATE questions SET addressee = asker WHERE addressee IS NULL;
UPDATE questions SET source = 'ask_question' WHERE source IN ('ask_user', 'ask_manager');
