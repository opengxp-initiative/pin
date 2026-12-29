import type { Context } from './context.ts';
import { requireValue, type Scope } from './store.ts';
import { openablePages } from './admin-overview-pages.ts';
import { detectors, type Finding } from './admin-detectors.ts';

/** What needs attention on Home, and a short status label per sidebar page, filtered to the caller's pages. */
export function adminOverviewRoutes(c: Context) {
  c.app.get('/api/v1/admin/overview', async req => {
    const actor = await c.auth.actor(req);
    requireValue(actor.credentialKind === 'session', 'Administrator session required', 403);
    const pages = openablePages(actor);
    requireValue(pages.size > 0, 'Administrator or duty role required', 403);
    return overview(c, actor, pages);
  });
}

async function overview(c: Context, scope: Scope, pages: Set<string>) {
  const wanted = detectors.filter(d => d.pages.some(page => pages.has(page)));
  const found = await Promise.all(wanted.map(d => d.run(c, scope)));
  const merged = {
    counts: {} as Record<string, number>,
    attention: [] as NonNullable<Finding['attention']>,
    status: {} as Record<string, string>,
  };
  for (const f of found) {
    Object.assign(merged.counts, f.counts);
    Object.assign(merged.status, f.status);
    merged.attention.push(...(f.attention ?? []));
  }
  // Actions first, then information; each detector keeps its own order.
  merged.attention.sort((a, b) => Number(b.severity === 'action') - Number(a.severity === 'action'));
  return merged;
}
