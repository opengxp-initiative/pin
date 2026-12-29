import type { Db, Scope, Store } from './store.ts';

/** Workspace sign-in policy. One record per workspace; absent fields take the defaults below. */
export type IdentitySettings = {
  id: 'identity';
  version: number;
  /** Local password sign-in and password confirmation. Off: only the break-glass administrator may use passwords. */
  allowPassword: boolean;
  breakGlassAdminId: string | null;
  /** Step-up confirmations must carry an MFA assertion (`amr`) from the identity provider. */
  stepUpRequireMfa: boolean;
  /** A human session with no activity for this long is locked and must sign in again. */
  sessionIdleMinutes: number;
  /** A human session ends this long after sign-in, however active it is. */
  sessionAbsoluteHours: number;
};

/** What an administrator may choose. Every human can approve something, so these apply to all human sessions. */
export const sessionBounds = { idleMinutes: [5, 480], absoluteHours: [1, 24] } as const;

export const defaultIdentitySettings: IdentitySettings = {
  id: 'identity',
  version: 0,
  allowPassword: true,
  breakGlassAdminId: null,
  stepUpRequireMfa: false,
  sessionIdleMinutes: 15,
  sessionAbsoluteHours: 12,
};

export async function readIdentitySettings(store: Store, scope: Scope, tx?: Db): Promise<IdentitySettings> {
  const stored = await store.get('identity-settings', 'identity', scope, tx);
  // Records written before session lifetimes existed lack those fields.
  return { ...defaultIdentitySettings, ...stored } as IdentitySettings;
}

/** May this user prove themselves with a local password right now? */
export const passwordPermitted = (settings: IdentitySettings, userId: string) =>
  settings.allowPassword || settings.breakGlassAdminId === userId;
