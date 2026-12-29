CREATE EXTENSION IF NOT EXISTS pgcrypto;
ALTER TABLE events ADD COLUMN IF NOT EXISTS prev_hash text;
ALTER TABLE events ADD COLUMN IF NOT EXISTS hash text;
ALTER TABLE events ADD COLUMN IF NOT EXISTS payload_text text;
CREATE OR REPLACE FUNCTION pin_append_event(p_workspace text,p_run text,p_actor text,p_type text,p_payload text) RETURNS TABLE(seq bigint,created_at timestamptz,prev_hash text,hash text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE prior text; new_hash text;
BEGIN
  PERFORM pg_advisory_xact_lock(710002);
  SELECT e.hash INTO prior FROM events e WHERE e.workspace=p_workspace ORDER BY e.seq DESC LIMIT 1;
  prior:=COALESCE(prior,repeat('0',64));
  new_hash:=encode(digest(prior||E'\n'||p_payload,'sha256'),'hex');
  RETURN QUERY INSERT INTO events(workspace,run_id,actor_id,type,data,payload_text,prev_hash,hash) VALUES(p_workspace,p_run,p_actor,p_type,p_payload::jsonb->'data',p_payload,prior,new_hash) RETURNING events.seq,events.created_at,events.prev_hash,events.hash;
END $$;
REVOKE ALL ON FUNCTION pin_append_event(text,text,text,text,text) FROM PUBLIC;
CREATE OR REPLACE FUNCTION pin_protect_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.kind IN ('source','testset','evaluation','fixture-receipt','webhook-receipt','usecase-revision') AND NEW.data IS DISTINCT FROM OLD.data THEN RAISE EXCEPTION 'Retained record is protected'; END IF;
  IF NEW.workspace IS DISTINCT FROM OLD.workspace OR NEW.tenant IS DISTINCT FROM OLD.tenant OR NEW.kind IS DISTINCT FROM OLD.kind THEN RAISE EXCEPTION 'Record authority binding is immutable'; END IF;
  IF OLD.kind='run' AND (NEW.data->'configHash' IS DISTINCT FROM OLD.data->'configHash' OR NEW.data->'actorId' IS DISTINCT FROM OLD.data->'actorId' OR NEW.data->'mode' IS DISTINCT FROM OLD.data->'mode') THEN RAISE EXCEPTION 'Run authority/configuration is immutable'; END IF;
  IF OLD.kind='proposal' AND (NEW.data->'digest' IS DISTINCT FROM OLD.data->'digest' OR NEW.data->'destination' IS DISTINCT FROM OLD.data->'destination' OR NEW.data->'sourceDigests' IS DISTINCT FROM OLD.data->'sourceDigests') THEN RAISE EXCEPTION 'Proposal revision is immutable'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS pin_record_guard ON records;
CREATE TRIGGER pin_record_guard BEFORE UPDATE ON records FOR EACH ROW EXECUTE FUNCTION pin_protect_record();
