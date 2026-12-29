-- Retention phase 1: per-record retention metadata and the legal-hold lookup.
-- The server stamps retention_class and retain_until on ordinary conversations and runs; controlled records stay NULL.
ALTER TABLE records ADD COLUMN IF NOT EXISTS retention_class text;
ALTER TABLE records ADD COLUMN IF NOT EXISTS retain_until timestamptz;
CREATE INDEX IF NOT EXISTS records_retention ON records(workspace, retention_class, retain_until) WHERE retain_until IS NOT NULL;
CREATE INDEX IF NOT EXISTS records_legal_hold ON records(workspace) WHERE kind = 'legal-hold';

-- Immutable policy revisions. A separate trigger (not pin_protect_record) so other migrations that redefine that
-- function cannot silently drop this protection.
CREATE OR REPLACE FUNCTION pin_protect_retention_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.kind = 'retention-policy-revision' AND NEW.data IS DISTINCT FROM OLD.data THEN
    RAISE EXCEPTION 'Retention policy revisions are immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS pin_retention_revision_guard ON records;
CREATE TRIGGER pin_retention_revision_guard BEFORE UPDATE ON records FOR EACH ROW EXECUTE FUNCTION pin_protect_retention_revision();

-- True when an active legal hold covers the workspace, the owning user or the conversation.
CREATE OR REPLACE FUNCTION pin_under_legal_hold(p_workspace text, p_actor text, p_conversation text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM records h
    WHERE h.workspace = p_workspace AND h.kind = 'legal-hold' AND h.data->>'active' = 'true'
      AND (h.data#>>'{scope,type}' = 'workspace'
        OR (h.data#>>'{scope,type}' = 'user' AND h.data#>>'{scope,id}' = p_actor)
        OR (h.data#>>'{scope,type}' = 'conversation' AND h.data#>>'{scope,id}' = p_conversation)));
$$;
