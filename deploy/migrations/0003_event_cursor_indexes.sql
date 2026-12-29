-- Serve bounded cursor reads of the Trail (workspace-wide and per run).
CREATE INDEX IF NOT EXISTS events_workspace_seq ON events(workspace,seq);
CREATE INDEX IF NOT EXISTS events_workspace_run_seq ON events(workspace,run_id,seq);
