import { z } from 'zod';
import { Context } from './context.ts';
import { requireValue, type Actor, type Db, type Scope } from './store.ts';
import { Usecases } from './usecases.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';

const slug = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,39}$/, 'Use 2-40 lowercase letters, digits or hyphens, starting with a letter');
const username = z
  .string()
  .regex(/^[a-z][a-z0-9._-]{2,39}$/, 'Use 3-40 lowercase letters, digits, dots, hyphens or underscores');
const createBody = z
  .object({
    id: slug,
    name: z.string().trim().min(1).max(100),
    adminId: username,
    adminName: z.string().trim().min(1).max(100),
    adminPassword: z.string().min(16).max(300),
    reason: z.string().min(3).max(2000),
    ...proofFields,
  })
  .strict();

/**
 * Demo provisioning path: a human admin creates a workspace in their own tenant together with
 * its first admin, whose home is the new workspace. People of the tenant join it through
 * `POST /admin/members` (membership-routes.ts).
 */
export function workspaceRoutes(c: Context) {
  c.app.post('/api/v1/workspaces', async req => {
    const actor = await c.auth.actor(req, 'admin:keys');
    requireValue(actor.role === 'admin' && actor.credentialKind === 'session', 'Admin session required', 403);
    const body = createBody.parse(c.body(req));
    await c.auth.requireFreshAuth(actor, proofOf(body), purposes.workspaceCreate(body.id));
    return c.store.exclusive(tx => create(c, actor, body, tx));
  });
}

async function create(c: Context, actor: Actor, body: z.infer<typeof createBody>, tx: Db) {
  const scope: Scope = { workspace: body.id, tenant: actor.tenant };
  await requireFree(c, body, tx);
  const createdAt = new Date().toISOString();
  const record = { id: body.id, tenant: scope.tenant, name: body.name, createdAt, createdBy: actor.id };
  const admin = c.auth.newHuman(
    { id: body.adminId, name: body.adminName, role: 'admin', password: body.adminPassword },
    scope,
  );
  await c.store.put('workspace', record, scope, tx);
  await c.store.put('user', admin, scope, tx);
  await c.store.event(
    { id: 'bootstrap', workspace: scope.workspace },
    'workspace.created',
    { id: body.id, name: body.name, adminId: admin.id, reason: body.reason },
    undefined,
    tx,
  );
  await c.auth.seedDefaults(scope, tx);
  await new Usecases(c).seed(scope, [admin.id], admin.id, tx);
  await c.store.event(
    actor,
    'workspace.created',
    { workspaceId: body.id, name: body.name, adminId: admin.id, reason: body.reason },
    undefined,
    tx,
  );
  return { ...record, admin: c.auth.publicActor(admin) };
}

// Workspace ids name a Trail chain and usernames name a login, so both are unique across tenants.
async function requireFree(c: Context, body: z.infer<typeof createBody>, tx: Db) {
  const taken = await tx.query(`SELECT 1 FROM records WHERE kind='workspace' AND id=$1`, [body.id]);
  requireValue(!taken.rowCount, 'Workspace id is not available', 409);
  requireValue(!(await c.store.locate('user', body.adminId, tx)), 'Administrator username is not available', 409);
}
