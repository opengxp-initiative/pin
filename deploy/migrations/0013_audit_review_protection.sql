-- Signed audit-trail reviews are retained records: once written they never change. A separate trigger (not a rewrite of
-- pin_protect_record) keeps this guarantee independent of every other migration that touches that function.
-- Deletion is already denied for any kind not named in pin_guard_record_delete.
CREATE OR REPLACE FUNCTION pin_protect_audit_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Signed audit review is protected';
END $$;
DROP TRIGGER IF EXISTS pin_audit_review_guard ON records;
CREATE TRIGGER pin_audit_review_guard BEFORE UPDATE ON records FOR EACH ROW
  WHEN (OLD.kind = 'audit-review') EXECUTE FUNCTION pin_protect_audit_review();
