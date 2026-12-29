-- 1. Per-chain append lock. Each workspace has its own hash chain (prior hash is read per workspace), so appends
-- only need to serialise within a workspace. The two-key form lives in a different lock space from the old
-- one-key 710002; Store.lockChain takes exactly this lock for readers that need a settled head.
-- Within a workspace the lock is held until commit, so sequence order still equals commit order there.
CREATE OR REPLACE FUNCTION pin_append_event(p_workspace text,p_run text,p_actor text,p_type text,p_payload text) RETURNS TABLE(seq bigint,created_at timestamptz,prev_hash text,hash text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE prior text; new_hash text;
BEGIN
  PERFORM pg_advisory_xact_lock(710002, hashtext(p_workspace));
  SELECT e.hash INTO prior FROM events e WHERE e.workspace=p_workspace ORDER BY e.seq DESC LIMIT 1;
  prior:=COALESCE(prior,repeat('0',64));
  new_hash:=encode(digest(prior||E'\n'||p_payload,'sha256'),'hex');
  RETURN QUERY INSERT INTO events(workspace,run_id,actor_id,type,data,payload_text,prev_hash,hash) VALUES(p_workspace,p_run,p_actor,p_type,p_payload::jsonb->'data',p_payload,prior,new_hash) RETURNING events.seq,events.created_at,events.prev_hash,events.hash;
END $$;
REVOKE ALL ON FUNCTION pin_append_event(text,text,text,text,text) FROM PUBLIC;

-- 2. Signed external anchors of each chain head (docs/architecture/trail-anchoring.md). This table is a copy for
-- queries; the authoritative copy is the append-only export file outside the database volume. The signing key
-- never enters the database. The runtime may only insert and read.
CREATE TABLE IF NOT EXISTS trail_anchors (
  id bigserial PRIMARY KEY,
  workspace text NOT NULL,
  tenant text NOT NULL,
  seq bigint NOT NULL,
  hash text NOT NULL,
  key_id text NOT NULL,
  statement text NOT NULL,
  signature text NOT NULL,
  tsa jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trail_anchors_workspace_seq ON trail_anchors(workspace, seq);
CREATE OR REPLACE FUNCTION pin_deny_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% cannot be updated', TG_TABLE_NAME;
END $$;
-- 3. The Trail is never updated, by any role including the owner (DELETE and TRUNCATE are already refused by 0008).
-- A superuser can still disable triggers; that is what the signed anchors and pgaudit are for.
DROP TRIGGER IF EXISTS pin_events_no_update ON events;
CREATE TRIGGER pin_events_no_update BEFORE UPDATE ON events FOR EACH STATEMENT EXECUTE FUNCTION pin_deny_update();
DROP TRIGGER IF EXISTS pin_trail_anchors_no_update ON trail_anchors;
CREATE TRIGGER pin_trail_anchors_no_update BEFORE UPDATE ON trail_anchors FOR EACH STATEMENT EXECUTE FUNCTION pin_deny_update();
DROP TRIGGER IF EXISTS pin_trail_anchors_no_delete ON trail_anchors;
CREATE TRIGGER pin_trail_anchors_no_delete BEFORE DELETE ON trail_anchors FOR EACH STATEMENT EXECUTE FUNCTION pin_deny_delete();
DROP TRIGGER IF EXISTS pin_trail_anchors_no_truncate ON trail_anchors;
CREATE TRIGGER pin_trail_anchors_no_truncate BEFORE TRUNCATE ON trail_anchors FOR EACH STATEMENT EXECUTE FUNCTION pin_deny_truncate();
