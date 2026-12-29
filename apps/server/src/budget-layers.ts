import { periodEnd, periodStart, defaultPeriod, type PeriodSettings } from './budget-period.ts';
import type { Actor, Db, Scope } from './store.ts';
import { Store } from './store.ts';

/** `firing`: one scheduled run's cap (the schedule's capUsdPerFiring), across all of that run's attempts. */
export type LayerScope = 'user' | 'team' | 'workspace' | 'credential' | 'firing';

/** One cap that must admit an attempt. `periodStart` is null for a lifetime layer (the demo credential). */
export interface Layer {
  scope: LayerScope;
  subjectId: string;
  capUsd: number;
  periodStart: Date | null;
  periodEnd: Date | null;
}

export interface LayerSpend {
  settledUsd: number;
  heldUsd: number;
  uncertainUsd: number;
}

/** The shared demo DeepSeek key: its USD 4.50 admission ceiling is lifetime, global and not configurable. */
export const demoCredentialCapUsd = 4.5;
export const demoCredentialId = 'demo';

export const policyId = (scope: Exclude<LayerScope, 'credential' | 'firing'>, subjectId: string) =>
  scope === 'workspace' ? 'budget:workspace' : `${scope}:${subjectId}`;

export async function periodSettings(store: Store, scope: Scope, db?: Db): Promise<PeriodSettings> {
  const saved = await store.get('budget-settings', 'budget:settings', scope, db);
  return saved ? { resetDay: saved.resetDay, utcOffsetMinutes: saved.utcOffsetMinutes } : defaultPeriod;
}

/** The team whose cap applies to a person: the primary team, else their first team. Undefined without a team. */
export async function primaryTeam(store: Store, scope: Scope, userId: string, db?: Db) {
  const membership = await store.get('team-membership', `membership:${userId}`, scope, db);
  const teamIds: string[] = membership?.teamIds ?? [];
  return teamIds.includes(membership?.primaryTeamId) ? (membership!.primaryTeamId as string) : teamIds[0];
}

/** Every configured layer for an attempt, most specific first. A layer without a cap is not a layer. */
export async function resolveLayers(
  store: Store,
  actor: Actor,
  now: Date,
  demoKey: boolean,
  db?: Db,
  firing?: { runId: string; capUsd: number },
): Promise<{ layers: Layer[]; teamId?: string }> {
  const settings = await periodSettings(store, actor, db);
  const start = periodStart(now, settings);
  const end = periodEnd(now, settings);
  const teamId = await primaryTeam(store, actor, actor.id, db);
  const layers: Layer[] = [];
  const add = async (scope: Exclude<LayerScope, 'credential' | 'firing'>, subjectId: string) => {
    const policy = await store.get('budget-policy', policyId(scope, subjectId), actor, db);
    if (policy && policy.capUsd !== null)
      layers.push({ scope, subjectId, capUsd: Number(policy.capUsd), periodStart: start, periodEnd: end });
  };
  if (firing)
    layers.push({
      scope: 'firing',
      subjectId: firing.runId,
      capUsd: firing.capUsd,
      periodStart: null,
      periodEnd: null,
    });
  await add('user', actor.id);
  if (teamId) await add('team', teamId);
  await add('workspace', actor.workspace);
  if (demoKey)
    layers.push({
      scope: 'credential',
      subjectId: demoCredentialId,
      capUsd: demoCredentialCapUsd,
      periodStart: null,
      periodEnd: null,
    });
  return { layers, teamId };
}

/** Which reservations a sum covers. A workspace filter also binds the tenant; dates bound `created_at` [from, to). */
export interface SpendFilter {
  scope?: Scope;
  actorId?: string;
  actorIds?: string[];
  teamId?: string;
  /** One run's attempts: a scheduled firing's cap. */
  runId?: string;
  credential?: string;
  from?: Date | null;
  to?: Date | null;
}
type SpendGroup = 'actor_id' | 'team_id';
/** One sum of spend, per group when grouped. */
export type SpendRow<G extends SpendGroup = never> = LayerSpend & Record<G, string | null>;

/**
 * The one definition of spend over `reservations`, used by admission and every view of it: settled and reconciled
 * actuals, and held and uncertain amounts in full until they are settled or reconciled. With `groupBy`, one row per
 * group (groups without reservations are absent).
 */
export async function sumSpend<G extends SpendGroup = never>(
  db: Db,
  filter: SpendFilter,
  groupBy: G[] = [],
): Promise<SpendRow<G>[]> {
  const params: unknown[] = [];
  const where: string[] = ['TRUE'];
  const bind = (value: unknown) => `$${params.push(value)}`;
  if (filter.scope) where.push(`workspace=${bind(filter.scope.workspace)}`, `tenant=${bind(filter.scope.tenant)}`);
  if (filter.credential) where.push(`COALESCE(credential,'${demoCredentialId}')=${bind(filter.credential)}`);
  if (filter.actorId) where.push(`actor_id=${bind(filter.actorId)}`);
  if (filter.actorIds) where.push(`actor_id = ANY(${bind(filter.actorIds)})`);
  if (filter.teamId) where.push(`team_id=${bind(filter.teamId)}`);
  if (filter.runId) where.push(`run_id=${bind(filter.runId)}`);
  if (filter.from) where.push(`created_at>=${bind(filter.from)}`);
  if (filter.to) where.push(`created_at<${bind(filter.to)}`);
  const groups = groupBy.join(',');
  const sql = `SELECT ${groups ? groups + ',' : ''}
      COALESCE(sum(actual) FILTER (WHERE status IN ('settled','reconciled')),0) settled,
      COALESCE(sum(amount) FILTER (WHERE status='held'),0) held,
      COALESCE(sum(amount) FILTER (WHERE status='uncertain'),0) uncertain
    FROM reservations WHERE ${where.join(' AND ')}${groups ? ' GROUP BY ' + groups : ''}`;
  return (await db.query(sql, params)).rows.map(({ settled, held, uncertain, ...groups }) => ({
    ...groups,
    settledUsd: Number(settled),
    heldUsd: Number(held),
    uncertainUsd: Number(uncertain),
  }));
}

/** Spend that counts against a layer. */
export async function layerSpend(db: Db, actor: Actor, layer: Layer): Promise<LayerSpend> {
  const period = { from: layer.periodStart, to: layer.periodEnd };
  const filter: SpendFilter =
    layer.scope === 'credential'
      ? { credential: layer.subjectId, ...period }
      : {
          scope: actor,
          ...(layer.scope === 'user' && { actorId: layer.subjectId }),
          ...(layer.scope === 'team' && { teamId: layer.subjectId }),
          ...(layer.scope === 'firing' && { runId: layer.subjectId }),
          ...period,
        };
  const [row] = await sumSpend(db, filter);
  return { settledUsd: row.settledUsd, heldUsd: row.heldUsd, uncertainUsd: row.uncertainUsd };
}

export const spentTotal = (spend: LayerSpend) => spend.settledUsd + spend.heldUsd + spend.uncertainUsd;

/** What a person is told when a layer refuses. The credential layer keeps its established message. */
export function exhaustedMessage(layer: Layer) {
  if (layer.scope === 'firing') return 'This scheduled run reached its budget cap per firing.';
  if (layer.scope === 'user') return 'Your monthly AI budget is used up. Ask your administrator.';
  if (layer.scope === 'team') return 'Your team’s monthly AI budget is used up. Ask your administrator.';
  if (layer.scope === 'workspace') return 'The workspace’s monthly AI budget is used up. Ask your administrator.';
  return 'Cumulative dispatch budget exhausted';
}
