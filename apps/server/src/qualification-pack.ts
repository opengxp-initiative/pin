import type { Context } from './context.ts';
import { requireValue, type Actor, type Db, type RecordData, type Scope } from './store.ts';
import { checkManifestDigest, JCS_SHA256, jsonDigest } from './manifest-digest.ts';
import { QualificationStatus } from './qualification-status.ts';
import { headId, revisionId as modelRevisionId } from './registry-model.ts';
import { renderPackHtml } from './qualification-pack-html.ts';
import { renderPackPdf } from './qualification-pack-pdf.ts';
import { chainHead, chainLinkAt } from './trail-chain.ts';

const limitations = [
  'Results show behaviour on the frozen synthetic test sets only; they do not prove correctness on other inputs.',
  'Provider-hosted and alias routes cannot pin underlying weights; see each revision’s provenance kind.',
  'Hashes detect changes against the retained Trail; they do not prove immutable custody.',
  'Drift and edit-rate signals are not detected automatically; they are reviewed under the monitoring plan.',
];

/**
 * The use-case qualification pack: version history and approvals, Annex 22 record, bound model provenance,
 * frozen test sets, config-bound results, open reassessment triggers and Trail references. Its manifest digest
 * is retained in the Trail at export, the same way run evidence is, so a later copy can be verified.
 */
export class QualificationPack {
  constructor(private c: Context) {}

  async export(actor: Actor, usecaseId: string) {
    const { store } = this.c;
    return store.transaction(async tx => {
      // Hold the append lock so the records and the checkpoint describe one committed state.
      await store.lockChain(actor.workspace, tx);
      const status = await new QualificationStatus(this.c).view(actor, usecaseId, tx);
      const models = await this.models(actor, boundRoutes(status.versions), tx);
      const events = await packEvents(tx, actor.workspace);
      const checkpoint = await chainHead(tx, actor.workspace);
      const manifest = {
        version: 1,
        kind: 'pin.usecase-qualification-pack',
        digestScheme: JCS_SHA256,
        generatedAt: new Date().toISOString(),
        generatedBy: actor.id,
        ...status,
        models,
        trail: trailRefs(events, usecaseId, status, models),
        checkpoint: checkpoint ? { seq: checkpoint.seq, hash: checkpoint.hash } : null,
        limitations,
      };
      const manifestDigest = jsonDigest(manifest);
      await store.event(
        actor,
        'qualification.pack-exported',
        { usecaseId, manifestDigest, checkpoint: checkpoint?.hash ?? null },
        undefined,
        tx,
      );
      const pdf = await renderPackPdf(manifest, manifestDigest);
      return {
        manifest,
        manifestDigest,
        html: renderPackHtml(manifest, manifestDigest),
        pdfBase64: pdf.toString('base64'),
      };
    });
  }

  /**
   * Recomputes digest, HTML and Trail references against the retained Trail of the caller's workspace. HTML and PDF
   * are rendered only for a manifest this server exported, so a caller cannot make the server render arbitrary input.
   */
  async verify(actor: Actor, bundle: any) {
    const manifest = bundle?.manifest;
    requireValue(manifest?.kind === 'pin.usecase-qualification-pack', 'Not a qualification pack');
    const usecaseId = typeof manifest.usecase?.id === 'string' ? manifest.usecase.id : '';
    requireValue(await this.c.store.get('usecase', usecaseId, actor), 'Use case not found', 404);
    const { pool } = this.c.store;
    const digestCheck = checkManifestDigest(manifest, bundle.manifestDigest);
    const integrity = digestCheck.issues.length === 0;
    const events = await packEvents(pool, actor.workspace);
    const exported = events.some(
      e =>
        e.type === 'qualification.pack-exported' &&
        e.data?.usecaseId === usecaseId &&
        e.data?.manifestDigest === bundle.manifestDigest,
    );
    const issues = [...digestCheck.issues];
    const rendered = integrity && exported ? await renderedIssues(manifest, bundle) : { issues: [], pdfChecked: false };
    issues.push(...rendered.issues);
    const expected = await chainLinkAt(pool, actor.workspace, manifest.checkpoint?.seq);
    const checkpointMatch = Boolean(expected) && expected!.hash === manifest.checkpoint?.hash;
    if (!checkpointMatch) issues.push('Trusted retained checkpoint mismatch');
    const retained = trailRefs(
      events.filter(e => e.seq <= (manifest.checkpoint?.seq ?? 0)),
      usecaseId,
      manifest,
      manifest.models ?? [],
    );
    if (JSON.stringify(retained) !== JSON.stringify(manifest.trail ?? []))
      issues.push('Missing or altered Trail references');
    if (!exported) issues.push('Manifest does not match a retained export');
    return {
      valid: issues.length === 0,
      issues,
      pdfChecked: rendered.pdfChecked,
      digestScheme: digestCheck.scheme,
      trustedCheckpointMatch: checkpointMatch,
      retainedExportMatch: exported,
    };
  }

  /** Every retained revision of each bound route, with its decision state: the model provenance history. */
  private async models(scope: Scope, routes: string[], tx: Db) {
    const models = [];
    for (const route of routes) {
      const head = await this.c.store.get('model', headId(route), scope, tx);
      if (!head) continue;
      for (let version = 1; version <= head.latestVersion; version++) {
        const revision = await this.c.store.get('model-revision', modelRevisionId(route, version), scope, tx);
        if (revision)
          models.push({ ...revision, ...head.versions[version], current: head.approvedVersion === version });
      }
    }
    return models;
  }
}

function boundRoutes(versions: RecordData[]) {
  return [...new Set(versions.flatMap(v => (v.annex22?.configuration?.routes ?? []) as string[]))].sort();
}

/** The Trail events that make up this use case's qualification history; recomputed identically on verify. */
function trailRefs(events: RecordData[], usecaseId: string, status: RecordData, models: RecordData[]) {
  const testsets = new Set((status.testsets ?? []).map((t: RecordData) => t.id));
  const routes = new Set(models.map(m => m.route));
  return events
    .filter(e => {
      const data = e.data ?? {};
      if (e.type.startsWith('usecase.') || e.type.startsWith('qualification.'))
        return data.usecaseId === usecaseId && e.type !== 'qualification.pack-exported';
      if (e.type === 'testset.frozen') return testsets.has(data.id);
      return e.type.startsWith('model.') && !e.runId && routes.has(data.route);
    })
    .map(e => ({ seq: e.seq, type: e.type, actorId: e.actorId, createdAt: e.createdAt, hash: e.hash }));
}

async function renderedIssues(manifest: RecordData, bundle: RecordData) {
  const issues: string[] = [];
  if (renderPackHtml(manifest, bundle.manifestDigest) !== bundle.html)
    issues.push('Readable page does not match the manifest');
  const pdfChecked = typeof bundle.pdfBase64 === 'string';
  if (pdfChecked && (await renderPackPdf(manifest, bundle.manifestDigest)).toString('base64') !== bundle.pdfBase64)
    issues.push('PDF does not match the manifest');
  return { issues, pdfChecked };
}

/**
 * Only the event types `trailRefs` and the export check look at, read straight from the Trail. None of these types
 * carries sealed chat text (see @pin/content-crypto/sealing), so the stored data is the plaintext and nothing is decrypted.
 */
async function packEvents(db: Db, workspace: string): Promise<RecordData[]> {
  const rows = (
    await db.query(
      `SELECT seq,run_id,actor_id,type,data,created_at,hash FROM events WHERE workspace=$1
        AND (type LIKE 'usecase.%' OR type LIKE 'qualification.%' OR type LIKE 'model.%' OR type='testset.frozen')
        ORDER BY seq`,
      [workspace],
    )
  ).rows;
  return rows.map(row => ({
    seq: Number(row.seq),
    runId: row.run_id,
    actorId: row.actor_id,
    type: row.type,
    data: row.data,
    createdAt: row.created_at.toISOString(),
    hash: row.hash,
  }));
}
