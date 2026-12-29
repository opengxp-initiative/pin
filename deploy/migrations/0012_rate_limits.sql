-- Shared fixed-window counters for the HTTP rate limiter, so every app replica sees the same counts.
-- UNLOGGED: counters are disposable and cost no WAL; they are cleared by a crash, which only resets windows.
-- key_digest is a SHA-256 of the limiter key (client address or credential digest), never the raw value.
CREATE UNLOGGED TABLE IF NOT EXISTS rate_limits (
  key_digest text PRIMARY KEY,
  window_start_ms bigint NOT NULL,
  hits integer NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_limits_window_idx ON rate_limits (window_start_ms);
-- One clock for all replicas: window boundaries come from the database, not from each app host.
CREATE OR REPLACE FUNCTION pin_now_ms() RETURNS bigint LANGUAGE sql VOLATILE AS $$ SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint $$;
