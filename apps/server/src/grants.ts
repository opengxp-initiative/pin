import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { id, digest, requireValue, type RecordData, type Actor } from './store.ts';
import { Context } from './context.ts';

const GRANT_TTL_MS = 2 * 3600000;
// A grant can be renewed, but never kept alive past this age; the user then selects the folder again.
const GRANT_MAX_AGE_MS = 8 * 3600000;
// Hash of path + device + inode of the folder root, computed by the native executor.
/**
 * Active grants one device may hold (SR-28). A device credential creates grants without the user's session, so the
 * 8-hour renewal cap alone would not bound them. PIN_MAX_GRANTS_PER_DEVICE overrides it.
 */
export const folderFingerprint = z.string().regex(/^[0-9a-f]{64}$/);

export function grantRoutes(c: Context) {
  new GrantRoutes(c).routes();
}

// Devices, and the folder grants a paired device holds for its user.
class GrantRoutes {
  constructor(private c: Context) {}

  routes() {
    const app = this.c.app;
    app.post('/api/v1/devices', req => this.pairDevice(req));
    app.get('/api/v1/devices/:id', req => this.getDevice(req));
    app.get('/api/v1/devices/:id/pending-writes', req => this.pendingWrites(req));
    app.post('/api/v1/devices/:id/grants', req => this.createGrant(req));
    app.get('/api/v1/devices/:id/grants', req => this.findGrants(req));
    app.get('/api/v1/devices/:id/grants/:grantId', req => this.getGrant(req));
    app.post('/api/v1/devices/:id/grants/:grantId/renew', req => this.renewGrant(req));
    app.delete('/api/v1/devices/:id/grants/:grantId', req => this.revokeGrant(req));
  }

  private async pairDevice(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'devices:pair');
    requireValue(actor.credentialKind === 'session', 'Pair with a user session', 403);
    const name = z.string().min(1).max(100).parse(c.body(req).name);
    const device = {
      id: id(),
      actorId: actor.id,
      workspace: actor.workspace,
      name,
      createdAt: new Date().toISOString(),
    };
    const token = randomBytes(32).toString('base64url');
    await c.store.put('device', device, actor);
    await c.store.put(
      'credential',
      {
        id: digest(token),
        actorId: actor.id,
        deviceId: device.id,
        kind: 'device',
        scopes: ['runs:read', 'runs:write', 'sources:write', 'proposals:write', 'commands:execute'],
        expiresAt: Date.now() + 12 * 3600000,
      },
      actor,
    );
    await c.store.event(actor, 'device.paired', { deviceId: device.id });
    return { ...device, token };
  }

  // The owner may look up a device, by session or by that device, to tell which Mac prepared a draft.
  private async getDevice(req: any) {
    const actor = await this.c.auth.actor(req, 'runs:read');
    const { id, name, createdAt } = await this.ownDevice(actor, this.c.params(req).id);
    return { id, name, createdAt };
  }

  private async pendingWrites(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'runs:read');
    const device = await this.ownDevice(actor, c.params(req).id);
    return (await c.store.list('proposal', actor))
      .filter(p => p.deviceId === device.id && p.actorId === actor.id && p.status === 'approved')
      .map(p => ({ id: p.id, runId: p.runId, destination: p.destination, grantId: p.grantId }));
  }

  private async createGrant(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req);
    requireDevice(actor, c.params(req).id);
    await this.requireDocumentAccess(actor);
    const b = z
      .object({ label: z.string().min(1).max(100), folderFingerprint: folderFingerprint.optional() })
      .parse(c.body(req));
    const now = Date.now();
    await this.requireGrantRoom(actor, now);
    const grant = {
      id: id(),
      actorId: actor.id,
      workspace: actor.workspace,
      deviceId: actor.deviceId,
      label: b.label,
      folderFingerprint: b.folderFingerprint,
      createdAt: now,
      expiresAt: now + GRANT_TTL_MS,
      revoked: false,
    };
    await c.store.put('grant', grant, actor);
    await c.store.event(actor, 'grant.created', grant);
    return grant;
  }

  // Still-valid grants of this device for one folder identity, longest-lived first.
  private async findGrants(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'sources:write');
    requireDevice(actor, c.params(req).id);
    const folder = folderFingerprint.parse((req.query as RecordData).folder);
    const now = Date.now();
    return (await c.store.list('grant', actor))
      .filter(g => g.deviceId === actor.deviceId && g.actorId === actor.id && g.folderFingerprint === folder)
      .filter(g => !g.revoked && g.expiresAt > now)
      .sort((a, b) => b.expiresAt - a.expiresAt);
  }

  private async getGrant(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'sources:write');
    await this.requireDocumentAccess(actor);
    return c.grant(actor, c.params(req).id, c.params(req).grantId);
  }

  private async renewGrant(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req);
    requireDevice(actor, c.params(req).id);
    await this.requireDocumentAccess(actor);
    const grant = await c.grant(actor, c.params(req).id, c.params(req).grantId);
    const now = Date.now();
    const createdAt = grant.createdAt ?? grant.expiresAt - GRANT_TTL_MS;
    const expiresAt = Math.min(now + GRANT_TTL_MS, createdAt + GRANT_MAX_AGE_MS);
    requireValue(expiresAt > grant.expiresAt, 'Grant reached its maximum lifetime; select the folder again', 409);
    const renewed = { ...grant, createdAt, expiresAt };
    await c.store.put('grant', renewed, actor);
    await c.store.event(actor, 'grant.renewed', {
      grantId: grant.id,
      deviceId: grant.deviceId,
      previousExpiresAt: grant.expiresAt,
      expiresAt,
    });
    return renewed;
  }

  private async revokeGrant(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req);
    const grant = await c.grant(actor, c.params(req).id, c.params(req).grantId);
    grant.revoked = true;
    await c.store.put('grant', grant, actor);
    await c.store.event(actor, 'grant.revoked', { grantId: grant.id });
    return grant;
  }

  private async requireGrantRoom(actor: Actor, now: number) {
    const limit = this.c.config.maxGrantsPerDevice;
    const active = (await this.c.store.list('grant', actor)).filter(
      g => g.deviceId === actor.deviceId && !g.revoked && g.expiresAt > now,
    );
    requireValue(
      active.length < limit,
      `This device already holds ${limit} active folder grants; revoke one or wait until one expires`,
      409,
    );
  }

  private async requireDocumentAccess(actor: Actor) {
    const policy = await this.c.auth.policy(actor);
    requireValue(policy.tools.includes('documents.read'), 'Document access revoked by policy', 403);
  }

  private async ownDevice(actor: Actor, deviceId: string) {
    const device = await this.c.store.get('device', deviceId, actor);
    requireValue(
      device && device.actorId === actor.id && device.workspace === actor.workspace,
      'Device does not belong to caller',
      403,
    );
    requireValue(!device.revoked, 'Device was unpaired', 403);
    requireValue(!actor.deviceId || actor.deviceId === deviceId, 'Wrong paired device', 403);
    return device;
  }
}

function requireDevice(actor: Actor, deviceId: string) {
  requireValue(
    actor.credentialKind === 'device' && actor.deviceId === deviceId,
    'Paired device authentication required',
    403,
  );
}
