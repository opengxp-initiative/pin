import { z } from 'zod';
import { Context } from './context.ts';
import { id, digest, requireValue } from './store.ts';
import { canOpenRun } from './access.ts';
import { extract, completeness } from './documents.ts';
import { chunkText } from './chunker.ts';
import type { Extracted } from './extraction-client.ts';
import { evidenceRoutes } from './evidence.ts';
import { SourceIndex } from './source-index.ts';
import { Proposals } from './proposals.ts';
import { uploadBody } from './body-limits.ts';
export function documentRoutes(c: Context, proposals: Proposals) {
  new DocumentRoutes(c, proposals).routes();
  evidenceRoutes(c);
}

const clientTextInfo = {
  engine: 'client-text',
  version: 'unverified',
  ocrUsed: false,
  language: null,
  confidence: null,
  lowConfidence: false,
  pages: null,
};

class DocumentRoutes {
  constructor(
    private c: Context,
    private proposals: Proposals,
  ) {}

  routes() {
    const app = this.c.app;
    app.post('/api/v1/documents/extract', uploadBody, req => this.extractDocument(req));
    app.post('/api/v1/runs/:id/sources', uploadBody, req => this.addSource(req));
    app.get('/api/v1/sources/:id', req => this.getSource(req));
    app.post('/api/v1/runs/:id/search', req => this.search(req));
    app.post('/api/v1/runs/:id/analyze', req => this.analyze(req));
  }

  private async extractDocument(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'sources:write');
    const policy = await c.auth.policy(actor);
    requireValue(policy.tools.includes('documents.read'), 'Document read forbidden', 403);
    const b = z.object({ name: z.string().max(200), rawBase64: z.string().max(14 * 1024 * 1024) }).parse(c.body(req));
    const raw = Buffer.from(b.rawBase64, 'base64');
    await c.store.event(actor, 'document.extracted', { name: b.name, digest: digest(raw) });
    const { text, extraction, info } = await extract(b.name, raw, this.c.config.extraction);
    return { text, extraction, extractionInfo: info, digest: digest(raw) };
  }

  private async addSource(req: any) {
    const c = this.c;
    const { actor, run } = await c.ownRun(req, 'sources:write');
    await c.auth.authorize(actor, run, 'documents.read');
    const b = z
      .object({
        name: z.string().min(1).max(200),
        digest: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        text: z.string().max(200000).optional(),
        extraction: z.string().max(200).optional(),
        deviceId: z.string().optional(),
        grantId: z.string().optional(),
        relativePath: z.string().max(300).optional(),
        rawBase64: z
          .string()
          .max(14 * 1024 * 1024)
          .optional(),
      })
      .parse(c.body(req));
    if (b.deviceId || b.grantId) {
      requireValue(b.deviceId && b.grantId && b.relativePath, 'Incomplete device source');
      await c.grant(actor, b.deviceId, b.grantId);
      requireValue(actor.credentialKind === 'device', 'Device source requires native executor', 403);
    }
    const source = await this.buildSource(actor, run, b);
    await this.retainSource(actor, run, source);
    return source;
  }

  private async buildSource(actor: any, run: any, b: any) {
    const c = this.c;
    const raw = b.rawBase64 ? Buffer.from(b.rawBase64, 'base64') : Buffer.from(b.text ?? '');
    requireValue(raw.length > 0, 'Empty source');
    const hash = await c.artifacts.save(raw);
    requireValue(!b.digest || b.digest === hash, 'Source digest mismatch', 409);
    const extracted: Extracted = b.rawBase64
      ? await extract(b.name, raw, this.c.config.extraction)
      : { text: b.text ?? '', extraction: 'client-text/unverified', info: clientTextInfo };
    requireValue(
      extracted.text.length > 0 && extracted.text.length <= 200000,
      'No extractable text (a scanned PDF needs the OCR extraction service) or extraction too large',
    );
    const chunks = chunkText(hash, extracted.text, extracted.segments);
    const source = {
      ...b,
      text: extracted.text,
      extraction: extracted.extraction,
      extractionInfo: extracted.info,
      chunks,
      id: id(),
      runId: run.id,
      workspace: actor.workspace,
      digest: hash,
      rawBase64: undefined,
      provenance: b.deviceId ? 'paired-device-snapshot' : 'uploaded-snapshot',
      extractionDigest: digest(extracted.text),
    };
    return source;
  }

  private async retainSource(actor: any, run: any, source: any) {
    const c = this.c;
    await c.store.transaction(async tx => {
      await c.store.put('source', source, actor, tx);
      await c.store.event(
        actor,
        'source.retained',
        {
          sourceId: source.id,
          name: source.name,
          digest: source.digest,
          extraction: source.extraction,
          extractionInfo: source.extractionInfo,
          provenance: source.provenance,
        },
        run.id,
        tx,
      );
    });
  }

  private async getSource(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'runs:read');
    const source = await c.store.get('source', c.params(req).id, actor);
    requireValue(source && source.workspace === actor.workspace, 'Source not found', 404);
    const run = await c.store.get('run', source.runId, actor);
    requireValue(run && canOpenRun(actor, run), 'Source access denied', 403);
    await c.auth.authorize(actor, run, 'documents.read');
    await c.store.event(
      actor,
      'source.inspected',
      { sourceId: source.id, purpose: actor.id === run.actorId ? 'owner-work' : 'assigned-controlled-review' },
      run.id,
    );
    return source;
  }

  private async search(req: any) {
    const c = this.c;
    const { actor, run } = await c.run(req);
    await c.auth.authorize(actor, run, 'documents.read');
    const query = z.string().min(2).max(300).parse(c.body(req).query);
    const sources = (await c.store.list('source', actor)).filter(s => s.runId === run.id);
    const matches = new SourceIndex(sources).search(query, 20);
    await c.store.event(actor, 'source.search', { query, count: matches.length }, run.id);
    return { matches };
  }

  private async analyze(req: any) {
    const c = this.c;
    const { actor, run } = await c.ownRun(req, 'proposals:write');
    await c.auth.authorize(actor, run, 'documents.analyze');
    const sources = (await c.store.list('source', actor)).filter(s => s.runId === run.id);
    requireValue(sources.length > 0, 'Retain a document source first');
    const b = c.body(req);
    const result = completeness(sources);
    const proposal = await this.proposals.create(actor, run, {
      kind: 'document',
      content: result.content,
      destination: b.destination ?? 'pin-draft.md',
      format: b.format ?? 'md',
      sourceIds: sources.map(s => s.id),
      deviceId: b.deviceId ?? sources[0].deviceId,
      grantId: b.grantId ?? sources[0].grantId,
      destinationDigest: b.destinationDigest ?? null,
      destinationContent: b.destinationContent,
    });
    await c.store.event(
      actor,
      'document.completeness',
      { report: result.report, findings: result.findings, proposalId: proposal.id },
      run.id,
    );
    return { report: result.report, findings: result.findings, proposal };
  }
}
