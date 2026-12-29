import type { Db } from './store.ts';
import type { Deactivations } from './audit-review-summary.ts';

/**
 * SCIM (scim-users.ts) and an administrator (person-admin.ts) write these with `userId` in the event data; a deleted
 * user is deactivated and kept.
 */
const OFF = ['scim.user-deactivated', 'scim.user-deleted', 'user.deactivated'];
const ON = ['scim.user-reactivated', 'user.reactivated'];

/**
 * When each person was last deactivated, from the Trail alone. The latest event decides, so a person who was
 * deactivated and then reactivated has no entry. Only ids and times leave SQL.
 */
export async function datedDeactivations(db: Db, workspace: string): Promise<Deactivations> {
  const r = await db.query(
    `SELECT DISTINCT ON (data->>'userId') data->>'userId' user_id, seq, type, created_at
       FROM events WHERE workspace=$1 AND type=ANY($2) AND data->>'userId' IS NOT NULL
      ORDER BY data->>'userId', seq DESC`,
    [workspace, [...OFF, ...ON]],
  );
  const dated: Deactivations = new Map();
  for (const x of r.rows)
    if (OFF.includes(x.type))
      dated.set(x.user_id as string, { seq: Number(x.seq), at: (x.created_at as Date).toISOString() });
  return dated;
}
