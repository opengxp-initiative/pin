import type { Context } from './context.ts';
import type { Scope } from './store.ts';
import { spentTotal, sumSpend, type SpendRow } from './budget-layers.ts';
import type { Attention, Finding } from './admin-detectors.ts';

type Layer = 'workspace' | 'team' | 'user';
const titles: Record<Layer, [string, string]> = {
  workspace: ['The workspace budget', 'The workspace budget'],
  team: ['team budget', 'team budgets'],
  user: ['personal budget', 'personal budgets'],
};

/** Budgets at 80 % or more of their cap this period, and uncertain reservations. Spend is summed in SQL once. */
export async function budgetFinding(c: Context, scope: Scope): Promise<Finding> {
  const { pool } = c.store;
  const spend = await sumSpend(pool, { scope, ...(await c.budget.period(scope)) }, ['actor_id', 'team_id']);
  const policies = await pool.query(
    `SELECT data->>'scope' scope,data->>'subjectId' subject,(data->>'capUsd')::numeric cap FROM records
     WHERE kind='budget-policy' AND workspace=$1 AND tenant=$2 AND data->>'capUsd' IS NOT NULL`,
    [scope.workspace, scope.tenant],
  );
  const used = spentBy(spend);
  const near: Record<Layer, { near: number; full: number }> = {
    workspace: { near: 0, full: 0 },
    team: { near: 0, full: 0 },
    user: { near: 0, full: 0 },
  };
  for (const p of policies.rows) {
    const share = Number(p.cap) > 0 ? used(p.scope as Layer, p.subject) / Number(p.cap) : 0;
    if (share >= 1) near[p.scope as Layer].full++;
    else if (share >= 0.8) near[p.scope as Layer].near++;
  }
  const uncertain = Number(
    (
      await pool.query(`SELECT count(*) n FROM reservations WHERE workspace=$1 AND tenant=$2 AND status='uncertain'`, [
        scope.workspace,
        scope.tenant,
      ])
    ).rows[0].n,
  );
  const attention = [...layerItems(near), ...uncertainItem(uncertain)];
  const total = Object.values(near).reduce((sum, v) => sum + v.near + v.full, 0);
  const status = total ? `${total} near limit` : policies.rows.length ? 'Within limits' : 'No limits set';
  return {
    counts: { budgetsNearLimit: total, uncertainReservations: uncertain },
    attention,
    status: { budgets: status },
  };
}

/** Spend this period by layer; the workspace layer has one subject. */
function spentBy(rows: SpendRow<'actor_id' | 'team_id'>[]) {
  const by: Record<Layer, Map<string, number>> = { workspace: new Map(), team: new Map(), user: new Map() };
  const add = (map: Map<string, number>, key: string, value: number) => map.set(key, (map.get(key) ?? 0) + value);
  for (const row of rows) {
    const spent = spentTotal(row);
    add(by.workspace, '', spent);
    add(by.user, row.actor_id!, spent);
    if (row.team_id) add(by.team, row.team_id, spent);
  }
  return (layer: Layer, subject: string) => by[layer].get(layer === 'workspace' ? '' : subject) ?? 0;
}

function layerItems(near: Record<Layer, { near: number; full: number }>): Attention[] {
  return (Object.keys(near) as Layer[]).flatMap(layer => {
    const { near: soon, full } = near[layer];
    if (!soon && !full) return [];
    const [one, many] = titles[layer];
    const n = soon + full;
    const subject = layer === 'workspace' ? one : `${n} ${n === 1 ? one : many}`;
    const title = full
      ? `${subject} ${layer === 'workspace' || n === 1 ? 'is' : 'are'} used up`
      : `${subject} ${layer === 'workspace' || n === 1 ? 'has' : 'have'} reached 80%`;
    const detail = full
      ? 'New requests are refused until the limit is raised or the period resets.'
      : 'Raise the limit or expect requests to be refused once it is used up.';
    return [{ id: `budget-${layer}`, severity: full ? 'action' : 'info', title, detail, page: 'budgets' } as Attention];
  });
}

function uncertainItem(n: number): Attention[] {
  if (!n) return [];
  return [
    {
      id: 'budget-uncertain',
      severity: 'action',
      title: `${n} budget ${n === 1 ? 'reservation has' : 'reservations have'} an uncertain outcome`,
      detail: 'The amount stays reserved until you reconcile it with the provider’s bill.',
      page: 'budgets',
    },
  ];
}
