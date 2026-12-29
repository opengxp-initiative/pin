import type { EventType } from '@pin/core/events';
import type { GroupRules } from './group-policy.ts';
import { randomBytes } from 'node:crypto';
import type { Grants } from './group-grants.ts';
import { requireValue, type Db, type RecordData, type Scope, type Store } from './store.ts';

/** A group never lists more people than this; larger sets belong in separate groups. */
export const maxMembers = 10000;

export type Group = RecordData & {
  name: string;
  source: 'scim' | 'manual';
  externalId?: string | null;
  members: string[];
  grants: Grants;
  policy?: GroupRules;
};

export type GroupPage = { items: Group[]; next?: string; total: number };

/**
 * Group records of one workspace. A deleted group stays as a record without members or grants (records are never
 * deleted), and every read here skips it. Each write is one record plus one Trail event in the caller's transaction.
 */
export class Groups {
  constructor(private store: Store) {}

  /** Live groups ordered by name, keyset paged. `query` matches the name, case-insensitive. */
  async page(scope: Scope, options: { query?: string; cursor?: string; limit: number; source?: string }) {
    const after = decodeCursor(options.cursor);
    const filter = `kind='group' AND workspace=$1 AND tenant=$2 AND NOT data ? 'deletedAt'
      AND ($3::text IS NULL OR data->>'source'=$3) AND ($4::text IS NULL OR strpos(lower(data->>'name'), $4) > 0)`;
    const values = [scope.workspace, scope.tenant, options.source ?? null, options.query?.toLowerCase() || null];
    const { rows } = await this.store.pool.query(
      `SELECT id, data FROM records WHERE ${filter}
        AND ($5::text IS NULL OR (lower(data->>'name'), id) > ($5, $6)) ORDER BY lower(data->>'name'), id LIMIT $7`,
      [...values, after?.[0] ?? null, after?.[1] ?? null, options.limit + 1],
    );
    const total = (await this.store.pool.query(`SELECT count(*)::int AS n FROM records WHERE ${filter}`, values))
      .rows[0].n as number;
    const items = rows.slice(0, options.limit).map(row => row.data as Group);
    const last = items.at(-1);
    const next = rows.length > options.limit && last ? encodeCursor([last.name.toLowerCase(), last.id]) : undefined;
    return { items, next, total } as GroupPage;
  }

  async get(scope: Scope, id: string, tx?: Db): Promise<Group | undefined> {
    const group = await this.store.get('group', id, scope, tx);
    return group && !group.deletedAt ? (group as Group) : undefined;
  }

  /** The live group with this name, case-insensitive, optionally of one source. */
  async named(scope: Scope, name: string, tx: Db, source?: string) {
    const { rows } = await tx.query(
      `SELECT data FROM records WHERE kind='group' AND workspace=$1 AND tenant=$2 AND NOT data ? 'deletedAt'
        AND lower(data->>'name')=lower($3) AND ($4::text IS NULL OR data->>'source'=$4) LIMIT 1`,
      [scope.workspace, scope.tenant, name, source ?? null],
    );
    return rows[0]?.data as Group | undefined;
  }

  /** Names of the given users in this workspace, for one page of members. Apps never appear. */
  async people(scope: Scope, ids: string[], tx: Db = this.store.pool) {
    const { rows } = await tx.query(
      `SELECT id, data->>'name' AS name, coalesce((data->>'active')::boolean, false) AS active,
              coalesce((data->>'scimManaged')::boolean, false) AND NOT coalesce((data->>'scimDeleted')::boolean, false)
                AS scim
         FROM records WHERE kind='user' AND workspace=$1 AND tenant=$2 AND id = ANY($3::text[])
          AND data->>'kind' IS DISTINCT FROM 'api'`,
      [scope.workspace, scope.tenant, ids],
    );
    return new Map(rows.map(row => [row.id as string, row as { name: string; active: boolean; scim: boolean }]));
  }

  /**
   * One page of a group's members ordered by name then id, keyset paged. `query` matches name or id, case-insensitive.
   * Members whose user record is gone stay listed under their id, inactive.
   */
  async memberPage(scope: Scope, ids: string[], options: { query?: string; cursor?: string; limit: number }) {
    const after = decodeCursor(options.cursor);
    const wanted = options.query?.trim().toLowerCase();
    const like = wanted ? `%${wanted.replace(/[\\%_]/g, '\\$&')}%` : null;
    const key = `lower(coalesce(r.data->>'name', m.id))`;
    const { rows } = await this.store.pool.query(
      `SELECT m.id, coalesce(r.data->>'name', m.id) AS name, coalesce((r.data->>'active')::boolean, false) AS active
         FROM unnest($3::text[]) AS m(id)
         LEFT JOIN records r ON r.kind='user' AND r.workspace=$1 AND r.tenant=$2 AND r.id=m.id
          AND r.data->>'kind' IS DISTINCT FROM 'api'
        WHERE ($4::text IS NULL OR ${key} LIKE $4 OR lower(m.id) LIKE $4)
          AND ($5::text IS NULL OR (${key}, m.id) > ($5, $6))
        ORDER BY ${key}, m.id LIMIT $7`,
      [scope.workspace, scope.tenant, ids, like, after?.[0] ?? null, after?.[1] ?? null, options.limit + 1],
    );
    const items = rows.slice(0, options.limit) as { id: string; name: string; active: boolean }[];
    const last = items.at(-1);
    const next = rows.length > options.limit && last ? encodeCursor([last.name.toLowerCase(), last.id]) : undefined;
    return { items, next };
  }

  /** Writes the group and its Trail event. */
  async save(
    actor: RecordData,
    group: Group,
    type: Extract<EventType, `group.${string}`>,
    details: RecordData,
    tx: Db,
  ) {
    requireValue(group.members.length <= maxMembers, `A group lists at most ${maxMembers} people`, 409);
    const saved = { ...group, updatedAt: new Date().toISOString() };
    await this.store.put('group', saved, actor as Scope, tx);
    await this.store.event(actor, type, { groupId: group.id, ...details }, undefined, tx);
    return saved;
  }

  /** Keeps the record and its history; a deleted group grants nothing and lists no one. */
  async remove(actor: RecordData, group: Group, details: RecordData, tx: Db) {
    const removed = { ...group, members: [], grants: {}, deletedAt: new Date().toISOString(), deletedBy: actor.id };
    const counts = { members: group.members.length, source: group.source };
    return this.save(actor, removed, 'group.deleted', { ...counts, grants: group.grants, ...details }, tx);
  }

  static fresh(actor: RecordData, fields: Partial<Group> & { name: string; source: Group['source'] }): Group {
    return {
      id: 'group-' + randomBytes(8).toString('hex'),
      members: [],
      grants: {},
      createdAt: new Date().toISOString(),
      createdBy: actor.id,
      ...fields,
    };
  }
}

/** Adds and removes ids, keeping order stable and the list free of duplicates. */
export function changedMembers(current: string[], add: string[], remove: string[]) {
  const drop = new Set(remove);
  const kept = current.filter(id => !drop.has(id));
  const have = new Set(kept);
  const added = [...new Set(add)].filter(id => !have.has(id) && !drop.has(id));
  const removed = current.filter(id => drop.has(id));
  return { members: [...kept, ...added], added, removed };
}

const encodeCursor = (value: [string, string]) => Buffer.from(JSON.stringify(value)).toString('base64url');

function decodeCursor(cursor?: string): [string, string] | undefined {
  if (!cursor) return undefined;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(value) && value.length === 2 && value.every(v => typeof v === 'string')) return value as any;
  } catch {
    // Falls through to the error below.
  }
  requireValue(false, 'Invalid cursor');
}
