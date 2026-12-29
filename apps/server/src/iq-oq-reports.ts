import { z } from 'zod';
import { chainHead } from './trail-chain.ts';
import { JCS_SHA256, jsonDigest } from './manifest-digest.ts';
import { Attestations, type Attestation } from './attestation.ts';
import type { Context } from './context.ts';
import type { FreshAuth } from './fresh-auth.ts';
import { QualificationWorkspaces } from './iq-oq-workspace.ts';
import { id, requireValue, type Actor, type RecordData } from './store.ts';

const requirementId = z.string().regex(/^(INV-\d{2}|M[0-5]-\d+|FR-\d{2})$/);
const observedValue = z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]);

export const checkSchema = z
  .object({
    id: z.string().regex(/^(IQ|OQ)-[A-Z0-9-]{2,40}$/),
    phase: z.enum(['IQ', 'OQ']),
    title: z.string().min(3).max(200),
    requirements: z.array(requirementId).max(20),
    status: z.enum(['pass', 'fail', 'not-run', 'info']),
    detail: z.string().max(2000),
    observed: z.record(z.string(), observedValue).optional(),
  })
  .strict();

/** What the customer-run IQ/OQ runner observed. The server records it; it cannot re-run the checks itself. */
export const reportSchema = z
  .object({
    runner: z
      .object({
        version: z.string().min(1).max(40),
        startedAt: z.string().max(40),
        finishedAt: z.string().max(40),
        baseUrl: z.string().max(300),
      })
      .strict(),
    qualificationWorkspace: z.string().max(40).nullable(),
    checks: z.array(checkSchema).min(1).max(100),
  })
  .strict();
export type IqOqReport = z.infer<typeof reportSchema>;
export type Check = z.infer<typeof checkSchema>;

export const recordMeaning = 'Recorded installation and operational qualification results';

export function verdictOf(checks: Check[]) {
  const counts = { pass: 0, fail: 0, notRun: 0, info: 0 };
  for (const check of checks) counts[check.status === 'not-run' ? 'notRun' : check.status]++;
  const verdict = counts.fail ? 'fail' : counts.notRun ? 'incomplete' : 'pass';
  return { verdict, counts };
}

/** Trail events that may attest a report: the recording itself, or a later retry when signing it failed. */
const ATTESTING = ['iq-oq.recorded', 'iq-oq.attested'];

/**
 * Records an IQ/OQ result: an immutable `iq-oq-report` record and an `iq-oq.recorded` Trail event carrying the
 * result digest, committed together. Only then is that event's head signed; a failed signature leaves the report
 * recorded and is retried with `attest`, which writes and signs an `iq-oq.attested` event.
 */
export class IqOqReports {
  private attestations: Attestations;

  constructor(private c: Context) {
    this.attestations = new Attestations(c);
  }

  async record(actor: Actor, report: IqOqReport, reason: string, fresh: FreshAuth) {
    const corroboration = report.qualificationWorkspace
      ? await this.corroborate(actor, report.qualificationWorkspace)
      : null;
    const resultDigest = jsonDigest(report);
    const corroborationDigest = jsonDigest(corroboration);
    const { verdict, counts } = verdictOf(report.checks);
    const reportId = id();
    const done = await this.attestations.commit(actor, async tx => {
      const event = await this.c.store.event(
        actor,
        'iq-oq.recorded',
        {
          reportId,
          resultDigest,
          corroborationDigest,
          verdict,
          counts,
          qualificationWorkspace: report.qualificationWorkspace,
          reason,
        },
        undefined,
        tx,
      );
      const record = {
        id: reportId,
        workspace: actor.workspace,
        report,
        resultDigest,
        verdict,
        counts,
        corroboration,
        recordedBy: actor.id,
        recordedAt: event.createdAt,
        meaning: recordMeaning,
        reason,
        freshAuth: fresh,
        checkpoint: { seq: event.seq, hash: event.hash },
      };
      await this.c.store.put('iq-oq-report', record, actor, tx);
      return { value: record, event };
    });
    return {
      ...bundleOf(done.value, done.attestation),
      ...(done.failure && { attestationFailed: done.failure.message }),
    };
  }

  /** Signs a recorded report whose first signature failed. A report that is already signed is returned as is. */
  async attest(actor: Actor, reportId: string, reason: string) {
    const record = await this.c.store.get('iq-oq-report', reportId, actor);
    requireValue(record, 'IQ/OQ report not found', 404);
    requireValue(this.c.anchors.enabled, 'Trail anchoring is not configured on this server', 409);
    const existing = await this.attestations.find(actor, ATTESTING, 'reportId', reportId);
    if (existing) return bundleOf(record, existing);
    const signedDigest = bundleOf(record, null).manifestDigest;
    const done = await this.attestations.commit(actor, async tx => ({
      value: null,
      event: await this.c.store.event(
        actor,
        'iq-oq.attested',
        { reportId, resultDigest: record.resultDigest, manifestDigest: signedDigest, reason },
        undefined,
        tx,
      ),
    }));
    if (done.failure) throw done.failure;
    return bundleOf(record, done.attestation);
  }

  async list(actor: Actor) {
    return (await this.c.store.list('iq-oq-report', actor))
      .map(({ id, recordedAt, recordedBy, verdict, counts, resultDigest, report }) => ({
        id,
        recordedAt,
        recordedBy,
        verdict,
        counts,
        resultDigest,
        qualificationWorkspace: report.qualificationWorkspace,
      }))
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  }

  async bundle(actor: Actor, reportId: string) {
    const record = await this.c.store.get('iq-oq-report', reportId, actor);
    requireValue(record, 'IQ/OQ report not found', 404);
    return bundleOf(record, await this.attestations.find(actor, ATTESTING, 'reportId', reportId));
  }

  /** Server-side facts about the qualification workspace: its Trail by event type, head and anchor verification. */
  private async corroborate(actor: Actor, workspace: string) {
    await new QualificationWorkspaces(this.c).owned(actor, workspace);
    const rows = (
      await this.c.store.pool.query(
        'SELECT type, count(*)::int AS n FROM events WHERE workspace=$1 GROUP BY type ORDER BY type',
        [workspace],
      )
    ).rows;
    const head = await chainHead(this.c.store.pool, workspace);
    const chain = this.c.anchors.enabled ? await this.c.anchors.verify(workspace) : null;
    return {
      workspace,
      eventTypes: Object.fromEntries(rows.map(r => [r.type, r.n])),
      head: head ?? null,
      chainVerified: chain ? chain.valid : null,
      chainIssues: chain ? chain.issues.slice(0, 10) : [],
    };
  }
}

/**
 * The evidence bundle: manifest, its RFC 8785 digest and the attestation that authenticates it offline. Format v1
 * records (before 16 November 2026) kept a pre-commit anchor inside the record and stay as they were recorded.
 */
export function bundleOf(record: RecordData, attestation: Attestation | null) {
  const version = 'anchor' in record ? 1 : 2;
  const manifest: RecordData = { version, kind: 'pin.iq-oq', digestScheme: JCS_SHA256, ...record };
  return { manifest, manifestDigest: jsonDigest(manifest), attestation };
}
