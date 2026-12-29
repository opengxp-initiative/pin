import { z } from 'zod';
import { adminReader } from './admin-guard.ts';
import { activityTypes, reasonOf, summarise, targetOf } from './admin-activity-summary.ts';
import type { Context } from './context.ts';
import type { Scope } from './store.ts';

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/)
  .refine(v => !Number.isNaN(Date.parse(v)), 'Invalid date');
const query = z.object({
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  type: z
    .string()
    .regex(/^[a-z0-9.-]{1,40}$/)
    .optional(),
  actor: z.string().min(1).max(100).optional(),
  from: date.optional(),
  to: date.optional(),
});

/** Administration changes from the Trail, newest first. Security-area holders and full administrators only. */
export function adminActivityRoutes(c: Context) {
  c.app.get('/api/v1/admin/activity', async req => {
    const actor = await adminReader(c, req, 'security');
    return activityPage(c, actor, query.parse(req.query));
  });
}

async function activityPage(c: Context, scope: Scope, q: z.infer<typeof query>) {
  const params: unknown[] = [scope.workspace, activityTypes];
  const where = ['workspace=$1', 'type = ANY($2)'];
  const bind = (value: unknown) => `$${params.push(value)}`;
  if (q.cursor) where.push(`seq<${bind(q.cursor)}`);
  if (q.type) where.push(`starts_with(type,${bind(q.type)})`);
  if (q.actor) where.push(`actor_id=${bind(q.actor)}`);
  if (q.from) where.push(`created_at>=${bind(q.from)}`);
  // A date without a time covers that whole day.
  if (q.to) where.push(`created_at<${bind(dayAfter(q.to))}`);
  const rows = (
    await c.store.pool.query(
      `SELECT seq,actor_id,type,data,created_at FROM events WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ${bind(q.limit + 1)}`,
      params,
    )
  ).rows;
  const page = rows.slice(0, q.limit);
  const names = await nameLookup(c, scope, page);
  const items = page.map(row => {
    const target = targetOf(row.data);
    return {
      seq: Number(row.seq),
      at: row.created_at.toISOString(),
      actorId: row.actor_id as string,
      actorName: names.get(row.actor_id) ?? row.actor_id,
      type: row.type as string,
      summary: summarise(row.type, row.data, target && names.get(target)),
      ...(target && { target }),
      ...(reasonOf(row.data) && { reason: reasonOf(row.data) }),
    };
  });
  return { items, ...(rows.length > q.limit && { next: String(items.at(-1)!.seq) }) };
}

const dayAfter = (value: string) =>
  value.includes('T') ? value : new Date(Date.parse(value) + 86_400_000).toISOString();

/** Names for the actors and for person targets on this page, in one query. */
async function nameLookup(c: Context, scope: Scope, rows: { actor_id: string; data: Record<string, unknown> }[]) {
  const ids = new Set<string>();
  for (const row of rows) {
    ids.add(row.actor_id);
    const target = targetOf(row.data);
    if (target) ids.add(target);
  }
  const found = await c.store.pool.query(
    `SELECT id,data->>'name' name FROM records WHERE kind='user' AND workspace=$1 AND tenant=$2 AND id = ANY($3)`,
    [scope.workspace, (scope as any).tenant, [...ids]],
  );
  return new Map<string, string>(found.rows.filter(r => r.name).map(r => [r.id, r.name]));
}
