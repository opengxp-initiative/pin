// Pure helpers for the identity administration screens. No DOM imports, so the node tests can load this file.
import { purposes } from '@pin/core';
import type { AdminChange } from './adminChange.ts';

/** Mirrors the server's sessionBounds; the server stays the authority and refuses anything outside them. */
export const sessionBounds = { idleMinutes: [5, 480], absoluteHours: [1, 24] } as const;

export interface IdentitySettings {
  version: number;
  allowPassword: boolean;
  breakGlassAdminId: string | null;
  stepUpRequireMfa: boolean;
  sessionIdleMinutes: number;
  sessionAbsoluteHours: number;
}

/** First problem with a proposed pair of lifetimes, in the server's own limits. */
export function lifetimeProblem(idleMinutes: number, absoluteHours: number): string | undefined {
  const [idleMin, idleMax] = sessionBounds.idleMinutes;
  const [absMin, absMax] = sessionBounds.absoluteHours;
  if (!Number.isInteger(idleMinutes) || idleMinutes < idleMin || idleMinutes > idleMax)
    return `Inactivity lock must be a whole number of minutes from ${idleMin} to ${idleMax}.`;
  if (!Number.isInteger(absoluteHours) || absoluteHours < absMin || absoluteHours > absMax)
    return `Maximum session length must be a whole number of hours from ${absMin} to ${absMax}.`;
  if (idleMinutes > absoluteHours * 60) return 'The inactivity lock cannot be longer than the maximum session length.';
  return undefined;
}

export const changedLifetime = (current: IdentitySettings, idleMinutes: number, absoluteHours: number) =>
  idleMinutes !== current.sessionIdleMinutes || absoluteHours !== current.sessionAbsoluteHours;

/** The settings write keeps every other sign-in choice exactly as it is; only the two lifetimes change. */
export function lifetimeChange(current: IdentitySettings, idleMinutes: number, absoluteHours: number): AdminChange {
  return {
    method: 'PUT',
    path: '/identity/settings',
    purpose: purposes.identitySettings(),
    label: `Set the inactivity lock to ${idleMinutes} min and the session length to ${absoluteHours} h`,
    body: {
      version: current.version,
      allowPassword: current.allowPassword,
      breakGlassAdminId: current.breakGlassAdminId,
      stepUpRequireMfa: current.stepUpRequireMfa,
      sessionIdleMinutes: idleMinutes,
      sessionAbsoluteHours: absoluteHours,
    },
    notice: 'Session lifetimes saved. They apply to existing sessions too.',
  };
}

export const describeMinutes = (minutes: number) =>
  minutes % 60 === 0 ? `${minutes / 60} ${minutes === 60 ? 'hour' : 'hours'}` : `${minutes} minutes`;

export interface ScimToken {
  id: string;
  name: string;
  providerId: string | null;
  createdBy: string;
  createdAt: string;
  revoked: boolean;
  revokedAt: string | null;
}

/** Mirrors the server: a short lowercase client name such as entra or okta. */
export const validTokenName = (name: string) => /^[a-z][a-z0-9-]{1,39}$/.test(name);

/** Active tokens first, newest first within each group, so a revoked one never hides a live one. */
export const orderTokens = (tokens: ScimToken[]) =>
  [...tokens].sort((a, b) => Number(a.revoked) - Number(b.revoked) || b.createdAt.localeCompare(a.createdAt));

export const createTokenChange = (
  name: string,
  providerId: string,
  onSaved: (result: unknown) => void,
): AdminChange => ({
  method: 'POST',
  path: '/identity/scim-tokens',
  purpose: purposes.scimTokenCreate(name),
  label: `Create a SCIM token for ${name}`,
  body: { name, providerId: providerId || null },
  notice: 'SCIM token created. Copy it now; it is shown only once.',
  onSaved,
});

export const revokeTokenChange = (token: ScimToken): AdminChange => ({
  method: 'DELETE',
  path: `/identity/scim-tokens/${token.id}`,
  purpose: purposes.scimTokenRevoke(token.id),
  label: `Revoke the SCIM token ${token.name}`,
  body: {},
  notice: 'SCIM token revoked. The identity provider can no longer provision with it.',
});
