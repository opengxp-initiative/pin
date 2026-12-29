import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Context } from './context.ts';
import { renderDecision, renderEvidence, sendHtml, zoneOf } from './evidence-render.ts';
import { decisionPdf, evidencePdf, sendPdf } from './pdf-render.ts';
import type { RecordData } from './store.ts';

const wantsPdf = (req: FastifyRequest) => (req.query as RecordData)?.format === 'pdf';

/** Printed names for the users who signed. A name that no longer resolves falls back to the id, which is always kept. */
export async function namesOf(c: Context, scope: RecordData, ids: Iterable<string | undefined>) {
  const names = new Map<string, string>();
  for (const id of new Set([...ids].filter((i): i is string => !!i)))
    names.set(id, (await c.store.get('user', id, scope as any))?.name ?? id);
  return names;
}

/** HTML or PDF for an evidence bundle that `exportEvidence` just recorded. Authority was checked by the export itself. */
export async function evidenceReply(c: Context, req: FastifyRequest, reply: FastifyReply, bundle: RecordData) {
  const actor = await c.auth.actor(req, 'evidence:read');
  const zone = zoneOf((req.query as RecordData)?.tz);
  const names = await namesOf(
    c,
    actor,
    (bundle.manifest.drafts ?? []).map((d: RecordData) => d.reviewedBy),
  );
  return wantsPdf(req)
    ? sendPdf(reply, await evidencePdf(bundle, names, zone))
    : sendHtml(reply, renderEvidence(bundle, names, zone));
}

/** GET /proposals/:id/signed-record: one decision in reading form. Same access as reading the proposal. */
export function signedRecordRoutes(c: Context) {
  c.app.get('/api/v1/proposals/:id/signed-record', async (req, reply) => {
    const { actor, proposal } = await c.proposal(req, 'runs:read');
    const names = await namesOf(c, actor, [proposal.reviewedBy]);
    const zone = zoneOf((req.query as RecordData)?.tz);
    return wantsPdf(req)
      ? sendPdf(reply, await decisionPdf(proposal, names, zone))
      : sendHtml(reply, renderDecision(proposal, names, zone));
  });
}
