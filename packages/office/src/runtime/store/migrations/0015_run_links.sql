-- Which run started a run. A Yian run log describes one run, and how runs connect is the office's to keep: a side
-- chat's runs nest under the run (and node) whose question they discuss (kind side_chat), and an employee's SOP runs
-- under the run that owns them now (kind sop, with the label the owner knows it by). A link goes with either run.
CREATE TABLE run_links (
    child_run_id TEXT PRIMARY KEY REFERENCES runs (run_id) ON DELETE CASCADE,
    parent_run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
    parent_node_id TEXT,
    kind TEXT NOT NULL,
    label TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX run_links_parent ON run_links (parent_run_id);
