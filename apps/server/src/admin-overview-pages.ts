import type { AdminArea } from './admin-areas.ts';
import type { RecordData } from './store.ts';

/** Who may open each console page. Mirrors `pagesFor` in apps/web/src/console/catalog.ts; the server checks again. */
const access: Record<string, { areas?: AdminArea[]; duties?: string[] }> = {
  people: { areas: ['people', 'budgets'] },
  groups: { areas: ['people', 'models'] },
  'sign-in': { areas: ['security'] },
  provisioning: { areas: ['security'] },
  'model-access': { areas: ['models'] },
  tools: { areas: ['models'] },
  'private-chat': { areas: ['models'] },
  models: { areas: ['models'] },
  budgets: { areas: ['budgets'] },
  usecases: { areas: ['quality'] },
  'audit-review': { areas: ['quality'], duties: ['qa'] },
  activity: { areas: ['security'] },
  retention: { duties: ['privacy', 'legal'] },
  privacy: { duties: ['privacy'] },
  'api-keys': { areas: ['integrations'] },
  mcp: { areas: ['integrations'] },
  email: { areas: ['integrations'] },
};

/** The pages (other than Home) this person may open. */
export function openablePages(actor: RecordData): Set<string> {
  const full = actor.role === 'admin';
  const areas: string[] = actor.adminAreas ?? [];
  const duties: string[] = actor.roles ?? [];
  return new Set(
    Object.entries(access)
      .filter(
        ([, rule]) =>
          full || rule.areas?.some(area => areas.includes(area)) || rule.duties?.some(duty => duties.includes(duty)),
      )
      .map(([id]) => id),
  );
}
