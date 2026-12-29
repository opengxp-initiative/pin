-- KEK rotation: a live content key may be rewrapped under another key-encryption key. The data key inside stays the
-- same, so sealed content is untouched. A rewrap changes kek_id together with wrapped_dek; kek_id alone never changes
-- (unwrap would use the wrong KEK), and a destroyed key still never changes.
CREATE OR REPLACE FUNCTION pin_protect_content_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.workspace IS DISTINCT FROM OLD.workspace OR NEW.tenant IS DISTINCT FROM OLD.tenant OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id THEN RAISE EXCEPTION 'Content key binding is immutable'; END IF;
  IF OLD.destroyed_at IS NOT NULL THEN RAISE EXCEPTION 'A destroyed content key cannot change'; END IF;
  IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN RAISE EXCEPTION 'Content key creation time is immutable'; END IF;
  IF NEW.destroyed_at IS NOT NULL THEN
    IF NEW.kek_id IS DISTINCT FROM OLD.kek_id THEN RAISE EXCEPTION 'Destroying a content key keeps its KEK id'; END IF;
    RETURN NEW;
  END IF;
  IF (OLD.wrapped_dek IS DISTINCT FROM NEW.wrapped_dek) <> (OLD.kek_id IS DISTINCT FROM NEW.kek_id) THEN
    RAISE EXCEPTION 'A content key changes only by destruction or by a rewrap under another KEK';
  END IF;
  RETURN NEW;
END $$;
-- Rotation and retirement look up live keys by KEK.
CREATE INDEX IF NOT EXISTS content_keys_live_kek ON content_keys(kek_id) WHERE destroyed_at IS NULL;
