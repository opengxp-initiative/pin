import { inkReply } from './ink-reply.ts';
import { z } from 'zod';
import { purposes } from '@pin/core';
import { Context } from './context.ts';
import { requireHumanWith } from './duties.ts';
import { defaultReviewSettings, TrailSummary, type ReviewSettings } from './audit-review-summary.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { datedDeactivations } from './audit-deactivations.ts';
import { renderReview } from './audit-review-render.ts';
import { sendHtml, zoneOf } from './evidence-render.ts';
import { namesOf } from './signed-record-routes.ts';
import { reviewPdf, sendPdf } from './pdf-render.ts';
import { id, requireValue, type Actor, type Db, type RecordData, type Scope, type Store } from './store.ts';
import { jsonDigest } from './manifest-digest.ts';

const DAY = 86_400_000;
const MAX_PERIOD_DAYS = 400;
const SETTINGS_ID = 'audit-review:settings';
const reason = z.string().trim().min(3).max(2000);
const isoInstant = z
  .string()
  .refine(v => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v, 'Use an ISO 8601 UTC instant');

const settingsBody = z
  .object({
    frequencyDays: z.number().int().min(1).max(366),
    authFailureThreshold: z.number().int().min(2).max(100),
    businessHours: z
      .object({
        startHour: z.number().int().min(0).max(23),
        endHour: z.number().int().min(1).max(24),
        days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
        timeZone: z
          .string()
          .min(1)
          .max(60)
          .refine(zone => zoneOf(zone) === zone, 'Unknown time zone'),
      })
      .strict()
      .refine(h => h.startHour < h.endHour, 'Business hours must end after they start'),
    reason,
    ...proofFields,
  })
  .strict();
const signBody = z
  .object({
    from: isoInstant,
    to: isoInstant,
    conclusion: z.enum(['remains-qualified', 'action-required', 'not-qualified']).optional(),
    summaryDigest: z.string().length(64),
    findings: z
      .array(
        z
          .object({
            severity: z.enum(['observation', 'deviation']),
            grade: z.enum(['minor', 'major', 'critical']).optional(),
            text: z.string().trim().min(3).max(2000),
          })
          .strict(),
      )
      .max(50)
      .default([]),
    reason,
    ...proofFields,
  })
  .strict();

/** The settings in force: stored values over the defaults. */
export async function readReviewSettings(
  store: Store,
  scope: Scope,
  db: Db = store.pool,
): Promise<ReviewSettings & { version: number }> {
  const saved = await store.get('audit-review-settings', SETTINGS_ID, scope, db);
  return { ...defaultReviewSettings, ...(saved?.settings ?? {}), version: saved?.version ?? 0 };
}

const settingsOnly = ({ version: _version, ...settings }: ReviewSettings & { version: number }): ReviewSettings =>
  settings;

/**
 * Periodic review of the Trail by a QA reviewer (EU Annex 11 section 9, PIC/S PI 041). The reviewer sees metadata only,
 * records findings, and signs the period off. Admins may read the outcome but never sign: the reviewer is independent
 * of the people whose changes are being reviewed.
 */
export function auditReviewRoutes(c: Context) {
  const { app, auth, store } = c;
  const reader = async (req: any) => {
    const actor = await auth.actor(req);
    requireHumanWith(actor, ['admin', 'qa'], 'QA reviewer or administrator role required');
    return actor;
  };
  const reviewer = async (req: any) => {
    const actor = await auth.actor(req);
    requireHumanWith(actor, ['qa'], 'QA reviewer role required');
    return actor;
  };

  app.get('/api/v1/audit-reviews', async req => {
    const actor = await reader(req);
    const reviews = (await store.list('audit-review', actor)).sort((a, b) => b.signedAt.localeCompare(a.signedAt));
    return {
      settings: await readReviewSettings(store, actor),
      status: await dueStatus(store, actor),
      reviews: reviews.map(listed),
    };
  });
  app.get('/api/v1/audit-reviews/settings', async req => readReviewSettings(store, await reader(req)));
  app.put('/api/v1/audit-reviews/settings', async req => {
    const actor = await reviewer(req);
    const { reason: why, password, proof, ...next } = settingsBody.parse(c.body(req));
    await auth.requireFreshAuth(actor, proofOf({ password, proof }), purposes.auditReviewSettings());
    return store.transaction(async tx => {
      const previous = await readReviewSettings(store, actor, tx);
      const version = previous.version + 1;
      await store.put('audit-review-settings', { id: SETTINGS_ID, settings: next, version }, actor, tx);
      await store.event(
        actor,
        'audit-review.settings-changed',
        { previous: settingsOnly(previous), settings: next, version, reason: why },
        undefined,
        tx,
      );
      return { ...next, version };
    });
  });
  app.get('/api/v1/audit-reviews/summary', async req => {
    const actor = await reviewer(req);
    const { from, to } = period(req.query);
    const summary = await summarise(c, actor, from, to);
    await store.event(actor, 'audit-review.inspected', {
      from: from.toISOString(),
      to: to.toISOString(),
      summaryDigest: jsonDigest(summary),
    });
    return { summary, summaryDigest: jsonDigest(summary) };
  });
  app.post('/api/v1/audit-reviews', async req => {
    const actor = await reviewer(req);
    const body = signBody.parse(c.body(req));
    requireValue(Date.parse(body.from) < Date.parse(body.to), 'The period must end after it starts');
    requireValue(Date.parse(body.to) <= Date.now(), 'The period must have ended');
    requireValue(
      Date.parse(body.to) - Date.parse(body.from) <= MAX_PERIOD_DAYS * DAY,
      `A period is at most ${MAX_PERIOD_DAYS} days`,
    );
    requireValue(
      body.findings.every(f => (f.severity === 'deviation' ? !body.conclusion || !!f.grade : !f.grade)),
      'Grade deviations when recording a qualification conclusion. Observations are informational.',
    );
    const fresh = await auth.requireFreshAuth(actor, proofOf(body), purposes.auditReviewSign(body.from, body.to));
    return store.transaction(async tx => {
      // Same lock as every Trail append, so the summary and the sign-off event describe one committed state.
      await store.lockChain(actor.workspace, tx);
      const summary = await summarise(c, actor, new Date(body.from), new Date(body.to), tx);
      const summaryDigest = jsonDigest(summary);
      requireValue(
        summaryDigest === body.summaryDigest,
        'The Trail changed since this summary was shown; reload it',
        409,
      );
      const open = summary.flags.filter(f => f.severity === 'attention');
      requireValue(!open.length || body.findings.length, 'Record a finding for the flagged items before signing', 400);
      const record = {
        id: id(),
        workspace: actor.workspace,
        from: body.from,
        to: body.to,
        summary,
        summaryDigest,
        findings: body.findings,
        ...(body.conclusion && {
          conclusion: body.conclusion,
          nextDue: new Date(
            Date.parse(body.to) + (await readReviewSettings(store, actor, tx)).frequencyDays * DAY,
          ).toISOString(),
        }),
        signedBy: actor.id,
        signedAt: new Date().toISOString(),
        meaning: 'Reviewed',
        reason: body.reason,
        freshAuth: fresh,
      };
      await store.put('audit-review', record, actor, tx);
      await store.event(
        actor,
        'audit-review.signed',
        {
          reviewId: record.id,
          from: body.from,
          to: body.to,
          summaryDigest,
          recordDigest: jsonDigest(record),
          findings: body.findings.length,
          attentionFlags: open.map(f => f.id),
          outcome: 'Reviewed',
          reason: body.reason,
          freshAuth: fresh,
          chainHead: summary.chain.headSeq,
        },
        undefined,
        tx,
      );
      return listed(record);
    });
  });
  app.get('/api/v1/audit-reviews/:id', async req => {
    const actor = await reader(req);
    return requireReview(store, actor, c.params(req).id);
  });
  app.get('/api/v1/audit-reviews/:id/report', async (req, reply) => {
    const actor = await reader(req);
    const record = await requireReview(store, actor, c.params(req).id);
    const trail = (
      await store.pool.query(
        `SELECT seq,hash,data->>'recordDigest' d FROM events WHERE workspace=$1 AND type='audit-review.signed' AND data->>'reviewId'=$2`,
        [actor.workspace, record.id],
      )
    ).rows[0];
    const names = await namesOf(c, actor, [record.signedBy]);
    const proof = { recordDigest: jsonDigest(record), trail };
    if ((req.query as RecordData)?.format === 'ink') {
      requireValue(record.conclusion && record.nextDue, 'Review has no signed qualification conclusion', 409);
      requireValue(trail?.d === proof.recordDigest, 'Signed review digest mismatch', 409);
      return inkReply(c, reply, 'audit-review', { record, proof });
    }
    const zone = zoneOf((req.query as RecordData)?.tz);
    return (req.query as RecordData)?.format === 'pdf'
      ? sendPdf(reply, await reviewPdf(record, proof, names, zone))
      : sendHtml(reply, renderReview(record, proof, names, zone));
  });
}

async function summarise(c: Context, actor: Actor, from: Date, to: Date, db: Db = c.store.pool) {
  const users = await c.store.list('user', actor);
  const inactive = new Set(users.filter(u => u.active === false).map(u => u.id as string));
  const settings = settingsOnly(await readReviewSettings(c.store, actor, db));
  return new TrailSummary(db, actor, settings, inactive, await datedDeactivations(db, actor.workspace)).build(from, to);
}

function period(query: unknown) {
  const q = z.object({ from: isoInstant, to: isoInstant }).parse(query);
  const from = new Date(q.from),
    to = new Date(q.to);
  requireValue(from < to, 'The period must end after it starts');
  requireValue(to.getTime() <= Date.now(), 'The period must have ended');
  requireValue(to.getTime() - from.getTime() <= MAX_PERIOD_DAYS * DAY, `A period is at most ${MAX_PERIOD_DAYS} days`);
  return { from, to };
}

async function requireReview(store: Store, actor: Actor, reviewId: string) {
  const record = await store.get('audit-review', reviewId, actor);
  requireValue(record && record.workspace === actor.workspace, 'Review not found', 404);
  return record;
}

const listed = (r: RecordData) => ({
  id: r.id,
  from: r.from,
  to: r.to,
  signedBy: r.signedBy,
  signedAt: r.signedAt,
  meaning: r.meaning,
  reason: r.reason,
  conclusion: r.conclusion,
  nextDue: r.nextDue,
  findings: r.findings?.length ?? 0,
  attentionFlags: r.summary?.flags?.filter((f: RecordData) => f.severity === 'attention').length ?? 0,
  summaryDigest: r.summaryDigest,
  chainVerified: r.summary?.chain?.verified,
});

/** When the next review is due and whether it is late, from the last signed period (or the first Trail event). */
export async function dueStatus(store: Store, scope: Scope) {
  const settings = await readReviewSettings(store, scope);
  const reviews = await store.list('audit-review', scope);
  const lastTo =
    reviews
      .map(r => r.to as string)
      .sort()
      .at(-1) ?? null;
  const baseline =
    lastTo ??
    (
      await store.pool.query('SELECT min(created_at) t FROM events WHERE workspace=$1', [scope.workspace])
    ).rows[0].t?.toISOString() ??
    null;
  const dueAt = baseline ? new Date(Date.parse(baseline) + settings.frequencyDays * DAY).toISOString() : null;
  return { lastReviewedTo: lastTo, dueAt, overdue: dueAt !== null && Date.parse(dueAt) < Date.now() };
}

/** One Trail event per missed due date. The notifier turns it into a notification for the QA reviewers. */
export async function raiseOverdueReview(store: Store, scope: Scope) {
  const status = await dueStatus(store, scope);
  if (!status.overdue) return;
  const key = `${status.lastReviewedTo ?? 'start'}:${status.dueAt}`;
  await store.transaction(async tx => {
    // Check-then-insert under a lock: concurrent notifier ticks (or replicas) would otherwise both raise it.
    await tx.query('SELECT pg_advisory_xact_lock(710007)');
    if (await store.get('audit-review-alert', key, scope, tx)) return;
    await store.put('audit-review-alert', { id: key, createdAt: new Date().toISOString() }, scope, tx);
    await store.event({ id: 'service', ...scope }, 'audit-review.overdue', status, undefined, tx);
  });
}
