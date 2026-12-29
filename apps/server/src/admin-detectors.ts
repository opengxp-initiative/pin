import type { Context } from './context.ts';
import type { Scope } from './store.ts';
import { dueStatus } from './audit-review.ts';
import { budgetFinding } from './admin-budget-finding.ts';

export interface Attention {
  id: string;
  severity: 'action' | 'info';
  title: string;
  detail: string;
  page: string;
}
export interface Finding {
  counts?: Record<string, number>;
  attention?: Attention[];
  status?: Record<string, string>;
}
/** One cheap check for one console page; it runs only when the caller may open that page. */
export interface Detector {
  pages: string[];
  run(c: Context, scope: Scope): Promise<Finding>;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const DAY = 86_400_000;

export const detectors: Detector[] = [
  { pages: ['people'], run: peopleFinding },
  { pages: ['audit-review'], run: auditFinding },
  { pages: ['budgets'], run: budgetFinding },
  { pages: ['usecases'], run: (c, s) => waitingFinding(c, s, 'usecase') },
  { pages: ['models'], run: (c, s) => waitingFinding(c, s, 'model') },
  { pages: ['api-keys'], run: keysFinding },
  { pages: ['email'], run: emailFinding },
  { pages: ['mcp'], run: mcpFinding },
];

async function count(c: Context, sql: string, params: unknown[]): Promise<number> {
  return Number((await c.store.pool.query(sql, params)).rows[0].n);
}

async function peopleFinding(c: Context, scope: Scope): Promise<Finding> {
  const people = await count(
    c,
    `SELECT count(*) n FROM records WHERE kind='user' AND workspace=$1 AND tenant=$2
       AND COALESCE(data->>'kind','')<>'api' AND data->>'active'='true'`,
    [scope.workspace, scope.tenant],
  );
  return { counts: { people }, status: { people: plural(people, 'person', 'people') } };
}

async function auditFinding(c: Context, scope: Scope): Promise<Finding> {
  const due = await dueStatus(c.store, scope);
  const status = { 'audit-review': due.overdue ? 'Overdue' : 'Up to date' };
  if (!due.overdue) return { counts: { auditOverdue: 0 }, status };
  const detail = `It was due on ${due.dueAt!.slice(0, 10)}. A quality reviewer signs the next review.`;
  const attention: Attention[] = [
    {
      id: 'audit-review-overdue',
      severity: 'action',
      title: 'The audit trail review is overdue',
      detail,
      page: 'audit-review',
    },
  ];
  return { counts: { auditOverdue: 1 }, attention, status };
}

/** Use cases or model routes with a version awaiting a decision. Heads keep one status per version. */
async function waitingFinding(c: Context, scope: Scope, kind: 'usecase' | 'model'): Promise<Finding> {
  const page = kind === 'usecase' ? 'usecases' : 'models';
  const n = await count(
    c,
    `SELECT count(*) n FROM records WHERE kind=$3 AND workspace=$1 AND tenant=$2
       AND EXISTS (SELECT 1 FROM jsonb_each(data->'versions') v WHERE v.value->>'status'='proposed')`,
    [scope.workspace, scope.tenant, kind],
  );
  const counts = { [kind === 'usecase' ? 'usecasesWaiting' : 'modelsWaiting']: n };
  const status = { [page]: n ? `${n} waiting` : 'Up to date' };
  if (!n) return { counts, status };
  const title =
    kind === 'usecase'
      ? `${plural(n, 'use case is', 'use cases are')} waiting for a decision`
      : `${plural(n, 'model route is', 'model routes are')} waiting for a decision`;
  const detail =
    kind === 'usecase' ? 'Approve or reject the proposed version.' : 'Approve or reject the proposed route.';
  return { counts, status, attention: [{ id: `${kind}-waiting`, severity: 'action', title, detail, page }] };
}

async function keysFinding(c: Context, scope: Scope): Promise<Finding> {
  const now = Date.now();
  const n = await count(
    c,
    `SELECT count(*) n FROM records WHERE kind='credential' AND workspace=$1 AND tenant=$2
       AND data->>'kind'='api' AND COALESCE(data->>'revoked','false')<>'true'
       AND (data->>'expiresAt')::bigint BETWEEN $3 AND $4`,
    [scope.workspace, scope.tenant, now, now + 7 * DAY],
  );
  const status: Record<string, string> = n ? { 'api-keys': `${n} expiring` } : {};
  if (!n) return { counts: { keysExpiring: 0 }, status };
  const title = `${plural(n, 'API key expires', 'API keys expire')} within 7 days`;
  const detail = 'The integration stops working when the key ends. Create a new key and revoke the old one.';
  return {
    counts: { keysExpiring: n },
    status,
    attention: [{ id: 'keys-expiring', severity: 'action', title, detail, page: 'api-keys' }],
  };
}

async function emailFinding(c: Context, scope: Scope): Promise<Finding> {
  const provider = await c.store.get('email-provider', 'email:provider', scope);
  const uncertain = await count(
    c,
    `SELECT count(*) n FROM records WHERE kind='email-outbox' AND workspace=$1 AND tenant=$2 AND data->>'status'='uncertain'`,
    [scope.workspace, scope.tenant],
  );
  const attention: Attention[] = [];
  if (uncertain)
    attention.push({
      id: 'email-uncertain',
      severity: 'action',
      title: `${plural(uncertain, 'email delivery has', 'email deliveries have')} an uncertain outcome`,
      detail: 'Pin could not tell whether the mail was sent. Check with the recipient, then resend if needed.',
      page: 'email',
    });
  if (!provider)
    attention.push({
      id: 'email-not-set-up',
      severity: 'info',
      title: 'Email is not set up',
      detail: 'People are notified inside Pin only until an email provider is configured.',
      page: 'email',
    });
  const label = !provider ? 'Not set up' : provider.enabled ? 'On' : 'Off';
  return {
    counts: { uncertainEmails: uncertain },
    attention,
    status: { email: uncertain ? `${uncertain} uncertain` : label },
  };
}

async function mcpFinding(c: Context, scope: Scope): Promise<Finding> {
  const on = (await c.store.get('mcp-settings', 'mcp-settings', scope))?.enabled === true;
  return { status: { mcp: on ? 'On' : 'Off' } };
}
