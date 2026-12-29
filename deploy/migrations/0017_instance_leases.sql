-- Agent-run ownership across app replicas. Each running app process registers one row and renews its lease on a
-- heartbeat. Runs, commands, schedule firings and qualification runs name their holder in `data->>'heldBy'`;
-- budget reservations in `held_by`. Recovery only touches work whose holder has no live lease, so restarting one
-- replica never interrupts another's runs. Times come from the database clock, so replicas need no clock agreement.
CREATE TABLE IF NOT EXISTS instances (
  id text PRIMARY KEY,
  host text NOT NULL,
  pid integer NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS instances_lease_idx ON instances (lease_until);
-- NULL for reservations from before this migration: recovery treats an unknown holder as gone.
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS held_by text;
CREATE INDEX IF NOT EXISTS reservations_held_idx ON reservations (held_by) WHERE status = 'held';
-- Every replica sweeps for in-flight work of dead holders; these keep the sweep off the bulk of finished records.
CREATE INDEX IF NOT EXISTS records_runs_in_flight ON records (workspace) WHERE kind = 'run' AND data->>'status' IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS records_commands_in_flight ON records (workspace) WHERE kind = 'command' AND data->>'status' = 'executing';
CREATE INDEX IF NOT EXISTS records_firings_in_flight ON records (workspace) WHERE kind = 'schedule-firing' AND data->>'outcome' = 'claimed';
CREATE INDEX IF NOT EXISTS records_qualification_in_flight ON records (workspace) WHERE kind = 'qualification-run' AND data->>'status' = 'running';
