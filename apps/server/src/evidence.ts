import { inkReply } from './ink-reply.ts';
import type pg from 'pg';
import { Attestations, authenticateBundle, EVIDENCE_FORMAT } from './attestation.ts';
import { Context } from './context.ts';
import { requireValue, type Actor, type RecordData } from './store.ts';
import { verifyBundle } from './documents.ts';
import { JCS_SHA256, jsonDigest } from './manifest-digest.ts';
import { canOpenRun } from './access.ts';
import { evidenceReply } from './signed-record-routes.ts';
import { uploadBody } from './body-limits.ts';
import { chainHead, chainLinkAt } from './trail-chain.ts';

export function evidenceRoutes(c: Context) {
  new EvidenceRoutes(c).routes();
}

class EvidenceRoutes {
  constructor(private c: Context) {}

  routes() {
    const app = this.c.app;
    app.get('/api/v1/runs/:id/evidence', async (req, reply) => {
      const bundle = await this.exportEvidence(req);
      if ((req.query as RecordData)?.format === 'ink') return inkReply(this.c, reply, 'run', bundle);
      return ['html', 'pdf'].includes((req.query as any)?.format) ? evidenceReply(this.c, req, reply, bundle) : bundle;
    });
    app.post('/api/v1/evidence/verify', uploadBody, req => this.verifyEvidence(req));
  }

  /**
   * Builds the manifest under the chain lock and commits an `evidence.exported` event naming its digest; then the
   * signer signs that committed event. The attestation beside the manifest lets it be authenticated offline.
   */
  private async exportEvidence(req: any) {
    const c = this.c;
    const { actor, run } = await c.run(req, 'evidence:read');
    requireValue(!run.private, 'Private chats are not kept and have no evidence export', 409);
    const done = await new Attestations(c).commit(actor, async tx => {
      // Hold the append lock so records and the checkpoint describe one committed state.
      await this.c.store.lockChain(actor.workspace, tx);
      const bundle = await this.assemble(actor, run, tx);
      const event = await c.store.event(
        actor,
        'evidence.exported',
        {
          purpose: actor.id === run.actorId ? 'owner-work' : 'assigned-controlled-review',
          checkpoint: bundle.manifest.checkpoint?.hash,
          manifestDigest: bundle.manifestDigest,
        },
        run.id,
        tx,
      );
      return { value: bundle, event };
    });
    // The export event is committed either way; a new export attests afresh.
    if (done.failure) throw done.failure;
    return { ...done.value, attestation: done.attestation };
  }

  private async assemble(actor: Actor, run: RecordData, tx: pg.PoolClient) {
    const c = this.c;
    const snapshot = (await c.store.get('run', run.id, actor, tx))!;
    const sources = (await c.store.list('source', actor, tx)).filter(s => s.runId === run.id);
    const drafts = (await c.store.list('proposal', actor, tx)).filter(s => s.runId === run.id);
    const { artifacts, contents, gaps } = await this.readArtifacts(sources, drafts);
    const events = await c.store.events(actor.workspace, run.id, 0, tx);
    const commands = (await c.store.list('command', actor, tx)).filter(s => s.runId === run.id);
    const reservations = (
      await tx.query(
        'SELECT id,amount,actual,status,data FROM reservations WHERE run_id=$1 AND workspace=$2 AND tenant=$3',
        [run.id, actor.workspace, actor.tenant],
      )
    ).rows;
    const checkpoint = await chainHead(tx, actor.workspace);
    const erased = Boolean(snapshot.erased) || events.some(e => e.erased);
    const manifest = {
      version: EVIDENCE_FORMAT,
      digestScheme: JCS_SHA256,
      erased,
      checkpoint: checkpoint ? { seq: checkpoint.seq, hash: checkpoint.hash } : null,
      run: { ...snapshot, sessionEntries: undefined },
      sources,
      drafts,
      commands,
      reservations,
      events,
      contents: artifacts.map(a => ({ id: a.id, digest: a.digest })),
      gaps,
      limitations: [
        'Application permissions and backups protect retention; hashing alone is not immutability.',
        'Citations resolve snapshots; they do not prove claims.',
        'Model provider internals are not observed.',
      ],
    };
    return {
      manifest,
      manifestDigest: jsonDigest(manifest),
      contents,
      report: `# Pin Evidence\n\nRun ${run.id}\nState: ${snapshot.status}\nModel: ${snapshot.model}\nPolicy version: ${snapshot.config.version}\nSources: ${sources.length}\nProposals: ${drafts.length}\nCommands: ${commands.length}\nContent: ${erased ? 'erased under the retention policy; the Trail chain still verifies over the ciphertext' : 'present'}\nGaps: ${gaps.join(', ') || 'none detected'}\n\nInspect source content, decisions and receipts in manifest.`,
    };
  }

  private async readArtifacts(sources: any[], drafts: any[]) {
    const artifacts = [...sources, ...drafts].map(a => ({
      id: a.id,
      name: a.name ?? a.destination,
      digest: a.digest,
    }));
    for (const draft of drafts)
      if (draft.destinationArtifactDigest)
        artifacts.push({
          id: draft.id + ':before',
          name: draft.destination,
          digest: draft.destinationArtifactDigest,
        });
    const contents = [],
      gaps = [];
    for (const artifact of artifacts) {
      try {
        contents.push({ ...artifact, rawBase64: (await this.c.artifacts.read(artifact.digest)).toString('base64') });
      } catch {
        gaps.push(`Missing artifact ${artifact.id}`);
      }
    }
    return { artifacts, contents, gaps };
  }

  private async verifyEvidence(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'evidence:read');
    const bundle = c.body(req).bundle,
      result = verifyBundle(bundle),
      runId = bundle?.manifest?.run?.id;
    const run = await c.store.get('run', typeof runId === 'string' ? runId : '', actor);
    requireValue(run && run.workspace === actor.workspace && canOpenRun(actor, run), 'Evidence access denied', 403);
    // Only this run's events and the one checkpoint link are read; the rest of the Trail is never decrypted.
    const checkpoint = bundle.manifest.checkpoint,
      runEvents = await c.store.events(actor.workspace, runId);
    const expected = await chainLinkAt(c.store.pool, actor.workspace, checkpoint?.seq);
    const checkpointMatch = !!expected && expected.hash === checkpoint?.hash;
    if (!checkpointMatch) result.issues.push('Trusted retained checkpoint mismatch');
    const requiredEvents = runEvents.filter(e => e.seq <= (checkpoint?.seq ?? 0));
    // Identity and chain fields decide "missing or altered". Decrypted data is derived from the payload, and it
    // legitimately disappears when the conversation key is destroyed, so that case is reported as erased instead.
    if (JSON.stringify(requiredEvents.map(chainOf)) !== JSON.stringify((bundle.manifest.events ?? []).map(chainOf)))
      result.issues.push('Missing or altered retained run events');
    const erased = run.erased === true || requiredEvents.some(e => e.erased);
    const retainedExport = runEvents.find(
      e => e.type === 'evidence.exported' && e.data.manifestDigest === bundle.manifestDigest,
    );
    if (!retainedExport) result.issues.push('Manifest does not match a retained export');
    const anchored = await this.checkAnchors(bundle, actor.workspace);
    result.issues.push(...anchored.issues);
    result.valid = result.issues.length === 0;
    return {
      ...result,
      erased,
      trustedCheckpointMatch: checkpointMatch,
      retainedExportMatch: !!retainedExport,
      anchorCheck: anchored.summary,
    };
  }

  /** Authenticates the bundle's manifest (v2) or its signed checkpoint (v1), and the stored chain against anchors. */
  private async checkAnchors(bundle: RecordData, workspace: string) {
    const anchors = this.c.anchors;
    if (!anchors.enabled) return { issues: [], summary: { configured: false } };
    const manifest = bundle.manifest;
    // A v1 manifest is not authenticated by its signatures; here its retained export event stands in for that.
    const signed = authenticateBundle(bundle, 'evidence', anchors.config!.signer.publicKey);
    const issues = [...signed.issues];
    const chain = await anchors.verify(workspace);
    if (!chain.valid) issues.push('Trail does not verify against its signed anchors');
    return {
      issues,
      summary: {
        configured: true,
        format: signed.format,
        manifestAuthenticated: signed.authenticated,
        bundleAnchored: Boolean(signed.anchor),
        chainValid: chain.valid,
        anchorsChecked: chain.anchorsChecked,
        latestAnchor: chain.latestAnchor,
      },
    };
  }
}

const chainOf = ({ seq, runId, actorId, type, createdAt, prevHash, hash, payload }: RecordData) => ({
  seq,
  runId,
  actorId,
  type,
  createdAt,
  prevHash,
  hash,
  payload,
});
