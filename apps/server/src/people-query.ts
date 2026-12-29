import { z } from 'zod';
import { adminAreas } from './admin-areas.ts';
import { dutyRoles } from './duties.ts';
import { requireValue, type Actor } from './store.ts';
import type { Context } from './context.ts';
import { budgetsFor, type PersonBudget } from './people-budget.ts';

export const personQuery = z
  .object({
    query: z.string().trim().max(100).optional(),
    role: z.enum(['employee', 'reviewer', 'admin']).optional(),
    duty: z.enum(dutyRoles).optional(),
    area: z.enum(adminAreas).optional(),
    team: z.string().max(100).optional(),
    status: z.enum(['active', 'inactive', 'all']).default('all'),
    cursor: z.string().max(400).optional(),
    budget: z.enum(['0', '1']).default('0'),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
type PersonQuery = z.infer<typeof personQuery>;

export interface PersonRow {
  id: string;
  name: string;
  role: string;
  roles: string[];
  adminAreas: string[];
  active: boolean;
  scimManaged: boolean;
  linked: boolean;
  budget?: PersonBudget;
}

/** One page of people, by SQL over plaintext fields only: nothing is decrypted and apps are never listed. */
export async function listPeople(c: Context, actor: Actor, q: PersonQuery) {
  const params: unknown[] = [actor.workspace, actor.tenant];
  const bind = (value: unknown) => `$${params.push(value)}`;
  const where = [`r.kind='user'`, 'r.workspace=$1', 'r.tenant=$2', `COALESCE(r.data->>'kind','')<>'api'`];
  if (q.query) {
    const like = bind(`%${q.query.toLowerCase().replace(/[\\%_]/g, m => '\\' + m)}%`);
    where.push(`(lower(r.data->>'name') LIKE ${like} OR lower(r.id) LIKE ${like})`);
  }
  if (q.role) where.push(`r.data->>'role'=${bind(q.role)}`);
  if (q.duty) where.push(`r.data->'roles' @> jsonb_build_array(${bind(q.duty)}::text)`);
  // A full administrator holds every area.
  if (q.area)
    where.push(`(r.data->>'role'='admin' OR r.data->'adminAreas' @> jsonb_build_array(${bind(q.area)}::text))`);
  if (q.team) where.push(inTeam(bind(q.team)));
  if (q.status !== 'all') where.push(`COALESCE((r.data->>'active')::boolean,false)=${q.status === 'active'}`);
  const filters = where.join(' AND ');
  const total = Number(
    (await c.store.pool.query(`SELECT count(*) n FROM records r WHERE ${filters}`, params)).rows[0].n,
  );
  const after = q.cursor ? decodeCursor(q.cursor) : undefined;
  const keyset = after ? ` AND (lower(r.data->>'name'), r.id) > (${bind(after[0])}, ${bind(after[1])})` : '';
  const rows = (
    await c.store.pool.query(
      `SELECT r.id, lower(r.data->>'name') AS sortkey, r.data->>'name' AS name, r.data->>'role' AS role, r.data->'roles' AS roles,
              r.data->'adminAreas' AS areas, COALESCE((r.data->>'active')::boolean,false) AS active,
              COALESCE((r.data->>'scimManaged')::boolean,false) AS scim, r.data->>'personId' AS person
         FROM records r WHERE ${filters}${keyset}
        ORDER BY lower(r.data->>'name'), r.id LIMIT ${bind(q.limit + 1)}`,
      params,
    )
  ).rows;
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  const next = rows.length > q.limit && last ? encodeCursor([last.sortkey, last.id]) : undefined;
  const items = page.map(personRow);
  if (q.budget === '1' && items.length) {
    const budgets = await budgetsFor(
      c,
      actor,
      items.map(p => p.id),
    );
    for (const item of items) item.budget = budgets.get(item.id);
  }
  return { items, ...(next && { next }), total };
}

const inTeam = (team: string) =>
  `EXISTS (SELECT 1 FROM records m WHERE m.kind='team-membership' AND m.workspace=r.workspace
     AND m.id='membership:'||r.id AND m.data->'teamIds' @> jsonb_build_array(${team}::text))`;

function personRow(row: Record<string, any>): PersonRow {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    roles: row.roles ?? [],
    adminAreas: row.areas ?? [],
    active: row.active,
    scimManaged: row.scim,
    linked: Boolean(row.person) && row.person !== row.id,
  };
}

const encodeCursor = (key: [string, string]) => Buffer.from(JSON.stringify(key)).toString('base64url');

function decodeCursor(cursor: string): [string, string] {
  try {
    const key = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (Array.isArray(key) && key.length === 2 && key.every(part => typeof part === 'string')) return [key[0], key[1]];
  } catch {
    // Falls through to the refusal below.
  }
  requireValue(false, 'Invalid cursor');
  throw new Error('unreachable');
}
