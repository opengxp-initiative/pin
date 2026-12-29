import type { FastifyRequest } from 'fastify';
import { readIdentitySettings, type IdentitySettings } from './identity-settings.ts';
import { backgroundHeader } from './session-cookie.ts';
import type { RecordData, Scope, Store } from './store.ts';

/** Last activity is written at most this often, so an active session costs one small UPDATE a minute. */
export const activityGranularityMs = 60_000;

export type SessionEnd = 'idle' | 'expired';

export const idleMs = (s: IdentitySettings) => s.sessionIdleMinutes * 60_000;
export const absoluteMs = (s: IdentitySettings) => s.sessionAbsoluteHours * 3_600_000;

/**
 * Human sessions only: refuses one that sat idle or outlived the workspace's absolute lifetime, and records
 * activity otherwise. Applies the current settings, so shortening a lifetime also shortens existing sessions.
 */
export class SessionLifetime {
  constructor(private store: Store) {}

  async enforce(req: FastifyRequest, credential: RecordData, scope: Scope) {
    const settings = await readIdentitySettings(this.store, scope);
    const now = Date.now();
    const issuedAt = credential.issuedAt ?? credential.expiresAt - 12 * 3_600_000;
    const lastActive = credential.lastActiveAt ?? issuedAt;
    if (now - issuedAt > absoluteMs(settings)) return this.end(credential, scope, 'expired');
    if (now - lastActive > idleMs(settings)) return this.end(credential, scope, 'idle');
    if (req.headers[backgroundHeader] !== '1' && now - lastActive >= activityGranularityMs)
      await this.touch(credential, scope, now);
    const expiresAt = Math.min(credential.expiresAt, issuedAt + absoluteMs(settings));
    return { idleTimeoutMinutes: settings.sessionIdleMinutes, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Revokes, so lengthening the timeout later does not bring an abandoned session back. */
  private async end(credential: RecordData, scope: Scope, reason: SessionEnd): Promise<never> {
    const ended = await this.store.pool.query(
      `UPDATE records SET data = data || jsonb_build_object('revoked', true, 'revokedReason', $4::text)
       WHERE kind='credential' AND id=$1 AND workspace=$2 AND tenant=$3 AND NOT coalesce((data->>'revoked')::boolean, false)`,
      [credential.id, scope.workspace, scope.tenant, reason],
    );
    // Only the request that ended it records it; parallel requests of the same session see it already revoked.
    if (ended.rowCount)
      await this.store.event({ id: credential.actorId, workspace: scope.workspace }, 'auth.session-ended', {
        reason,
        method: credential.method ?? 'password',
      });
    const message =
      reason === 'idle' ? 'Session locked after inactivity; sign in again' : 'Session reached its maximum lifetime';
    throw Object.assign(new Error(message), { statusCode: 401, sessionEnd: reason });
  }

  private async touch(credential: RecordData, scope: Scope, now: number) {
    await this.store.pool.query(
      `UPDATE records SET data = jsonb_set(data, '{lastActiveAt}', to_jsonb($4::bigint))
       WHERE kind='credential' AND id=$1 AND workspace=$2 AND tenant=$3`,
      [credential.id, scope.workspace, scope.tenant, now],
    );
  }
}
