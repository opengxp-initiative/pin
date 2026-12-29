-- Delete guard. The runtime role never deletes. Deletion happens only through pin_expire_records, and only for
-- ordinary content past its retention and not under legal hold. The Trail is never deleted from, by anyone.

-- 1. Grants: belt and braces with applyRuntimeGrants, so the guarantee also travels with the schema.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pin_app') THEN
    REVOKE DELETE, TRUNCATE ON records, events, reservations FROM pin_app;
  END IF;
END $$;

-- 2. Trail and reservations: no delete, no truncate, for any role including the owner.
CREATE OR REPLACE FUNCTION pin_deny_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% cannot be deleted from', TG_TABLE_NAME;
END $$;
CREATE OR REPLACE FUNCTION pin_deny_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% cannot be truncated', TG_TABLE_NAME;
END $$;
DROP TRIGGER IF EXISTS pin_events_no_delete ON events;
CREATE TRIGGER pin_events_no_delete BEFORE DELETE ON events FOR EACH STATEMENT EXECUTE FUNCTION pin_deny_delete();
DROP TRIGGER IF EXISTS pin_reservations_no_delete ON reservations;
CREATE TRIGGER pin_reservations_no_delete BEFORE DELETE ON reservations FOR EACH STATEMENT EXECUTE FUNCTION pin_deny_delete();
DROP TRIGGER IF EXISTS pin_events_no_truncate ON events;
CREATE TRIGGER pin_events_no_truncate BEFORE TRUNCATE ON events FOR EACH STATEMENT EXECUTE FUNCTION pin_deny_truncate();
DROP TRIGGER IF EXISTS pin_reservations_no_truncate ON reservations;
CREATE TRIGGER pin_reservations_no_truncate BEFORE TRUNCATE ON reservations FOR EACH STATEMENT EXECUTE FUNCTION pin_deny_truncate();
DROP TRIGGER IF EXISTS pin_records_no_truncate ON records;
CREATE TRIGGER pin_records_no_truncate BEFORE TRUNCATE ON records FOR EACH STATEMENT EXECUTE FUNCTION pin_deny_truncate();

-- 3. Records: deny by default. Held rows and protected kinds are never deleted. Ordinary conversations and runs
-- are deleted only inside pin_expire_records (it sets pin.expiring for its own transaction).
CREATE OR REPLACE FUNCTION pin_guard_record_delete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE conversation text;
BEGIN
  conversation := CASE OLD.kind WHEN 'conversation' THEN OLD.id WHEN 'run' THEN OLD.data->>'conversationId' END;
  IF pin_under_legal_hold(OLD.workspace, OLD.data->>'actorId', conversation) THEN
    RAISE EXCEPTION 'Record is under legal hold';
  END IF;
  IF OLD.kind IN ('credential', 'idempotency', 'delivery') THEN RETURN OLD; END IF;
  IF current_setting('pin.expiring', true) = 'on' AND (
       (OLD.kind = 'run' AND OLD.data->>'profile' = 'ordinary')
    OR (OLD.kind = 'conversation' AND NOT EXISTS (
         SELECT 1 FROM records x WHERE x.workspace = OLD.workspace AND x.kind = 'run'
           AND x.data->>'conversationId' = OLD.id AND x.data->>'profile' IS DISTINCT FROM 'ordinary'))
  ) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Protected record cannot be deleted: %', OLD.kind;
END $$;
DROP TRIGGER IF EXISTS pin_records_delete_guard ON records;
CREATE TRIGGER pin_records_delete_guard BEFORE DELETE ON records FOR EACH ROW EXECUTE FUNCTION pin_guard_record_delete();

-- 4. Expiry. Returns only ids and classes so the caller can write content-free Trail tombstones.
CREATE OR REPLACE FUNCTION pin_expire_records(p_workspace text, p_now timestamptz, p_limit integer DEFAULT 500)
RETURNS TABLE(rec_kind text, rec_id text, rec_class text, rec_conversation text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM set_config('pin.expiring', 'on', true);
  RETURN QUERY
  WITH due AS (
    SELECT r.workspace AS w, r.id AS i FROM records r
    WHERE r.workspace = p_workspace AND r.kind IN ('run', 'conversation')
      AND r.retention_class IN ('chat', 'agent-run') AND r.retain_until <= p_now
      AND (r.kind <> 'run' OR (r.data->>'profile' = 'ordinary' AND COALESCE(r.data->>'status', '') NOT IN ('queued', 'running')))
      AND (r.kind <> 'conversation' OR NOT EXISTS (
            SELECT 1 FROM records x WHERE x.workspace = r.workspace AND x.kind = 'run'
              AND x.data->>'conversationId' = r.id
              AND (x.data->>'profile' IS DISTINCT FROM 'ordinary' OR COALESCE(x.data->>'status', '') IN ('queued', 'running'))))
      AND NOT pin_under_legal_hold(r.workspace, r.data->>'actorId',
            CASE r.kind WHEN 'conversation' THEN r.id ELSE r.data->>'conversationId' END)
    ORDER BY r.retain_until, r.id LIMIT p_limit),
  gone AS (
    DELETE FROM records d USING due WHERE d.workspace = due.w AND d.id = due.i
    RETURNING d.kind, d.id, d.retention_class, CASE d.kind WHEN 'conversation' THEN d.id ELSE d.data->>'conversationId' END AS conv)
  SELECT g.kind, g.id, g.retention_class, g.conv FROM gone g ORDER BY g.kind DESC, g.id;
  PERFORM set_config('pin.expiring', 'off', true);
END $$;
REVOKE ALL ON FUNCTION pin_expire_records(text, timestamptz, integer) FROM PUBLIC;
