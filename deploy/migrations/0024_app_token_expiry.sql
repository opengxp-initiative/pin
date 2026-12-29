-- Retire ephemeral bearer lookups only. Issuance and revocation evidence stays in the append-only Trail.
-- The caller cannot supply a deadline, delete standing credentials or bypass a workspace/user hold.
CREATE OR REPLACE FUNCTION pin_expire_app_tokens(p_workspace text, p_tenant text) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH due AS (
    SELECT r.id FROM public.records r
    WHERE r.workspace=p_workspace AND r.tenant=p_tenant AND r.kind='credential'
      AND r.data->>'kind' IN ('api','delegated-api')
      AND r.data ? 'issuerKeyId' AND r.data ? 'issuanceId'
      AND r.data->'expiresAt' < to_jsonb(floor(extract(epoch FROM statement_timestamp()) * 1000))
      AND jsonb_typeof(r.data->'expiresAt')='number'
      AND NOT public.pin_under_legal_hold(p_workspace,r.data->>'actorId',NULL)
      AND NOT public.pin_under_legal_hold(p_workspace,r.data->>'clientId',NULL)
    ORDER BY r.id LIMIT 2000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.records r USING due
    WHERE r.workspace=p_workspace AND r.tenant=p_tenant AND r.kind='credential' AND r.id=due.id
    RETURNING r.id
  )
  SELECT count(*)::integer FROM gone
$$;
REVOKE ALL ON FUNCTION pin_expire_app_tokens(text,text) FROM PUBLIC;
