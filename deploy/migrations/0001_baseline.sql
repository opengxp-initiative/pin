-- Baseline schema of the first private demo. Idempotent so existing databases adopt it unchanged.
-- schema_version itself is created and extended by the migration runner before any file runs.
CREATE TABLE IF NOT EXISTS records (id text PRIMARY KEY, kind text NOT NULL, workspace text NOT NULL, tenant text NOT NULL DEFAULT 'demo-org', data jsonb NOT NULL);
ALTER TABLE records ADD COLUMN IF NOT EXISTS tenant text NOT NULL DEFAULT 'demo-org';
CREATE INDEX IF NOT EXISTS records_kind ON records(kind,workspace);
CREATE TABLE IF NOT EXISTS events (seq bigserial PRIMARY KEY, workspace text NOT NULL, run_id text, actor_id text NOT NULL, type text NOT NULL, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS reservations (id text PRIMARY KEY, run_id text NOT NULL, amount numeric NOT NULL CHECK(amount>=0), actual numeric, status text NOT NULL, data jsonb NOT NULL);
