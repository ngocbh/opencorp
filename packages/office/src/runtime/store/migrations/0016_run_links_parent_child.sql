-- A run's children, read by parent then child: the parent's index alone left each read of several parents' children
-- to sort them. The new index starts with the parent, so it serves every lookup the old one did.
DROP INDEX run_links_parent;
CREATE INDEX run_links_parent_child ON run_links (parent_run_id, child_run_id);
