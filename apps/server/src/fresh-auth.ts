import { z } from 'zod';
import type { FreshProof } from '@pin/core';
import type { Auth } from './auth.ts';
import { digest, requireValue, scopeOf, type RecordData, type Store } from './store.ts';
import { passwordPermitted, readIdentitySettings } from './identity-settings.ts';
import { claimOnce } from './oidc-once.ts';
import { personOf } from './memberships.ts';

/** A step-up result must be this fresh, at issue and again when it is spent. */
export const freshAuthWindowMs = 120_000;

/** What a decision record keeps about how the decider proved themselves. Never tokens. */
export type FreshAuth = { method: 'password' | 'oidc'; provider?: string; authTime?: string; amr?: string[] };

const proofSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('password'), password: z.string().min(1).max(300) }).strict(),
  z.object({ kind: z.literal('oidc'), ticket: z.string().min(20).max(200) }).strict(),
]);

/** Spread into a request schema. `password` stays accepted for local users and for older clients. */
export const proofFields = {
  password: z.string().min(1).max(300).optional(),
  proof: proofSchema.optional(),
};

export function proofOf(body: { password?: string; proof?: FreshProof }): FreshProof {
  if (body.proof) return body.proof;
  requireValue(body.password, 'Fresh authentication required', 400);
  return { kind: 'password', password: body.password };
}

/** Strips the credential fields so the rest of a body can be stored or logged. */
export function withoutProof<T extends { password?: string; proof?: unknown }>(body: T) {
  const { password: _password, proof: _proof, ...rest } = body;
  return rest;
}

/** One of the standard `amr` values (RFC 8176) that shows more than a single factor was used. */
export function amrShowsMfa(amr: unknown) {
  if (!Array.isArray(amr)) return false;
  const methods = new Set(amr.filter((v): v is string => typeof v === 'string'));
  return methods.has('mfa') || methods.has('hwk') || methods.size >= 2;
}

/**
 * The single place a sensitive operation proves the human is present now.
 * Local users send their password; SSO users send a one-time ticket from an OIDC re-login
 * (`prompt=login`, `max_age=0`) bound to this actor and this exact purpose.
 */
export async function requireFreshAuth(
  store: Store,
  auth: Auth,
  actor: RecordData,
  proof: FreshProof,
  purpose: string,
): Promise<FreshAuth> {
  try {
    if (proof.kind === 'password') return await passwordProof(store, auth, actor, proof.password);
    return await ticketProof(store, actor, proof.ticket, purpose);
  } catch (error: any) {
    // The audit-trail review counts these. Only the method and purpose are kept, never the credential.
    if ([401, 403].includes(error?.statusCode))
      await store
        .event(actor, 'fresh-auth.failed', { method: proof.kind === 'password' ? 'local-password' : 'oidc', purpose })
        .catch(() => undefined);
    throw error;
  }
}

async function passwordProof(store: Store, auth: Auth, actor: RecordData, password: string): Promise<FreshAuth> {
  const settings = await readIdentitySettings(store, scopeOf(actor));
  requireValue(
    passwordPermitted(settings, actor.id),
    'Password confirmation is disabled for this workspace; confirm with your identity provider',
    403,
  );
  requireValue(
    !(await auth.confirmations.locked(actor)),
    'Too many wrong passwords; password confirmation is paused for ten minutes',
    429,
  );
  try {
    await auth.reauthenticate(actor, password);
  } catch (error: any) {
    if (error?.statusCode === 401) await auth.confirmations.failed(actor);
    throw error;
  }
  return { method: 'password' };
}

async function ticketProof(store: Store, actor: RecordData, ticket: string, purpose: string): Promise<FreshAuth> {
  const scope = scopeOf(actor);
  // Spent first: a wrong purpose or a failed check burns the ticket too.
  const claimed = await claimOnce(store, 'fresh-ticket', digest(ticket), scope);
  requireValue(claimed, 'Confirmation is invalid or was already used', 403);
  const t = claimed.data;
  requireValue(t.actorId === actor.id && t.purpose === purpose, 'Confirmation does not match this action', 403);
  requireValue(
    t.expiresAt > Date.now() && Date.now() - Date.parse(t.authTime) <= freshAuthWindowMs,
    'Confirmation expired',
    403,
  );
  const settings = await readIdentitySettings(store, scope);
  requireValue(!settings.stepUpRequireMfa || amrShowsMfa(t.amr), 'Multi-factor confirmation is required', 403);
  const member = await store.get('user', actor.id, scope);
  // A membership in another workspace has no identities of its own; the person's home record holds them.
  const user = member?.active ? await personOf(store, scope, member) : undefined;
  const linked =
    user?.active && (user.identities ?? []).some((i: RecordData) => i.providerId === t.providerId && i.sub === t.sub);
  requireValue(linked, 'Confirming identity is no longer linked to this account', 403);
  const fresh: FreshAuth = { method: 'oidc', provider: t.providerId, authTime: t.authTime, amr: t.amr };
  await store.event(actor, 'fresh-auth.confirmed', { purpose, ...fresh });
  return fresh;
}
