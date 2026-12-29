import type { Store, Scope } from './store.ts';

/**
 * Atomically moves a single-use record (OIDC flow, code or ticket) from 'pending' to 'used'.
 * Returns the record only for the one caller that wins, so replays and races are refused.
 * Ids are digests of bearer secrets, so lookup needs no workspace; pass `scope` when the caller has one.
 */
export async function claimOnce(store: Store, kind: string, key: string, scope?: Scope) {
  const row = (
    await store.pool.query(
      `UPDATE records SET data = jsonb_set(data, '{status}', '"used"')
       WHERE kind=$1 AND id=$2 AND data->>'status'='pending'
         AND ($3::text IS NULL OR (workspace=$3 AND tenant=$4))
       RETURNING workspace, tenant, data`,
      [kind, key, scope?.workspace ?? null, scope?.tenant ?? null],
    )
  ).rows[0];
  return row && { scope: { workspace: row.workspace, tenant: row.tenant } as Scope, data: row.data };
}
