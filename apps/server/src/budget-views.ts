import { demoCredentialCapUsd, demoCredentialId, sumSpend } from './budget-layers.ts';
import type { Scope, Store } from './store.ts';

/**
 * The shared demo key's totals. Its ceiling is global and covers every workspace;
 * `workspace` reports only the caller's own spend.
 */
export async function statusView(store: Store, scope: Scope) {
  const r = (
    await store.pool.query(`SELECT
      COALESCE(sum(actual) FILTER (WHERE status='settled'),0) settled,
      COALESCE(sum(actual) FILTER (WHERE status='reconciled'),0) reconciled,
      COALESCE(sum(amount) FILTER (WHERE status='held'),0) held,
      COALESCE(sum(amount) FILTER (WHERE status='uncertain'),0) uncertain,
      count(*) FILTER (WHERE status='uncertain') uncertain_count
      FROM reservations WHERE COALESCE(credential,'${demoCredentialId}')='${demoCredentialId}'`)
  ).rows[0];
  const settledUsd = Number(r.settled),
    reconciledUsd = Number(r.reconciled),
    heldUsd = Number(r.held),
    uncertainUsd = Number(r.uncertain);
  // Compatibility fields: reconciled actuals are real spend; held and uncertain amounts stay reserved.
  const spentUsd = settledUsd + reconciledUsd,
    reservedUsd = heldUsd + uncertainUsd;
  return {
    spentUsd,
    reservedUsd,
    ceilingUsd: demoCredentialCapUsd,
    totalLimitUsd: 5,
    availableUsd: Math.max(0, demoCredentialCapUsd - spentUsd - reservedUsd),
    settledUsd,
    reconciledUsd,
    heldUsd,
    uncertainUsd,
    uncertainCount: Number(r.uncertain_count),
    workspace: await workspaceStatus(store, scope),
  };
}

async function workspaceStatus(store: Store, scope: Scope) {
  const [spend] = await sumSpend(store.pool, { scope });
  const uncertain = await store.pool.query(
    `SELECT count(*) n FROM reservations WHERE workspace=$1 AND tenant=$2 AND status='uncertain'`,
    [scope.workspace, scope.tenant],
  );
  return {
    id: scope.workspace,
    spentUsd: spend.settledUsd,
    reservedUsd: spend.heldUsd + spend.uncertainUsd,
    uncertainCount: Number(uncertain.rows[0].n),
  };
}

export async function reservationsView(store: Store, scope: Scope) {
  const rows = (
    await store.pool.query(
      `SELECT id,run_id,amount,actual,status,purpose,actor_id,team_id,data->>'outcome' outcome,data->'reconciliation' reconciliation FROM reservations WHERE workspace=$1 AND tenant=$2 ORDER BY id`,
      [scope.workspace, scope.tenant],
    )
  ).rows;
  return rows.map(row => ({
    id: row.id,
    runId: row.run_id,
    reservedUsd: Number(row.amount),
    actualUsd: row.actual === null ? null : Number(row.actual),
    status: row.status,
    purpose: row.purpose,
    actorId: row.actor_id,
    teamId: row.team_id,
    outcome: row.outcome,
    reconciliation: row.reconciliation,
  }));
}
