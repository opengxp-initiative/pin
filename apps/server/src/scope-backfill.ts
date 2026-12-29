import type { Store } from './store.ts';

const roles = ['admin', 'employee', 'reviewer'];

/**
 * Data migration for a scope added after users existed: every human member gets it once per workspace.
 * A marker record makes it idempotent, so an admin who later removes the scope is not overruled by a restart.
 * Sessions already open keep their old scopes until the next sign-in.
 */
export async function grantScopeOnce(store: Store, scope: string) {
  const markerId = `scope-backfill:${scope}`;
  for (const workspace of await store.listAcrossWorkspaces('workspace')) {
    const home = { workspace: workspace.id, tenant: workspace.tenant };
    if (await store.get('data-migration', markerId, home)) continue;
    for (const user of await store.list('user', home)) {
      if (user.kind === 'api' || !roles.includes(user.role) || user.scopes.includes(scope)) continue;
      await store.put('user', { ...user, scopes: [...user.scopes, scope] }, home);
    }
    await store.put('data-migration', { id: markerId, appliedAt: new Date().toISOString() }, home);
  }
}
