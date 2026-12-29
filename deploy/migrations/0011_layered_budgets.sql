-- Layered budgets: every reservation carries the identity, team and credential layers that admitted it,
-- so spend per layer is one indexed query. Budget policies, teams and alerts are ordinary workspace records.
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS actor_id text;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS team_id text;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS credential text;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'interactive';
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS schedule_id text;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS layers jsonb NOT NULL DEFAULT '[]';
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

-- Earlier reservations belong to the run's owner; their credential was the shared demo key (NULL means demo).
UPDATE reservations r SET actor_id = rec.data->>'actorId'
  FROM records rec WHERE rec.kind='run' AND rec.id=r.run_id AND rec.workspace=r.workspace AND r.actor_id IS NULL;

CREATE INDEX IF NOT EXISTS reservations_actor ON reservations(workspace, actor_id, created_at);
CREATE INDEX IF NOT EXISTS reservations_team ON reservations(workspace, team_id, created_at);
CREATE INDEX IF NOT EXISTS reservations_status ON reservations(status);
