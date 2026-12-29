-- Per-conversation data keys for content encryption and crypto-shredding.
-- wrapped_dek is the conversation's AES-256 data key wrapped by the server's key-encryption key (never stored here).
-- Destroying a key overwrites wrapped_dek and sets destroyed_at; rows are never deleted.
CREATE TABLE IF NOT EXISTS content_keys (
  workspace text NOT NULL,
  tenant text NOT NULL,
  conversation_id text NOT NULL,
  wrapped_dek bytea NOT NULL,
  kek_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  destroyed_at timestamptz,
  destroy_reason text,
  PRIMARY KEY (workspace, conversation_id)
);
CREATE OR REPLACE FUNCTION pin_protect_content_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.workspace IS DISTINCT FROM OLD.workspace OR NEW.tenant IS DISTINCT FROM OLD.tenant OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id THEN RAISE EXCEPTION 'Content key binding is immutable'; END IF;
  IF OLD.destroyed_at IS NOT NULL THEN RAISE EXCEPTION 'A destroyed content key cannot change'; END IF;
  IF OLD.wrapped_dek IS DISTINCT FROM NEW.wrapped_dek AND NEW.destroyed_at IS NULL THEN RAISE EXCEPTION 'A content key changes only by destruction'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS pin_content_key_guard ON content_keys;
CREATE TRIGGER pin_content_key_guard BEFORE UPDATE ON content_keys FOR EACH ROW EXECUTE FUNCTION pin_protect_content_key();
