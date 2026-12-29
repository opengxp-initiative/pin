-- Schedule revisions are retained, immutable records (the approved timetable and cost envelope).
CREATE OR REPLACE FUNCTION pin_protect_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.kind IN ('source','testset','evaluation','fixture-receipt','webhook-receipt','usecase-revision','model-revision','agent-revision','schedule-revision') AND NEW.data IS DISTINCT FROM OLD.data THEN RAISE EXCEPTION 'Retained record is protected'; END IF;
  IF NEW.workspace IS DISTINCT FROM OLD.workspace OR NEW.tenant IS DISTINCT FROM OLD.tenant OR NEW.kind IS DISTINCT FROM OLD.kind THEN RAISE EXCEPTION 'Record authority binding is immutable'; END IF;
  IF OLD.kind='run' AND (NEW.data->'configHash' IS DISTINCT FROM OLD.data->'configHash' OR NEW.data->'actorId' IS DISTINCT FROM OLD.data->'actorId' OR NEW.data->'mode' IS DISTINCT FROM OLD.data->'mode') THEN RAISE EXCEPTION 'Run authority/configuration is immutable'; END IF;
  IF OLD.kind='proposal' AND (NEW.data->'digest' IS DISTINCT FROM OLD.data->'digest' OR NEW.data->'destination' IS DISTINCT FROM OLD.data->'destination' OR NEW.data->'sourceDigests' IS DISTINCT FROM OLD.data->'sourceDigests') THEN RAISE EXCEPTION 'Proposal revision is immutable'; END IF;
  RETURN NEW;
END $$;
