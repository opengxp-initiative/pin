import { z } from 'zod';
import { adminReader, adminWriter } from './admin-guard.ts';
import { Context } from './context.ts';
import { requireValue } from './store.ts';
import type { TrailAnchors } from './trail-anchors.ts';

const ON_DEMAND_GAP_MS = 60_000;
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) });

/**
 * Signed Trail anchors, on-demand anchoring and chain verification: full administrators and the quality area, since
 * Trail integrity is what quality reviews (IQ-TRAIL, OQ-TRAIL).
 */
export function trailAnchorRoutes(c: Context, anchors: TrailAnchors) {
  const app = c.app;
  app.get('/api/v1/admin/trail/anchors', async req => {
    const actor = await adminReader(c, req, 'quality');
    const { limit } = listQuery.parse(req.query);
    const config = anchors.config;
    return {
      configured: anchors.enabled,
      keyId: config?.signer.keyId ?? null,
      publicKey: config?.signer.publicPem ?? null,
      signer: config?.signer.mode ?? null,
      intervalMs: config?.intervalMs ?? null,
      tsaUrl: config?.signer.tsaUrl ?? null,
      anchors: anchors.enabled ? await anchors.list(actor.workspace, limit) : [],
    };
  });
  app.post('/api/v1/admin/trail/anchors', async req => {
    const { actor, body } = await adminWriter(c, req, {}, 'quality');
    requireValue(anchors.enabled, 'Trail anchoring is not configured on this server', 409);
    // Bounds TSA traffic; evidence-export anchors make no TSA call and do not count.
    const latest = (await anchors.list(actor.workspace, 20)).find(a => a.trigger === 'on-demand');
    requireValue(
      !latest || Date.now() - Date.parse(latest.anchoredAt) >= ON_DEMAND_GAP_MS,
      'An anchor was written less than a minute ago',
      429,
    );
    // The request is itself recorded first, so the new anchor covers it.
    await c.store.event(actor, 'trail.anchor-requested', { reason: body.reason });
    const anchor = (await anchors.anchorWorkspace(actor, 'on-demand'))!;
    return {
      ...JSON.parse(anchor.statement),
      statement: anchor.statement,
      signature: anchor.signature,
      tsa: anchor.tsa,
    };
  });
  app.get('/api/v1/admin/trail/verify', async req => {
    const actor = await adminReader(c, req, 'quality');
    requireValue(anchors.enabled, 'Trail anchoring is not configured on this server', 409);
    return anchors.verify(actor.workspace);
  });
}
