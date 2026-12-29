import type pg from 'pg';
import { isSealed, type ContentCrypto } from './crypto.ts';

type Db = pg.Pool | pg.PoolClient;
type Data = Record<string, any>;
type Scope = { workspace: string; tenant: string };

/**
 * What is encrypted: ordinary chat content only. Controlled records (sources, drafts, approvals, evidence, controlled
 * runs and their Trail events) stay plaintext under retention; users cannot crypto-shred them.
 */
const RUN_FIELDS = ['input', 'output', 'partialOutput', 'modelInput', 'inferenceInput', 'sessionEntries'];

/** Trail payload fields that carry chat text, by event type. Everything else in an event is metadata. */
const EVENT_FIELDS: Record<string, string[]> = {
  'run.created': ['input'],
  'run.completed': ['output'],
  'run.cancelled': ['output'],
  'run.resumed': ['partialOutput'],
  text_delta: ['delta'],
  turn_end: ['message', 'toolResults'],
  agent_end: ['messages'],
  tool_execution_start: ['args'],
  tool_execution_end: ['args', 'result'],
};

export const isSealableEvent = (type: string) => type in EVENT_FIELDS;
const ordinaryRun = (run: Data) => run.profile === 'ordinary';
const ordinaryConversation = (conversation: Data) => !conversation.mode || conversation.mode === 'chat';

/** The conversation whose key protects this record, or undefined when the record is not ordinary chat content. */
export function conversationOf(kind: string, data: Data): string | undefined {
  if (kind === 'run') return ordinaryRun(data) ? data.conversationId : undefined;
  if (kind === 'conversation') return ordinaryConversation(data) ? data.id : undefined;
  if (kind === 'idempotency') return ordinaryRun(data.result ?? {}) ? data.result.conversationId : undefined;
  return undefined;
}

const fieldsOf = (kind: string) => (kind === 'run' ? RUN_FIELDS : kind === 'conversation' ? ['title'] : ['result']);
const present = (value: unknown) => value !== undefined && value !== null && value !== '' && !isSealed(value);

/** True when a stored record still holds plaintext that sealing would encrypt (used by the legacy job). */
export function needsSealing(kind: string, data: Data) {
  if (!fieldsOf(kind).some(field => present(data[field]))) return false;
  const cid = conversationOf(kind, data);
  if (
    cid === undefined &&
    !(kind === 'run' && ordinaryRun(data)) &&
    !(kind === 'idempotency' && ordinaryRun(data.result ?? {})) &&
    !(kind === 'conversation' && ordinaryConversation(data))
  )
    return false;
  if (typeof cid !== 'string' || !cid) throw new Error('Legacy content has no valid conversation id');
  return true;
}

type LegacyRow = { workspace: string; tenant: string; kind: string; id: string };

/** Scan once. WITH HOLD lets the caller commit each rewrite on this connection.
 * Only candidate ids survive the scan, never the old content. Recheck under the row lock. */
export async function* legacyCandidates(client: pg.PoolClient) {
  await client.query(
    `DECLARE legacy_ids NO SCROLL CURSOR WITH HOLD FOR
      SELECT workspace,tenant,id,kind FROM records
      WHERE ((kind='run' AND data->>'profile'='ordinary')
        OR (kind='conversation' AND COALESCE(data->>'mode','') IN ('','chat'))
        OR (kind='idempotency' AND data#>>'{result,profile}'='ordinary'))
      AND EXISTS (
        SELECT 1 FROM unnest(CASE kind WHEN 'run' THEN $1::text[] WHEN 'conversation' THEN $2::text[] ELSE $3::text[] END) AS f
        WHERE data->f IS NOT NULL AND data->f NOT IN ('null'::jsonb,'""'::jsonb)
          AND (data->f->>'$sealed' IS DISTINCT FROM 'v1' OR jsonb_typeof(data->f->'ct') IS DISTINCT FROM 'string')
      )`,
    [fieldsOf('run'), fieldsOf('conversation'), fieldsOf('idempotency')],
  );
  try {
    for (;;) {
      const page = await client.query<LegacyRow>('FETCH FORWARD 256 FROM legacy_ids');
      if (!page.rows.length) return;
      yield* page.rows;
    }
  } finally {
    await client.query('CLOSE legacy_ids');
  }
}

export async function sealRecord(
  content: ContentCrypto | undefined,
  kind: string,
  data: Data,
  scope: Scope,
  client: Db,
): Promise<Data> {
  const cid = conversationOf(kind, data);
  if (!cid || !needsSealing(kind, data)) return data;
  if (!content) throw new Error('Content encryption is not configured for this store');
  const stored = { ...data };
  for (const field of fieldsOf(kind))
    if (present(data[field])) stored[field] = await content.seal(data[field], scope, cid, client);
  return stored;
}

/** Decrypts sealed fields in place. A destroyed key leaves `erased: true` and no content. */
export async function openRecord(
  content: ContentCrypto | undefined,
  kind: string,
  data: Data,
  workspace: string,
  client: Db,
): Promise<Data> {
  if (!['run', 'conversation', 'idempotency'].includes(kind)) return data;
  for (const field of fieldsOf(kind)) {
    const value = data[field];
    if (!isSealed(value)) continue;
    if (!content) throw new Error('Content encryption is not configured for this store');
    const opened = await content.open(value, workspace, client);
    if (opened.erased) {
      data.erased = true;
      // Text fields read as empty so clients keep their types; session state has no empty form.
      if (field === 'sessionEntries') delete data[field];
      else data[field] = field === 'result' ? { erased: true } : '';
    } else data[field] = opened.value;
  }
  return data;
}

/** Conversation ids of sealed fields, so a list read can load their keys in one query. */
export function sealedConversations(kind: string, rows: Data[]): string[] {
  const fields = fieldsOf(kind);
  return rows.flatMap(row => fields.map(field => row[field]).filter(isSealed)).map(sealed => sealed.cid);
}

/**
 * Event data carries what models and tools wrote (tool arguments, for one). A top-level value shaped like stored
 * ciphertext would be taken for it on every later read: reported as erased, or failing the integrity check of every
 * Trail page that holds it. Such a value is recorded as its JSON text instead, so only this module writes the marker.
 */
export function withoutForgedSeals<T>(data: T): T {
  if (!data || typeof data !== 'object' || !Object.values(data).some(isSealed)) return data;
  const literal = (value: unknown) => (isSealed(value) ? JSON.stringify(value) : value);
  if (Array.isArray(data)) return data.map(literal) as T;
  return Object.fromEntries(Object.entries(data).map(([field, value]) => [field, literal(value)])) as T;
}

export async function sealEventData(
  content: ContentCrypto | undefined,
  type: string,
  data: any,
  scope: Scope,
  cid: string,
  client: Db,
) {
  const fields = (EVENT_FIELDS[type] ?? []).filter(field => data && present(data[field]));
  if (!fields.length) return data;
  if (!content) throw new Error('Content encryption is not configured for this store');
  const stored = { ...data };
  for (const field of fields) stored[field] = await content.seal(data[field], scope, cid, client);
  return stored;
}

export async function openEventData(content: ContentCrypto | undefined, data: any, workspace: string, client: Db) {
  if (!data || typeof data !== 'object') return { data, erased: false };
  const opened: Data = { ...data };
  let erased = false;
  for (const [field, value] of Object.entries(data)) {
    if (!isSealed(value)) continue;
    if (!content) throw new Error('Content encryption is not configured for this store');
    const result = await content.open(value, workspace, client);
    erased ||= result.erased;
    opened[field] = result.erased ? null : result.value;
  }
  return { data: opened, erased };
}

export const sealedInEvents = (rows: { data: Data }[]) =>
  rows.flatMap(row => Object.values(row.data ?? {}).filter(isSealed)).map(sealed => sealed.cid);
