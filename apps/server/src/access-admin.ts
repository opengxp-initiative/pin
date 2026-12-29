import type { FastifyRequest } from 'fastify';
import { adminReader, adminWriter } from './admin-guard.ts';
import type { Context } from './context.ts';
import { revokeUserAccess } from './identity-revoke.ts';
import { requireValue, type Actor, type Db, type RecordData, type Scope } from './store.ts';

const live = (r: RecordData) => !r.revoked && r.expiresAt > Date.now();

/**
 * Revocation of standing access (SR-14). An administrator lists and revokes API keys, paired devices and anyone's
 * API delegations, each with reason, fresh authentication and an `access.revoked` event; a person revokes their own
 * devices with their session. Every check reads the database (Auth.actor, Auth.authorize, Context.grant), so a
 * revocation holds on every replica at the next request.
 */
export function accessRoutes(c: Context) {
  const access = new AccessRevocation(c);
  const { app } = c;
  app.get('/api/v1/admin/access', async req => access.overview(await adminReader(c, req, 'people')));
  app.delete('/api/v1/admin/api-keys/:id', req => access.adminRevoke(req, 'api-key'));
  app.delete('/api/v1/admin/devices/:id', req => access.adminRevoke(req, 'device'));
  app.delete('/api/v1/admin/delegations/:id', req => access.adminRevoke(req, 'delegation'));
  app.get('/api/v1/me/devices', async req => access.myDevices(await humanSession(c, req)));
  app.delete('/api/v1/me/devices/:id', async req => access.unpair(await humanSession(c, req), c.params(req).id));
}

type Target = 'api-key' | 'device' | 'delegation';

class AccessRevocation {
  constructor(private c: Context) {}

  async overview(actor: Actor) {
    const { store } = this.c;
    const users = await store.list('user', actor);
    const nameOf = (id: string) => users.find(u => u.id === id)?.name ?? id;
    // Child access tokens are short-lived and must never replace a client's standing expiry.
    const keys = await store.pool.query(
      `SELECT data->>'actorId' AS owner, data->'expiresAt' AS expiry FROM records
       WHERE kind='credential' AND workspace=$1 AND tenant=$2 AND data->>'kind'='api'
         AND NOT data ? 'issuerKeyId' AND data->>'revoked' IS DISTINCT FROM 'true'
         AND (data->>'expiresAt')::bigint > $3`,
      [actor.workspace, actor.tenant, Date.now()],
    );
    const expiries = new Map(keys.rows.map(row => [row.owner, row.expiry]));
    return {
      apiKeys: users
        .filter(u => u.kind === 'api' && u.active)
        .map(u => ({ id: u.id, name: u.name, scopes: u.scopes, expiresAt: expiries.get(u.id) ?? null })),
      devices: (await store.list('device', actor))
        .filter(d => !d.revoked)
        .map(d => ({
          id: d.id,
          name: d.name,
          ownerId: d.actorId,
          ownerName: nameOf(d.actorId),
          createdAt: d.createdAt,
        })),
      delegations: (await store.list('delegation', actor))
        .filter(d => d.kind !== 'schedule' && live(d))
        .map(d => ({
          id: d.id,
          ownerId: d.actorId,
          ownerName: nameOf(d.actorId),
          clientName: nameOf(d.clientId),
          scopes: d.scopes,
          expiresAt: d.expiresAt,
        })),
    };
  }

  async adminRevoke(req: FastifyRequest, target: Target) {
    const c = this.c;
    const { actor, body } = await adminWriter(c, req, {}, 'people');
    const id = c.params(req).id;
    return c.store.exclusive(async tx => {
      const revoked = await this.revoke(actor, target, id, tx);
      await c.store.event(actor, 'access.revoked', { target, id, ...revoked, reason: body.reason }, undefined, tx);
      return { id, target, ...revoked };
    });
  }

  async myDevices(actor: Actor) {
    return (await this.c.store.list('device', actor))
      .filter(d => d.actorId === actor.id && !d.revoked)
      .map(({ id, name, createdAt }) => ({ id, name, createdAt }));
  }

  /** The person's own Mac: its credential and folder grants end. Their session already proves who they are. */
  async unpair(actor: Actor, deviceId: string) {
    const c = this.c;
    return c.store.exclusive(async tx => {
      const device = await c.store.get('device', deviceId, actor, tx);
      requireValue(device && device.actorId === actor.id, 'Device not found', 404);
      const revoked = await this.revokeDevice(actor, device, 'unpaired-by-owner', tx);
      await c.store.event(actor, 'device.unpaired', { deviceId, ...revoked }, undefined, tx);
      return { id: deviceId, ...revoked };
    });
  }

  private async revoke(scope: Scope, target: Target, id: string, tx: Db) {
    const { store } = this.c;
    if (target === 'device') {
      const device = await store.get('device', id, scope, tx);
      requireValue(device && !device.revoked, 'Device not found', 404);
      return { ownerId: device.actorId, ...(await this.revokeDevice(scope, device, 'revoked-by-admin', tx)) };
    }
    if (target === 'delegation') {
      const delegation = await store.get('delegation', id, scope, tx);
      requireValue(delegation && !delegation.revoked, 'Delegation not found', 404);
      requireValue(delegation.kind !== 'schedule', 'This delegation belongs to a schedule; pause the schedule', 409);
      await store.put('delegation', { ...delegation, revoked: true }, scope, tx);
      const credentials = await this.revokeWhere(scope, 'delegationId', id, 'revoked-by-admin', tx);
      return { ownerId: delegation.actorId, credentials };
    }
    const client = await store.get('user', id, scope, tx);
    requireValue(client?.kind === 'api' && client.active, 'API key not found', 404);
    // The API identity itself goes inactive, which also ends every delegation people gave to it.
    await store.put('user', { ...client, active: false }, scope, tx);
    const { credentials } = await revokeUserAccess(this.c, scope, id, 'revoked-by-admin', tx);
    return { credentials };
  }

  private async revokeDevice(scope: Scope, device: RecordData, reason: string, tx: Db) {
    const at = new Date().toISOString();
    await this.c.store.put('device', { ...device, revoked: true, revokedAt: at }, scope, tx);
    return {
      credentials: await this.revokeWhere(scope, 'deviceId', device.id, reason, tx),
      grants: await this.revokeGrants(scope, device.id, tx),
    };
  }

  /** Credentials naming this device or delegation. Fixed field names only: they become SQL. */
  private async revokeWhere(scope: Scope, field: 'deviceId' | 'delegationId', id: string, reason: string, tx: Db) {
    const rows = await this.rows(scope, 'credential', field, id, tx);
    for (const r of rows)
      await this.c.store.put('credential', { ...r, revoked: true, revokedReason: reason }, scope, tx);
    return rows.length;
  }

  private async revokeGrants(scope: Scope, deviceId: string, tx: Db) {
    const rows = await this.rows(scope, 'grant', 'deviceId', deviceId, tx);
    for (const r of rows) await this.c.store.put('grant', { ...r, revoked: true }, scope, tx);
    return rows.length;
  }

  private async rows(scope: Scope, kind: string, field: 'deviceId' | 'delegationId', id: string, tx: Db) {
    const result = await tx.query(
      `SELECT data FROM records WHERE kind=$1 AND workspace=$2 AND tenant=$3 AND data->>'${field}'=$4`,
      [kind, scope.workspace, scope.tenant, id],
    );
    return result.rows.map(r => r.data as RecordData).filter(r => !r.revoked);
  }
}

async function humanSession(c: Context, req: FastifyRequest) {
  const actor = await c.auth.actor(req);
  requireValue(actor.credentialKind === 'session', 'Human session required', 403);
  return actor;
}
