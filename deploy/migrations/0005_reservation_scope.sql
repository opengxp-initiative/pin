-- Workspace isolation. No record is rewritten: only keys, indexes and the reservation scope columns change.

-- Record ids are unique per workspace, so each workspace has its own policy, Registry and use cases.
ALTER TABLE records DROP CONSTRAINT IF EXISTS records_pkey;
ALTER TABLE records ADD PRIMARY KEY (workspace, id);
CREATE INDEX IF NOT EXISTS records_id ON records(id);
-- Usernames and credential digests are looked up before the workspace is known, so they stay globally unique.
CREATE UNIQUE INDEX IF NOT EXISTS records_global_identity ON records(id) WHERE kind IN ('user','credential');

-- Reservations carry their workspace and tenant; the USD ceiling stays global (one shared demo API key).
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS workspace text;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS tenant text;
UPDATE reservations r SET workspace=rec.workspace, tenant=rec.tenant
  FROM records rec WHERE rec.kind='run' AND rec.id=r.run_id AND r.workspace IS NULL;
-- A reservation whose run record is missing belongs to the only workspace that existed before this migration.
UPDATE reservations SET workspace='demo', tenant='demo-org' WHERE workspace IS NULL;
ALTER TABLE reservations ALTER COLUMN workspace SET NOT NULL;
ALTER TABLE reservations ALTER COLUMN tenant SET NOT NULL;
CREATE INDEX IF NOT EXISTS reservations_workspace ON reservations(workspace);
