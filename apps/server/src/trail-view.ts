import type { RecordData, Store } from './store.ts';

export const TRAIL_DEFAULT_LIMIT = 200;
export const TRAIL_MAX_LIMIT = 500;

// Invariant 9: an admin sees other actors' non-run events only when they are
// governance changes. Logins, document names, request admissions and the like
// stay private to their actor.
const GOVERNANCE =
  /^(policy\.updated|usecase\..+|api-key\.created|access\.revoked|user\.(deactivated|reactivated)|delegation\.(created|revoked)|webhook\.(created|secret-rotated)|workspace\.created|device\.paired|grant\..+|testset\.frozen|budget\..+|privacy\.rules-changed|trail\.anchor-requested|content\.kek\..+)$/;

// Free-text fields (reason, label, input, names of documents) are never shown to others.
const SAFE_DATA_KEYS = [
  'id',
  'version',
  'status',
  'scopes',
  'actorId',
  'deviceId',
  'grantId',
  'expiresAt',
  'target',
  'userId',
  'events',
  'cursor',
  'destination',
  'policy',
  'previous',
  'workspaceId',
  // KEK rotation: fingerprints and counts only.
  'rotationId',
  'kekId',
  'toKekId',
  'fromKekIds',
  'pending',
  'rewrapped',
  'remaining',
];

export function visibleTrailEvent(event: RecordData, viewer: RecordData): RecordData | undefined {
  if (event.actorId === viewer.id) return event;
  if (event.runId || viewer.role !== 'admin' || !GOVERNANCE.test(event.type)) return undefined;
  const { seq, runId, actorId, type, createdAt } = event;
  return { seq, runId, actorId, type, createdAt, data: pick(event.data) };
}

export function trailPage(query: RecordData) {
  const after = Number(query.after ?? 0);
  const limit = Number(query.limit ?? TRAIL_DEFAULT_LIMIT);
  if (!Number.isSafeInteger(after) || after < 0)
    throw Object.assign(new Error('Invalid trail cursor'), { statusCode: 400 });
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > TRAIL_MAX_LIMIT)
    throw Object.assign(new Error(`limit must be between 1 and ${TRAIL_MAX_LIMIT}`), { statusCode: 400 });
  return { after, limit };
}

function pick(data: unknown) {
  if (!data || typeof data !== 'object') return {};
  return Object.fromEntries(Object.entries(data).filter(([key]) => SAFE_DATA_KEYS.includes(key)));
}

const SQL_PAGE = 500;
const MAX_SQL_PAGES = 20;

/**
 * Visibility is decided after the read, so keep paging until `limit` visible rows
 * are found, the Trail ends, or the page budget is spent (the client resumes from the last row).
 */
export async function readTrail(store: Store, viewer: RecordData, after: number, limit: number, pageSize = SQL_PAGE) {
  const visible: RecordData[] = [];
  let cursor = after;
  for (let page = 0; page < MAX_SQL_PAGES && visible.length < limit; page++) {
    const rows = await store.events(viewer.workspace, undefined, cursor, undefined, pageSize);
    for (const row of rows) {
      const shown = visibleTrailEvent(row, viewer);
      if (shown) visible.push(shown);
      if (visible.length >= limit) break;
    }
    if (rows.length < pageSize) break;
    cursor = rows[rows.length - 1].seq;
  }
  return visible;
}
