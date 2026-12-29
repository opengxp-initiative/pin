-- Recorded IQ/OQ reports are retained qualification records: once written they never change. A separate trigger,
-- like 0013 for audit reviews, keeps this independent of every other migration that touches pin_protect_record.
-- Deletion is already denied for any kind not named in pin_guard_record_delete.
CREATE OR REPLACE FUNCTION pin_protect_iq_oq_report() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Recorded IQ/OQ report is protected';
END $$;
DROP TRIGGER IF EXISTS pin_iq_oq_report_guard ON records;
CREATE TRIGGER pin_iq_oq_report_guard BEFORE UPDATE ON records FOR EACH ROW
  WHEN (OLD.kind = 'iq-oq-report') EXECUTE FUNCTION pin_protect_iq_oq_report();
