import { sumSpend } from './budget-layers.ts';
import type { Context } from './context.ts';
import type { Actor } from './store.ts';

export interface PersonBudget {
  capUsd: number | null;
  settledUsd: number;
  heldUsd: number;
  uncertainUsd: number;
}

/** Personal cap and this period's spend for one page of people, in two queries (spend as admission counts it). */
export async function budgetsFor(c: Context, actor: Actor, ids: string[]) {
  const caps = await c.store.pool.query(
    `SELECT id, data->>'capUsd' AS cap FROM records
      WHERE kind='budget-policy' AND workspace=$1 AND tenant=$2 AND id = ANY($3)`,
    [actor.workspace, actor.tenant, ids.map(id => `user:${id}`)],
  );
  const spend = await sumSpend(c.store.pool, { scope: actor, actorIds: ids, ...(await c.budget.period(actor)) }, [
    'actor_id',
  ]);
  const cap = new Map(caps.rows.map(r => [String(r.id).slice(5), r.cap === null ? null : Number(r.cap)]));
  const used = new Map(spend.map(r => [r.actor_id, r]));
  return new Map<string, PersonBudget>(
    ids.map(id => [
      id,
      {
        capUsd: cap.get(id) ?? null,
        settledUsd: used.get(id)?.settledUsd ?? 0,
        heldUsd: used.get(id)?.heldUsd ?? 0,
        uncertainUsd: used.get(id)?.uncertainUsd ?? 0,
      },
    ]),
  );
}
